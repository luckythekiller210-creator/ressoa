// Copia o servidor e a interface (pasta acima) para app-src/ antes de empacotar.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), out = path.join(__dirname, 'app-src');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const item of ['server.js', 'store.js', 'public', 'themes', 'mods']) fs.cpSync(path.join(root, item), path.join(out, item), { recursive: true });
console.log('app-src pronto');
