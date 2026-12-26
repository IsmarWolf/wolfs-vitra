// Builds dist/Vitra.exe: Node.js + the server + the pages in one file (Node single executable).
// Run: node build/build-exe.js   (needs Node 25.5+, and npx to fetch esbuild and rcedit)
// For the "ignore sounds" option it also needs a C++ compiler (see build-audio.js).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { buildAudioHelper } = require('./build-audio');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist);
// npx is a .cmd on Windows, so it needs a shell; node.exe does not (and its path has spaces).
(async () => {
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: /^np[mx]$/.test(cmd) && process.platform === 'win32' });

// 1. One script with all of the server code.
fs.writeFileSync(path.join(dist, 'entry.js'), "require('../server.js').main();\n");
run('npx', ['--yes', 'esbuild', 'dist/entry.js', '--bundle', '--platform=node', '--format=cjs', '--outfile=dist/vitra.js']);

// 2. Every file in public/ becomes an embedded asset.
const assets = {};
(function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) walk(full);
    else assets[path.relative(path.join(root, 'public'), full).split(path.sep).join('/')] = full;
  }
})(path.join(root, 'public'));

// The sound helper ("ignore Discord") goes inside Vitra.exe too. Windows only.
if (process.platform === 'win32') {
  const helper = buildAudioHelper();
  if (helper) assets['native/vitra-audio.exe'] = helper;
  else console.warn('AVISO: sem compilador C++ (Visual Studio ou MinGW). O Vitra.exe vai sair SEM a opção de ignorar sons de programas.');
}

const exe = path.join(dist, process.platform === 'win32' ? 'Vitra.exe' : 'vitra');
fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify({
  main: path.join(dist, 'vitra.js'), output: exe, assets, disableExperimentalSEAWarning: true,
}, null, 2));
run(process.execPath, ['--build-sea', 'dist/sea-config.json']);

// 3. Icon and name shown by Windows.
if (process.platform === 'win32') {
  run('npm', ['install', '--silent', '--no-save', '--prefix', 'dist/tools', 'rcedit']);
  const { pathToFileURL } = require('url');
  const { rcedit } = await import(pathToFileURL(path.join(dist, 'tools', 'node_modules', 'rcedit', 'lib', 'index.js')));
  await rcedit(exe, {
    icon: path.join(__dirname, 'vitra.ico'),
    'version-string': { FileDescription: 'Vitra', ProductName: 'Vitra', OriginalFilename: 'Vitra.exe' },
  });
}
console.log('Pronto:', exe);
})();
