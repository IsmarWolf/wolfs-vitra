// Renders public/favicon.svg to PNGs with Edge and packs them into launcher/vitra.ico (PNG-in-ICO).
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path');
(async () => {
  const svg = fs.readFileSync(path.join(__dirname, '../public/favicon.svg'), 'utf8');
  const b = await chromium.launch({ channel: 'msedge' });
  const p = await b.newPage();
  const sizes = [16, 32, 48, 256], pngs = [];
  for (const s of sizes) {
    await p.setViewportSize({ width: s, height: s });
    await p.setContent(`<style>*{margin:0}body{background:transparent}</style>${svg.replace('<svg', `<svg width="${s}" height="${s}"`)}`);
    pngs.push(await p.screenshot({ omitBackground: true }));
  }
  await b.close();
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let off = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i;
    head[e] = s % 256; head[e + 1] = s % 256; head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(pngs[i].length, e + 8); head.writeUInt32LE(off, e + 12); off += pngs[i].length;
  });
  fs.writeFileSync(path.join(__dirname, 'vitra.ico'), Buffer.concat([head, ...pngs]));
})();
