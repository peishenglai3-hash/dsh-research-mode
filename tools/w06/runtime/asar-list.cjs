const fs = require('node:fs');
const path = 'C:\\Users\\35636\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar';
const fd = fs.openSync(path, 'r');
const b = Buffer.alloc(16);
fs.readSync(fd, b, 0, 16, 0);
const headerSize = b.readUInt32LE(12);
const hb = Buffer.alloc(headerSize);
fs.readSync(fd, hb, 0, headerSize, 16);
fs.closeSync(fd);
const json = JSON.parse(hb.toString('utf8'));
const out = [];
function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix + '/' + name;
    if (v.files) walk(v, p);
    else out.push(p + '\t' + (v.size ?? '') + '\t' + (v.unpacked ? 'UNPACKED' : ''));
  }
}
walk(json, '');
fs.writeFileSync('D:\\DSH-Projects\\dsh-research-mode-w06-runtime\\tools\\w06\\runtime\\asar-filelist.txt', out.join('\n'), 'utf8');
console.log('entries=' + out.length + ' headerSize=' + headerSize);
