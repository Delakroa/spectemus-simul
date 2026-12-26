import { isIP } from "node:net";

// Main owns this decision. No address, route or consent comes from an invitation.
export const P2P_NOTICE =
  "Узлы знакомства и STUN увидят сетевые данные, включая ваш IP. Проверяем только прямую связь. Файл, камера и микрофон не используются.";

export function createProbeAccess({
  env = process.env,
  consent,
  expiresAt,
  observeRoute,
  now = Date.now,
  lease,
}) {
  if (
    env.SPECTEMUS_P2P_PROBE !== "1" ||
    consent !== true ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now() ||
    typeof observeRoute !== "function"
  )
    return null;

  // The wire sees only the immutable outer bound. The shorter admission
  // deadline is enforced in main, including across asynchronous lookups.
  const deadline = Math.min(
    lease ? lease.hardDeadline : now() + 60_000,
    expiresAt,
  );
  const expired = () => now() >= deadline || (lease && !lease.active());
  let initial,
    closed = false;
  function close() {
    closed = true;
  }
  async function check(peerAddress) {
    if (closed || expired()) {
      close();
      return null;
    }
    try {
      const current = await observeRoute(peerAddress);
      if (
        closed ||
        expired() ||
        !current ||
        current.verified !== true ||
        typeof current.vpn !== "boolean" ||
        typeof current.signature !== "string" ||
        !current.signature ||
        !Array.isArray(current.addresses) ||
        !current.addresses.length ||
        current.addresses.length > 32 ||
        !current.addresses.every((ip) => typeof ip === "string" && isIP(ip)) ||
        (lease && !lease.pinRoute(current.vpn))
      ) {
        close();
        return null;
      }
      const addresses = [...current.addresses].sort();
      const identity = JSON.stringify([
        current.signature,
        current.vpn,
        addresses,
      ]);
      initial ??= identity;
      if (identity !== initial) {
        close();
        return null;
      }
      return { deadline, addresses };
    } catch {
      close();
      return null;
    }
  }
  return { check, close };
}
