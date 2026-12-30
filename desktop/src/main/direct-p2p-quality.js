// One encoder throughout. Measure whole recorder slices, not individual
// 48 KiB wire packets: a keyframe can span more than one round trip.
function createDirectQuality(video, full = false, monitor) {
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
  let level = Math.min(full ? 2 : 1, max);
  let baseline,
    nextProbe = 0,
    poor = 0,
    retryAt = 0;
  const measured =
    full && monitor?.getVideoPlaybackQuality && video.getVideoPlaybackQuality;
  let healthy = !measured;
  let slow = 0,
    clean = 0,
    since = 0,
    validFrom = 0;
  function reset() {
    slow = clean = 0;
    baseline = undefined;
    poor = 0;
    healthy = !measured;
    since = 0;
    validFrom = performance.now();
  }
  // A starved encoder produces *less* network pressure. The host monitor
  // decodes the very same acknowledged WebM as the guest, a buffer behind.
  // Compare only like-sized, playing intervals; never downgrade twice on
  // buffered frames from the previous profile.
  function observe(now) {
    if (!measured || now < nextProbe) return;
    nextProbe = now + 1000;
    if (
      video.paused ||
      video.seeking ||
      video.ended ||
      monitor.paused ||
      monitor.seeking ||
      monitor.ended ||
      monitor.readyState < 2 ||
      monitor.videoHeight !== profiles[level].height
    ) {
      baseline = undefined;
      poor = 0;
      healthy = false;
      return;
    }
    const q = monitor.getVideoPlaybackQuality();
    const last = baseline;
    baseline = {
      now,
      input: video.getVideoPlaybackQuality().totalVideoFrames,
      output: q.totalVideoFrames - q.droppedVideoFrames,
      time: monitor.currentTime,
    };
    if (
      !last ||
      now - last.now > 2500 ||
      baseline.time <= last.time ||
      baseline.time - last.time > (now - last.now) * 0.0012 ||
      baseline.output < last.output ||
      baseline.input <= last.input
    ) {
      poor = 0;
      healthy = false;
      return;
    }
    const expected = Math.min(
      profiles[level].fps,
      ((baseline.input - last.input) * 1000) / (now - last.now),
    );
    const fps = (baseline.output - last.output) / (baseline.time - last.time);
    healthy = fps >= expected * 0.75;
    if (healthy || level <= 1) {
      poor = 0;
      return;
    }
    if (++poor < 2) return;
    level--;
    retryAt = now + 20000;
    reset();
  }
  function stalled(capturedAt, now) {
    if (
      video.paused ||
      video.seeking ||
      capturedAt < validFrom ||
      now - capturedAt < (full ? 1350 : 580)
    )
      return false;
    // A single late slice can be a large keyframe, not an exhausted link.
    level = full ? Math.max(Math.min(1, max), level - 1) : 0;
    reset();
    return true;
  }
  return {
    observe,
    get profile() {
      return profiles[level];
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
      if (full) {
        // With independent in-flight parts, RTT is not the time to pump
        // the next slice. Measure actual pressure: credit starvation or
        // a growing backlog sustained over several recorder intervals.
        const late = sentAt - capturedAt > 250 || latency > 950;
        slow = late ? slow + 1 : 0;
        if (slow >= 3) {
          level = Math.max(Math.min(1, max), level - 1);
          reset();
          return;
        }
        if (late || !healthy || now < retryAt || level >= (manual ?? max)) {
          clean = since = 0;
          return;
        }
        if (!clean++) since = now;
        if (clean >= 12 && now - since >= 5500) {
          level++;
          reset();
        }
        return;
      }
      slow = latency >= 390 ? slow + 1 : 0;
      if (slow >= 2) {
        level = Math.max(0, level - 1);
        reset();
        return;
      }
      // Small, quick ACKs alone do not prove enough headroom to step up.
      const rate = 850;
      if (level === max || latency > 235 || size * 8 < delivery * rate) {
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
