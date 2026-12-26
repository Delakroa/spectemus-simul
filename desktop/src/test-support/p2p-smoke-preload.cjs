const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("smoke", {
  check: () => ipcRenderer.invoke("probe:check"),
  config: () => ipcRenderer.invoke("probe:config"),
  close: () => ipcRenderer.send("probe:close"),
  state: (code) => ipcRenderer.send("probe:state", code),
});
