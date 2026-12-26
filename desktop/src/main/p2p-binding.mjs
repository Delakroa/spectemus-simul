// Bind the transcript to the live SCTP transport. No SDP, peer-supplied
// fingerprints or nominated-but-unselected ICE pairs are trusted.
export function liveBinding(stats, role, selected) {
  const transports = [...stats.values()].filter((x) => x.type === "transport");
  const t = transports[0];
  if (transports.length !== 1 || t.dtlsState !== "connected")
    throw Error("NO_DTLS");
  function thumb(id) {
    const item = stats.get(id);
    if (
      item?.type !== "certificate" ||
      item.fingerprintAlgorithm?.toLowerCase() !== "sha-256" ||
      !/^(?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(item.fingerprint)
    )
      throw Error("NO_CERTIFICATE");
    return item.fingerprint.toLowerCase().replaceAll(":", "");
  }
  const local = thumb(t.localCertificateId),
    remote = thumb(t.remoteCertificateId);
  if (local === remote) throw Error("SAME_CERTIFICATE");
  const pair = stats.get(t.selectedCandidatePairId);
  const candidate = stats.get(pair?.remoteCandidateId);
  // getStats may omit an address. Only accept the ICE transport's own
  // selected remote endpoint, matching both ports and UDP candidate type.
  const endpoint = selected?.remote;
  const aligned =
    endpoint?.protocol === "udp" &&
    endpoint.type === candidate?.candidateType &&
    Number.isInteger(candidate.port) &&
    endpoint.port === candidate.port &&
    Number.isInteger(selected.local?.port) &&
    selected.local.port === stats.get(pair?.localCandidateId)?.port;
  const address = candidate?.address || (aligned ? endpoint.address : null);
  if (typeof address !== "string" || !address || address.length > 64)
    throw Error("NO_PEER_ROUTE");
  return {
    binding: role === "host" ? local + remote : remote + local,
    address: address.replace(/^\[|\]$/g, ""),
  };
}

// A dedicated negotiated channel can receive one small hello while the
// guest is finishing the reachability probe. Never buffer arbitrary frames.
export function prepareAdmission(pc, role, stop) {
  const channel = pc.createDataChannel("spectemus-admission-v1", {
    negotiated: true,
    ordered: true,
    id: 43,
  });
  let pending;
  channel.onmessage = ({ data }) => {
    if (role !== "guest" || pending !== undefined || !validFrame(data))
      return stop("INVALID_RESPONSE");
    pending = data;
  };
  channel.onerror = channel.onclose = () => stop("LINK_LOST");
  return {
    connect(bridge, binding, verify, active) {
      const leave = '{"schemaVersion":1,"type":"leave"}';
      bridge.onLeave?.(async () => {
        try {
          if (
            active() &&
            (await verify()) &&
            active() &&
            channel.readyState === "open"
          )
            channel.send(leave);
        } catch {
          stop("LINK_LOST");
        }
      });
      let busy = false,
        decisionQueued = false;
      async function process(command) {
        if (!active() || busy) return stop("INVALID_RESPONSE");
        busy = true;
        try {
          if (!(await verify()) || !active()) return;
          if (command.kind === "frame" && command.data === leave) {
            if ((await bridge.permit()) && active()) stop("PEER_LEFT");
            else stop("INVALID_RESPONSE");
            return;
          }
          const reply = await bridge.exchange(command);
          if (!active()) return;
          if (reply !== null) {
            if (!validFrame(reply)) return stop("INVALID_RESPONSE");
            if (!(await verify()) || !active()) return;
            if (channel.readyState !== "open" || channel.bufferedAmount > 4096)
              return stop("LINK_LOST");
            channel.send(reply);
          }
        } catch {
          stop("INVALID_RESPONSE");
        } finally {
          busy = false;
          if (decisionQueued && active()) {
            decisionQueued = false;
            void process({ kind: "decision" });
          }
        }
      }
      async function start() {
        channel.onopen = null;
        await process({ kind: "bind", binding });
        if (!active()) return;
        bridge.onDecision(() => {
          // Approval can arrive before IPC has returned from the request.
          if (busy) decisionQueued = true;
          else void process({ kind: "decision" });
        });
        channel.onmessage = ({ data }) => {
          if (!validFrame(data)) return stop("INVALID_RESPONSE");
          void process({ kind: "frame", data });
        };
        if (pending !== undefined)
          void process({ kind: "frame", data: pending });
      }
      if (channel.readyState === "open") void start();
      else if (channel.readyState === "connecting") channel.onopen = start;
      else stop("LINK_LOST");
    },
  };
}
function validFrame(data) {
  return typeof data === "string" && data.length > 0 && data.length <= 384;
}
