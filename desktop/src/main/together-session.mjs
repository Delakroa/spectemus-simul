import { createHostEntry, createGuestEntry } from "./p2p-entry.mjs";
import { validGuestName } from "./p2p-admission.mjs";

// A single trusted window can own either role. Closing invalidates every pending
// action, including a late picker result, before the next room becomes available.
export function createTogetherSession({
  connect,
  loadIdentity,
  writeClipboard,
  send,
  deliver,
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
      connect: (opts) => stats.connect(connect, opts),
      publish(state) {
        if (active !== run) return;
        stats.observe(state);
        send({ role, id: run.id, name, ...state });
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
  return { invoke, leave, idle: () => !active };
}
