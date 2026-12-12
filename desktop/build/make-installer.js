// Gera o instalador Windows com o makensis (funciona no Linux sem Wine).
const { execFileSync } = require('child_process');
const path = require('path');
const version = require('../package.json').version;
execFileSync('makensis', ['-V2', `-DVERSION=${version}`, path.join(__dirname, 'installer.nsi')], { stdio: 'inherit' });
console.log(`Instalador: dist/Ressoa-Setup-${version}.exe`);
