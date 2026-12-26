const { ipcRenderer } = require('electron');

window.Android = {
  platform: 'windows',
  engine: () => ipcRenderer.sendSync('engine-sync'),
  getRunning: () => ipcRenderer.sendSync('get-running-sync'),
  setTunnel: (name, on, config) => ipcRenderer.send('set-tunnel', { name, on, config }),
  setProxy: (on, config, options) => ipcRenderer.send('set-proxy', { on, config, options }),
  isProxyRunning: () => ipcRenderer.sendSync('is-proxy-running-sync'),
  setProxyTunnel: (on, cfg) => ipcRenderer.send('set-proxy-tunnel', { on, cfg }),
  getProxyTunnel: () => '',
  getProxyTunnelStats: () => ipcRenderer.sendSync('proxy-tunnel-stats'),
  getProxyStats: () => ipcRenderer.sendSync('proxy-stats'),
  getStats: () => '{}',
  getLanIp: () => ipcRenderer.sendSync('lan-ip'),
  adMoment: () => {},
  backupStatus: () => ipcRenderer.sendSync('backup-status'),
  chooseBackupFolder: restore => ipcRenderer.send('backup-choose', !!restore),
  writeBackup: json => ipcRenderer.send('backup-write', json),
  disableBackup: () => ipcRenderer.send('backup-disable'),
  getVersion: () => ipcRenderer.sendSync('version'),
  deviceInfo: () => ipcRenderer.sendSync('device-info'),
  getUpdateState: () => '{"state":"none"}',
  checkUpdate: () => ipcRenderer.send('check-update'),
  openUpdate: () => ipcRenderer.send('open-update'),
  warpRegister: key => ipcRenderer.send('warp-register', key),
  fetchConfig: url => ipcRenderer.send('fetch-url', url),
  fetchSubscription: url => ipcRenderer.send('fetch-subscription', url),
  setXrayTunnel: (name, on, config) => ipcRenderer.send('set-xray-tunnel', { name, on, config }),
  openLink: url => ipcRenderer.send('open-link', url),
  getInstalledApps: () => '[]',
  isInstalled: () => false,
  copy: text => ipcRenderer.send('copy', text),
};

ipcRenderer.on('tunnel-state', (e, list, error) => {
  if (typeof window.onTunnelState === 'function') window.onTunnelState(list, error);
});
ipcRenderer.on('warp-result', (e, data, error) => {
  if (typeof window.onWarpResult === 'function') window.onWarpResult(data, error);
});
ipcRenderer.on('fetch-result', (e, text, error) => {
  if (typeof window.onFetchConfig === 'function') window.onFetchConfig(text, error);
});
ipcRenderer.on('subscription-result', (e, text, error) => {
  if (typeof window.onSubscription === 'function') window.onSubscription(text, error);
});
ipcRenderer.on('open-link-result', (e, ok) => {
  if (typeof window.onOpenLinkResult === 'function') window.onOpenLinkResult(!!ok);
});
ipcRenderer.on('proxy-state', (e, up, error) => {
  if (typeof window.onProxyState === 'function') window.onProxyState(up, error);
});
ipcRenderer.on('proxy-tunnel-state', (e, id, error) => {
  if (typeof window.onProxyTunnelState === 'function') window.onProxyTunnelState(id, error);
});
ipcRenderer.on('update-state', (e, st) => {
  if (typeof window.onUpdate === 'function') window.onUpdate(st);
});
ipcRenderer.on('backup-folder', (e, name, error) => {
  if (typeof window.onBackupFolder === 'function') window.onBackupFolder(name, error);
});
ipcRenderer.on('backup-restore', (e, text, error) => {
  if (typeof window.onBackupRestore === 'function') window.onBackupRestore(text, error);
});
