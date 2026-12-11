const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("spectemusGuest", {
  snapshot: () => ipcRenderer.invoke("direct-guest:snapshot"),
  preview: (link) =>
    ipcRenderer.invoke(
      "direct-guest:preview",
      typeof link === "string" ? link : null,
    ),
  join: (fingerprint) =>
    ipcRenderer.invoke(
      "direct-guest:join",
      typeof fingerprint === "string" ? fingerprint : null,
    ),
  retry: () => ipcRenderer.invoke("direct-guest:retry"),
  reset: () => ipcRenderer.invoke("direct-guest:reset"),
  onState: (listener) => {
    ipcRenderer.on("direct-guest:state", (_event, state) => listener(state));
  },
});
