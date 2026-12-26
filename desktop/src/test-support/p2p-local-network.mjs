// Loopback-only test doubles for discovery and address observation.
// They never carry the application probe: that uses RTCDataChannel.
import { once } from "node:events";
import { createSocket } from "node:dgram";
import { WebSocketServer } from "ws";

export async function localNetwork() {
  const stun = createSocket("udp4");
  let requests = 0,
    events = 0;
  stun.on("message", (packet, remote) => {
    if (
      remote.address !== "127.0.0.1" ||
      packet.length < 20 ||
      packet.readUInt16BE() !== 1 ||
      packet.readUInt32BE(4) !== 0x2112a442
    )
      return;
    requests++;
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x101);
    reply.writeUInt16BE(12, 2);
    packet.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x20, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(remote.port ^ 0x2112, 26);
    reply.writeUInt32BE(0x7f000001 ^ 0x2112a442, 28);
    stun.send(reply, remote.port, remote.address);
  });
  stun.bind(0, "127.0.0.1");
  await once(stun, "listening");
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    maxPayload: 128 * 1024,
  });
  await once(server, "listening");
  const subscriptions = new Map(),
    history = [];
  function publish(client, id, filter, event) {
    if (
      filter.kinds?.includes(event.kind) &&
      event.tags.some(
        ([key, val]) => key === "x" && filter["#x"]?.includes(val),
      ) &&
      client.readyState === 1
    )
      client.send(JSON.stringify(["EVENT", id, event]));
  }
  server.on("connection", (client) => {
    const filters = new Map();
    subscriptions.set(client, filters);
    client.on("close", () => subscriptions.delete(client));
    client.on("error", () => client.terminate());
    client.on("message", (raw) => {
      try {
        const [type, value, filter] = JSON.parse(raw);
        if (type === "REQ") {
          filters.set(value, filter);
          for (const event of history) publish(client, value, filter, event);
          client.send(JSON.stringify(["EOSE", value]));
        } else if (type === "CLOSE") filters.delete(value);
        else if (type === "EVENT") {
          events++;
          history.push(value);
          if (history.length > 64) history.shift();
          for (const [peer, active] of subscriptions)
            for (const [id, f] of active) publish(peer, id, f, value);
          client.send(JSON.stringify(["OK", value.id, true, ""]));
        }
      } catch {
        client.close(1003);
      }
    });
  });
  return {
    signal: "ws://127.0.0.1:" + server.address().port,
    stun: "stun:127.0.0.1:" + stun.address().port,
    stats: () => ({ requests, events, sockets: subscriptions.size }),
    close() {
      for (const client of server.clients) client.terminate();
      server.close();
      stun.close();
    },
  };
}
