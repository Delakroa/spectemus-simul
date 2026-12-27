// Main-only. One lease per attempt; no peer-provided timestamp or renewal RPC.
export const VIEWING_LIMIT_MS = 3600_000;
const IDLE_MS = 60_000;

export function createViewingLease(
  expire,
  wall = Date.now,
  monotonic = () => performance.now(),
  waitForInvite = false,
) {
  const started = wall();
  let time = 0,
    tick = monotonic();
  let until = waitForInvite ? 600_000 : IDLE_MS,
    startedViewing = false,
    requireVpn = false,
    closed = false,
    timer;
  function elapsed() {
    const next = monotonic();
    time = Math.max(wall() - started, time + Math.max(0, next - tick));
    tick = next;
    return time;
  }
  function valid(time) {
    if (time >= until) closed = true;
    return !closed;
  }
  function extend(time, duration) {
    const next = Math.min(VIEWING_LIMIT_MS, time + duration);
    if (next < until) {
      clearTimeout(timer);
      timer = setTimeout(check, Math.ceil(next - time));
      timer.unref();
    }
    until = next;
  }
  function check() {
    const time = elapsed();
    if (!valid(time)) return expire();
    // Only reschedule when the previous deadline arrives, not on every frame.
    timer = setTimeout(check, Math.ceil(until - time));
    timer.unref();
  }
  check();
  return {
    hardDeadline: started + VIEWING_LIMIT_MS,
    get requireVpn() {
      return requireVpn;
    },
    pinRoute(vpn) {
      if (requireVpn && !vpn) return false;
      if (vpn) requireVpn = true;
      return true;
    },
    active: () => valid(elapsed()),
    admitted() {
      const time = elapsed();
      if (!valid(time)) return false;
      // One grace period for choosing the movie. Reconnect cannot renew it.
      if (!startedViewing) extend(time, 300_000);
      startedViewing = true;
      return true;
    },
    progress() {
      const time = elapsed();
      if (!valid(time)) return false;
      extend(time, IDLE_MS);
      return true;
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
