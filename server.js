// Ressoa: servidor de chat (canais e DMs), contas e perfis (foto/GIF, bio) e sinalização WebRTC (voz e tela).
// Tudo fica salvo em DATA_DIR: ressoa.db (contas, perfis, configurações, mensagens), avatars/ e backups/.
// Uso: node server.js
// Variáveis de ambiente (todas opcionais):
//   PORT=3000                porta
//   DATA_DIR=./data          onde salvar os dados
//   SERVER_PASSWORD=...      exige senha do servidor para criar conta / entrar
//   TURN_URL / TURN_USER / TURN_PASS   servidor TURN para redes restritivas
//   SSL_CERT / SSL_KEY       HTTPS direto (opcional; atrás de proxy não precisa)
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Store, checkPassword } = require('./store');

const PORT = Number(process.env.PORT) || 3000;

// Quando roda como executável (.exe), os arquivos vêm embutidos e são extraídos
// para a pasta "ressoa-dados" ao lado do executável (temas e mods ficam editáveis lá).
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }
const ROOT = sea ? path.join(path.dirname(process.execPath), 'ressoa-dados') : (process.env.RESSOA_ROOT || __dirname);
if (sea) {
  const manifest = JSON.parse(sea.getAsset('manifest.json', 'utf8'));
  for (const rel of manifest) {
    const dest = path.join(ROOT, rel);
    if (!rel.startsWith('public/') && fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(sea.getAsset(rel)));
  }
}
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
fs.mkdirSync(AVATAR_DIR, { recursive: true });
const MAX_AVATAR = 4 * 1024 * 1024; // 4 MB (GIFs animados)
const PASSWORD = process.env.SERVER_PASSWORD || '';
const HISTORY_PAGE = 80;

const store = new Store(DATA_DIR);
store.backup();
setInterval(() => store.backup(), 6 * 3600e3);

// ---------- Servidores e canais (ficam no banco; o servidor "Ressoa" principal é criado sozinho) ----------
function serverPayload(sv) {
  return {
    id: sv.id, name: sv.name, icon: sv.icon || null, color: sv.color, ownerUid: sv.owner_uid, isDefault: !!sv.is_default,
    inviteCode: sv.invite_code,
    channels: store.channelsOf(sv.id).map(c => ({ id: c.id, name: c.name, type: c.type })),
    members: store.membersOf(sv.id),
  };
}
const textChannelsOf = uid => store.serversOf(uid).flatMap(sv => store.channelsOf(sv.id).filter(c => c.type === 'text').map(c => c.id));

const dmKey = (a, b) => 'dm:' + [a, b].sort().join(':');
const dmParticipants = key => key.startsWith('dm:') ? key.slice(3).split(':') : null;
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, max);
const cleanLine = (s, max) => clean(s, max).replace(/\n/g, ' ');
const validColor = c => /^#[0-9a-f]{6}$/i.test(c);
const validUsername = u => /^[a-z0-9_.]{3,24}$/i.test(u);

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const loadJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

function listThemes() {
  const dir = path.join(ROOT, 'themes');
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => loadJson(path.join(dir, f), null)).filter(Boolean);
}
function listMods() {
  const dir = path.join(ROOT, 'mods');
  return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => {
    const m = loadJson(path.join(dir, d.name, 'mod.json'), null);
    return m && { ...m, url: `/mods/${d.name}/${m.main || 'index.js'}` };
  }).filter(Boolean);
}
function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) list.push({ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  return list;
}

function serveFile(res, base, rel, cache = 'no-cache') {
  const file = path.normalize(path.join(base, rel));
  if (!file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Não encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': cache });
    res.end(buf);
  });
}
const json = (res, code, data, extra = {}) => { res.writeHead(code, { 'Content-Type': MIME['.json'], ...extra }); res.end(JSON.stringify(data)); };

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > max) { reject(Object.assign(new Error('Muito grande'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) { try { return JSON.parse((await readBody(req, 16 * 1024)).toString('utf8')); } catch { return {}; } }

function imageType(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}
const tokenOf = req => req.headers['x-ressoa-token'] || '';
const authUid = req => store.uidForToken(tokenOf(req));

// limite simples contra tentativa de adivinhar senha
const attempts = new Map();
function tooManyAttempts(req) {
  const ip = req.socket.remoteAddress;
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter(t => now - t < 10 * 60e3);
  attempts.set(ip, list);
  return list.length >= 10;
}
const recordFail = req => attempts.get(req.socket.remoteAddress)?.push(Date.now());

async function apiRegister(req, res) {
  if (tooManyAttempts(req)) return json(res, 429, { error: 'Muitas tentativas. Espere alguns minutos.' });
  const b = await readJson(req);
  if (PASSWORD && b.serverPassword !== PASSWORD) { recordFail(req); return json(res, 403, { error: 'Senha do servidor incorreta.' }); }
  const username = String(b.username || '').trim();
  if (!validUsername(username)) return json(res, 400, { error: 'Usuário deve ter de 3 a 24 caracteres: letras, números, _ ou .' });
  if (String(b.password || '').length < 6) return json(res, 400, { error: 'A senha precisa ter pelo menos 6 caracteres.' });
  if (store.getByUsername(username)) return json(res, 409, { error: 'Esse usuário já existe.' });
  // conta antiga (só do aparelho) ganhando usuário e senha: mantém tudo
  const legacyUid = authUid(req);
  const legacy = legacyUid && store.getUser(legacyUid);
  let user;
  if (legacy && !legacy.username) {
    user = store.updateUser(legacyUid, { username, password: b.password });
    store.joinDefault(legacyUid);
  } else {
    user = store.createUser({
      username, password: b.password,
      name: cleanLine(b.name, 32) || username,
      color: validColor(b.color) ? b.color : '#7c5cff',
    });
  }
  const token = legacy && !legacy.username ? tokenOf(req) : store.createSession(user.uid);
  broadcastAll({ type: 'user', user: store.publicProfile(user) });
  const def = store.defaultServer();
  if (def) broadcastServer(def); // os outros já veem a pessoa nova na lista de membros
  json(res, 200, { uid: user.uid, token });
}

async function apiLogin(req, res) {
  if (tooManyAttempts(req)) return json(res, 429, { error: 'Muitas tentativas. Espere alguns minutos.' });
  const b = await readJson(req);
  if (PASSWORD && b.serverPassword !== PASSWORD) { recordFail(req); return json(res, 403, { error: 'Senha do servidor incorreta.' }); }
  const user = store.verifyLogin(String(b.username || '').trim(), String(b.password || ''));
  if (!user) { recordFail(req); return json(res, 401, { error: 'Usuário ou senha incorretos.' }); }
  json(res, 200, { uid: user.uid, token: store.createSession(user.uid) });
}

async function apiAccount(req, res) {
  const uid = authUid(req);
  if (!uid) return json(res, 401, { error: 'Não autorizado' });
  const b = await readJson(req);
  const user = store.getUser(uid);
  if (user.hasPassword && !checkPassword(String(b.currentPassword || ''), user.passHash)) return json(res, 403, { error: 'Senha atual incorreta.' });
  if (String(b.newPassword || '').length < 6) return json(res, 400, { error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  store.updateUser(uid, { password: b.newPassword });
  store.deleteOtherSessions(uid, tokenOf(req)); // desconecta os outros aparelhos
  json(res, 200, { ok: true });
}

async function apiAvatar(req, res) {
  const uid = authUid(req);
  if (!uid) return json(res, 401, { error: 'Não autorizado' });
  let buf;
  try { buf = await readBody(req, MAX_AVATAR); } catch (e) { return json(res, e.code === 413 ? 413 : 400, { error: 'Imagem muito grande (máx. 4 MB)' }); }
  const ext = imageType(buf);
  if (!ext) return json(res, 415, { error: 'Formato não suportado. Use PNG, JPG, GIF ou WEBP.' });
  const name = `${uid}-${Date.now().toString(36)}.${ext}`;
  fs.writeFileSync(path.join(AVATAR_DIR, name), buf);
  removeAvatarFile(store.getUser(uid).avatar);
  const user = store.updateUser(uid, { avatar: `/avatars/${name}` });
  broadcastAll({ type: 'user', user: store.publicProfile(user) });
  json(res, 200, { avatar: user.avatar });
}
async function apiServerIcon(req, res) {
  const uid = authUid(req);
  const sv = store.getServer(String(req.headers['x-ressoa-server'] || ''));
  if (!uid || !sv || sv.owner_uid !== uid) return json(res, 403, { error: 'Só o dono do servidor pode trocar o ícone.' });
  let buf;
  try { buf = await readBody(req, MAX_AVATAR); } catch { return json(res, 413, { error: 'Imagem muito grande (máx. 4 MB)' }); }
  const ext = imageType(buf);
  if (!ext) return json(res, 415, { error: 'Formato não suportado. Use PNG, JPG, GIF ou WEBP.' });
  const name = `srv-${sv.id}-${Date.now().toString(36)}.${ext}`;
  fs.writeFileSync(path.join(AVATAR_DIR, name), buf);
  removeAvatarFile(sv.icon);
  const updated = store.updateServer(sv.id, { icon: `/avatars/${name}` });
  broadcastServer(updated);
  json(res, 200, { icon: updated.icon });
}
function removeAvatarFile(url) {
  if (url && url.startsWith('/avatars/')) fs.unlink(path.join(AVATAR_DIR, path.basename(url)), () => {});
}

function apiExport(req, res) {
  const uid = authUid(req);
  if (!uid) return json(res, 401, { error: 'Não autorizado' });
  json(res, 200, store.exportFor(uid), { 'Content-Disposition': 'attachment; filename="meus-dados-ressoa.json"' });
}

async function handler(req, res) {
  const url = decodeURIComponent(req.url.split('?')[0]);
  try {
    if (req.method === 'POST') {
      if (url === '/api/register') return await apiRegister(req, res);
      if (url === '/api/login') return await apiLogin(req, res);
      if (url === '/api/account/password') return await apiAccount(req, res);
      if (url === '/api/avatar') return await apiAvatar(req, res);
      if (url === '/api/server-icon') return await apiServerIcon(req, res);
      if (url === '/api/logout') { store.deleteSession(tokenOf(req)); return json(res, 200, { ok: true }); }
    }
    if (url === '/api/me/export') return apiExport(req, res);
    if (url === '/api/config') return json(res, 200, { passwordRequired: !!PASSWORD, iceServers: iceServers() });
    if (url === '/api/themes') return json(res, 200, listThemes());
    if (url === '/api/mods') return json(res, 200, listMods());
    if (url === '/healthz') return json(res, 200, { ok: true });
    if (url.startsWith('/avatars/')) return serveFile(res, AVATAR_DIR, url.slice(9), 'public, max-age=31536000, immutable');
    if (url.startsWith('/themes/')) return serveFile(res, path.join(ROOT, 'themes'), url.slice(8));
    if (url.startsWith('/mods/')) return serveFile(res, path.join(ROOT, 'mods'), url.slice(6));
    return serveFile(res, path.join(ROOT, 'public'), url === '/' ? 'index.html' : url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Erro interno' });
  }
}

const server = process.env.SSL_CERT && process.env.SSL_KEY
  ? https.createServer({ cert: fs.readFileSync(process.env.SSL_CERT), key: fs.readFileSync(process.env.SSL_KEY) }, handler)
  : http.createServer(handler);

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 1 << 20 });
const clients = new Map(); // connId -> { ws, uid, voice, state }

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcastAll = msg => { for (const c of clients.values()) if (c.uid) send(c.ws, msg); };
const sendToUid = (uid, msg) => { for (const c of clients.values()) if (c.uid === uid) send(c.ws, msg); };
function canSeeRoom(room, uid) {
  const p = dmParticipants(room || '');
  if (p) return p.includes(uid);
  const ch = store.getChannel(room);
  return !!ch && store.isMember(ch.server_id, uid);
}
// manda para todos os membros online de um servidor
function sendToServer(serverId, msg) {
  const members = new Set(store.membersOf(serverId));
  for (const c of clients.values()) if (c.uid && members.has(c.uid)) send(c.ws, msg);
}
function broadcastServer(sv) { sendToServer(sv.id, { type: 'server', server: serverPayload(sv) }); }
// tira da chamada quem não pode mais estar nela (saiu do servidor, canal apagado…)
function kickFromRooms(pred) {
  let changed = false;
  for (const [id, c] of clients) if (c.voice && pred(c)) { send(c.ws, { type: 'voice-kicked' }); leaveVoice(id); changed = true; }
  if (changed) broadcastPresence();
}

function broadcastPresence() {
  const online = [...clients].filter(([, c]) => c.uid);
  for (const [, viewer] of online) {
    send(viewer.ws, {
      type: 'presence',
      users: online.map(([id, c]) => ({
        id, uid: c.uid, ...c.state,
        voice: c.voice && canSeeRoom(c.voice, viewer.uid) ? c.voice : null,
      })),
    });
  }
}

const roomMembers = (room, exceptId) => [...clients].filter(([id, c]) => id !== exceptId && c.voice === room);

function leaveVoice(id) {
  const c = clients.get(id);
  if (!c || !c.voice) return;
  const old = c.voice;
  c.voice = null;
  c.state.sharing = false;
  for (const [, o] of roomMembers(old)) send(o.ws, { type: 'peer-left', id });
  const p = dmParticipants(old);
  if (p && !roomMembers(old).length) for (const other of p) if (other !== c.uid) sendToUid(other, { type: 'ring-cancel', channel: old });
}

function validDM(key, uid) {
  const p = dmParticipants(key);
  return p && p.length === 2 && p.includes(uid) && key === dmKey(p[0], p[1]) && store.getUser(p[0]) && store.getUser(p[1]);
}
function canRead(key, uid) {
  if (key.startsWith('dm:')) return !!validDM(key, uid);
  const ch = store.getChannel(key);
  return !!ch && ch.type === 'text' && store.isMember(ch.server_id, uid);
}
const isOwner = (sv, uid) => sv && sv.owner_uid === uid;

wss.on('connection', ws => {
  const id = crypto.randomUUID();
  clients.set(id, { ws, uid: null, voice: null, state: { muted: false, deafened: false, sharing: false } });

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const c = clients.get(id);
    if (!c) return;

    if (m.type === 'hello') {
      const uid = store.uidForToken(m.token);
      if (!uid) return send(ws, { type: 'auth-error', reason: 'session', error: 'Sua sessão expirou. Entre de novo.' });
      c.uid = uid;
      const me = store.getUser(uid);
      if (!store.serversOf(uid).length) store.joinDefault(uid);
      const dms = store.dmChannelsOf(uid);
      const texts = textChannelsOf(uid);
      const history = {};
      for (const ch of [...texts, ...dms]) history[ch] = store.recent(ch, HISTORY_PAGE);
      send(ws, {
        type: 'welcome', id, uid, history,
        servers: store.serversOf(uid).map(serverPayload),
        me: { ...store.publicProfile(me), hasPassword: me.hasPassword, settings: me.settings },
        users: store.allPublic(),
        unread: store.unreadCounts(uid, [...texts, ...dms]),
      });
      broadcastPresence();
      return;
    }
    if (!c.uid) return;
    const me = store.getUser(c.uid);
    if (!me) return ws.close();

    switch (m.type) {
      case 'chat': {
        const key = String(m.channel || '');
        const text = clean(m.text, 2000);
        if (!text || !canRead(key, c.uid)) return;
        const msg = { id: crypto.randomUUID(), channel: key, authorUid: c.uid, text, ts: Date.now() };
        store.addMessage(msg);
        store.markRead(c.uid, key, msg.ts);
        const p = dmParticipants(key);
        if (p) new Set(p).forEach(uid => sendToUid(uid, { type: 'chat', msg }));
        else sendToServer(store.getChannel(key).server_id, { type: 'chat', msg });
        break;
      }
      case 'history': { // carregar mensagens mais antigas
        const key = String(m.channel || '');
        if (!canRead(key, c.uid)) return;
        send(ws, { type: 'history', channel: key, messages: store.recent(key, HISTORY_PAGE, Number(m.before) || Date.now()) });
        break;
      }
      case 'read': {
        const key = String(m.channel || '');
        if (canRead(key, c.uid)) {
          store.markRead(c.uid, key, Number(m.ts) || Date.now());
          sendToUid(c.uid, { type: 'read', channel: key }); // limpa o contador nos outros aparelhos
        }
        break;
      }
      case 'typing': {
        const p = dmParticipants(String(m.channel || ''));
        const evt = { type: 'typing', channel: m.channel, id, uid: c.uid };
        if (p) { if (p.includes(c.uid)) p.filter(u => u !== c.uid).forEach(u => sendToUid(u, evt)); }
        else if (canRead(String(m.channel || ''), c.uid)) {
          const members = new Set(store.membersOf(store.getChannel(m.channel).server_id));
          for (const [oid, o] of clients) if (oid !== id && o.uid && members.has(o.uid)) send(o.ws, evt);
        }
        break;
      }
      case 'profile': {
        const patch = {};
        if (typeof m.name === 'string' && cleanLine(m.name, 32)) patch.name = cleanLine(m.name, 32);
        if (validColor(m.color)) patch.color = m.color;
        if (typeof m.bio === 'string') patch.bio = clean(m.bio, 190);
        if (m.avatar === null) { removeAvatarFile(me.avatar); patch.avatar = null; }
        const user = store.updateUser(c.uid, patch);
        broadcastAll({ type: 'user', user: store.publicProfile(user) });
        break;
      }
      case 'settings': { // preferências sincronizadas entre aparelhos (tema, mods, áudio)
        if (m.settings && typeof m.settings === 'object' && JSON.stringify(m.settings).length < 64 * 1024) {
          store.updateUser(c.uid, { settings: m.settings });
          for (const [oid, o] of clients) if (oid !== id && o.uid === c.uid) send(o.ws, { type: 'settings', settings: m.settings });
        }
        break;
      }
      case 'voice-join': {
        const room = String(m.channel || '');
        const p = dmParticipants(room);
        if (p) { if (!validDM(room, c.uid)) return; }
        else { const ch = store.getChannel(room); if (!ch || ch.type !== 'voice' || !store.isMember(ch.server_id, c.uid)) return; }
        leaveVoice(id);
        const peers = roomMembers(room, id).map(([oid]) => oid);
        c.voice = room;
        send(ws, { type: 'voice-peers', channel: room, peers });
        for (const pid of peers) send(clients.get(pid).ws, { type: 'peer-joined', id });
        if (p) {
          const other = p.find(u => u !== c.uid);
          if (!roomMembers(room, id).some(([, o]) => o.uid === other)) sendToUid(other, { type: 'ring', channel: room, from: c.uid });
        }
        broadcastPresence();
        break;
      }
      case 'call-decline': {
        const p = dmParticipants(String(m.channel || ''));
        if (p && p.includes(c.uid)) p.filter(u => u !== c.uid).forEach(u => sendToUid(u, { type: 'call-declined', channel: m.channel, by: c.uid }));
        break;
      }
      // ----- servidores -----
      case 'server-create': {
        const name = cleanLine(m.name, 40);
        if (!name) return;
        if (store.serversOf(c.uid).length >= 100) return;
        const sv = store.createServer(c.uid, name, validColor(m.color) ? m.color : me.color);
        sendServerTo(c.uid, sv, true);
        break;
      }
      case 'server-join': {
        const sv = store.serverByInvite(String(m.code || '').replace(/^.*\//, ''));
        if (!sv) return send(ws, { type: 'error', error: 'Convite inválido ou expirado.' });
        const already = store.isMember(sv.id, c.uid);
        store.joinServer(sv.id, c.uid);
        sendServerTo(c.uid, sv, true);
        if (!already) broadcastServer(sv);
        break;
      }
      case 'server-leave': {
        const sv = store.getServer(String(m.serverId || ''));
        if (!sv || !store.isMember(sv.id, c.uid)) return;
        if (sv.is_default) return send(ws, { type: 'error', error: 'Não dá para sair do servidor principal.' });
        if (isOwner(sv, c.uid)) return send(ws, { type: 'error', error: 'Você é o dono. Apague o servidor ou passe a posse antes de sair.' });
        store.removeMember(sv.id, c.uid);
        kickFromRooms(o => o.uid === c.uid && store.getChannel(o.voice)?.server_id === sv.id);
        sendToUid(c.uid, { type: 'server-removed', id: sv.id });
        broadcastServer(sv);
        break;
      }
      case 'server-delete': {
        const sv = store.getServer(String(m.serverId || ''));
        if (!isOwner(sv, c.uid) || sv.is_default) return;
        const members = store.membersOf(sv.id);
        const rooms = new Set(store.channelsOf(sv.id).map(ch => ch.id));
        kickFromRooms(o => rooms.has(o.voice));
        removeAvatarFile(sv.icon);
        store.deleteServer(sv.id);
        members.forEach(uid => sendToUid(uid, { type: 'server-removed', id: sv.id }));
        break;
      }
      case 'server-update': {
        const sv = store.getServer(String(m.serverId || ''));
        if (!isOwner(sv, c.uid)) return;
        const patch = {};
        if (cleanLine(m.name, 40)) patch.name = cleanLine(m.name, 40);
        if (validColor(m.color)) patch.color = m.color;
        if (m.icon === null) { removeAvatarFile(sv.icon); patch.icon = null; }
        if (m.regenerateInvite) patch.regenerateInvite = true;
        if (typeof m.newOwner === 'string' && store.isMember(sv.id, m.newOwner)) patch.owner_uid = m.newOwner;
        broadcastServer(store.updateServer(sv.id, patch));
        break;
      }
      case 'channel-create': {
        const sv = store.getServer(String(m.serverId || ''));
        if (!isOwner(sv, c.uid)) return;
        const type = m.channelType === 'voice' ? 'voice' : 'text';
        let name = cleanLine(m.name, 32);
        if (type === 'text') name = name.toLowerCase().replace(/\s+/g, '-');
        if (!name || store.channelsOf(sv.id).length >= 50) return;
        const ch = store.createChannel(sv.id, name, type);
        broadcastServer(sv);
        send(ws, { type: 'channel-created', channel: { id: ch.id, name: ch.name, type: ch.type, serverId: sv.id } });
        break;
      }
      case 'channel-rename': {
        const ch = store.getChannel(String(m.channelId || ''));
        const sv = ch && store.getServer(ch.server_id);
        if (!isOwner(sv, c.uid)) return;
        let name = cleanLine(m.name, 32);
        if (ch.type === 'text') name = name.toLowerCase().replace(/\s+/g, '-');
        if (!name) return;
        store.renameChannel(ch.id, name);
        broadcastServer(sv);
        break;
      }
      case 'channel-delete': {
        const ch = store.getChannel(String(m.channelId || ''));
        const sv = ch && store.getServer(ch.server_id);
        if (!isOwner(sv, c.uid)) return;
        if (store.channelsOf(sv.id).filter(x => x.type === 'text').length <= 1 && ch.type === 'text') return send(ws, { type: 'error', error: 'O servidor precisa de pelo menos um canal de texto.' });
        kickFromRooms(o => o.voice === ch.id);
        store.deleteChannel(ch.id);
        broadcastServer(sv);
        break;
      }
      case 'voice-leave':
        leaveVoice(id); broadcastPresence();
        break;
      case 'voice-state':
        for (const k of ['muted', 'deafened', 'sharing']) if (typeof m[k] === 'boolean') c.state[k] = m[k];
        broadcastPresence();
        break;
      case 'signal': {
        const target = clients.get(m.to);
        if (target && c.voice && target.voice === c.voice) send(target.ws, { type: 'signal', from: id, data: m.data });
        break;
      }
    }
  });

  ws.on('close', () => {
    leaveVoice(id);
    clients.delete(id);
    broadcastPresence();
  });
});

// envia o servidor (e o histórico dos canais, se pedido) para um usuário
function sendServerTo(uid, sv, withHistory) {
  const history = {};
  if (withHistory) for (const ch of store.channelsOf(sv.id)) if (ch.type === 'text') history[ch.id] = store.recent(ch.id, HISTORY_PAGE);
  sendToUid(uid, { type: 'server', server: serverPayload(store.getServer(sv.id)), history, joined: withHistory });
}

setInterval(() => { for (const c of clients.values()) if (c.ws.readyState === 1) c.ws.ping(); }, 30000);

module.exports = server;
server.listen(PORT, () => {
  const proto = process.env.SSL_CERT ? 'https' : 'http';
  const url = `${proto}://localhost:${PORT}`;
  console.log(`Ressoa rodando em ${url}`);
  console.log(`Dados salvos em: ${DATA_DIR}`);
  if (PASSWORD) console.log('Servidor protegido por senha.');
  if (sea) {
    console.log('Deixe esta janela aberta enquanto usa o app. Feche-a para desligar o servidor.');
    if (!process.env.NO_BROWSER) openBrowser(url);
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log(`A porta ${PORT} já está em uso (o Ressoa talvez já esteja aberto).`);
    if (sea) { openBrowser(`http://localhost:${PORT}`); setTimeout(() => process.exit(0), 3000); }
    else if (process.env.RESSOA_EMBEDDED) server.listen(0); // app de desktop: usa outra porta livre
  } else throw e;
});

function openBrowser(url) {
  const { exec } = require('child_process');
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}
