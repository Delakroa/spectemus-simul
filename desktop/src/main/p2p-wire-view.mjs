import { startProbe } from "./p2p-transport.mjs";
const api = window.wire;
void api
  .config()
  .then((config) => {
    const probe = startProbe({
      ...config,
      access: api,
      admission: api,
      onState: ({ code }) => api.state(code),
    });
    window.addEventListener("pagehide", probe.close, { once: true });
  })
  .catch(() => api.state("DENIED"));
