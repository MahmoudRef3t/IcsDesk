const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('native', {
  getStore: () => ipcRenderer.invoke('store-get'),
  setStore: patch => ipcRenderer.invoke('store-set', patch),
  resetIdentity: () => ipcRenderer.invoke('reset-identity'),
  input: m => ipcRenderer.send('input', m),
  readClipboard: () => ipcRenderer.invoke('clipboard-read'),
  writeClipboard: text => ipcRenderer.invoke('clipboard-write', text),
  inputReset: () => ipcRenderer.send('input-reset'),
  keepAwake: on => ipcRenderer.send('keep-awake', !!on),
  onEmergency: cb => ipcRenderer.on('emergency-stop', () => cb()),
  confirmIncoming: info => ipcRenderer.invoke('confirm-incoming', info),
  onApproval: cb => ipcRenderer.on('approval-request', (_e, info) => cb(info)),
  answerApproval: (rid, mode) => ipcRenderer.send('approval-answer', { rid, mode }),
  saveFile: (name, data) => ipcRenderer.invoke('save-file', { name, data }),
  revealFile: p => ipcRenderer.send('reveal-file', p)
});
