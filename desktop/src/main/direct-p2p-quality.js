// One encoder throughout. Measure whole recorder slices, not individual
// 48 KiB wire packets: a keyframe can span more than one round trip.
function createDirectQuality(video, full = false) {
  const profiles = [
    { width: 320, height: 180, fps: 9 },
    { width: 640, height: 360, fps: 15 },
    { width: 1280, height: 720, fps: 24 },
  ];
  if (full) profiles.push({ width: 1920, height: 1080, fps: 24 });
  let manual;
  const ceiling = profiles.findLastIndex(
    (p) => video.videoWidth >= p.width && video.videoHeight >= p.height,
  );
  const max = Math.max(0, ceiling);
  const recent = [];
  let encoded = 0;
  let level = Math.min(1, max);
  let slow = 0,
    clean = 0,
    since = 0,
    validFrom = 0;
  function reset() {
    slow = clean = 0;
    since = 0;
    validFrom = performance.now();
  }
  function stalled(capturedAt, now) {
    if (
      video.paused ||
      video.seeking ||
      capturedAt < validFrom ||
      now - capturedAt < 580
    )
      return false;
    // A single late slice can be a large keyframe, not an exhausted link.
    level = full && now - capturedAt < 1300 ? Math.max(0, level - 1) : 0;
    reset();
    return true;
  }
  return {
    get profile() {
      return profiles[manual ?? level];
    },
    reset,
    choose(height) {
      if (height === 0) {
        manual = undefined;
        reset();
        return true;
      }
      const requested = profiles.findIndex((p) => p.height === height);
      if (!full || requested < 1 || requested > max) return false;
      manual = requested;
      level = requested;
      reset();
      return true;
    },
    get selectable() {
      return profiles.slice(1, max + 1).map((p) => p.height);
    },
    stalled,
    // Stay below the rolling allowance even if receipts are instantaneous.
    produced(size, now) {
      while (recent.length && recent[0].at <= now - 10000)
        encoded -= recent.shift().size;
      recent.push({ at: now, size });
      encoded += size;
      if (full) {
        if (encoded > 4100 * 1024) {
          level = Math.min(level, 1);
          reset();
        }
        return;
      }
      if (encoded > 912 * 1024) {
        level = Math.min(level, encoded > 976 * 1024 ? 0 : 1);
        reset();
      }
    },
    sample({ sentAt, capturedAt, now, size }) {
      const latency = now - capturedAt;
      const delivery = now - sentAt;
      if (
        capturedAt < validFrom ||
        video.paused ||
        video.seeking ||
        stalled(capturedAt, now)
      )
        return;
      slow = latency >= 390 ? slow + 1 : 0;
      if (slow >= 2) {
        level = Math.max(0, level - 1);
        reset();
        return;
      }
      // Small, quick ACKs alone do not prove enough headroom to step up.
      const rate = full && level >= 2 ? 3000 : 850;
      if (
        level === max ||
        latency > (full ? 310 : 235) ||
        size * 8 < delivery * rate
      ) {
        clean = since = 0;
        return;
      }
      if (clean === 0) since = now;
      clean++;
      if (
        clean >= 12 &&
        now - since >= (level === 0 ? 5000 : level === 2 ? 8500 : 6500)
      ) {
        level++;
        reset();
      }
    },
  };
}
