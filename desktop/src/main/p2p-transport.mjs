import { SIGNAL, STUN } from "./p2p-network.mjs";
import { prepareConversation } from "./p2p-conversation.mjs";
import { prepareVideo } from "./p2p-video-channel.mjs";
import { ROOM_MEDIA_VERSION } from "./p2p-video-packet.mjs";
import { liveBinding, prepareAdmission } from "./p2p-binding.mjs";
import {
  localCandidateAllowed,
  selectedPath,
  pendingPath,
  samePath,
  runProbe,
} from "./p2p-channel.mjs";

const MAX_SEARCH_MS = 45_000;
const PAIR_QUIET_MS = 600;
const PAIR_FLOOR_MS = 1400;
const MAX_PAIR_WINDOWS = 5;
const loadNostr = () => import("trystero");

export const probeMessages = Object.freeze({
  DISABLED: "Проверка прямого подключения выключена.",
  DENIED: "Проверка недоступна или срок разрешения истёк.",
  SEARCHING: "Ищем второй компьютер…",
  CHECKING: "Проверяем прямое соединение…",
  DIRECT: "Прямой обмен подтверждён. Файл не передаётся.",
  ROUTE_CHANGED: "Маршрут изменился. Передача остановлена.",
  NOT_DIRECT: "Прямой путь не подтверждён. Передача остановлена.",
  NO_DIRECT_PATH: "Компьютеры нашли друг друга, но прямой канал не открылся.",
  NO_PATH: "Не удалось установить прямое соединение. Повторите проверку.",
  LINK_LOST: "Связь прервалась. Повторите проверку.",
  INVALID_RESPONSE: "Второй компьютер не подтвердил проверку.",
  CLOSED: "Проверка завершена.",
});

// Browser-side transport. The owner supplies a revocable main-process
// permission, never raw filesystem access, arbitrary SDP, URLs or media.
export function startProbe({
  access,
  role,
  roomId,
  password,
  admission,
  onState,
  loadRoom = loadNostr,
  PeerConnection = globalThis.RTCPeerConnection,
  waitForInvite = false,
  continuous = false,
  firstContactRetry = false,
  resuming = false,
  onNetwork: observeNetwork,
}) {
  const peers = new Set();
  const pendingChannels = new WeakMap();
  let room, pc, peerId, channel, path, lease, connectivity;
  let notBefore = 0;
  let live,
    settling = false,
    checkingPeer = false;
  let closed = false,
    search,
    directCheck,
    sample,
    expiry,
    monitor,
    checking = false;
  // Diagnostics must never delay revocation or replace the transport reason.
  function onNetwork(stage) {
    try {
      observeNetwork?.(stage);
    } catch {}
  }
  function report(code) {
    try {
      onState({ code, message: probeMessages[code] });
    } catch {}
  }
  function stop(code) {
    if (closed) return;
    closed = true;
    clearTimeout(search);
    clearTimeout(directCheck);
    clearTimeout(sample);
    clearTimeout(expiry);
    clearInterval(monitor);
    try {
      connectivity?.("offline");
    } catch {}
    for (const resource of [access, channel, ...peers]) {
      try {
        resource?.close();
      } catch {}
    }
    peers.clear();
    try {
      Promise.resolve(room?.leave()).catch(() => {});
    } catch {}
    report(code);
  }

  const checkAccess = async (address) => {
    const current = await access.check(address);
    if (closed) return false;
    const stun = current?.stun === undefined ? STUN : current.stun;
    const signals = current?.signals ?? (admission ? [] : SIGNAL);
    if (
      !current ||
      (stun !== STUN &&
        (typeof stun !== "string" ||
          !/^stun:(?:[0-9.]{7,15}|\[[a-f0-9:]{2,39}\]):3478$/.test(stun))) ||
      !Array.isArray(signals) ||
      !signals.length ||
      signals.length > SIGNAL.length ||
      !signals.every((url) => SIGNAL.includes(url)) ||
      !Number.isSafeInteger(current.deadline) ||
      current.deadline <= Date.now() ||
      !Array.isArray(current.addresses) ||
      !current.addresses.length ||
      (lease &&
        (lease.deadline !== current.deadline ||
          lease.stun !== stun ||
          JSON.stringify(lease.signals) !== JSON.stringify(signals) ||
          JSON.stringify(lease.addresses) !==
            JSON.stringify(current.addresses)))
    ) {
      if (lease) onNetwork("LEASE_CHANGED");
      stop(lease ? "ROUTE_CHANGED" : "DENIED");
      return false;
    }
    if (!lease) {
      lease = { ...current, signals, stun };
      // Continuous rooms are revoked by main, not a long (overflowing) JS timer.
      if (lease.deadline !== Number.MAX_SAFE_INTEGER)
        expiry = setTimeout(() => stop("DENIED"), lease.deadline - Date.now());
    }
    return true;
  };

  function connectedPeer() {
    const peer = room.getPeers()[peerId];
    return (
      peer?.direct === true &&
      peer.connection === pc &&
      pc.connectionState === "connected" &&
      peers.has(pc)
    );
  }
  async function verify(rechecks = 0, provisional) {
    if (closed) return false;
    try {
      let stats = await pc.getStats();
      if (admission) {
        let info;
        // A newly selected pair may be visible before Chromium publishes
        // the endpoint in stats. No application frames until it is verified.
        for (let attempt = 0; !closed; attempt++) {
          try {
            info = liveBinding(
              stats,
              role,
              pc.sctp.transport.iceTransport.getSelectedCandidatePair?.(),
            );
            break;
          } catch (error) {
            if (live || error.message !== "NO_PEER_ROUTE" || attempt >= 5)
              throw error;
            await new Promise((resolve) => setTimeout(resolve, 150));
            if (closed) return false;
            stats = await pc.getStats();
          }
        }
        if (closed) return false;
        if (
          live &&
          (info.binding !== live.binding || info.address !== live.address)
        ) {
          onNetwork("BINDING_CHANGED");
          stop("ROUTE_CHANGED");
          return false;
        }
        live = info;
      }
      if (closed || !(await checkAccess(live?.address)) || closed) return false;
      const next = selectedPath(stats, lease.addresses);
      if (admission && !connectedPeer()) {
        stop("LINK_LOST");
        return false;
      }
      // ICE can briefly recheck its selected pair. Hold this operation and
      // repeat all checks. No send, delivery or renewal on "in-progress".
      // On first contact there is no verified path yet. Remember only the
      // exact, otherwise eligible pair we are waiting for; it grants nothing.
      const expected = path ?? provisional;
      const pending = !next && pendingPath(stats, lease.addresses);
      if (
        pending &&
        rechecks < (continuous && path ? 16 : 4) &&
        connectedPeer() &&
        (expected ? samePath(expected, pending) : continuous && admission)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return verify(rechecks + 1, pending);
      }
      if (
        !next ||
        (expected && !samePath(expected, next)) ||
        !connectedPeer() ||
        Date.now() >= lease.deadline
      ) {
        onNetwork(
          next
            ? "PAIR_CHANGED"
            : rechecks >= 4
              ? "RECHECK_TIMEOUT"
              : "PAIR_UNVERIFIED",
        );
        stop("NOT_DIRECT");
        return false;
      }
      path = next;
      return true;
    } catch (error) {
      if (closed) return false;
      if (
        admission &&
        live &&
        (pc.connectionState !== "connected" ||
          pc.sctp?.transport?.state !== "connected")
      ) {
        stop("LINK_LOST");
        return false;
      }
      onNetwork("VALIDATION_FAILED");
      stop(
        admission &&
          [
            "NO_DTLS",
            "NO_CERTIFICATE",
            "SAME_CERTIFICATE",
            "NO_PEER_ROUTE",
          ].includes(error?.message)
          ? error.message
          : "NOT_DIRECT",
      );
      return false;
    }
  }

  async function joined({ peerId: id }) {
    if (closed || id === peerId) return;
    if (peerId || typeof id !== "string" || !id) return stop("NOT_DIRECT");
    try {
      peerId = id;
      pc = room.getPeers()[id]?.connection;
      if (!pc || !connectedPeer()) return stop("NOT_DIRECT");
      clearTimeout(directCheck);
      clearTimeout(sample);
      report("CHECKING");
      const ice = pc.sctp?.transport?.iceTransport;
      if (!ice) return stop("NOT_DIRECT");
      let changes = 0;
      settling = continuous && !!admission;
      ice.addEventListener("selectedcandidatepairchange", () => {
        if (closed) return;
        if (settling) {
          changes++;
          return;
        }
        onNetwork("PAIR_CHANGED");
        stop("ROUTE_CHANGED");
      });
      pc.addEventListener("connectionstatechange", () => {
        if (!closed && pc.connectionState !== "connected") {
          onNetwork("TRANSPORT_DOWN");
          stop("LINK_LOST");
        }
      });
      // On multi-interface peers ICE can still nominate a better pair just
      // after SCTP opens. No endpoint pin, probe or admission during settling.
      // Arm strict revocation *before* the first asynchronous verification.
      // On a fast connection a second nomination can arrive after ~1.2 s.
      // Count initial ICE checking or rejoin discovery toward the guard.
      // No change to the overall 3 s settling budget.
      let remaining = MAX_PAIR_WINDOWS * PAIR_QUIET_MS;
      while (settling) {
        const before = changes;
        const delay = Math.max(PAIR_QUIET_MS, notBefore - performance.now());
        notBefore = 0;
        remaining -= delay;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (closed) return;
        if (changes === before) settling = false;
        else if (remaining < PAIR_QUIET_MS) {
          onNetwork("PAIR_UNSTABLE");
          return stop("ROUTE_CHANGED");
        }
      }
      if (!(await verify()) || closed) return;
      const state = pendingChannels.get(pc);
      channel = state.channel;
      if (["closed", "closing"].includes(channel.readyState))
        return stop("LINK_LOST");
      runProbe({
        role,
        channel,
        pending: state.pending,
        verify,
        stop,
        active: () => !closed && Date.now() < lease.deadline && connectedPeer(),
        connected: () => {
          if (closed) return;
          connectivity("offline");
          clearTimeout(search);
          report("DIRECT");
          if (admission && !closed)
            state.video.connect(
              admission,
              verify,
              () => !closed && Date.now() < lease.deadline && connectedPeer(),
            );
          if (admission && !closed)
            state.conversation?.(
              admission,
              verify,
              () => !closed && Date.now() < lease.deadline && connectedPeer(),
            );
          if (admission && !closed)
            state.admission.connect(
              admission,
              live.binding,
              verify,
              () => !closed && Date.now() < lease.deadline && connectedPeer(),
            );
        },
      });
    } catch {
      stop("NO_PATH");
    }
  }

  async function begin() {
    if (!access) return stop("DISABLED");
    if (
      !["host", "guest"].includes(role) ||
      ![roomId, password].every(
        (x) => typeof x === "string" && /^[a-f0-9]{32,64}$/.test(x),
      ) ||
      roomId === password
    )
      return stop("DENIED");
    search = setTimeout(
      () => stop(checkingPeer && !pc ? "NO_DIRECT_PATH" : "NO_PATH"),
      role === "host" && waitForInvite ? 600_000 : MAX_SEARCH_MS,
    );
    if (!(await checkAccess())) return;
    const { joinRoom, setRelayConnectivity } = await loadRoom();
    if (closed || !(await checkAccess())) return;
    if (resuming) notBefore = performance.now() + PAIR_FLOOR_MS;
    report("SEARCHING");
    if (closed) return;
    // One room per isolated renderer. This switch is scoped to its JS realm.
    connectivity = setRelayConnectivity;
    connectivity("auto");

    class DirectPeer extends PeerConnection {
      setConfiguration() {
        stop("NOT_DIRECT");
        throw Error("ICE_POLICY");
      }
      constructor(config) {
        const servers = config?.iceServers;
        if (
          closed ||
          Date.now() >= lease.deadline ||
          servers?.length !== 1 ||
          servers[0].urls !== lease.stun ||
          !lease.stun.startsWith("stun:")
        ) {
          stop("NOT_DIRECT");
          throw Error("ICE_POLICY");
        }
        super({ iceServers: [{ urls: lease.stun }] });
        peers.add(this);
        // Negotiated streams are not announced to the other end. Install the
        // listener before SDP, not after the asynchronous peer-join callback.
        // Keep at most one small message until this exact PC is verified.
        const early = this.createDataChannel("spectemus-probe-v1", {
          negotiated: true,
          ordered: true,
          id: 42,
        });
        const state = { channel: early };
        if (admission) state.admission = prepareAdmission(this, role, stop);
        if (admission)
          state.video = prepareVideo(this, role, stop, continuous, onNetwork);
        if (admission && continuous && admission.onConversation)
          state.conversation = prepareConversation(this);
        pendingChannels.set(this, state);
        early.onmessage = ({ data }) => {
          if (
            role !== "guest" ||
            state.pending !== undefined ||
            typeof data !== "string" ||
            !data.length ||
            data.length > 128
          )
            return stop("INVALID_RESPONSE");
          state.pending = data;
        };
        this.addEventListener("icecandidate", ({ candidate }) => {
          if (
            candidate &&
            !localCandidateAllowed(
              candidate.type,
              candidate.address,
              lease.addresses,
            )
          )
            stop("NOT_DIRECT");
        });
        this.addEventListener("iceconnectionstatechange", () => {
          if (
            closed ||
            pc ||
            checkingPeer ||
            this.iceConnectionState !== "checking"
          )
            return;
          checkingPeer = true;
          // Only start the short budget once ICE is actually checking.
          // Do not shorten the host's invitation or interrupt admission.
          if (continuous && firstContactRetry) {
            // The host may have waited minutes for the invitation to be
            // opened. Only a real ICE check starts the first-contact guard.
            notBefore = performance.now() + PAIR_FLOOR_MS;
            directCheck = setTimeout(() => {
              if (!pc) stop("NO_DIRECT_PATH");
            }, 18000);
          }
          onNetwork("ICE_CHECKING");
          sample = setTimeout(async () => {
            if (closed || pc) return;
            try {
              const stats = await this.getStats();
              if (closed || pc) return;
              const pairs = [...stats.values()].filter(
                (item) => item.type === "candidate-pair",
              );
              if (pairs.some((pair) => pair.responsesReceived > 0))
                onNetwork("ICE_REPLY");
              else if (pairs.some((pair) => pair.requestsSent > 0))
                onNetwork("ICE_UNANSWERED");
            } catch {
              // Sampling never authorizes or stops a connection.
            }
          }, 8000);
          // The host can wait ten minutes for an invitation. Once a remote
          // description arrived, time out the direct check like the guest.
          if (role === "host" && waitForInvite) {
            clearTimeout(search);
            search = setTimeout(
              () => stop(pc ? "NO_PATH" : "NO_DIRECT_PATH"),
              MAX_SEARCH_MS,
            );
          }
        });
        this.addEventListener("track", () => stop("NOT_DIRECT"));
        this.addEventListener("connectionstatechange", () => {
          if (this.connectionState === "closed") peers.delete(this);
        });
      }
    }

    room = joinRoom(
      {
        appId: continuous
          ? "spectemus-p2p-video-v" + ROOM_MEDIA_VERSION
          : admission
            ? "spectemus-p2p-video-v3"
            : "spectemus-p2p-probe-v1",
        identity: "none",
        maxUsers: 2,
        maxReceiveBytes: 65536,
        password,
        relayConfig: { urls: [...lease.signals], warnOnRelayFailure: false },
        rtcConfig: { iceServers: [{ urls: lease.stun }] },
        turnConfig: [],
        rtcPolyfill: DirectPeer,
      },
      roomId,
    );
    if (closed) return room.leave();
    room.onPeerJoin(joined);
    room.onPeerLeave(({ peerId: id }) => {
      if (!closed && id === peerId) {
        onNetwork("PEER_LEFT");
        stop("LINK_LOST");
      }
    });
    monitor = setInterval(async () => {
      if (checking || closed) return;
      checking = true;
      try {
        // joined owns first verification, including its provisional pair.
        if (pc && path) await verify();
        else await checkAccess();
      } catch {
        if (!closed) onNetwork("LEASE_CHECK_FAILED");
        stop("ROUTE_CHANGED");
      } finally {
        checking = false;
      }
    }, 1000);
  }
  void begin().catch(() => stop("NO_PATH"));
  return { close: () => stop("CLOSED") };
}
