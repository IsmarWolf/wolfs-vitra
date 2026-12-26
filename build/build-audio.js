// Compiles native/vitra-audio.cpp into native/vitra-audio.exe (leaves chosen programs out of
// the shared sound). Run: node build/build-audio.js
// Uses the first compiler found: MinGW (x86_64-w64-mingw32-g++ or g++ on Windows) or MSVC's cl
// (run it from a "x64 Native Tools Command Prompt for VS").
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'native');
const out = path.join(dir, 'vitra-audio.exe');

function buildAudioHelper() {
  const gnu = ['-std=c++17', '-O2', '-static', '-o', 'vitra-audio.exe', 'vitra-audio.cpp', '-lole32', '-loleaut32', '-luuid'];
  const compilers = [['x86_64-w64-mingw32-g++', gnu]];
  if (process.platform === 'win32') {
    compilers.push(['g++', gnu], ['cl', ['/nologo', '/O2', '/EHsc', '/MT', 'vitra-audio.cpp', 'ole32.lib', 'oleaut32.lib']]);
  }
  fs.rmSync(out, { force: true }); // never keep a helper older than the source
  for (const [cmd, args] of compilers) {
    try {
      execFileSync(cmd, args, { cwd: dir, stdio: 'inherit' });
      if (fs.existsSync(out)) return out;
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`${cmd} falhou ao compilar o vitra-audio.`);
    }
  }
  return null;
}

module.exports = { buildAudioHelper };

if (require.main === module) {
  const file = buildAudioHelper();
  if (!file) { console.error('Não achei um compilador C++ (MinGW ou Visual Studio).'); process.exit(1); }
  console.log('Pronto:', file);
}
