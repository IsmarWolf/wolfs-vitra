'use strict';
// Stands in for native/vitra-audio.exe in tests (the real one only runs on Windows).
//   --list               prints the apps in FAKE_APPS (JSON), default none
//   --exclude X|--include X   appends the arguments to FAKE_LOG, then writes PCM until killed
// The PCM is s16le stereo: every frame of a capture is the same value, so tests can tell captures apart.
const fs = require('fs');
const [, , mode, arg] = process.argv;
if (mode === '--list') {
  process.stdout.write((process.env.FAKE_APPS || '[]') + '\n');
} else if (mode === '--exclude' || mode === '--include') {
  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${mode} ${arg}\n`);
  if (process.env.FAKE_FAIL) { process.stderr.write('boom\n'); process.exit(3); }
  const value = mode === '--exclude' ? 1000 : 2000;
  const frames = 480; // 10 ms
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames * 2; i++) buf.writeInt16LE(value, i * 2);
  setInterval(() => { process.stdout.write(buf); }, 10);
} else {
  process.exit(1);
}
