const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('native', {
  getStore: () => ipcRenderer.invoke('store-get'),
  setStore: patch => ipcRenderer.invoke('store-set', patch),
  resetIdentity: () => ipcRenderer.invoke('reset-identity'),
  input: m => ipcRenderer.send('input', m),
  inputReset: () => ipcRenderer.send('input-reset'),
  keepAwake: on => ipcRenderer.send('keep-awake', !!on),
  onEmergency: cb => ipcRenderer.on('emergency-stop', () => cb()),
  confirmIncoming: info => ipcRenderer.invoke('confirm-incoming', info),
  saveFile: (name, data) => ipcRenderer.invoke('save-file', { name, data }),
  revealFile: p => ipcRenderer.send('reveal-file', p)
});
