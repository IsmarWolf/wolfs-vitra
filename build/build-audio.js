// Builds native/vitra-audio.exe, the small Windows helper that captures the PC sound
// without some programs (WASAPI process loopback). It is committed to the repository, so
// this only needs to run after native/vitra-audio.cpp changes.
// Needs MinGW-w64: on Linux `apt install g++-mingw-w64-x86-64`, on Windows MSYS2 or WinLibs.
const { execFileSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const cxx = process.env.CXX || (process.platform === 'win32' ? 'g++' : 'x86_64-w64-mingw32-g++');
execFileSync(cxx, [
  '-std=c++17', '-O2', '-Wall', '-s', '-static',
  '-o', path.join(root, 'native', 'vitra-audio.exe'),
  path.join(root, 'native', 'vitra-audio.cpp'),
  '-lole32', '-loleaut32', '-luuid', '-lwinmm',
], { stdio: 'inherit' });
console.log('Pronto: native/vitra-audio.exe');
