const { contextBridge, ipcRenderer: ipc } = require("electron");
const subscribe = (event, listener) => {
  const handler = (_event, ...values) => listener(...values);
  ipc.on(event, handler);
  return () => ipc.removeListener(event, handler);
};
contextBridge.exposeInMainWorld("spectemusRoom", {
  invoke: (command, id, ...args) =>
    ipc.invoke("room:command", command, id, ...args),
  onState: (fn) => subscribe("room:state", fn),
  onConversation: (fn) => subscribe("room:conversation", fn),
  onPart: (fn) => subscribe("room:part", fn),
  canLan: process.argv.includes("--room-with-lan"),
});
