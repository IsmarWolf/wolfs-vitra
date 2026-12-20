// vitra-audio.exe: small Windows helper for Vitra.
//
//   vitra-audio.exe --list
//       Prints, as JSON on stdout, the programs that have an audio session on any active
//       output device: [{"name":"Discord.exe","pid":1234,"pids":[1234,5678],"playing":true}]
//       "pid" is the root of the program's process tree (the topmost ancestor with the same
//       .exe name), which is what the capture modes below need.
//
//   vitra-audio.exe --exclude <pid|self>
//       Captures everything the PC plays EXCEPT the process tree of <pid>
//       (WASAPI process loopback, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE).
//       "self" excludes this helper, which makes no sound: the whole PC sound.
//
//   vitra-audio.exe --include <pid>[,<pid>...]
//       Captures only those process trees and mixes them (the exclude mode takes a single
//       process, so excluding several programs is done by including all the others).
//
// Capture output on stdout: raw PCM, signed 16-bit little endian, 48000 Hz, 2 channels,
// real time. When nothing is playing it writes silence, so the reader can tell the helper is alive
// and the helper notices when the reader is gone (the write fails and it exits).
// Needs Windows 10 version 2004 (build 19041) or newer. Errors go to stderr.
//
// Build: node build/build-audio.js  (x86_64-w64-mingw32-g++ -std=c++17 -O2 -s -static ... -lole32 -loleaut32 -luuid -lwinmm)
//    or: cl /O2 /EHsc vitra-audio.cpp ole32.lib oleaut32.lib winmm.lib

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <objbase.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <tlhelp32.h>
#include <mmsystem.h>
#include <io.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <cstdint>
#include <string>
#include <vector>
#include <map>
#include <algorithm>

// ---- declarations that older SDK headers (and some MinGW versions) may lack ----
namespace vitra {

const DWORD kActivationTypeProcessLoopback = 1;
const DWORD kModeInclude = 0;
const DWORD kModeExclude = 1;

struct LoopbackParams { DWORD TargetProcessId; DWORD ProcessLoopbackMode; };
struct ActivationParams { DWORD ActivationType; LoopbackParams ProcessLoopbackParams; };

const wchar_t* kVirtualDevice = L"VAD\\Process_Loopback";

// Same layout as IActivateAudioInterfaceCompletionHandler / ...AsyncOperation in mmdeviceapi.h,
// declared here under other names so there is no clash whichever header version is used.
struct IAsyncOp : public IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetActivateResult(HRESULT* activateResult, IUnknown** activatedInterface) = 0;
};
struct IHandler : public IUnknown {
  virtual HRESULT STDMETHODCALLTYPE ActivateCompleted(IAsyncOp* op) = 0;
};

typedef HRESULT(WINAPI* ActivateFn)(LPCWSTR, REFIID, PROPVARIANT*, IHandler*, IAsyncOp**);

// IID of IActivateAudioInterfaceCompletionHandler: 41D949AB-9862-444A-80F6-C261334DA5EB
const GUID kIidHandler = {0x41D949AB, 0x9862, 0x444A, {0x80, 0xF6, 0xC2, 0x61, 0x33, 0x4D, 0xA5, 0xEB}};
// IID of IAgileObject: 94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90 (the handler must be agile)
const GUID kIidAgile = {0x94EA2B94, 0xE9CC, 0x49E0, {0xC0, 0xFF, 0xEE, 0x64, 0xCA, 0x8F, 0x5B, 0x90}};

class Handler : public IHandler {
 public:
  Handler() : done_(CreateEvent(NULL, TRUE, FALSE, NULL)), hr_(E_FAIL), client_(NULL), refs_(1) {}
  virtual ~Handler() { CloseHandle(done_); }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** out) override {
    if (riid == IID_IUnknown || riid == kIidHandler || riid == kIidAgile) { *out = static_cast<IHandler*>(this); AddRef(); return S_OK; }
    *out = NULL;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs_); }
  ULONG STDMETHODCALLTYPE Release() override { LONG n = InterlockedDecrement(&refs_); if (!n) delete this; return n; }
  HRESULT STDMETHODCALLTYPE ActivateCompleted(IAsyncOp* op) override {
    HRESULT act = E_FAIL;
    IUnknown* iface = NULL;
    HRESULT hr = op->GetActivateResult(&act, &iface);
    hr_ = SUCCEEDED(hr) ? act : hr;
    if (SUCCEEDED(hr_) && iface) iface->QueryInterface(__uuidof(IAudioClient), (void**)&client_);
    if (iface) iface->Release();
    SetEvent(done_);
    return S_OK;
  }
  HANDLE done_;
  HRESULT hr_;
  IAudioClient* client_;
 private:
  LONG refs_;
};

// ---- helpers ----
std::string narrow(const std::wstring& w) {
  if (w.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), NULL, 0, NULL, NULL);
  std::string s(n, 0);
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, NULL, NULL);
  return s;
}

std::string jsonString(const std::string& s) {
  std::string o = "\"";
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += (char)c; }
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
    else o += (char)c;
  }
  return o + "\"";
}

std::wstring lower(std::wstring s) {
  std::transform(s.begin(), s.end(), s.begin(), [](wchar_t c) { return (wchar_t)towlower(c); });
  return s;
}

struct ProcInfo { DWORD parent; std::wstring exe; };

std::map<DWORD, ProcInfo> snapshotProcesses() {
  std::map<DWORD, ProcInfo> out;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return out;
  PROCESSENTRY32W e;
  e.dwSize = sizeof e;
  if (Process32FirstW(snap, &e)) {
    do { out[e.th32ProcessID] = ProcInfo{e.th32ParentProcessID, e.szExeFile}; } while (Process32NextW(snap, &e));
  }
  CloseHandle(snap);
  return out;
}

// Topmost ancestor that is the same program (same .exe name): Discord.exe -> Discord.exe -> audio service.
DWORD rootOf(DWORD pid, const std::map<DWORD, ProcInfo>& procs) {
  auto it = procs.find(pid);
  if (it == procs.end()) return pid;
  std::wstring name = lower(it->second.exe);
  DWORD cur = pid;
  for (int i = 0; i < 32; i++) {
    auto c = procs.find(cur);
    if (c == procs.end()) break;
    auto p = procs.find(c->second.parent);
    if (p == procs.end() || c->second.parent == cur || lower(p->second.exe) != name) break;
    cur = c->second.parent;
  }
  return cur;
}

// ---- --list ----
struct Group { std::string name; DWORD root; std::vector<DWORD> pids; bool playing; };

// Adds the sessions of one output device to groups (one group per .exe name).
void collectSessions(IMMDevice* dev, const std::map<DWORD, ProcInfo>& procs,
                     std::map<std::wstring, Group>& groups, std::vector<std::wstring>& order) {
  IAudioSessionManager2* mgr = NULL;
  if (FAILED(dev->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, NULL, (void**)&mgr)) || !mgr) return;
  IAudioSessionEnumerator* ses = NULL;
  if (FAILED(mgr->GetSessionEnumerator(&ses)) || !ses) { mgr->Release(); return; }
  int count = 0;
  ses->GetCount(&count);
  for (int i = 0; i < count; i++) {
    IAudioSessionControl* ctl = NULL;
    if (FAILED(ses->GetSession(i, &ctl)) || !ctl) continue;
    IAudioSessionControl2* ctl2 = NULL;
    if (SUCCEEDED(ctl->QueryInterface(__uuidof(IAudioSessionControl2), (void**)&ctl2)) && ctl2) {
      DWORD pid = 0;
      AudioSessionState state = AudioSessionStateInactive;
      ctl2->GetProcessId(&pid);
      ctl->GetState(&state);
      bool system = ctl2->IsSystemSoundsSession() == S_OK;
      auto it = procs.find(pid);
      if (!system && pid != 0 && pid != GetCurrentProcessId() && it != procs.end()) {
        std::wstring key = lower(it->second.exe);
        auto g = groups.find(key);
        if (g == groups.end()) {
          groups[key] = Group{narrow(it->second.exe), rootOf(pid, procs), {}, false};
          order.push_back(key);
          g = groups.find(key);
        }
        if (std::find(g->second.pids.begin(), g->second.pids.end(), pid) == g->second.pids.end()) g->second.pids.push_back(pid);
        if (state == AudioSessionStateActive) g->second.playing = true;
      }
      ctl2->Release();
    }
    ctl->Release();
  }
  ses->Release();
  mgr->Release();
}

// Lists the programs on every active output device (Discord often plays on a headset
// that is not the default device).
int listApps() {
  IMMDeviceEnumerator* en = NULL;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), NULL, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), (void**)&en))) {
    fprintf(stderr, "no audio device enumerator\n");
    return 2;
  }
  IMMDeviceCollection* devs = NULL;
  HRESULT hr = en->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &devs);
  if (FAILED(hr) || !devs) { printf("[]\n"); en->Release(); return 0; }  // no sound device: nothing playing

  std::map<std::wstring, Group> groups;
  std::vector<std::wstring> order;
  auto procs = snapshotProcesses();
  UINT n = 0;
  devs->GetCount(&n);
  for (UINT d = 0; d < n; d++) {
    IMMDevice* dev = NULL;
    if (SUCCEEDED(devs->Item(d, &dev)) && dev) { collectSessions(dev, procs, groups, order); dev->Release(); }
  }
  printf("[");
  bool first = true;
  for (auto& key : order) {
    Group& g = groups[key];
    printf("%s{\"name\":%s,\"pid\":%lu,\"pids\":[", first ? "" : ",", jsonString(g.name).c_str(), (unsigned long)g.root);
    for (size_t k = 0; k < g.pids.size(); k++) printf("%s%lu", k ? "," : "", (unsigned long)g.pids[k]);
    printf("],\"playing\":%s}", g.playing ? "true" : "false");
    first = false;
  }
  printf("]\n");
  fflush(stdout);
  devs->Release();
  en->Release();
  return 0;
}

// ---- capture ----
struct Capture {
  IAudioClient* client = NULL;
  IAudioCaptureClient* cap = NULL;
  HANDLE event = NULL;
  std::vector<int16_t> pending;
  bool alive = false;
  bool primed = false;  // has enough queued to play without gaps
};

bool openCapture(ActivateFn activate, DWORD pid, DWORD mode, Capture& c) {
  ActivationParams params;
  params.ActivationType = kActivationTypeProcessLoopback;
  params.ProcessLoopbackParams.TargetProcessId = pid;
  params.ProcessLoopbackParams.ProcessLoopbackMode = mode;
  PROPVARIANT pv;
  PropVariantInit(&pv);
  pv.vt = VT_BLOB;
  pv.blob.cbSize = sizeof params;
  pv.blob.pBlobData = (BYTE*)&params;

  Handler* h = new Handler();
  IAsyncOp* op = NULL;
  HRESULT hr = activate(kVirtualDevice, __uuidof(IAudioClient), &pv, h, &op);
  if (FAILED(hr)) { fprintf(stderr, "activate failed for pid %lu (0x%08lx)\n", (unsigned long)pid, (unsigned long)hr); h->Release(); return false; }
  WaitForSingleObject(h->done_, 5000);
  if (FAILED(h->hr_) || !h->client_) {
    fprintf(stderr, "activate failed for pid %lu (0x%08lx)\n", (unsigned long)pid, (unsigned long)h->hr_);
    if (op) op->Release();
    h->Release();
    return false;
  }
  c.client = h->client_;
  if (op) op->Release();
  h->Release();

  WAVEFORMATEX fmt = {};
  fmt.wFormatTag = WAVE_FORMAT_PCM;
  fmt.nChannels = 2;
  fmt.nSamplesPerSec = 48000;
  fmt.wBitsPerSample = 16;
  fmt.nBlockAlign = fmt.nChannels * fmt.wBitsPerSample / 8;
  fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
  hr = c.client->Initialize(AUDCLNT_SHAREMODE_SHARED,
      AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
      2000000 /* 200 ms */, 0, &fmt, NULL);
  if (FAILED(hr)) { fprintf(stderr, "initialize failed for pid %lu (0x%08lx)\n", (unsigned long)pid, (unsigned long)hr); return false; }
  c.event = CreateEvent(NULL, FALSE, FALSE, NULL);
  c.client->SetEventHandle(c.event);
  hr = c.client->GetService(__uuidof(IAudioCaptureClient), (void**)&c.cap);
  if (FAILED(hr)) { fprintf(stderr, "no capture client (0x%08lx)\n", (unsigned long)hr); return false; }
  hr = c.client->Start();
  if (FAILED(hr)) { fprintf(stderr, "start failed (0x%08lx)\n", (unsigned long)hr); return false; }
  c.alive = true;
  return true;
}

// Moves what the device has into c.pending. Returns false when the stream died.
bool drain(Capture& c) {
  for (;;) {
    UINT32 frames = 0;
    HRESULT hr = c.cap->GetNextPacketSize(&frames);
    if (FAILED(hr)) return false;
    if (frames == 0) return true;
    BYTE* data = NULL;
    DWORD flags = 0;
    hr = c.cap->GetBuffer(&data, &frames, &flags, NULL, NULL);
    if (FAILED(hr)) return false;
    size_t n = (size_t)frames * 2;
    size_t at = c.pending.size();
    c.pending.resize(at + n);
    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || !data) std::fill(c.pending.begin() + at, c.pending.end(), 0);
    else memcpy(&c.pending[at], data, n * sizeof(int16_t));
    c.cap->ReleaseBuffer(frames);
  }
}

bool writeAll(HANDLE out, const void* buf, size_t len) {
  const char* p = (const char*)buf;
  while (len) {
    DWORD w = 0;
    if (!WriteFile(out, p, (DWORD)len, &w, NULL) || !w) return false;
    p += w;
    len -= w;
  }
  return true;
}

int capture(DWORD mode, std::vector<DWORD> pids) {
  HMODULE mm = LoadLibraryW(L"Mmdevapi.dll");
  ActivateFn activate = mm ? (ActivateFn)GetProcAddress(mm, "ActivateAudioInterfaceAsync") : NULL;
  if (!activate) { fprintf(stderr, "ActivateAudioInterfaceAsync not found: Windows 10 2004 or newer is needed\n"); return 3; }
  std::vector<Capture> caps(pids.size());
  int open = 0;
  for (size_t i = 0; i < pids.size(); i++) if (openCapture(activate, pids[i], mode, caps[i])) open++;
  if (!open) { fprintf(stderr, "no capture could be opened\n"); return 3; }
  _setmode(_fileno(stdout), _O_BINARY);
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  timeBeginPeriod(1);

  // The output follows the real clock: every round writes exactly the frames for the time
  // that passed, taking them from each capture's queue (zeros where a capture has less).
  // So several captures are mixed in step, and the output never runs ahead of real time.
  const size_t kMaxQueued = 4800 * 2;  // 100 ms per capture; older sound is dropped to stay live
  LARGE_INTEGER freq, last, now;
  QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&last);
  double carry = 0;
  std::vector<int16_t> mix;
  for (;;) {
    Sleep(10);
    int alive = 0;
    for (auto& c : caps) {
      if (!c.alive) continue;
      if (!drain(c)) { c.alive = false; c.pending.clear(); fprintf(stderr, "a capture stopped (program closed?)\n"); continue; }
      alive++;
      if (c.pending.size() > kMaxQueued) c.pending.erase(c.pending.begin(), c.pending.end() - kMaxQueued);
    }
    if (!alive) { fprintf(stderr, "all captures stopped\n"); return 4; }
    QueryPerformanceCounter(&now);
    double exact = (double)(now.QuadPart - last.QuadPart) * 48000.0 / (double)freq.QuadPart + carry;
    last = now;
    size_t frames = (size_t)exact;
    carry = exact - (double)frames;
    if (frames > 4800) frames = 4800;  // after a stall, do not burst more than 100 ms
    if (!frames) continue;
    mix.assign(frames * 2, 0);
    const size_t kPrime = 960 * 2;  // 20 ms queued before a capture is played (absorbs uneven packets)
    for (auto& c : caps) {
      if (!c.primed && c.pending.size() >= kPrime) c.primed = true;
      if (!c.primed) continue;
      size_t take = std::min(mix.size(), c.pending.size());
      if (take < mix.size()) c.primed = false;  // ran dry: fill up again first
      for (size_t i = 0; i < take; i++) {
        int v = (int)mix[i] + (int)c.pending[i];
        mix[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
      }
      c.pending.erase(c.pending.begin(), c.pending.begin() + take);
    }
    if (!writeAll(out, mix.data(), mix.size() * sizeof(int16_t))) return 0;  // reader gone
  }
}

}  // namespace vitra

static bool parsePid(const char* s, DWORD* out) {
  char* end = NULL;
  unsigned long v = strtoul(s, &end, 10);
  if (end == s || *end || v == 0 || v > 0xFFFFFFFEUL) return false;
  *out = (DWORD)v;
  return true;
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: vitra-audio --list | --exclude <pid|self> | --include <pid>[,<pid>...]\n"); return 1; }
  HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  if (FAILED(hr)) { fprintf(stderr, "CoInitializeEx failed\n"); return 2; }
  std::string cmd = argv[1];
  if (cmd == "--list") return vitra::listApps();
  if ((cmd == "--exclude" || cmd == "--include") && argc >= 3) {
    std::vector<DWORD> pids;
    std::string arg = argv[2];
    if (cmd == "--exclude" && arg == "self") pids.push_back(GetCurrentProcessId());
    else {
      size_t start = 0;
      while (start <= arg.size()) {
        size_t comma = arg.find(',', start);
        std::string part = arg.substr(start, comma == std::string::npos ? std::string::npos : comma - start);
        DWORD pid = 0;
        if (!parsePid(part.c_str(), &pid)) { fprintf(stderr, "bad pid: %s\n", part.c_str()); return 1; }
        pids.push_back(pid);
        if (comma == std::string::npos) break;
        start = comma + 1;
      }
    }
    if (cmd == "--exclude" && pids.size() != 1) { fprintf(stderr, "--exclude takes a single process\n"); return 1; }
    return vitra::capture(cmd == "--exclude" ? vitra::kModeExclude : vitra::kModeInclude, pids);
  }
  fprintf(stderr, "unknown option: %s\n", cmd.c_str());
  return 1;
}
