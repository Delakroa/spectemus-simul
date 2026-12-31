import { randomUUID } from "node:crypto";
import { createVideoGate, createVideoBudget } from "./p2p-video-gate.mjs";
import { ROOM_MEDIA_VERSION } from "./p2p-video-packet.mjs";
import { createViewingLease, createRoomLease } from "./p2p-viewing-lease.mjs";
import { createP2pHostRoom } from "./p2p-host-room.mjs";
import { parseP2pInvitation, p2pDiscovery } from "./p2p-invite.mjs";
import { createAdmission, validGuestName } from "./p2p-admission.mjs";
import { exact } from "./direct-guest-protocol.mjs";

// A wire belongs to one attempt. Late callbacks (including an old click on
// "Approve") must not approve or tear down its successor.
function controller({
  env,
  connect,
  publish,
  snapshot,
  deliver,
  roomOpen = () => true,
  together = false,
}) {
  let current,
    connection = { phase: "OFF" },
    disposed = false;
  function notify() {
    if (disposed) return;
    try {
      if (current?.session.guestName && connection.phase === "RECOVERING")
        connection = { ...connection, name: current.session.guestName };
      publish(snapshot());
    } catch {
      disposed = true;
      stop();
    }
  }
  function stop(reason = "OFF") {
    const old = current;
    const departing =
      reason === "OFF" &&
      connection.phase === "ADMITTED" &&
      (together || old?.session.recover);
    current = undefined;
    connection = { phase: reason };
    clearTimeout(old?.retry);
    old?.session.recovery?.close();
    old?.media?.close();
    if (departing && old.wire?.leave?.()) return;
    old?.session.lease.close();
    old?.wire?.close();
  }
  function start(config, bind, recover) {
    if (disposed || current) return;
    const session = {
      recover,
      role: config.role,
      budget: createVideoBudget(
        undefined,
        together,
        together ? ROOM_MEDIA_VERSION : 3,
      ),
      attempts: 0,
    };
    const waitForInvite = together && config.role === "host";
    const expire = () => {
      if (current?.session !== session) return;
      stop(connection.phase === "RECOVERING" ? "RECOVERY_TIMEOUT" : "TIMEOUT");
      notify();
    };
    session.lease = together
      ? createRoomLease(expire, waitForInvite)
      : createViewingLease(expire);
    launch(
      session,
      waitForInvite ? { ...config, waitForInvite } : config,
      bind,
      false,
    );
  }
  function launch(session, config, bind, resuming, approvedPath) {
    const run = { session };
    const { lease } = session;
    function active() {
      return (
        current === run &&
        connection.phase === "ADMITTED" &&
        lease.active() &&
        roomOpen() &&
        current === run
      );
    }
    run.interrupt = () => onClose("LINK_LOST");
    current = run;
    connection = {
      phase: resuming ? "RECOVERING" : "SEARCHING",
      ...(session.retried && !resuming && { retrying: true }),
    };
    notify();
    if (current !== run) return;
    // Only the OS observer in main supplies this value. Never send the
    // signature or the adapter details to either renderer or the peer.
    function authorizePath(signature) {
      if (current !== run || !lease.active() || !signature) return false;
      if (
        !session.path ||
        session.path === signature ||
        approvedPath === signature
      ) {
        session.path = signature;
        return true;
      }
      if (!resuming || !together || connection.phase !== "RECOVERING")
        return false;
      // Discard the failed wire. A click authorizes exactly this snapshot;
      // the new wire re-reads the path before doing any external lookup.
      const requestId = randomUUID();
      const waiting = {
        session,
        confirmRoute(id) {
          if (
            current !== waiting ||
            id !== requestId ||
            !lease.active() ||
            !roomOpen() ||
            current !== waiting
          )
            return false;
          // The user may have re-enabled their previous VPN. Pin only
          // the route we actually observe, never a third path.
          launch(session, config, bind, true, signature);
          return true;
        },
      };
      current = waiting;
      connection = { phase: "RECOVERING", routeRequestId: requestId };
      notify();
      run.wire?.close();
      return false;
    }
    function onClose(reason) {
      if (current !== run) return;
      // One fresh socket pair, only before binding, with the original lease,
      // invitation and approved interface. Never retry a security rejection.
      if (
        reason === "NO_DIRECT_PATH" &&
        together &&
        session.recover &&
        !resuming &&
        !session.retried &&
        !run.auth &&
        lease.active()
      ) {
        session.retried = true;
        const waiting = { session };
        current = waiting;
        run.wire?.close();
        connection = { phase: "SEARCHING", retrying: true };
        notify();
        if (current !== waiting) return;
        waiting.retry = setTimeout(() => {
          if (current !== waiting) return;
          if (!lease.active()) {
            stop("TIMEOUT");
            notify();
            return;
          }
          launch(session, { ...config, waitForInvite: false }, bind, false);
        }, 750);
        waiting.retry.unref();
        return;
      }
      const declined = connection.phase === "DECLINED";
      const transient =
        [
          "LINK_LOST",
          "ROUTE_CHANGED",
          "NO_PATH",
          "NO_DIRECT_PATH",
          "NO_PEER_ROUTE",
          "NOT_DIRECT",
        ].includes(reason) ||
        (resuming && reason === "DENIED");
      if (
        transient &&
        (together || session.playing) &&
        session.recovery &&
        session.attempts < 8 &&
        lease.active() &&
        roomOpen() &&
        current === run
      ) {
        if (together && !lease.recovering()) {
          stop("RECOVERY_TIMEOUT");
          notify();
          return;
        }
        const waiting = { session };
        current = waiting;
        connection = { phase: "RECOVERING" };
        // Publish the pause before settling the previous renderer's pending send.
        notify();
        run.media?.close();
        run.wire?.close();
        if (current !== waiting) return;
        const attempt = session.attempts++;
        const delay =
          together && session.playing && attempt === 0
            ? 250
            : Math.min(8000, 750 * 2 ** attempt);
        waiting.retry = setTimeout(() => {
          if (current !== waiting) return;
          if (!lease.active() || !roomOpen()) {
            if (current === waiting) {
              stop(together ? "RECOVERY_TIMEOUT" : "TIMEOUT");
              notify();
            }
            return;
          }
          if (current !== waiting) return;
          launch(
            session,
            { role: session.role, ...session.recovery.discovery },
            session.recovery.bind,
            true,
          );
        }, delay);
        waiting.retry.unref();
        return;
      }
      if (current !== run) return;
      stop(declined ? "DECLINED" : reason);
      notify();
    }
    function exchange(command) {
      if (current !== run || !lease.active()) throw Error("CLOSED");
      let reply;
      if (
        exact(command, ["kind", "binding"]) &&
        command.kind === "bind" &&
        !run.auth
      ) {
        run.auth = bind(command.binding);
        reply = run.auth.hello;
      } else if (
        exact(command, ["kind", "data"]) &&
        command.kind === "frame" &&
        run.auth
      ) {
        reply = run.auth.receive(command.data);
      } else if (
        exact(command, ["kind"]) &&
        command.kind === "decision" &&
        run.choice
      ) {
        const { id, accepted } = run.choice;
        run.choice = undefined;
        reply = run.auth.decide(id, accepted);
        if (!reply) throw Error("DENIED");
      } else throw Error("DENIED");
      if (current !== run) throw Error("CLOSED");
      connection = run.auth.snapshot();
      if (connection.phase === "ADMITTED") {
        if (!active()) throw Error("EXPIRED");
        if (together && !lease.admitted()) throw Error("EXPIRED");
        if (together && session.role === "host") {
          if (!resuming) session.guestName = connection.name;
          else connection = { ...connection, name: session.guestName };
        }
        if (session.recover && !resuming)
          session.recovery = run.auth.recovery();
        function prepareMovie(offset) {
          run.media = createVideoGate({
            continuous: together,
            offset,
            onComplete(next) {
              if (!together || !active()) return;
              prepareMovie(next);
              notify();
            },
            role: config.role,
            active,
            budget: session.budget,
            progress(displayed) {
              if (!active() || !lease.progress()) return false;
              session.playing = true;
              if (!together || displayed > 0) session.attempts = 0;
              return true;
            },
            onEnd: () => {
              session.playing = false;
            },
            post: (frame) => run.wire.post(frame),
            deliver,
            abort: onClose,
          });
          connection = { ...connection, mediaId: run.media.id };
        }
        prepareMovie(0);
        run.wire.enableMedia();
      }
      notify();
      if (current !== run) throw Error("CLOSED");
      if (connection.phase === "DECLINED" && config.role === "host")
        setImmediate(() => {
          if (current === run) run.wire.close();
        });
      return reply;
    }
    try {
      run.wire = connect({
        authorizePath,
        config: together
          ? {
              ...config,
              continuous: true,
              resuming,
              firstContactRetry: session.recover && !resuming,
            }
          : config,
        lease,
        env,
        onClose,
        exchange,
        permit: () => active() && !!run.media,
        receive: (frame) => active() && run.media?.receive(frame) === true,
      });
      if (current !== run) run.wire.close();
    } catch {
      onClose("DENIED");
    }
  }
  return {
    active: () => !!current,
    confirmRoute: (id) => current?.confirmRoute?.(id) ?? false,
    send: (...args) => current?.media?.send(...args) ?? false,
    appended: (...args) => current?.media?.appended(...args) ?? false,
    failVideo(id, reason) {
      if (current?.media && id === current.media.id) {
        if (
          together &&
          reason === "CONGESTION" &&
          current.session.role === "host"
        )
          return current.interrupt();
        stop("MEDIA_FAILED");
        notify();
      }
    },
    state: () => connection,
    start,
    stop,
    notify,
    dispose() {
      disposed = true;
      stop();
    },
    decide(id, accepted) {
      if (
        !current ||
        current.choice ||
        connection.phase !== "PENDING" ||
        id !== connection.requestId ||
        typeof accepted !== "boolean"
      )
        return;
      current.choice = { id, accepted };
      current.wire.decide();
    },
  };
}

export function createHostEntry(options) {
  let roomState;
  function snapshot() {
    return { ...roomState, connection: session.state() };
  }
  const session = controller({
    ...options,
    snapshot,
    roomOpen: () => room.snapshot().phase === "used",
  });
  const room = createP2pHostRoom({
    ...options,
    publish: (next) => {
      if (
        next.phase !== "used" &&
        (next.inviteId !== roomState.inviteId ||
          ["idle", "closed", "failed", "creating"].includes(next.phase))
      )
        session.stop();
      roomState = next;
      session.notify();
    },
  });
  roomState = room.snapshot();
  return {
    start: room.start,
    confirmRoute: session.confirmRoute,
    issue: room.issue,
    revoke: room.revoke,
    copy: room.copy,
    qr: room.qr,
    stop: room.stop,
    decide: session.decide,
    sendPart: session.send,
    failVideo: session.failVideo,
    snapshot() {
      roomState = room.snapshot();
      return snapshot();
    },
    wait(id, recover = false) {
      if (session.active()) return;
      const credentials = room.discovery(id);
      if (credentials)
        session.start(
          { role: "host", ...credentials },
          (binding) => room.bind(id, binding),
          recover === true,
        );
    },
    cancel() {
      session.stop();
      session.notify();
    },
    dispose() {
      session.dispose();
      room.dispose();
    },
  };
}

export function createGuestEntry(options) {
  let pending,
    phase = "input",
    timer,
    disposed = false;
  function snapshot() {
    return {
      phase,
      reviewId: pending?.id,
      hostFingerprint: pending?.hostFingerprint,
      connection: session.state(),
    };
  }
  const session = controller({ ...options, snapshot });
  function reset(next = "input") {
    clearTimeout(timer);
    pending = undefined;
    session.stop();
    phase = next;
    session.notify();
  }
  return {
    snapshot,
    confirmRoute: session.confirmRoute,
    appended: session.appended,
    failVideo: session.failVideo,
    preview(link, name) {
      if (disposed || session.active()) return;
      if (!validGuestName(name)) return reset("badName");
      try {
        const { hostFingerprint, expiresAt, mediaVersion } =
          parseP2pInvitation(link);
        if (
          mediaVersion !== (options.together ? ROOM_MEDIA_VERSION : undefined)
        )
          return reset("incompatible");
        clearTimeout(timer);
        pending = { id: randomUUID(), link, name, hostFingerprint };
        phase = "review";
        timer = setTimeout(
          () => reset("expired"),
          Math.max(0, expiresAt * 1000 - Date.now()),
        );
        timer.unref();
        session.notify();
      } catch (error) {
        reset(error?.message === "P2P_INVITE_INACTIVE" ? "expired" : "invalid");
      }
    },
    confirm(id, recover = false) {
      if (disposed || !pending || pending.id !== id) return;
      const { link, hostFingerprint, name } = pending;
      pending = undefined;
      clearTimeout(timer);
      try {
        const invite = parseP2pInvitation(link, {
          expectedHostFingerprint: hostFingerprint,
        });
        phase = "connecting";
        session.start(
          { role: "guest", ...p2pDiscovery(invite) },
          (binding) => createAdmission({ invite, binding, name }),
          recover === true,
        );
      } catch {
        reset("expired");
      }
    },
    stop() {
      reset();
    },
    dispose() {
      disposed = true;
      session.dispose();
      reset();
    },
  };
}
