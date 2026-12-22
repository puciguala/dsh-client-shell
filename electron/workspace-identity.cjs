// Sandboxed remote preload: no IPC or shell methods, only these three document-start values.
const flag = '--dsh-workspace-identity=';
const argument = process.argv.find((value) => value.startsWith(flag));
if (process.isMainFrame && argument && /^https?:$/.test(location.protocol)) {
  const { origin, clientId } = JSON.parse(decodeURIComponent(argument.slice(flag.length)));
  if (location.origin === origin && typeof clientId === 'string' && clientId) {
    const { contextBridge } = require('electron');
    contextBridge.exposeInMainWorld('__DSH_SHELL__', true);
    contextBridge.exposeInMainWorld('__DSH_CLIENT_MODE__', 'client');
    contextBridge.exposeInMainWorld('__DSH_CLIENT_ID__', clientId);
  }
}
