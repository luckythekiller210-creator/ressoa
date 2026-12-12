// Link público para amigos: usa um "Quick Tunnel" da Cloudflare (grátis, sem conta).
// Na primeira vez baixa o cloudflared oficial do GitHub da Cloudflare para a pasta de dados do app.
const { spawn } = require('child_process');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ASSETS = {
  'win32-x64': 'cloudflared-windows-amd64.exe',
  'win32-ia32': 'cloudflared-windows-386.exe',
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
  'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  'darwin-arm64': 'cloudflared-darwin-amd64.tgz',
};

function download(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'ressoa-desktop' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 8) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), dest, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('Falha ao baixar cloudflared (HTTP ' + res.statusCode + ')')); }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      const tmp = dest + '.part';
      const out = fs.createWriteStream(tmp);
      res.on('data', c => { got += c.length; if (total) onProgress?.(got / total); });
      res.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); resolve(dest); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

class Tunnel {
  constructor(dir) { this.dir = dir; this.proc = null; this.url = null; }

  async ensureBinary(onProgress) {
    const key = `${process.platform}-${process.arch}`;
    const asset = ASSETS[key];
    if (!asset) throw new Error('Sistema não suportado para o link automático: ' + key);
    fs.mkdirSync(this.dir, { recursive: true });
    const bin = path.join(this.dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    if (fs.existsSync(bin)) return bin;
    const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
    if (asset.endsWith('.tgz')) {
      const tgz = bin + '.tgz';
      await download(url, tgz, onProgress);
      await new Promise((res, rej) => spawn('tar', ['-xzf', tgz, '-C', this.dir]).on('exit', c => (c === 0 ? res() : rej(new Error('Falha ao extrair cloudflared')))));
      fs.unlinkSync(tgz);
    } else {
      await download(url, bin, onProgress);
    }
    if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
    return bin;
  }

  async start(port, onProgress) {
    if (this.url && this.proc) return this.url;
    const bin = await this.ensureBinary(onProgress);
    return new Promise((resolve, reject) => {
      const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { windowsHide: true });
      this.proc = proc;
      let log = '';
      const timer = setTimeout(() => { this.stop(); reject(new Error('A Cloudflare demorou para responder. Verifique sua internet e tente de novo.')); }, 45000);
      const onData = d => {
        log += d.toString();
        const m = log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
        if (m && !this.url) { clearTimeout(timer); this.url = m[0]; resolve(this.url); }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', e => { clearTimeout(timer); this.proc = null; reject(e); });
      proc.on('exit', () => {
        clearTimeout(timer);
        const wasUp = !!this.url;
        this.proc = null; this.url = null;
        if (!wasUp) reject(new Error('Não foi possível criar o link. Verifique sua internet e se o antivírus não bloqueou o cloudflared.\n' + log.split('\n').slice(-5).join('\n')));
      });
    });
  }

  stop() { if (this.proc) { this.proc.kill(); this.proc = null; } this.url = null; }
}

module.exports = Tunnel;
