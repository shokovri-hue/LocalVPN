const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'app', 'src', 'main', 'assets');
const dst = path.join(__dirname, 'ui');

fs.rmSync(dst, { recursive: true, force: true });
fs.mkdirSync(dst, { recursive: true });

const items = ['index.html', 'bot.html', 'js', 'fonts'];
let copied = 0;
for (const name of items) {
  const from = path.join(src, name);
  if (!fs.existsSync(from)) continue;
  fs.cpSync(from, path.join(dst, name), { recursive: true });
  copied++;
}
if (!fs.existsSync(path.join(dst, 'index.html'))) {
  console.error('Не найден собранный index.html. Сначала: python tools/build_web.py');
  process.exit(1);
}
console.log('UI synced:', copied, 'items ->', dst);
