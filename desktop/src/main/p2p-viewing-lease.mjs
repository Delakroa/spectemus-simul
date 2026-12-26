// Main-only. One lease per attempt; no peer-provided timestamp or renewal RPC.
export const VIEWING_LIMIT_MS = 3600_000;
const IDLE_MS = 60_000;

export function createViewingLease(
  expire,
  wall = Date.now,
  monotonic = () => performance.now(),
) {
  const started = wall();
  let time = 0,
    tick = monotonic();
  let until = IDLE_MS,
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
    progress() {
      const time = elapsed();
      if (!valid(time)) return false;
      until = Math.min(VIEWING_LIMIT_MS, time + IDLE_MS);
      return true;
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
