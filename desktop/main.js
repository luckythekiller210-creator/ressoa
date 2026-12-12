// Ressoa Desktop: app nativo (Electron) com o servidor embutido.
// Janela sem moldura com barra de título própria, ícone na bandeja, menu de contexto nativo,
// notificações do Windows, instância única e atalhos de navegador desligados.
const { net, app, BrowserWindow, desktopCapturer, ipcMain, Menu, shell, clipboard, Tray, nativeImage, Notification, powerMonitor } = require('electron');
const Tunnel = require('./tunnel');
const path = require('path');
const fs = require('fs');

const PORT = Number(process.env.PORT) || 3000;
const CONFIG = path.join(app.getPath('userData'), 'config.json');
const readConfig = () => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; } };
const writeConfig = c => { fs.mkdirSync(path.dirname(CONFIG), { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2)); };
const config = readConfig();
let localPort = PORT;
const targetUrl = () => config.server || `http://localhost:${localPort}`;
const prefs = () => ({ closeToTray: true, ...readConfig().prefs });

app.setAppUserModelId('app.ressoa.desktop'); // nome certo nas notificações do Windows
// Servidores remotos em http precisam ser tratados como seguros para liberar microfone e tela.
if (config.server && config.server.startsWith('http://')) {
  app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', new URL(config.server).origin);
}

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let tray = null;
let quitting = false;
let dataDir = null;
let unread = 0;

// Copia temas/mods/interface para uma pasta editável e liga o servidor local.
// Se a porta 3000 estiver ocupada por outro programa, o servidor usa outra porta livre.
async function startLocalServer() {
  const dir = path.join(app.getPath('userData'), 'ressoa-dados');
  const src = path.join(__dirname, 'app-src');
  const copy = (rel, overwrite) => {
    const from = path.join(src, rel), to = path.join(dir, rel);
    if (fs.statSync(from).isDirectory()) { fs.mkdirSync(to, { recursive: true }); for (const f of fs.readdirSync(from)) copy(path.join(rel, f), overwrite); }
    else if (overwrite || !fs.existsSync(to)) fs.writeFileSync(to, fs.readFileSync(from));
  };
  copy('public', true); copy('themes', false); copy('mods', false);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  process.env.RESSOA_ROOT = dir;
  process.env.PORT = String(PORT);
  process.env.RESSOA_EMBEDDED = '1';
  const srv = require('./app-src/server.js');
  await new Promise(res => (srv.listening ? res() : srv.once('listening', res)));
  localPort = srv.address().port;
  return dir;
}

function setServer(url) {
  const c = readConfig();
  url = (url || '').trim().replace(/\/+$/, '');
  if (url && tunnel.url && url === tunnel.url) url = ''; // é o seu próprio link: usa o servidor local
  if (url) c.server = url; else delete c.server;
  writeConfig(c);
  quitting = true;
  app.relaunch(); app.exit(0);
}

function openConnectWindow() {
  const w = new BrowserWindow({
    width: 460, height: 320, parent: win, modal: true, resizable: false, minimizable: false, maximizable: false,
    title: 'Conectar a um servidor', backgroundColor: '#15172b', icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  w.setMenu(null);
  w.loadFile(path.join(__dirname, 'connect.html'), { query: { current: config.server || '' } });
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

// ---------- IPC ----------
ipcMain.handle('set-server', (_e, url) => setServer(url));

// menu do botão ☰ na barra de título
ipcMain.on('app-menu', (_e, { x, y }) => {
  Menu.buildFromTemplate([
    { label: 'Conectar a outro servidor…', click: openConnectWindow },
    { label: 'Usar meu servidor (este PC)', enabled: !!config.server, click: () => setServer('') },
    { type: 'separator' },
    ...(dataDir ? [{ label: 'Abrir pasta de dados', click: () => shell.openPath(dataDir) }] : []),
    { label: 'Recarregar', click: () => win.reload() },
    { label: 'Ferramentas de desenvolvedor (mods)', click: () => win.webContents.toggleDevTools() },
    { type: 'separator' },
    { label: 'Sair do Ressoa', click: () => { quitting = true; app.quit(); } },
  ]).popup({ window: win, x: Math.round(x), y: Math.round(y) });
});

// cores dos botões nativos (minimizar/maximizar/fechar) acompanham o tema
ipcMain.on('titlebar-colors', (_e, { color, symbolColor }) => {
  try { win?.setTitleBarOverlay({ color, symbolColor, height: 36 }); } catch {}
});

// contador de não lidas: ícone na barra de tarefas, bandeja e piscar
const badge = nativeImage.createFromPath(path.join(__dirname, 'badge.png'));
ipcMain.on('unread', (_e, count) => {
  const grew = count > unread;
  unread = count;
  if (process.platform === 'win32') win?.setOverlayIcon(count ? badge : null, count ? `${count} não lidas` : '');
  else app.setBadgeCount?.(count);
  tray?.setToolTip(count ? `Ressoa (${count} não lidas)` : 'Ressoa');
  if (grew && win && !win.isFocused()) win.flashFrame(true);
});
ipcMain.on('attention', () => { if (win && !win.isFocused()) win.flashFrame(true); });

ipcMain.handle('get-prefs', () => ({ ...prefs(), openAtLogin: app.getLoginItemSettings().openAtLogin }));
ipcMain.handle('set-prefs', (_e, p) => {
  const c = readConfig();
  c.prefs = { ...c.prefs, ...(typeof p.closeToTray === 'boolean' ? { closeToTray: p.closeToTray } : {}) };
  writeConfig(c);
  if (typeof p.openAtLogin === 'boolean') app.setLoginItemSettings({ openAtLogin: p.openAtLogin, args: ['--hidden'] });
  return true;
});

// ---- link público para amigos (servidor no próprio PC) ----
const tunnel = new Tunnel(path.join(app.getPath('userData'), 'bin'));
tunnel.on('state', st => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('tunnel-state', st);
  if (tray && !tray.isDestroyed?.()) tray.setToolTip(st.state === 'online' ? 'Ressoa (link para amigos ligado)' : 'Ressoa');
});
ipcMain.handle('tunnel-status', () => ({ available: !config.server, ...tunnel.status() }));
ipcMain.handle('tunnel-start', async e => {
  if (config.server) throw new Error('Você está conectado ao servidor de outra pessoa.');
  return tunnel.start(localPort, p => e.sender.send('tunnel-progress', p));
});
ipcMain.handle('tunnel-stop', () => { tunnel.stop(); return true; });
ipcMain.handle('copy-text', (_e, text) => { clipboard.writeText(String(text)); return true; });

// ---- seletor de tela/janela para compartilhamento ----
let pendingPick = null;
// Responde ao pedido de tela sem nunca derrubar o app (callback({}) lança erro no Electron: cancelar é callback(null)).
function answerPick(callback, streams) {
  try { callback(streams); return true; } catch (e) { console.warn('compartilhamento:', e.message); return false; }
}
ipcMain.on('screen-picked', async (_e, id, withAudio) => {
  if (!pendingPick) return;
  const { sources, callback } = pendingPick;
  pendingPick = null;
  if (!id) return answerPick(callback, null); // cancelou
  let source = sources.find(s => s.id === id);
  if (!source) {
    try { source = (await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })).find(s => s.id === id); } catch {}
  }
  if (!source) return answerPick(callback, null);
  // No Windows o som do PC vem do "loopback". O próprio Ressoa (vozes da chamada) é excluído pelo
  // pedido restrictOwnAudio feito na página; se o sistema não suportar, a página desliga esse áudio.
  if (process.platform === 'win32' && withAudio && answerPick(callback, { video: source, audio: 'loopback' })) return;
  if (!answerPick(callback, { video: source })) answerPick(callback, null);
});

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray.png')));
  tray.setToolTip('Ressoa');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o Ressoa', click: showWindow },
    { label: 'Conectar a outro servidor…', click: () => { showWindow(); openConnectWindow(); } },
    { label: 'Usar meu servidor (este PC)', enabled: !!config.server, click: () => setServer('') },
    { type: 'separator' },
    { label: 'Sair do Ressoa', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

function createWindow() {
  const startHidden = process.argv.includes('--hidden');
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 560, title: 'Ressoa', backgroundColor: '#0f1020',
    icon: path.join(__dirname, 'icon.png'),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0f1020', symbolColor: '#e8e9ff', height: 36 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: true },
  });
  win.setMenu(null);
  Menu.setApplicationMenu(null);
  const ws = readConfig().window || {};
  if (ws.width && ws.height) win.setBounds({ width: ws.width, height: ws.height, ...(Number.isFinite(ws.x) ? { x: ws.x, y: ws.y } : {}) });
  win.once('ready-to-show', () => {
    if (!startHidden) { if (ws.maximized) win.maximize(); win.show(); }
    closeSplash();
  });
  setTimeout(closeSplash, 20000); // nunca deixa a tela de abertura presa
  // lembra tamanho e posição da janela, como um app normal
  const saveBounds = () => {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const c = readConfig();
    c.window = { ...(win.isMaximized() ? c.window : win.getNormalBounds()), maximized: win.isMaximized() };
    writeConfig(c);
  };
  let boundsTimer;
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(saveBounds, 600); });
  // botões "voltar/avançar" do mouse não fazem nada (não é navegador)
  win.on('app-command', e => e.preventDefault());
  win.on('focus', () => win.flashFrame(false));

  // fechar no X: vai para a bandeja (o servidor continua ligado para os amigos)
  let trayHintShown = false;
  win.on('close', e => {
    if (quitting || !prefs().closeToTray) return;
    e.preventDefault();
    win.hide();
    if (!trayHintShown && Notification.isSupported()) {
      trayHintShown = true;
      new Notification({ title: 'O Ressoa continua aberto', body: 'Ele fica na bandeja, perto do relógio. Para fechar de vez, use "Sair do Ressoa".', icon: path.join(__dirname, 'icon.png'), silent: true }).show();
    }
  });

  const wc = win.webContents;
  wc.setVisualZoomLevelLimits(1, 1); // sem zoom de pinça/touchpad como em página web
  const ses = wc.session;
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'display-capture', 'notifications', 'clipboard-sanitized-write', 'fullscreen'].includes(perm)));
  ses.setPermissionCheckHandler(() => true);
  ses.setDisplayMediaRequestHandler(async (_req, callback) => {
    if (pendingPick) { answerPick(pendingPick.callback, null); pendingPick = null; } // pedido anterior sem resposta
    let sources = [];
    try { sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false }); } catch (e) { console.warn(e); }
    if (!sources.length) return answerPick(callback, null);
    pendingPick = { sources, callback };
    wc.send('pick-screen', sources.map(s => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() })), process.platform === 'win32');
  });

  // links abrem no navegador do sistema; a janela nunca sai do Ressoa
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== new URL(targetUrl()).origin && !url.startsWith('file:')) { e.preventDefault(); shell.openExternal(url); }
  });

  // atalhos: sem F5/Ctrl+R de navegador; zoom com Ctrl +/-/0; F12/Ctrl+Shift+I para quem faz mods
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (key === 'f5' || (ctrl && key === 'r') || (input.alt && (key === 'arrowleft' || key === 'arrowright')) || key === 'browserback' || key === 'browserforward' || (ctrl && (key === 'p' || key === 's' || key === 'u'))) e.preventDefault();
    else if (ctrl && (key === '=' || key === '+')) { wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 4)); e.preventDefault(); }
    else if (ctrl && key === '-') { wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3)); e.preventDefault(); }
    else if (ctrl && key === '0') { wc.setZoomLevel(0); e.preventDefault(); }
    else if (key === 'f12' || (ctrl && input.shift && key === 'i')) { wc.toggleDevTools(); e.preventDefault(); }
  });

  // menu de contexto nativo (copiar/colar, links, imagens, correção ortográfica)
  wc.on('context-menu', (_e, p) => {
    const items = [];
    if (p.misspelledWord) {
      for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      if (items.length) items.push({ type: 'separator' });
    }
    if (p.linkURL && /^https?:/.test(p.linkURL)) {
      items.push({ label: 'Abrir link', click: () => shell.openExternal(p.linkURL) }, { label: 'Copiar link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    }
    if (p.mediaType === 'image') items.push({ label: 'Copiar imagem', click: () => wc.copyImageAt(p.x, p.y) }, { type: 'separator' });
    if (p.isEditable) items.push({ label: 'Recortar', role: 'cut', enabled: p.editFlags.canCut }, { label: 'Copiar', role: 'copy', enabled: p.editFlags.canCopy }, { label: 'Colar', role: 'paste', enabled: p.editFlags.canPaste }, { type: 'separator' }, { label: 'Selecionar tudo', role: 'selectAll' });
    else if (p.selectionText) items.push({ label: 'Copiar', role: 'copy' });
    while (items.length && items.at(-1).type === 'separator') items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });

  win.webContents.on('did-navigate', (_e, url, code) => {
    if (config.server && code >= 500 && url.startsWith(config.server)) {
      win.loadFile(path.join(__dirname, 'connect.html'), { query: { current: config.server, error: '1' } });
    }
  });
  win.loadURL(targetUrl()).catch(() => {
    win.loadFile(path.join(__dirname, 'connect.html'), { query: { current: config.server || '', error: '1' } });
  });
}

app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; tunnel.stop(); });

// Testa se o servidor salvo responde de verdade (links trycloudflare antigos dão "Error 1016").
async function serverAlive(url) {
  try {
    const res = await net.fetch(url.replace(/\/+$/, '') + '/healthz', { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    return res.ok;
  } catch { return false; }
}

let splash = null;
function showSplash() {
  if (process.argv.includes('--hidden')) return;
  splash = new BrowserWindow({
    width: 300, height: 320, frame: false, transparent: true, resizable: false, movable: true, skipTaskbar: false,
    alwaysOnTop: false, show: false, title: 'Ressoa', icon: path.join(__dirname, 'icon.png'), backgroundColor: '#00000000',
    webPreferences: { sandbox: true },
  });
  splash.setMenu(null);
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.once('ready-to-show', () => splash?.show());
  splash.on('closed', () => { splash = null; });
}
function closeSplash() { if (splash && !splash.isDestroyed()) splash.destroy(); splash = null; }

let fallbackFrom = null;
app.whenReady().then(async () => {
  showSplash();
  if (config.server && !(await serverAlive(config.server))) {
    // Servidor salvo não responde: abre o servidor deste PC. Link temporário da Cloudflare nunca volta, então esquece ele.
    fallbackFrom = config.server;
    if (/trycloudflare\.com/i.test(config.server)) { const c = readConfig(); delete c.server; writeConfig(c); }
    delete config.server;
  }
  if (!config.server) {
    try { dataDir = await startLocalServer(); } catch (e) { console.error('Falha ao iniciar servidor local', e); }
  }
  createTray();
  createWindow();
  if (fallbackFrom) {
    try {
      new Notification({ title: 'Ressoa', body: `O servidor ${new URL(fallbackFrom).host} não respondeu, então abri o seu próprio servidor. Para entrar no de um amigo, peça o link novo e use ☰ → Conectar a outro servidor.` }).show();
    } catch {}
  }
  powerMonitor.on('shutdown', () => { quitting = true; app.quit(); }); // não segura o desligamento do Windows
});

app.on('window-all-closed', () => { if (quitting || !prefs().closeToTray) app.quit(); });
