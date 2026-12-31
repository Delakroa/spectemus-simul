// Only the local Chromium MediaRecorder stream, never a user file or data
// received from a peer. Walk element boundaries: compressed bytes can contain
// any of the same markers. Keep at most a header across packet boundaries.
// An unfamiliar encoding disables this early signal, not the movie.
function localVideoCounter() {
  const header = new Uint8Array(16);
  let length = 0,
    skip = 0,
    disabled = false,
    number,
    type,
    video;
  let frames = 0,
    pendingVideo = false;
  function read(bytes) {
    for (let i = 0; i < bytes.length && !disabled;) {
      if (skip) {
        const take = Math.min(skip, bytes.length - i);
        skip -= take;
        if (!skip && pendingVideo) {
          frames++;
          pendingVideo = false;
        }
        i += take;
        continue;
      }
      header[length++] = bytes[i++];
      const idWidth = Math.clz32(header[0]) - 23;
      if (idWidth > 4) return (disabled = true);
      if (length <= idWidth) continue;
      const width = Math.clz32(header[idWidth]) - 23;
      if (width > 8) return (disabled = true);
      const start = idWidth + width;
      if (length < start) continue;
      let id = 0;
      for (let j = 0; j < idWidth; j++) id = id * 256 + header[j];
      let size = header[idWidth] & (255 >> width);
      for (let j = idWidth + 1; j < start; j++) size = size * 256 + header[j];
      // Segment, Tracks, TrackEntry and Cluster contain the elements of
      // interest. The segment and clusters may have unknown sizes.
      if (
        id === 0x18538067 ||
        id === 0x1654ae6b ||
        id === 0xae ||
        id === 0x1f43b675
      ) {
        if (id === 0xae) number = type = undefined;
        length = 0;
        continue;
      }
      if (!Number.isSafeInteger(size) || size > 2 * 1024 * 1024 || id === 0xa0)
        return (disabled = true);
      if (id === 0xd7 || id === 0x83) {
        if (size !== 1) return (disabled = true);
        if (length === start) continue;
        if (id === 0xd7) number = header[start];
        else type = header[start];
        if (type === 1 && number) video = number;
      } else if (id === 0xa3) {
        if (!video || video > 127 || size <= 4) return (disabled = true);
        if (length < start + 4) continue;
        if (!(header[start] & 128) || header[start + 3] & 6)
          return (disabled = true);
        pendingVideo = (header[start] & 127) === video;
      }
      skip = size - (length - start);
      length = 0;
    }
  }
  return (bytes) => {
    read(bytes);
    return disabled ? undefined : frames;
  };
}

// One encoder throughout. Measure whole recorder slices, not individual
// 48 KiB wire packets: a keyframe can span more than one round trip.
function createDirectQuality(video, full = false, monitor, resuming = false) {
  const warmupUntil = resuming ? performance.now() + 4500 : -Infinity;
  let warmupDrop = false;
  let awaitingFirstReceipt = full && !resuming;
  const profiles = [
    { width: 320, height: 180, fps: 9 },
    { width: 640, height: 360, fps: 15 },
    { width: 1280, height: 720, fps: 24 },
  ];
  if (full) profiles.push({ width: 1920, height: 1080, fps: 24 });
  let manual;
  let hdUntil = 0;
  let lastAutoFailure = -Infinity,
    autoRetryAt = 0;
  const ceiling = profiles.findLastIndex(
    (p) => video.videoWidth >= p.width && video.videoHeight >= p.height,
  );
  const max = Math.max(0, ceiling);
  const cores = globalThis.navigator?.hardwareConcurrency;
  const smallHost = Number.isInteger(cores) && cores > 0 && cores <= 4;
  const recent = [];
  let encoded = 0;
  let level = Math.min(full ? 2 : 1, max);
  let baseline,
    lastPlayback,
    playingUntil = -Infinity,
    nextProbe = 0,
    poor = 0,
    retryFullAt = 0,
    retryHDAt = 0;
  const measured =
    full && monitor?.getVideoPlaybackQuality && video.getVideoPlaybackQuality;
  const countVideo = measured && localVideoCounter();
  let sliceBaseline, sparseSince, smoothHDFrom;
  let healthy = !measured;
  let slow = 0,
    clean = 0,
    since = 0,
    recorderFrom = 0,
    validFrom = 0;
  let drawStart,
    draws = 0,
    lateDraws = 0,
    strained = false,
    captureReady = true,
    requireHeadroom = false,
    steadyWindows = 0;
  function reset() {
    sliceBaseline = sparseSince = smoothHDFrom = undefined;
    slow = clean = 0;
    baseline = undefined;
    lastPlayback = undefined;
    playingUntil = -Infinity;
    poor = 0;
    healthy = !measured;
    since = 0;
    drawStart = undefined;
    strained = false;
    steadyWindows = 0;
    captureReady = !requireHeadroom || !!manual;
    validFrom = performance.now();
    recorderFrom = validFrom;
  }
  // The monitor is several seconds behind capture. Count actual drawing
  // opportunities, not decoded source frames or network acknowledgements.
  // Leave headroom in Auto. A requested 1080p can tolerate a smaller margin.
  function capture(now, held, lateness = 0) {
    if (
      !full ||
      max < 3 ||
      level < 2 ||
      held ||
      video.paused ||
      video.seeking ||
      video.ended ||
      video.readyState < 2
    ) {
      drawStart = undefined;
      strained = false;
      steadyWindows = 0;
      if (level === 2) captureReady = false;
      return;
    }
    if (drawStart === undefined) {
      drawStart = now;
      draws = lateDraws = 0;
      captureReady = false;
      return;
    }
    draws++;
    const target = profiles[level].fps;
    if (lateness >= 500 / target) lateDraws++;
    const elapsed = now - drawStart;
    if (elapsed < 3000) return;
    // Measure at 720p as well. A fast ACK cannot earn another upgrade
    // when even the lower profile misses its drawing budget. Round the
    // fractional wall clock so an exact 20 or 22.5 fps stays on its side.
    const fps = Math.round((draws * 1000000) / elapsed) / 1000;
    // After an overloaded Full HD capture, 23 draws/s at HD repeatedly
    // pushed a busy host back over budget. Require three consecutive
    // near-24 Hz windows at HD before starting another Auto upgrade.
    // Only on a manual cold restart, two such windows may run in parallel
    // with the cooldown. Playback, reserve and ACK gates still apply.
    if (
      level === 2 &&
      requireHeadroom &&
      (!manual || (warmupDrop && now < retryFullAt))
    ) {
      steadyWindows = fps >= 23.5 ? steadyWindows + 1 : 0;
      captureReady = steadyWindows >= (manual ? 2 : 3);
    } else captureReady = fps >= (manual ? 21 : 23);
    // Repeated half-frame delays can consume the margin even
    // while the average is still acceptable. Require both a shortfall
    // and at least two such delays per second for two full windows.
    const tight = fps < target - 0.5 && lateDraws >= 6;
    // Leave two frames/s for decoding and presentation on a constrained
    // host only if even the HD warmup misses its budget. Per movie only.
    if (level === 2 && tight && smallHost) profiles[3].fps = 22;
    if (
      level === 3 &&
      (fps < (manual ? 20 : target - 1.5) || (!manual && tight && strained))
    ) {
      backOffEncoder(now);
    } else {
      strained = level === 3 && tight;
      drawStart = now;
      draws = lateDraws = 0;
    }
  }
  function backOffEncoder(now) {
    warmupDrop = level === 3 && manual === 3 && now < warmupUntil;
    if (level === 3) {
      requireHeadroom = true;
      hdUntil = now + (manual ? 5800 : 7400);
      // Some hosts can sustain 24 Hz at HD but never at Full HD. Do
      // not probe every 26 s in a long movie; leave manual selection
      // and the recovery from 360p to HD independent of this cooldown.
      if (!manual) {
        if (now - lastAutoFailure < 60000) autoRetryAt = now + 90000;
        lastAutoFailure = now;
      }
    }
    // A later network stall can drop HD to 360p. Cool down only the
    // encoder profile that failed, not the healthy intermediate step.
    if (level === 3) retryFullAt = now + 20000;
    else {
      retryHDAt = now + 20000;
      profiles[1].fps = 15;
    }
    level--;
    reset();
  }
  // Capture and ACKs may both be smooth while the encoder drops most
  // pictures. Compare consecutive recorder slices, not network throughput.
  function recorded(bytes, at, last) {
    if (!countVideo) return;
    const frames = countVideo(bytes);
    if (frames === undefined) {
      sliceBaseline = sparseSince = smoothHDFrom = undefined;
      return;
    }
    if (!last) return;
    const now = performance.now();
    if (
      level < 2 ||
      at < validFrom ||
      now - at > 250 ||
      video.paused ||
      video.seeking ||
      video.ended ||
      video.readyState < 2
    ) {
      sliceBaseline = sparseSince = smoothHDFrom = undefined;
      return;
    }
    const input = video.getVideoPlaybackQuality().totalVideoFrames;
    const first = sliceBaseline;
    sliceBaseline = { at, frames, input };
    if (!first) return;
    const elapsed = at - first.at;
    if (level === 2) {
      if (
        elapsed >= 250 &&
        elapsed <= 900 &&
        frames - first.frames >= elapsed * 0.018
      )
        smoothHDFrom ??= first.at;
      else smoothHDFrom = undefined;
      return;
    }
    // A single late callback (or a brief burst) is inconclusive. Require
    // sustained, consecutive slices below half rate from a moving source.
    if (
      elapsed < 250 ||
      elapsed > 900 ||
      input - first.input < elapsed * 0.018 ||
      frames - first.frames >= elapsed * 0.012
    ) {
      sparseSince = undefined;
      return;
    }
    sparseSince ??= at;
    // At less than six recorded frames/s a long queue of sparse video
    // can open gaps in both players. Act after two or more consecutive
    // fresh slices covering at least 900 ms. Never use one late slice.
    if (frames - first.frames < elapsed * 0.006) {
      sliceBaseline.starvedAt = first.starvedAt ?? first.at;
      if (first.starvedAt !== undefined && at - first.starvedAt >= 900)
        return backOffEncoder(now);
    }
    if (at - sparseSince >= 1500) backOffEncoder(now);
  }
  function freshHD(now) {
    return (
      smoothHDFrom !== undefined &&
      sliceBaseline.at - smoothHDFrom >= 1500 &&
      now >= sliceBaseline.at &&
      now - sliceBaseline.at <= 900
    );
  }
  // A starved encoder produces *less* network pressure. The host monitor
  // decodes the very same acknowledged WebM as the guest, a buffer behind.
  // Compare only like-sized, playing intervals; never downgrade twice on
  // buffered frames from the previous profile.
  let ignoreSlowFramesUntil = 0;
  let heldSince;
  function observe(now, held = false, blockedMs = 0) {
    // The local decoder plays the held frame plus silence up to one
    // buffer later. That gap is not evidence of encoder overload.
    if (held) {
      recorderFrom = undefined;
      ignoreSlowFramesUntil = now + 10000;
      heldSince ??= now;
      // stalled() ignores paused sources, including our own queue brake.
      // Keep the age of the pending ACK across an automatic pause. A
      // user pause never enters this branch. Downshift just once.
      if (
        full &&
        level === 3 &&
        monitor?.buffered &&
        (blockedMs >= 2200 ||
          ((blockedMs >= 1350 || now - heldSince >= 900) && !hasReserve(3)))
      ) {
        lowerForNetwork(now);
        reset();
      }
    } else {
      heldSince = undefined;
      // play() clears paused before the playing event resets the clock.
      // Charge only active recording time, without invalidating old ACKs.
      recorderFrom ??= now;
      // When the encoder itself falls behind there may be no packets
      // waiting for ACKs. Act before the missing frames reach the monitor.
      // The old held frames can mask monitor FPS for 10 s, not the live
      // recorder. After playing/seek, restart its clock even if the first
      // new slice hasn't arrived yet.
      const lastSlice = recent.at(-1)?.at;
      if (
        full &&
        level === 3 &&
        lastSlice !== undefined &&
        now - Math.max(lastSlice, recorderFrom) >= 1350 &&
        !video.paused &&
        !video.seeking &&
        !video.ended &&
        monitor?.buffered &&
        !monitor.paused &&
        !monitor.seeking &&
        !monitor.ended &&
        monitor.videoHeight === 1080 &&
        !hasReserve(4.5)
      ) {
        backOffEncoder(now);
      }
    }
    if (!measured || now < nextProbe) return;
    nextProbe = now + 1000;
    // The picture can still be HD while the encoder is already at 1080p.
    // Check motion independently of the resolution-specific FPS probe.
    const previous = lastPlayback;
    const q = monitor.getVideoPlaybackQuality();
    const shown = q.totalVideoFrames - q.droppedVideoFrames;
    lastPlayback = undefined;
    playingUntil = -Infinity;
    if (
      (manual === 3 || (!manual && level === 2)) &&
      !held &&
      !video.paused &&
      !video.seeking &&
      !monitor.paused &&
      !monitor.seeking &&
      !monitor.ended &&
      monitor.readyState >= 3
    ) {
      lastPlayback = { now, time: monitor.currentTime, shown };
      if (previous) {
        const elapsed = now - previous.now;
        const advanced = (monitor.currentTime - previous.time) * 1000;
        if (
          elapsed <= 1500 &&
          shown > previous.shown &&
          (manual || (shown - previous.shown) * 1000 >= elapsed * 18) &&
          advanced >= elapsed * 0.8 &&
          advanced <= elapsed * 1.2
        )
          playingUntil = now + 1250;
      }
    }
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
    const last = baseline;
    baseline = {
      now,
      input: video.getVideoPlaybackQuality().totalVideoFrames,
      output: shown,
      drops: q.droppedVideoFrames,
      time: monitor.currentTime,
    };
    if (
      !last ||
      now - last.now > 2500 ||
      baseline.time <= last.time ||
      baseline.time - last.time > (now - last.now) * 0.0012 ||
      baseline.output < last.output ||
      baseline.input < last.input
    ) {
      poor = 0;
      healthy = false;
      return;
    }
    const fps = (baseline.output - last.output) / (baseline.time - last.time);
    // Leaving headroom at capture must not relax the player's 18 fps
    // floor for 24 fps sources. Slower source material still sets its own ceiling.
    const target = level === 3 ? 24 : profiles[level].fps;
    // Hidden Windows sources may report no new frames even while the
    // acknowledged player is advancing at full cadence. Inconclusive input
    // can confirm smooth output, never diagnose a starved encoder.
    if (baseline.input === last.input) {
      healthy = fps >= target * 0.75;
      poor = 0;
      return;
    }
    const expected = Math.min(
      target,
      ((baseline.input - last.input) * 1000) / (now - last.now),
    );
    healthy = fps >= expected * 0.75;
    if (healthy || level <= 1 || now < ignoreSlowFramesUntil) {
      poor = 0;
      return;
    }
    // HD -> 360p also caps the encoder at 15 fps. The monitor is playing
    // older frames; don't turn a brief dip into a long cadence reduction.
    // Keep the immediate pressure paths for network and recorder stalls.
    const bufferedHD =
      level === 2 && fps > 0 && monitor.buffered && hasReserve(3);
    // Old sparse HD may reach the monitor after encoding has recovered.
    // Give those fresh pictures two more probes to arrive, never indefinitely
    // and never if we are actually dropping frames at this decoder.
    const refilled =
      bufferedHD && baseline.drops === last.drops && freshHD(now);
    if (++poor < (refilled ? 6 : bufferedHD ? 4 : 2)) return;
    backOffEncoder(now);
  }
  function hasReserve(seconds) {
    if (monitor.paused || monitor.seeking || monitor.readyState < 3)
      return false;
    const ranges = monitor.buffered;
    const position = monitor.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= position && ranges.end(i) - position >= seconds)
        return true;
    }
    return false;
  }
  function autoReserve(now) {
    if (manual || !monitor?.buffered || monitor.ended) return false;
    if (hasReserve(3)) return true;
    // At HD an old backlog can spend part of the 3 s margin before
    // the smaller frames arrive. Only absorb two extra slow receipts
    // with recent smooth playout, and never past the hard stall budget.
    return level === 2 && slow <= 4 && now <= playingUntil && hasReserve(2.2);
  }
  function manualReserve(now) {
    return (
      manual === 3 &&
      now <= playingUntil &&
      monitor?.buffered &&
      !monitor.ended &&
      hasReserve(3.5)
    );
  }
  // A backlog of Full HD slices can outlive the first downshift. Give HD
  // one playout window to take effect, only while this player has a real,
  // contiguous cushion. A hard stall or encoder overload still wins.
  function lowerForNetwork(now, hard = false) {
    if (level <= 1) {
      if (level !== 1 || profiles[1].fps === 15) return false;
      profiles[1].fps = 15;
      return true;
    }
    if (
      !hard &&
      level === 2 &&
      now < hdUntil &&
      monitor?.buffered &&
      hasReserve(3)
    )
      return false;
    level--;
    // Drop pixels first on a network downshift of an HD movie. If SD
    // still backlogs, shed cadence too. Keep the low-load 15 Hz preset
    // for SD originals, explicit SD, encoder overload and the byte cap.
    if (level === 1 && full && max >= 2 && manual !== 1) profiles[1].fps = 20;
    hdUntil = level === 2 ? now + (manual ? 5800 : 7400) : 0;
    return true;
  }
  function stalled(capturedAt, now, blocked = false, progress = capturedAt) {
    // Act early only when later data cannot enter the send window.
    // An isolated late receipt is tolerable within the playout reserve.
    const deadline = !full ? 580 : blocked ? 1350 : 2200;
    if (
      video.paused ||
      video.seeking ||
      capturedAt < validFrom ||
      now - progress < deadline
    )
      return false;
    // Manual Full HD also needs recent motion and extra reserve.
    // Recheck on each tick; never extend the hard deadline.
    const hard = now - progress >= 2200;
    // At cold start the monitor cannot yet have a playable reserve.
    // Wait for the first slice only, bounded by its original capture time.
    // Never re-arm on pause, seek or profile change.
    if (
      awaitingFirstReceipt &&
      !manual &&
      level === 2 &&
      monitor?.currentTime === 0 &&
      monitor.buffered?.length === 0 &&
      now - capturedAt < 2200
    )
      return false;
    if (full && !hard && (autoReserve(now) || manualReserve(now))) return false;
    if (full && !lowerForNetwork(now, hard)) return false;
    if (!full) level = 0;
    reset();
    return true;
  }
  return {
    capture,
    recorded,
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
      profiles[1].fps = 15;
      hdUntil = 0;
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
          profiles[1].fps = 15;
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
      awaitingFirstReceipt = false;
      const latency = now - capturedAt;
      const delivery = now - sentAt;
      if (
        capturedAt < validFrom ||
        video.paused ||
        video.seeking ||
        (!full && stalled(capturedAt, now))
      )
        return;
      if (full) {
        // With independent in-flight parts, RTT is not the time to pump
        // the next slice. Measure actual pressure: credit starvation or
        // a growing backlog sustained over several recorder intervals.
        const queued = sentAt - capturedAt;
        const late = queued > 250;
        slow = late ? slow + 1 : 0;
        // These receipts describe past queueing, not a live stall. Keep
        // the profile while playable video covers a short backlog.
        // Retain the slow count and react as soon as the cushion drains.
        if (
          slow >= 3 &&
          (queued >= 1350 || (!autoReserve(now) && !manualReserve(now)))
        ) {
          if (lowerForNetwork(now)) reset();
          else clean = since = 0;
          return;
        }
        // A drained send queue can also mean the source was just held.
        // Earn an upgrade on playable media, not just prompt receipts.
        if (
          late ||
          video.readyState < 2 ||
          video.ended ||
          !healthy ||
          (level === 2 && (!captureReady || (!manual && now < autoRetryAt))) ||
          (level === 1 && now < retryHDAt) ||
          (level === 2 &&
            now < retryFullAt &&
            !(
              warmupDrop &&
              manual === 3 &&
              steadyWindows >= 2 &&
              freshHD(now)
            )) ||
          level >= (manual ?? max) ||
          (monitor?.buffered && !hasReserve(level === 2 ? 3 : 1.5))
        ) {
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
