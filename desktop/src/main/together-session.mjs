import { createHostEntry, createGuestEntry } from "./p2p-entry.mjs";
import { randomUUID } from "node:crypto";
import { validMessage } from "./p2p-conversation.mjs";
import { validGuestName } from "./p2p-admission.mjs";

// A single trusted window can own either role. Closing invalidates every pending
// action, including a late picker result, before the next room becomes available.
export function createTogetherSession({
  connect,
  loadIdentity,
  writeClipboard,
  send,
  deliver,
  conversation,
  stats,
}) {
  let active,
    serial = 0;
  function leave() {
    const old = active;
    active = undefined;
    if (old) stats.leave();
    old?.entry.dispose();
  }
  function select(role, name, recover) {
    if (typeof recover !== "boolean" || active || !validGuestName(name)) return;
    stats.select(role);
    const run = (active = { id: ++serial, role, name, recover });
    const options = {
      env: { SPECTEMUS_P2P_PROBE: "1" },
      together: true,
      connect(opts) {
        const channel = (run.channel = {
          id: randomUUID(),
          permit: opts.permit,
        });
        const wire = stats.connect(connect, {
          ...opts,
          onConversation(kind, data) {
            if (
              active === run &&
              run.channel === channel &&
              opts.permit() &&
              validMessage(kind, data)
            )
              conversation?.(channel.id, kind, data);
          },
        });
        channel.send = wire.converse;
        return wire;
      },
      publish(state) {
        if (active !== run) return;
        stats.observe(state);
        send({
          role,
          id: run.id,
          name,
          ...state,
          socialId:
            state.connection.phase === "ADMITTED" ? run.channel?.id : undefined,
        });
      },
      deliver(...args) {
        if (active === run) deliver(...args);
      },
    };
    run.entry =
      role === "host"
        ? createHostEntry({ ...options, loadIdentity, writeClipboard })
        : createGuestEntry(options);
    return run;
  }
  function wait(run) {
    if (active !== run) return;
    const { inviteId, phase } = run.entry.snapshot();
    if (phase === "ready" && inviteId) run.entry.wait(inviteId, run.recover);
  }
  async function invoke(cmd, id, ...args) {
    if (cmd === "create" && id === 0 && args.length === 2) {
      const run = select("host", args[0], args[1]);
      if (!run) return false;
      await run.entry.start();
      wait(run);
      return true;
    }
    if (cmd === "join" && id === 0 && args.length === 3) {
      const [link, name] = args;
      if (typeof link !== "string" || link.length > 800) return false;
      const run = select("guest", name, args[2]);
      if (!run) return false;
      run.entry.preview(link, name);
      return true;
    }
    const run = active;
    if (!run || id !== run.id) return false;
    const entry = run.entry;
    if (cmd === "chat" || cmd === "voice") {
      const ch = run.channel;
      if (
        args.length !== 2 ||
        !ch ||
        ch.id !== args[0] ||
        !ch.permit() ||
        !validMessage(cmd, args[1])
      )
        return false;
      return (
        (await ch.send?.(cmd, args[1])) === true &&
        active === run &&
        ch === run.channel &&
        ch.permit()
      );
    }
    if (cmd === "leave" && !args.length) {
      leave();
      return true;
    }
    if (cmd === "failVideo" && args.length === 1)
      return entry.failVideo(args[0]);
    if (
      cmd === "confirmRoute" &&
      args.length === 1 &&
      typeof args[0] === "string"
    )
      return entry.confirmRoute(args[0]);
    if (run.role === "host") {
      if (cmd === "failVideo" && args.length === 2 && args[1] === "CONGESTION")
        return entry.failVideo(...args);
      if (cmd === "copy" && args.length === 1) return entry.copy(args[0]);
      if (cmd === "qr" && args.length === 1) return entry.qr(args[0]);
      if (cmd === "decide" && args.length === 2) return entry.decide(...args);
      if (cmd === "sendPart" && (args.length === 3 || args.length === 4)) {
        const receipt = await entry.sendPart(...args);
        // The rejected send can reach the player before React commits the
        // recovery screen. This is a pause signal, never an acknowledgement.
        if (
          !receipt &&
          active === run &&
          entry.snapshot().connection.phase === "RECOVERING"
        )
          return { recovering: true };
        return receipt;
      }
      if (cmd === "retry" && !args.length) {
        wait(run);
        return true;
      }
      if (cmd === "renew" && args.length === 1) {
        const { inviteId, phase, connection } = entry.snapshot();
        if (
          !["ready", "expired"].includes(phase) ||
          args[0] !== inviteId ||
          connection.phase === "PENDING"
        )
          return false;
        entry.issue(args[0]);
        wait(run);
        return true;
      }
    } else {
      if (cmd === "confirm" && args.length === 1)
        return entry.confirm(args[0], run.recover);
      if (cmd === "appended" && args.length === 3)
        return entry.appended(...args);
    }
    return false;
  }
  return {
    invoke,
    leave,
    idle: () => !active,
    admitted: (id, socialId) =>
      !!active &&
      active.id === id &&
      !!active.channel &&
      active.channel.id === socialId &&
      active.channel.permit(),
  };
}
