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

const dns = require('dns');
const { EventEmitter } = require('events');

// Resolve o nome direto em DNS públicos, sem passar pelo cache do Windows
// (se o Windows perguntar cedo demais ele guarda "não existe" por vários minutos).
const publicResolver = new dns.promises.Resolver({ timeout: 4000, tries: 1 });
publicResolver.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']);

const sleep = ms => new Promise(r => setTimeout(r, ms));

function checkHealth(url, timeoutMs = 8000) {
  const host = new URL(url).hostname;
  return publicResolver.resolve4(host).then(ips => ips[0], err => {
    // nome ainda não existe: espera e tenta de novo
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') throw Object.assign(new Error('DNS ainda não propagou'), { code: 'NODNS' });
    return null; // DNS público bloqueado nesta rede: usa o DNS normal do sistema
  }).then(ip => new Promise((resolve, reject) => {
    const opts = { headers: { 'User-Agent': 'ressoa-desktop' }, timeout: timeoutMs };
    if (ip) opts.lookup = (_h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4));
    const req = https.get(url.replace(/\/$/, '') + '/healthz', opts, res => {
      res.resume();
      if (res.statusCode === 200) resolve(true);
      else reject(Object.assign(new Error('HTTP ' + res.statusCode), { code: 'HTTP' + res.statusCode }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('tempo esgotado'), { code: 'TIMEOUT' })));
    req.on('error', reject);
  }));
}

// Estados: off | starting | verifying | online | reconnecting | error
class Tunnel extends EventEmitter {
  constructor(dir) {
    super();
    this.dir = dir; this.proc = null; this.url = null;
    this.state = 'off'; this.message = '';
    this.wanted = false; this.port = null; this.gen = 0;
    this.retries = 0; this.monitor = null; this.pending = [];
  }

  status() { return { state: this.state, url: this.state === 'online' ? this.url : null, message: this.message }; }

  _set(state, message = '', url = this.url) {
    this.state = state; this.message = message; this.url = url;
    this.emit('state', this.status());
  }

  async ensureBinary(onProgress) {
    const key = `${process.platform}-${process.arch}`;
    const asset = ASSETS[key];
    if (!asset) throw new Error('Sistema não suportado para o link automático: ' + key);
    fs.mkdirSync(this.dir, { recursive: true });
    const bin = path.join(this.dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    if (fs.existsSync(bin) && fs.statSync(bin).size > 1e6) return bin;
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

  // Só resolve quando o link realmente abre o Ressoa pela internet.
  start(port, onProgress) {
    this.port = port;
    if (this.state === 'online') return Promise.resolve(this.url);
    const p = new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    if (!this.wanted) {
      this.wanted = true; this.retries = 0;
      this._run(onProgress);
    }
    return p;
  }

  _settle(err, url) {
    const list = this.pending; this.pending = [];
    for (const p of list) err ? p.reject(err) : p.resolve(url);
  }

  async _run(onProgress) {
    const gen = ++this.gen;
    this._set(this.retries ? 'reconnecting' : 'starting', this.retries ? 'Reconectando o link…' : 'Criando link…', null);
    let bin;
    try { bin = await this.ensureBinary(onProgress); } catch (e) { return this._fail(gen, e, true); }
    if (gen !== this.gen || !this.wanted) return;
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${this.port}`], { windowsHide: true });
    this.proc = proc;
    let log = '';
    let url = null;
    const onData = d => {
      log = (log + d.toString()).slice(-20000);
      if (url) return;
      const m = log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
      if (m) { url = m[0]; this._verify(gen, url); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', e => { if (gen === this.gen) this._fail(gen, new Error('Não foi possível abrir o cloudflared: ' + e.message + '. Verifique se o antivírus não bloqueou.'), false); });
    proc.on('exit', code => {
      if (gen !== this.gen || !this.wanted) return;
      this.proc = null;
      const tail = log.split('\n').filter(Boolean).slice(-3).join('\n');
      this._fail(gen, new Error('O link caiu' + (code != null ? ` (código ${code})` : '') + '.' + (tail ? '\n' + tail : '')), false);
    });
    // se em 90s não ficou online, recomeça
    setTimeout(() => {
      if (gen === this.gen && this.wanted && this.state !== 'online') this._fail(gen, new Error('A Cloudflare demorou para responder.'), false);
    }, 90000);
  }

  async _verify(gen, url) {
    this._set('verifying', 'Testando o link pela internet…', null);
    const until = Date.now() + 80000;
    let last;
    while (gen === this.gen && this.wanted && Date.now() < until) {
      try {
        await checkHealth(url);
        if (gen !== this.gen) return;
        this.retries = 0;
        this._set('online', 'Link funcionando. Mande para seus amigos.', url);
        this._settle(null, url);
        this._startMonitor(gen, url);
        return;
      } catch (e) { last = e; await sleep(2500); }
    }
    if (gen === this.gen && this.wanted) this._fail(gen, new Error('O link não respondeu (' + (last?.message || 'sem resposta') + ').'), false);
  }

  _startMonitor(gen, url) {
    clearInterval(this.monitor);
    let fails = 0;
    this.monitor = setInterval(async () => {
      if (gen !== this.gen) return clearInterval(this.monitor);
      try { await checkHealth(url, 10000); fails = 0; } catch {
        if (++fails >= 3 && gen === this.gen) { clearInterval(this.monitor); this._fail(gen, new Error('O link parou de responder.'), false); }
      }
    }, 30000);
  }

  // Erro: tenta de novo sozinho (com espera crescente); só desiste depois de várias tentativas seguidas.
  _fail(gen, err, fatal) {
    if (gen !== this.gen) return;
    clearInterval(this.monitor);
    this._kill();
    this.gen++;
    this.retries++;
    if (fatal || this.retries > 6) {
      this.wanted = false;
      this._set('error', err.message, null);
      this._settle(err);
      return;
    }
    const wait = [2, 5, 10, 20, 30, 60][Math.min(this.retries - 1, 5)];
    this._set('reconnecting', `${err.message.split('\n')[0]} Tentando de novo em ${wait}s… (o link vai mudar)`, null);
    const g = this.gen;
    setTimeout(() => { if (g === this.gen && this.wanted) this._run(); }, wait * 1000);
  }

  _kill() { if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; } }

  stop() {
    this.wanted = false; this.gen++;
    clearInterval(this.monitor);
    this._kill();
    this._set('off', '', null);
    this._settle(new Error('Link desligado.'));
  }
}

module.exports = Tunnel;
