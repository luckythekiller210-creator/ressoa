const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ressoaDesktop', {
  isDesktop: true,
  platform: process.platform,
  onPickScreen: fn => ipcRenderer.on('pick-screen', (_e, sources, audioSupported) => fn(sources, audioSupported)),
  pickScreen: (id, withAudio) => ipcRenderer.send('screen-picked', id, !!withAudio),
  setServer: url => ipcRenderer.invoke('set-server', url),
  tunnelStatus: () => ipcRenderer.invoke('tunnel-status'),
  startTunnel: () => ipcRenderer.invoke('tunnel-start'),
  stopTunnel: () => ipcRenderer.invoke('tunnel-stop'),
  onTunnelProgress: fn => ipcRenderer.on('tunnel-progress', (_e, p) => fn(p)),
  copy: text => ipcRenderer.invoke('copy-text', text),
  appMenu: (x, y) => ipcRenderer.send('app-menu', { x, y }),
  setTitlebarColors: (color, symbolColor) => ipcRenderer.send('titlebar-colors', { color, symbolColor }),
  setUnread: n => ipcRenderer.send('unread', n),
  attention: () => ipcRenderer.send('attention'),
  getPrefs: () => ipcRenderer.invoke('get-prefs'),
  setPrefs: p => ipcRenderer.invoke('set-prefs', p),
});
