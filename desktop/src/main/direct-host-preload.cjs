const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("spectemusDirectHost", {
  settings: () => ipcRenderer.invoke("direct-host:settings"),
  snapshot: () => ipcRenderer.invoke("direct-host:snapshot"),
  start: (config) => ipcRenderer.invoke("direct-host:start", config),
  issue: () => ipcRenderer.invoke("direct-host:issue"),
  copy: (kind, id) => ipcRenderer.invoke("direct-host:copy", kind, id),
  revoke: (id) => ipcRenderer.invoke("direct-host:revoke", id),
  stop: () => ipcRenderer.invoke("direct-host:stop"),
  onState: (listener) => {
    ipcRenderer.on("direct-host:state", (_event, state) => listener(state));
  },
});
