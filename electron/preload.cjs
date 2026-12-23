const { contextBridge, ipcRenderer } = require('electron');

// This preload belongs only to the management window and the local tab strip.
contextBridge.exposeInMainWorld('__DSH_DESKTOP__', {
  core: { invoke: (method, args) => ipcRenderer.invoke('dsh-shell:invoke', method, args) },
  event: {
    listen(name, listener) {
      const handle = (_sender, eventName, payload) => { if (eventName === name) listener({ payload }); };
      ipcRenderer.on('dsh-shell:event', handle);
      return () => ipcRenderer.removeListener('dsh-shell:event', handle);
    },
  },
});
if (process.platform === 'darwin') contextBridge.exposeInMainWorld('__DSH_MAC_TITLEBAR__', true);
if (process.platform === 'win32') contextBridge.exposeInMainWorld('__DSH_WIN_TITLEBAR__', true);
