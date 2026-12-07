const https = require('https');
const fs = require('fs');
const path = require('path');

const pkgPath = path.join(__dirname, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

function save(v) {
  pkg.version = v;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  console.log('version =', v);
}

const arg = process.argv[2];
if (arg) { save(arg); process.exit(0); }

const req = https.get({
  host: 'api.github.com',
  path: '/repos/shokovri-hue/LocalVPN/releases/latest',
  headers: { 'User-Agent': 'LocalVPN', Accept: 'application/vnd.github+json' },
  timeout: 15000,
}, res => {
  let d = '';
  res.on('data', c => d += c);
  res.on('end', () => {
    try {
      const j = JSON.parse(d);
      const tag = String(j.tag_name || '').replace(/^v/, '');
      if (/^\d+\.\d+\.\d+$/.test(tag)) return save(tag);
    } catch (e) {}
    console.log('keep', pkg.version);
  });
});
req.on('timeout', () => req.destroy());
req.on('error', () => console.log('keep', pkg.version));
