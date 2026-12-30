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
function directGap(ranges, position, end, movie = false) {
  if (position < 0 || !Number.isFinite(position)) return;
  for (let i = 1; i < ranges.length; i++) {
    const before = ranges.end(i - 1),
      after = ranges.start(i);
    if (position + 0.05 < ranges.start(i - 1) || position >= after) continue;
    if (
      after - before > 0.75 ||
      after <= before ||
      (!end && ranges.end(i) - after < 0.6)
    )
      return;
    if (position >= before - 0.045) return after + 0.001;
    // The following range cannot fill a sealed gap. Let even the initial
    // range play if it is shorter than the refill target.
    if (before - position < (movie ? 7.8 : 2)) return "drain";
  }
}
function createDirectBuffer(movie = false) {
  // 0.7.2 startup reserve. Leave headroom below the hard MSE ceiling.
  let target = movie ? 5.8 : 1.65;
  let catchUp = false;
  let refillAt = -Infinity,
    reserve = movie ? 5.8 : 2;
  return (ahead, end) => {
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
    if (ahead >= target) target = 0;
    catchUp = !end && ahead > (catchUp ? reserve : reserve + 1.2);
    return { target, rate: catchUp ? 1.04 : 1 };
  };
}

// MSE time is continuous even while the host pauses or seeks its file.
// Only frames submitted for presentation can advance the recovery watermark.
function createDisplayedParts() {
  const pending = [];
  let presented = -1,
    lastEnd = 0,
    count = 0;
  return {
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
  let estimate;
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
      const current = gap + Math.min(0.3, elapsed / 2000);
      estimate =
        estimate === undefined ? current : estimate * 0.85 + current * 0.15;
      if (Math.abs(estimate) > 0.075)
        return 1 + Math.max(-0.025, Math.min(0.025, estimate * 0.1));
      return undefined;
    }
    estimate = undefined;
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
// host's source file or bridge a hole in the received movie.
function watchBufferedWait(video, signal, active) {
  let pending,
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
  video.addEventListener(
    "waiting",
    () => {
      if (pending !== undefined || !eligible() || performance.now() < retryAt)
        return;
      const position = video.currentTime;
      pending = setTimeout(() => {
        pending = undefined;
        if (!eligible() || Math.abs(video.currentTime - position) > 0.02)
          return;
        const { buffered, currentTime } = video;
        for (let i = 0; i < buffered.length; i++) {
          if (buffered.start(i) > currentTime) return;
          if (buffered.end(i) - currentTime < 0.6) continue;
          retryAt = performance.now() + 4000;
          video.currentTime = currentTime + 0.001;
          return;
        }
      }, 240);
    },
    { signal },
  );
  for (const event of ["playing", "pause", "seeking", "ended"])
    video.addEventListener(event, cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
}

function createDirectPlayer(api, el) {
  const video = el("video"),
    status = el("movieState");
  const mime = 'video/webm; codecs="vp8,opus"';
  let run, frozen;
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
    );
    if (typeof gap === "number" && !video.seeking && !r.blocked) {
      video.currentTime = gap;
    }
    const ahead = directReserve(video.buffered, video.currentTime);
    const policy = r.policy(ahead, r.end || gap === "drain");
    const { target } = policy;
    const rate =
      !target && !r.end && r.syncRate !== undefined ? r.syncRate : policy.rate;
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
        if (api.waitForEnd && !demo) r.policy = createDirectBuffer(true);
        video.muted = demo || movieAudio.muted;
        video.volume = demo ? 0.1 : movieAudio.volume;
        el("volume").value = String(video.volume);
        audioLabel();
      }
      if (!r.source) await start(r);
      if (run !== r) return;
      if (bytes.length) {
        r.history.reserve(bytes.length);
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
      seq: 0,
      events: new AbortController(),
      policy: createDirectBuffer(),
      align: createMonitorAlignment(),
      displayed: createDisplayedParts(),
      count: 0,
      request: 0,
    });
    const options = { signal: r.events.signal };
    watchBufferedWait(
      video,
      options.signal,
      () => run === r && r.playing && !r.blocked && !r.end && r.hasMedia,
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
