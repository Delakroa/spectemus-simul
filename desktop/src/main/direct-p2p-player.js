// Account for encoded input until Chromium reports that the corresponding
// history is gone. Keep one second of overlap for partial WebM clusters.
function createPlaybackWindow(full = false) {
  const parts = [];
  let retained = 0;
  return {
    reserve(bytes) {
      if (
        retained + bytes > (full ? 16 : 3) * 1024 * 1024 ||
        parts.length >= (full ? 576 : 192)
      )
        throw Error("BUFFER_LIMIT");
      retained += bytes;
    },
    appended(bytes, ranges, position) {
      const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
      if (!Number.isFinite(end) || end > position + 10)
        throw Error("BUFFER_AHEAD");
      parts.push({ bytes, end });
      if (ranges.length && position - ranges.start(0) > 16)
        return position - 10;
      return 0;
    },
    trimmed(ranges, position) {
      if (!ranges.length) return;
      const start = ranges.start(0);
      if (position - start > 20) throw Error("BUFFER_STALLED");
      while (parts.length && parts[0].end + 1 < start)
        retained -= parts.shift().bytes;
    },
  };
}

// In a burst, leave headroom for the next recorder slice before appending
// it. Keep the 10 s hard limit on actual media timestamps, even on refill.
// Holding the ordered receipt paces the sender without dropping WebM bytes.
async function waitForPlaybackRoom(video, signal, blocked) {
  let since = performance.now();
  const until = since + 2400;
  let position = video.currentTime;
  for (;;) {
    if (signal.aborted) return;
    const b = video.buffered;
    if (!b.length || b.end(b.length - 1) - video.currentTime <= 8.5) return;
    const now = performance.now();
    if (now >= until) throw Error("BUFFER_STALLED");
    // A wait can precede the append that reveals the next range.
    // The full queue cannot drain by waiting for yet another append.
    if (position !== video.currentTime) {
      position = video.currentTime;
      since = now;
    } else if (now - since >= 500) {
      blocked?.();
      since = now;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A later range across a gap does not count towards playable time.
function directReserve(ranges, position) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) > position + 0.05) break;
    if (ranges.end(i) > position) return ranges.end(i) - position;
  }
  return 0;
}

// A sealed short hole in the ordered WebM timeline cannot refill. Play
// the remaining frames first. Never jump to the live edge or over a long gap.
function directGap(
  ranges,
  position,
  end,
  movie = false,
  presentedWait = false,
  playingThrough = false,
) {
  if (position < 0 || !Number.isFinite(position)) return;
  // The first WebM timestamp can be slightly positive. There are no
  // frames before it; waiting at zero cannot increase playable reserve.
  if (movie && position === 0 && ranges.length) {
    const first = ranges.start(0);
    if (first > 0.05 && first <= 0.75) return first;
  }
  // Under encoder pressure Chromium can discard the range we played
  // through before the next update. Only then is there no preceding
  // range for the loop below. Never skip buffered video or a long hole.
  if (movie && presentedWait && position > 0 && ranges.length) {
    const first = ranges.start(0);
    if (
      first > position &&
      first - position <= 0.75 &&
      (end || ranges.length > 1 || ranges.end(0) - first >= 0.6)
    )
      return first;
  }
  for (let i = 1; i < ranges.length; i++) {
    const before = ranges.end(i - 1),
      after = ranges.start(i);
    if (position + 0.05 < ranges.start(i - 1) || position >= after) continue;
    if (after - before > 0.75 || after <= before) return;
    // Only the last range can still grow. Waiting for a sealed middle
    // range to reach 600 ms can block both playback and the next append.
    const length = ranges.end(i) - after;
    const atEdge = position >= before - 0.045;
    if (!end && length < 0.6 && (!movie || (atEdge && i === ranges.length - 1)))
      return;
    // Discontinuous video timestamps do not necessarily stop the media
    // clock. Seeking a healthy decoder into an isolated group of frames
    // can strand it in HAVE_METADATA before the next random access point.
    if (atEdge && movie && playingThrough) return "drain";
    if (atEdge) return after + Math.min(0.001, length / 2);
    // The following range cannot fill a sealed gap. Let even the initial
    // range play if it is shorter than the refill target.
    if (before - position < (movie ? 7.8 : 2)) return "drain";
  }
}
function createDirectBuffer(movie = false, resumed = false) {
  // 0.7.2 startup reserve. Leave headroom below the hard MSE ceiling.
  // Only the first movie after re-admission gets a short start.
  // Twelve 450 ms slices cover a 4 s sender hold and leave room for
  // decoder jitter. Both players must use the same shorter restart target.
  const initial = 7.4;
  let target = movie ? (resumed ? 5.4 : initial) : 1.65;
  let catchUp = false,
    draining = false;
  let lowSince,
    lastLow,
    rebuilding = false;
  let refillAt = -Infinity,
    reserve = movie ? initial : 2;
  return (ahead, end, gap, ranges, position) => {
    // A sealed range must play out, but it isn't the end of the movie.
    // Prime the continuation before showing a short prefix. Don't count
    // it in 'ahead' or wait past the 8.5 s backpressure boundary.
    if (!end && gap === "drain") {
      lowSince = lastLow = undefined;
      if (
        !draining &&
        movie &&
        target &&
        ahead < target &&
        ranges?.length > 1
      ) {
        const last = ranges.length - 1;
        const tail = ranges.end(last);
        if (tail - ranges.start(last) < target && tail - position < 7.8)
          return { target, rate: 1 };
      }
      // The distance to the tail shrinks as we play. Do not re-arm
      // buffering mid-range once this prefix was cleared to drain.
      draining = true;
      return { target: 0, rate: 1 };
    }
    draining = false;
    if (end) {
      target = 0;
      catchUp = false;
    } else if (ahead < 0.2 && !target) {
      const now = performance.now();
      reserve = movie
        ? 7.8
        : now - refillAt < 20000
          ? Math.min(3.5, reserve + 0.5)
          : 2;
      refillAt = now;
      target = reserve;
    }
    if (ahead >= target) {
      if (movie && resumed && target > 0 && target < reserve) rebuilding = true;
      target = 0;
    }
    catchUp = !end && ahead > (catchUp ? reserve : reserve + 1.2);
    // Pausing the recorder spends some of the initial reserve permanently
    // at 1x. Rebuild only after sustained pressure, never on a single dip.
    if (!movie || target || end || ahead >= (resumed ? 6.2 : 5)) {
      lowSince = lastLow = undefined;
      rebuilding = false;
    } else if (!rebuilding) {
      // Rebuild before a second backlog costs us HD. A 450 ms fragment
      // can straddle 3 s repeatedly; use one clock across that boundary.
      // A long gap between observations is not proof of sustained pressure.
      if (ahead >= 4.5) lowSince = lastLow = undefined;
      else {
        const now = performance.now();
        if (lastLow === undefined || now - lastLow > 2000) lowSince = now;
        lastLow = now;
        rebuilding = now - lowSince >= 2000;
      }
    }
    // The guest can reach the high watermark one receipt before the host.
    // Keep movie drain below the monitor's 2.5% fine correction so even a
    // monitor still at normal speed can close the gap.
    if (catchUp) return { target, rate: movie ? 1.015 : 1.04 };
    return { target, rate: rebuilding ? 0.98 : 1 };
  };
}

function directPlayoutRate(policy, sync, end) {
  if (end || policy.target) return 1;
  if (sync === undefined) return policy.rate;
  // Correct relative to both refill and drain, within the monitor's limits.
  return Math.min(1.08, Math.max(0.92, sync * policy.rate));
}

// The guest fills the initial reserve first. Acknowledge immediately; give
// the same fragment time to reach the host monitor before starting playback.
function directStartDelay(ackMs, resumed = false) {
  const returnMs = Number.isFinite(ackMs) && ackMs > 0 ? ackMs / 2 : 0;
  // Allow for the measured 700–900 ms round trip on the first playout.
  // Recovery retains the short budget; never delay the receipt itself.
  return Math.max(0, (resumed ? 200 : 350) - returnMs);
}

// MSE time is continuous even while the host pauses or seeks its file.
// Only frames submitted for presentation can advance the recovery watermark.
function createDisplayedParts() {
  const pending = [];
  let presented = -1,
    lastEnd = 0,
    count = 0;
  return {
    get hasFrame() {
      return presented >= 0;
    },
    get lastFrameTime() {
      return presented;
    },
    frame(time) {
      if (Number.isFinite(time) && time > presented) presented = time;
    },
    appended(seq, ranges) {
      const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
      if (Number.isFinite(end) && end > lastEnd) {
        lastEnd = end;
        pending.push({ end, count: seq + 1 });
        if (pending.length > 192) pending.shift();
      }
      while (pending.length && pending[0].end <= presented)
        count = pending.shift().count;
      return count;
    },
  };
}

// Compare presented prefixes in the same encoded timeline. A chunk may
// contain no complete frame. Never compare sequence numbers as milliseconds.
function createMonitorAlignment() {
  const ends = new Map();
  let trend = 0;
  let estimate,
    step = 0;
  return (seq, ranges, guest, local, elapsed) => {
    if (ranges.length) ends.set(seq + 1, ranges.end(ranges.length - 1));
    if (ends.size > 192) ends.delete(ends.keys().next().value);
    let gap = ends.get(guest) - ends.get(local);
    // Compare the same presentation instant. A receipt describes a frame
    // before its return trip. Filter quantised fragment boundaries and
    // ignore outliers; never advance the recovery checkpoint by this estimate.
    if (
      Number.isFinite(elapsed) &&
      Number.isFinite(gap) &&
      elapsed < 1000 &&
      Math.abs(gap) < 0.6
    ) {
      trend = 0;
      const current = gap + Math.min(0.3, elapsed / 2000);
      estimate =
        estimate === undefined ? current : estimate * 0.85 + current * 0.15;
      // Several receipts can describe one encoded frame. Avoid resetting
      // the media clock for every tiny difference in their arrival times.
      // Engage at 75 ms, release below 50 ms, step by 0.5%, cap at 2.5%.
      const gapMs = estimate * 1000;
      if (Math.abs(gapMs) <= 50 || (!step && Math.abs(gapMs) <= 75)) step = 0;
      // Keep 10 ms of hysteresis past each 25 ms rounding boundary.
      else if (Math.abs(gapMs - step * 50) > 35)
        step = Math.sign(gapMs) * Math.min(5, Math.round(Math.abs(gapMs) / 50));
      return step ? 1 + step / 200 : undefined;
    }
    estimate = undefined;
    step = 0;
    if (!Number.isFinite(gap) || Math.abs(gap) < 0.3) {
      trend = 0;
      return undefined;
    }
    const sign = Math.sign(gap);
    trend = Math.sign(trend) === sign ? sign * 2 : sign;
    // Ignore a single late frame. Avoid seeks and never apply feedback
    // to the source file, only to the local confidence monitor.
    if (Math.abs(trend) < 2) return undefined;
    return 1 + sign * Math.min(0.08, Math.abs(gap) * 0.08);
  };
}

// Chromium can stall at HAVE_CURRENT_DATA for seconds in the middle of
// a continuous WebM range. Re-prime just this decoder, never seek the
// host's source file. Only a presented movie may drain a sealed short gap.
function watchBufferedWait(
  video,
  signal,
  active,
  movie = () => false,
  frameTime = () => -1,
) {
  let pending,
    lastEdge = -1,
    retryAt = 0;
  const cancel = () => {
    if (pending !== undefined) clearTimeout(pending);
    pending = undefined;
  };
  const eligible = () =>
    !signal.aborted &&
    active() &&
    !video.ended &&
    !video.paused &&
    !video.seeking &&
    video.readyState === 2 &&
    video.currentTime > 0;
  function checkWait() {
    if (pending !== undefined || !eligible()) return;
    if (performance.now() < retryAt && !movie()) return;
    const position = video.currentTime;
    pending = setTimeout(() => {
      pending = undefined;
      if (!eligible() || Math.abs(video.currentTime - position) > 0.02) return;
      recover(false);
    }, 240);
  }
  function recover(blocked) {
    if (!eligible() || (blocked && !movie())) return;
    const { buffered, currentTime } = video;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) > currentTime) return;
      const tail = buffered.end(i) - currentTime;
      if (tail < 0.6) {
        // Sparse pictures can stall the decoder just beyond the
        // normal 45 ms edge. A later range cannot extend this one.
        // Only after a stationary wait, and at most one short step.
        // Only a full queue with no progress for 500 ms can
        // advance past up to one stranded 450 ms recorder slice.
        if (
          tail <= 0 ||
          tail > (blocked ? 0.45 : 0.1) ||
          i + 1 >= buffered.length ||
          !movie()
        )
          continue;
        // A second sealed range can block the same append before
        // the decoder cooldown expires. Cross each edge only once.
        const edge = buffered.end(i);
        if (edge <= lastEdge) return;
        const next = directGap(buffered, edge, false, true);
        if (typeof next !== "number" || next - currentTime > 0.75) return;
        lastEdge = edge;
        retryAt = performance.now() + 4000;
        // A wait during seeking can precede seeked and never repeat.
        // Recheck only this decoder's own step after it lands.
        video.addEventListener("seeked", checkWait, { signal, once: true });
        video.currentTime = next;
        return;
      }
      if (blocked || performance.now() < retryAt) return;
      retryAt = performance.now() + 4000;
      video.currentTime = currentTime + 0.001;
      return;
    }
  }
  // The audio clock can cross a WebM discontinuity at HAVE_ENOUGH_DATA
  // while Chromium still shows the last picture before it. Wait for a
  // few frames of grace, then re-prime in place, never across the gap.
  function checkPicture() {
    if (
      !active() ||
      !movie() ||
      video.ended ||
      video.paused ||
      video.seeking ||
      video.readyState < 3
    )
      return;
    const { buffered, currentTime } = video;
    const frame = frameTime();
    if (!(frame >= 0 && currentTime - frame >= 0.25)) return;
    for (let i = 1; i < buffered.length; i++) {
      const start = buffered.start(i);
      if (currentTime < start + 0.1) return;
      if (currentTime >= buffered.end(i)) continue;
      const edge = buffered.end(i - 1);
      if (
        edge <= lastEdge ||
        start <= edge ||
        start - edge > 0.75 ||
        frame < buffered.start(i - 1) ||
        frame > edge ||
        buffered.end(i) - currentTime < 0.6
      )
        return;
      lastEdge = edge;
      video.currentTime = currentTime + 0.001;
      return;
    }
  }
  video.addEventListener("timeupdate", checkPicture, { signal });
  video.addEventListener("waiting", checkWait, { signal });
  for (const event of ["playing", "pause", "seeking", "ended"])
    video.addEventListener(event, cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
  return () => recover(true);
}

// Same Electron build at both ends. Choose the format before creating
// the SourceBuffer, once the first packet identifies a movie or demo.
function bufferedMovieMime() {
  return 'video/webm; codecs="vp9,opus"';
}
function createDirectPlayer(api, el) {
  const video = el("video"),
    status = el("movieState");
  let run,
    frozen,
    resumeNext = false;
  // Playback settings stay on this device. The demo never inherits movie volume.
  const movieAudio = {
    muted: !api.isMonitor,
    volume: Number(el("volume").value),
  };
  function audioLabel() {
    const volume = el("volume");
    const level = Math.round(video.volume * 100) + "%";
    volume.setAttribute?.("aria-valuetext", level);
    volume.title = level;
    el("sound").textContent =
      (video.muted ? "Включить " : "Выключить ") + (run?.demo ? "тон" : "звук");
    // A user may set their movie volume while waiting for the first packet.
    // Demo packets still force their separate quiet defaults below.
    if (run && run.demo !== true) {
      movieAudio.muted = video.muted;
      movieAudio.volume = video.volume;
    }
  }
  function hideStill() {
    const still = el("still");
    still.hidden = true;
    still.width = still.height = 0;
    video.hidden = false;
    el("sound").disabled = false;
    el("volume").disabled = false;
  }
  function clear() {
    const old = run;
    run = undefined;
    if (old) {
      if (old.startTimer !== undefined) clearTimeout(old.startTimer);
      if (old.callback !== undefined)
        video.cancelVideoFrameCallback(old.callback);
      old.events.abort();
      if (old.source?.readyState === "open" && old.buffer?.updating) {
        try {
          old.buffer.abort();
        } catch {
          /* detached during shutdown */
        }
      }
      video.pause();
      video.playbackRate = 1;
      video.removeAttribute("src");
      video.load();
      if (old.url) URL.revokeObjectURL(old.url);
    }
    video.muted = true;
    el("sound").textContent = "Включить звук";
    status.textContent = "";
    el("reserve").textContent = "";
  }
  function fail(r) {
    if (run !== r) return;
    clear();
    hideStill();
    el("movie").hidden = true;
    void api.failVideo(r.id);
  }
  function once(target, event, r, begin) {
    return new Promise((resolve, reject) => {
      const { signal } = r.events;
      // Bound the local drain even if the remote decoder already finished.
      const timeout =
        event === "ended"
          ? setTimeout(() => reject(Error("END_TIMEOUT")), 15000)
          : undefined;
      const cancel = () => {
        if (timeout !== undefined) clearTimeout(timeout);
        reject(Error("CLOSED"));
      };
      signal.addEventListener("abort", cancel, { once: true });
      target.addEventListener(
        event,
        () => {
          if (timeout !== undefined) clearTimeout(timeout);
          signal.removeEventListener("abort", cancel);
          resolve();
        },
        { signal, once: true },
      );
      begin();
    });
  }
  async function start(r) {
    const mime =
      api.waitForEnd && r.demo === false
        ? bufferedMovieMime()
        : 'video/webm; codecs="vp8,opus"';
    if (!MediaSource.isTypeSupported(mime)) throw Error();
    const source = (r.source = new MediaSource());
    r.url = URL.createObjectURL(source);
    await once(source, "sourceopen", r, () => {
      video.src = r.url;
    });
    if (run !== r) return;
    r.buffer = source.addSourceBuffer(mime);
    function presented(_now, metadata) {
      if (r !== run) return;
      r.displayed.frame(metadata.mediaTime);
      r.callback = video.requestVideoFrameCallback(presented);
    }
    if (video.requestVideoFrameCallback)
      r.callback = video.requestVideoFrameCallback(presented);
    r.buffer.addEventListener("error", () => fail(r), {
      signal: r.events.signal,
    });
  }
  function update(r) {
    if (r !== run || !r.hasMedia || video.ended) return;
    const gap = directGap(
      video.buffered,
      video.currentTime,
      r.end,
      api.waitForEnd && r.demo === false,
      r.displayed.hasFrame && !video.seeking && video.readyState <= 2,
      r.playing &&
        r.displayed.hasFrame &&
        !video.paused &&
        video.readyState >= 3,
    );
    if (typeof gap === "number" && !video.seeking && !r.blocked) {
      video.currentTime = gap;
    }
    const ahead = directReserve(video.buffered, video.currentTime);
    const policy = r.policy(
      ahead,
      r.end,
      gap,
      video.buffered,
      video.currentTime,
    );
    const { target } = policy;
    const rate = directPlayoutRate(
      policy,
      r.syncRate,
      r.end || gap === "drain",
    );
    if (video.playbackRate !== rate) video.playbackRate = rate;
    el("reserve").textContent =
      "В запасе: " +
      ahead.toFixed(1) +
      " с" +
      (video.videoWidth
        ? " · " + video.videoWidth + " × " + video.videoHeight
        : "");
    if (target) {
      if (r.playing) {
        r.playing = false;
        video.pause();
      }
      status.textContent = "Буферизация до " + target + " с…";
    } else if (!r.playing && !r.blocked) {
      if (r.startTimer !== undefined) return;
      if (
        !r.started &&
        api.waitForEnd &&
        r.demo === false &&
        !r.end &&
        (!gap || gap === "drain")
      ) {
        r.started = true;
        const delay = directStartDelay(
          api.isMonitor ? r.ackMs : undefined,
          r.resumed,
        );
        if (delay) {
          r.startTimer = setTimeout(() => {
            r.startTimer = undefined;
            update(r);
          }, delay);
          return;
        }
      }
      r.playing = true;
      const request = ++r.request;
      void video.play().catch(() => {
        if (run !== r || !r.playing || request !== r.request) return;
        r.playing = false;
        r.blocked = true;
        el("sound").textContent = "Запустить со звуком";
        status.textContent = "Браузер приостановил воспроизведение";
      });
    }
  }
  api.onPart(async (id, seq, bytes, demo, guestPrefix, elapsed) => {
    // END confirms delivery, not presentation. Leave the guest buffer alone
    // until the host actually starts the next movie.
    if (run?.end && run.nextId === id && id) authorize(id, false, true);
    const r = run;
    if (!r || r.id !== id) return;
    if (
      r.busy ||
      seq !== r.seq ||
      !(bytes instanceof Uint8Array) ||
      bytes.length > 49152
    )
      return fail(r);
    r.busy = true;
    try {
      if (seq === 0 && typeof demo === "boolean") {
        r.demo = demo;
        if (api.waitForEnd && !demo)
          r.policy = createDirectBuffer(true, r.resumed);
        video.muted = demo || movieAudio.muted;
        video.volume = demo ? 0.1 : movieAudio.volume;
        el("volume").value = String(video.volume);
        audioLabel();
      }
      if (!r.source) await start(r);
      if (run !== r) return;
      if (bytes.length) {
        if (api.isMonitor) r.ackMs = elapsed;
        r.history.reserve(bytes.length);
        if (api.waitForEnd && r.demo === false) {
          await waitForPlaybackRoom(video, r.events.signal, r.blockedAppend);
          if (run !== r) return;
        }
        await once(r.buffer, "updateend", r, () =>
          r.buffer.appendBuffer(bytes),
        );
        if (run !== r) return;
        const trim = r.history.appended(
          bytes.length,
          r.buffer.buffered,
          video.currentTime,
        );
        if (trim > 0) {
          await once(r.buffer, "updateend", r, () => r.buffer.remove(0, trim));
          if (run !== r) return;
        }
        r.history.trimmed(r.buffer.buffered, video.currentTime);
        if (r.buffer.buffered.length) r.hasMedia = true;
      } else {
        if (!r.hasMedia) throw Error();
        r.source.endOfStream();
        r.end = true;
      }
      update(r);
      r.seq++;
      r.busy = false;
      if (bytes.length) {
        r.count = r.displayed.appended(seq, r.buffer.buffered);
        if (api.isMonitor && Number.isSafeInteger(guestPrefix)) {
          r.syncRate = r.align(
            seq,
            r.buffer.buffered,
            guestPrefix,
            r.count,
            elapsed,
          );
          update(r);
        }
      } else if (api.waitForEnd && !video.ended) {
        // The last append only closes MSE. Do not let a new movie evict
        // the tail that is still in the decoder.
        await once(video, "ended", r, () => {});
        if (run !== r) return;
      }
      if (!(await api.appended(id, seq, r.count))) fail(r);
    } catch {
      fail(r);
    }
  });
  el("sound").onclick = () => {
    video.muted = run?.blocked ? false : !video.muted;
    if (!video.muted && Number(el("volume").value) === 0)
      el("volume").value = "0.1";
    video.volume = Number(el("volume").value);
    audioLabel();
    if (run) {
      run.blocked = false;
      update(run);
    }
  };
  el("volume").oninput = () => {
    video.volume = Number(el("volume").value);
    audioLabel();
  };
  function dispose() {
    window.removeEventListener("pagehide", dispose);
    frozen = undefined;
    clear();
    hideStill();
  }
  window.addEventListener("pagehide", dispose);
  function authorize(id, recovering = false, firstPart = false) {
    if (id && run?.end && !recovering && !firstPart) {
      run.nextId = id;
      return;
    }
    if (recovering) {
      // The hidden monitor may not have received an ACK yet. Latch on the
      // room transition, not on how many frames this side has presented.
      resumeNext = true;
      if (!run) return;
      const still = el("still");
      frozen = { muted: video.muted };
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        still.width = Math.min(video.videoWidth, 1280);
        still.height = Math.min(video.videoHeight, 720);
        try {
          still
            .getContext("2d")
            .drawImage(video, 0, 0, still.width, still.height);
          still.hidden = false;
        } catch {
          still.hidden = true;
        }
      }
      video.hidden = true;
      el("sound").disabled = el("volume").disabled = true;
      clear();
      status.textContent = "Показ приостановлен на время восстановления";
      return;
    }
    if (!id) resumeNext = false;
    if (id === run?.id && !frozen) return;
    const saved = frozen ?? (firstPart ? { muted: video.muted } : undefined);
    frozen = undefined;
    clear();
    el("movie").hidden = !id;
    if (!id || !saved) hideStill();
    if (!id) return;
    if (saved) {
      video.muted = saved.muted;
      el("sound").textContent = video.muted
        ? "Включить звук"
        : "Выключить звук";
      el("sound").disabled = el("volume").disabled = false;
    }
    const r = (run = {
      id,
      resumed: resumeNext,
      seq: 0,
      events: new AbortController(),
      policy: createDirectBuffer(),
      align: createMonitorAlignment(),
      displayed: createDisplayedParts(),
      count: 0,
      request: 0,
    });
    resumeNext = false;
    const options = { signal: r.events.signal };
    r.blockedAppend = watchBufferedWait(
      video,
      options.signal,
      () => run === r && r.playing && !r.blocked && !r.end && r.hasMedia,
      () => api.waitForEnd && r.demo === false && r.displayed.hasFrame,
      () => r.displayed.lastFrameTime,
    );
    for (const event of ["timeupdate", "waiting", "resize", "seeked"])
      video.addEventListener(event, () => update(r), options);
    video.addEventListener(
      "error",
      () => {
        if (r.end && r.nextId) authorize(r.nextId, false, true);
        else if (video.error && r.source) fail(r);
      },
      options,
    );
    video.addEventListener(
      "playing",
      () => {
        if (r.playing) {
          hideStill();
          status.textContent = "Прямой показ";
        }
      },
      options,
    );
    video.addEventListener(
      "ended",
      () => {
        status.textContent = r.nextId
          ? "Просмотр завершён · Ждём следующее видео"
          : "Просмотр завершён";
        el("reserve").textContent = "";
      },
      options,
    );
    r.history = createPlaybackWindow(api.waitForEnd);
    status.textContent = "Ждём запуска видео у хоста";
  }
  return { dispose, authorize };
}
