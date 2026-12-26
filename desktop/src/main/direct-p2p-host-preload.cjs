const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("spectemusP2pHost", {
  sendPart: (id, seq, data) =>
    ipcRenderer.invoke("direct-p2p-host:sendPart", id, seq, data),
  failVideo: (id) => ipcRenderer.invoke("direct-p2p-host:failVideo", id),
  snapshot: () => ipcRenderer.invoke("direct-p2p-host:snapshot"),
  start: () => ipcRenderer.invoke("direct-p2p-host:start"),
  issue: (id) => ipcRenderer.invoke("direct-p2p-host:issue", id),
  copy: (id) => ipcRenderer.invoke("direct-p2p-host:copy", id),
  qr: (id) => ipcRenderer.invoke("direct-p2p-host:qr", id),
  revoke: (id) => ipcRenderer.invoke("direct-p2p-host:revoke", id),
  wait: (id, recover) =>
    ipcRenderer.invoke("direct-p2p-host:wait", id, recover),
  decide: (id, accepted) =>
    ipcRenderer.invoke("direct-p2p-host:decide", id, accepted),
  cancel: () => ipcRenderer.invoke("direct-p2p-host:cancel"),
  stop: () => ipcRenderer.invoke("direct-p2p-host:stop"),
  onState: (listener) =>
    ipcRenderer.on("direct-p2p-host:state", (_event, state) => listener(state)),
});
