// Ressoa: banco de dados (SQLite embutido no Node, arquivo único ressoa.db).
// Guarda contas, sessões, perfis (foto, bio, cor), configurações, mensagens, DMs e o que cada um já leu.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// esconde o aviso "SQLite is experimental" do Node
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...rest) { if (String(w?.message || w).includes('SQLite')) return; return origEmit.call(process, w, ...rest); };
const { DatabaseSync } = require('node:sqlite');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  const [, saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'ressoa.db');
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY,
        username TEXT UNIQUE COLLATE NOCASE,
        pass_hash TEXT,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#7c5cff',
        avatar TEXT,
        bio TEXT NOT NULL DEFAULT '',
        settings TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        author_uid TEXT NOT NULL,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_channel_ts ON messages(channel, ts);
      CREATE TABLE IF NOT EXISTS reads (
        uid TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts INTEGER NOT NULL,
        PRIMARY KEY (uid, channel)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT,
        color TEXT NOT NULL DEFAULT '#7c5cff',
        owner_uid TEXT,
        invite_code TEXT UNIQUE,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, uid)
      );
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'voice')),
        position INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.migrateJson();
    this.ensureDefaultServer();
  }

  // Servidor principal (criado na primeira vez, com os canais da versão anterior)
  ensureDefaultServer() {
    if (this.db.prepare('SELECT 1 FROM servers WHERE is_default = 1').get()) return;
    const now = Date.now();
    const id = 'principal';
    const firstUser = this.db.prepare('SELECT uid FROM users WHERE username IS NOT NULL ORDER BY created_at LIMIT 1').get();
    this.db.prepare('INSERT INTO servers (id, name, color, owner_uid, invite_code, is_default, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(id, 'Ressoa', '#7c5cff', firstUser?.uid || null, this.newInviteCode(), now);
    const ins = this.db.prepare('INSERT OR IGNORE INTO channels (id, server_id, name, type, position) VALUES (?, ?, ?, ?, ?)');
    [['geral', 'geral', 'text'], ['jogos', 'jogos', 'text'], ['off-topic', 'off-topic', 'text'], ['voz-lobby', 'Lobby', 'voice'], ['voz-jogatina', 'Jogatina', 'voice']]
      .forEach(([cid, name, type], i) => ins.run(cid, id, name, type, i));
    const mem = this.db.prepare('INSERT OR IGNORE INTO members (server_id, uid, joined_at) VALUES (?, ?, ?)');
    for (const u of this.db.prepare('SELECT uid FROM users').all()) mem.run(id, u.uid, now);
  }

  newInviteCode() { return crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, 'x'); }

  // ---------- servidores ----------
  defaultServer() { return this.db.prepare('SELECT * FROM servers WHERE is_default = 1').get(); }
  getServer(id) { return this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id); }
  serverByInvite(code) { return this.db.prepare('SELECT * FROM servers WHERE invite_code = ?').get(String(code || '').trim()); }
  serversOf(uid) {
    return this.db.prepare('SELECT s.* FROM servers s JOIN members m ON m.server_id = s.id WHERE m.uid = ? ORDER BY s.is_default DESC, m.joined_at').all(uid);
  }
  isMember(serverId, uid) { return !!this.db.prepare('SELECT 1 FROM members WHERE server_id = ? AND uid = ?').get(serverId, uid); }
  membersOf(serverId) { return this.db.prepare('SELECT uid FROM members WHERE server_id = ? ORDER BY joined_at').all(serverId).map(r => r.uid); }
  channelsOf(serverId) { return this.db.prepare('SELECT * FROM channels WHERE server_id = ? ORDER BY type DESC, position, rowid').all(serverId); }
  getChannel(id) { return this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id); }
  addMember(serverId, uid) { this.db.prepare('INSERT OR IGNORE INTO members (server_id, uid, joined_at) VALUES (?, ?, ?)').run(serverId, uid, Date.now()); }
  removeMember(serverId, uid) { this.db.prepare('DELETE FROM members WHERE server_id = ? AND uid = ?').run(serverId, uid); }
  createServer(ownerUid, name, color) {
    const id = 's_' + crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    this.db.prepare('INSERT INTO servers (id, name, color, owner_uid, invite_code, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, color, ownerUid, this.newInviteCode(), now);
    this.createChannel(id, 'geral', 'text');
    this.createChannel(id, 'Conversa', 'voice');
    this.addMember(id, ownerUid);
    return this.getServer(id);
  }
  updateServer(id, fields) {
    for (const k of ['name', 'icon', 'color', 'owner_uid']) if (k in fields) this.db.prepare(`UPDATE servers SET ${k} = ? WHERE id = ?`).run(fields[k], id);
    if (fields.regenerateInvite) this.db.prepare('UPDATE servers SET invite_code = ? WHERE id = ?').run(this.newInviteCode(), id);
    return this.getServer(id);
  }
  deleteServer(id) {
    const chans = this.channelsOf(id).map(c => c.id);
    for (const c of chans) { this.db.prepare('DELETE FROM messages WHERE channel = ?').run(c); this.db.prepare('DELETE FROM reads WHERE channel = ?').run(c); }
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  }
  createChannel(serverId, name, type) {
    const id = 'c_' + crypto.randomBytes(6).toString('hex');
    const pos = (this.db.prepare('SELECT MAX(position) AS p FROM channels WHERE server_id = ?').get(serverId).p ?? -1) + 1;
    this.db.prepare('INSERT INTO channels (id, server_id, name, type, position) VALUES (?, ?, ?, ?, ?)').run(id, serverId, name, type, pos);
    return this.getChannel(id);
  }
  renameChannel(id, name) { this.db.prepare('UPDATE channels SET name = ? WHERE id = ?').run(name, id); }
  deleteChannel(id) {
    this.db.prepare('DELETE FROM messages WHERE channel = ?').run(id);
    this.db.prepare('DELETE FROM reads WHERE channel = ?').run(id);
    this.db.prepare('DELETE FROM channels WHERE id = ?').run(id);
  }

  // Importa os arquivos da versão anterior (users.json / messages.json) uma única vez.
  migrateJson() {
    const usersFile = path.join(this.dir, 'users.json');
    const msgFile = path.join(this.dir, 'messages.json');
    const now = Date.now();
    if (fs.existsSync(usersFile)) {
      try {
        const old = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
        const insU = this.db.prepare('INSERT OR IGNORE INTO users (uid, name, color, avatar, created_at) VALUES (?, ?, ?, ?, ?)');
        const insS = this.db.prepare('INSERT OR IGNORE INTO sessions (token_hash, uid, created_at, last_seen) VALUES (?, ?, ?, ?)');
        for (const [uid, u] of Object.entries(old)) {
          insU.run(uid, u.name || 'Anônimo', u.color || '#7c5cff', u.avatar || null, now);
          if (u.tokenHash) insS.run(u.tokenHash, uid, now, now); // a sessão antiga continua valendo
        }
        fs.renameSync(usersFile, usersFile + '.migrado');
      } catch (e) { console.error('Falha ao migrar users.json', e); }
    }
    if (fs.existsSync(msgFile)) {
      try {
        const old = JSON.parse(fs.readFileSync(msgFile, 'utf8'));
        const ins = this.db.prepare('INSERT OR IGNORE INTO messages (id, channel, author_uid, text, ts) VALUES (?, ?, ?, ?, ?)');
        for (const list of Object.values(old)) for (const m of list) if (m.authorUid) ins.run(m.id, m.channel, m.authorUid, m.text, m.ts);
        fs.renameSync(msgFile, msgFile + '.migrado');
      } catch (e) { console.error('Falha ao migrar messages.json', e); }
    }
  }

  // ---------- usuários ----------
  rowToUser(r) {
    if (!r) return null;
    let settings = {};
    try { settings = JSON.parse(r.settings); } catch {}
    return { uid: r.uid, username: r.username, name: r.name, color: r.color, avatar: r.avatar, bio: r.bio, settings, hasPassword: !!r.pass_hash, createdAt: r.created_at, passHash: r.pass_hash };
  }
  getUser(uid) { return this.rowToUser(this.db.prepare('SELECT * FROM users WHERE uid = ?').get(uid)); }
  getByUsername(username) { return this.rowToUser(this.db.prepare('SELECT * FROM users WHERE username = ?').get(username)); }
  publicProfile(u) { return u && { uid: u.uid, username: u.username || null, name: u.name, color: u.color, avatar: u.avatar || null, bio: u.bio || '', createdAt: u.createdAt }; }
  allPublic() { return this.db.prepare('SELECT * FROM users').all().map(r => this.publicProfile(this.rowToUser(r))); }

  createUser({ username, password, name, color }) {
    const uid = crypto.randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO users (uid, username, pass_hash, name, color, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uid, username, hashPassword(password), name, color, now);
    this.joinDefault(uid);
    return this.getUser(uid);
  }

  // entra no servidor principal; a primeira conta com senha vira dona dele
  joinDefault(uid) {
    const def = this.defaultServer();
    if (!def) return;
    this.joinServer(def.id, uid);
    if (!def.owner_uid) this.db.prepare('UPDATE servers SET owner_uid = ? WHERE id = ?').run(uid, def.id);
  }
  // ao entrar num servidor, as mensagens antigas já contam como lidas
  joinServer(serverId, uid) {
    this.addMember(serverId, uid);
    const now = Date.now();
    const ins = this.db.prepare('INSERT OR REPLACE INTO reads (uid, channel, ts) VALUES (?, ?, ?)');
    for (const c of this.channelsOf(serverId)) if (c.type === 'text') ins.run(uid, c.id, now);
  }

  updateUser(uid, fields) {
    const allowed = { name: 'name', color: 'color', avatar: 'avatar', bio: 'bio', username: 'username' };
    for (const [k, col] of Object.entries(allowed)) if (k in fields) this.db.prepare(`UPDATE users SET ${col} = ? WHERE uid = ?`).run(fields[k], uid);
    if ('password' in fields) this.db.prepare('UPDATE users SET pass_hash = ? WHERE uid = ?').run(hashPassword(fields.password), uid);
    if ('settings' in fields) this.db.prepare('UPDATE users SET settings = ? WHERE uid = ?').run(JSON.stringify(fields.settings), uid);
    return this.getUser(uid);
  }

  verifyLogin(username, password) {
    const u = this.getByUsername(username);
    return u && checkPassword(password, u.passHash) ? u : null;
  }

  // ---------- sessões (um token por aparelho) ----------
  createSession(uid) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    this.db.prepare('INSERT INTO sessions (token_hash, uid, created_at, last_seen) VALUES (?, ?, ?, ?)').run(sha(token), uid, now, now);
    return token;
  }
  uidForToken(token) {
    if (!token) return null;
    const r = this.db.prepare('SELECT uid FROM sessions WHERE token_hash = ?').get(sha(token));
    if (r) this.db.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').run(Date.now(), sha(token));
    return r ? r.uid : null;
  }
  deleteSession(token) { this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token)); }
  deleteOtherSessions(uid, keepToken) { this.db.prepare('DELETE FROM sessions WHERE uid = ? AND token_hash != ?').run(uid, sha(keepToken)); }

  // ---------- mensagens ----------
  addMessage(m) {
    this.db.prepare('INSERT INTO messages (id, channel, author_uid, text, ts) VALUES (?, ?, ?, ?, ?)').run(m.id, m.channel, m.authorUid, m.text, m.ts);
  }
  recent(channel, limit = 100, before = null) {
    const rows = before
      ? this.db.prepare('SELECT * FROM messages WHERE channel = ? AND ts < ? ORDER BY ts DESC LIMIT ?').all(channel, before, limit)
      : this.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY ts DESC LIMIT ?').all(channel, limit);
    return rows.reverse().map(r => ({ id: r.id, channel: r.channel, authorUid: r.author_uid, text: r.text, ts: r.ts }));
  }
  dmChannelsOf(uid) {
    return this.db.prepare("SELECT DISTINCT channel FROM messages WHERE channel LIKE ? OR channel LIKE ?")
      .all(`dm:${uid}:%`, `dm:%:${uid}`).map(r => r.channel);
  }
  markRead(uid, channel, ts) {
    this.db.prepare('INSERT INTO reads (uid, channel, ts) VALUES (?, ?, ?) ON CONFLICT(uid, channel) DO UPDATE SET ts = MAX(ts, excluded.ts)').run(uid, channel, ts);
  }
  unreadCounts(uid, channels) {
    const out = {};
    const q = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel = ? AND author_uid != ? AND ts > COALESCE((SELECT ts FROM reads WHERE uid = ? AND channel = ?), 0)');
    for (const ch of channels) { const n = q.get(ch, uid, uid, ch).n; if (n) out[ch] = n; }
    return out;
  }

  // ---------- exportar dados de um usuário ----------
  exportFor(uid) {
    const u = this.getUser(uid);
    const dms = this.dmChannelsOf(uid);
    const messages = this.db.prepare('SELECT * FROM messages WHERE author_uid = ? ORDER BY ts').all(uid)
      .map(r => ({ channel: r.channel, text: r.text, data: new Date(r.ts).toISOString() }));
    const conversas = {};
    for (const ch of dms) conversas[ch] = this.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY ts').all(ch)
      .map(r => ({ de: this.getUser(r.author_uid)?.name || r.author_uid, text: r.text, data: new Date(r.ts).toISOString() }));
    return {
      exportadoEm: new Date().toISOString(),
      perfil: { usuario: u.username, nome: u.name, cor: u.color, foto: u.avatar, bio: u.bio, criadoEm: new Date(u.createdAt).toISOString() },
      configuracoes: u.settings,
      minhasMensagens: messages,
      mensagensDiretas: conversas,
    };
  }

  // ---------- backup diário (mantém os 7 mais recentes) ----------
  backup() {
    const dir = path.join(this.dir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `ressoa-${new Date().toISOString().slice(0, 10)}.db`);
    if (fs.existsSync(file)) return;
    try {
      this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      const all = fs.readdirSync(dir).filter(f => /^ressoa-.*\.db$/.test(f)).sort();
      for (const f of all.slice(0, -7)) fs.unlinkSync(path.join(dir, f));
    } catch (e) { console.error('Falha no backup', e.message); }
  }
}

module.exports = { Store, checkPassword };
