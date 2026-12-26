// The only application messages permitted in this slice. No generic send().
export function decodeProbe(raw) {
  if (typeof raw !== "string" || raw.length > 128) return null;
  try {
    const value = JSON.parse(raw);
    if (
      value?.schemaVersion !== 1 ||
      !["probe", "ack"].includes(value.type) ||
      typeof value.nonce !== "string" ||
      !/^[0-9a-f]{32}$/.test(value.nonce) ||
      Object.keys(value).length !== 3 ||
      JSON.stringify(value) !== raw
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

export function localCandidateAllowed(kind, address, addresses) {
  if (kind === "srflx" || kind === "prflx") return true;
  return (
    kind === "host" &&
    typeof address === "string" &&
    addresses.includes(address.replace(/^\[|\]$/g, ""))
  );
}

// Never infer a route from the first successful or nominated pair. Only the
// transport's selected pair is authoritative. Never expose addresses in events.
export function selectedPath(stats, addresses) {
  return inspectPath(stats, addresses, "succeeded");
}

export function samePath(a, b) {
  return (
    !!a &&
    !!b &&
    a.id === b.id &&
    a.localId === b.localId &&
    a.remoteId === b.remoteId &&
    a.local === b.local &&
    a.remote === b.remote
  );
}

// Can wait for another observation, never authorize a send on this result.
export function recheckingPath(stats, addresses, previous) {
  return samePath(previous, inspectPath(stats, addresses, "in-progress"));
}

function inspectPath(stats, addresses, requiredState) {
  const transports = [...stats.values()].filter((s) => s.type === "transport");
  if (transports.length !== 1) return null;
  const id = transports[0].selectedCandidatePairId;
  const pair = stats.get(id);
  if (!id || pair?.type !== "candidate-pair" || pair.state !== requiredState)
    return null;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  if (
    local?.type !== "local-candidate" ||
    remote?.type !== "remote-candidate" ||
    !localCandidateAllowed(local.candidateType, local.address, addresses) ||
    !["host", "srflx", "prflx"].includes(remote.candidateType) ||
    local.protocol !== "udp" ||
    remote.protocol !== "udp" ||
    local.relayProtocol ||
    remote.relayProtocol
  )
    return null;
  return {
    id,
    local: local.candidateType,
    remote: remote.candidateType,
    localId: pair.localCandidateId,
    remoteId: pair.remoteCandidateId,
  };
}

export function runProbe({
  role,
  channel,
  pending,
  verify,
  active,
  stop,
  connected,
}) {
  const challenge = crypto.randomUUID().replaceAll("-", "");
  let busy = false,
    done = false;
  async function transmit(type, nonce) {
    if (!(await verify()) || !active()) return;
    if (channel.readyState !== "open" || channel.bufferedAmount !== 0) {
      stop("LINK_LOST");
      return;
    }
    channel.send(JSON.stringify({ schemaVersion: 1, type, nonce }));
  }
  channel.onclose = channel.onerror = () => stop("LINK_LOST");
  channel.onmessage = async ({ data }) => {
    const message = decodeProbe(data);
    if (
      done ||
      busy ||
      !message ||
      (role === "host"
        ? message.type !== "ack" || message.nonce !== challenge
        : message.type !== "probe")
    ) {
      stop("INVALID_RESPONSE");
      return;
    }
    busy = true;
    try {
      if (role === "guest") await transmit("ack", message.nonce);
      if ((await verify()) && active()) {
        done = true;
        connected();
      }
    } catch {
      stop("LINK_LOST");
    }
  };
  if (role === "host") {
    const start = () => {
      channel.onopen = null;
      void transmit("probe", challenge).catch(() => stop("LINK_LOST"));
    };
    if (channel.readyState === "open") start();
    else channel.onopen = start;
  } else if (pending) void channel.onmessage({ data: pending });
}
