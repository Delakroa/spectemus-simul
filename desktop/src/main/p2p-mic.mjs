// A UI click arms exactly one request for this document and admission.
// A permission *check* does not consume that request.
export function createMicAccess(
  wc,
  page,
  admitted,
  now = () => performance.now(),
) {
  let mic;
  function allowed(sender, permission) {
    return (
      permission === "media" &&
      sender === wc &&
      !wc.isDestroyed() &&
      wc.getURL() === page &&
      !!mic &&
      now() < mic.until &&
      admitted(mic.id, mic.socialId)
    );
  }
  return {
    arm(id, ...args) {
      mic = undefined;
      if (args.length !== 1 || !admitted(id, args[0])) return false;
      mic = { id, socialId: args[0], until: now() + 8000 };
      return true;
    },
    check(sender, permission, _origin, details) {
      return details?.mediaType === "audio" && allowed(sender, permission);
    },
    request(sender, permission, cb, details) {
      const ok =
        details?.isMainFrame === true &&
        Array.isArray(details.mediaTypes) &&
        details.mediaTypes.length === 1 &&
        details.mediaTypes[0] === "audio" &&
        allowed(sender, permission);
      mic = undefined;
      cb(ok);
    },
  };
}
