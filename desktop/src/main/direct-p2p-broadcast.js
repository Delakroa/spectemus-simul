// Only the host knows file positions. A receipt refers to an ordered prefix
// of the stream, never to an arbitrary file time supplied by the guest.
function createDirectCheckpoints(initial) {
  const pending = [];
  let position = initial,
    start = initial,
    epoch = 0;
  return {
    get position() {
      return position;
    },
    seek(target) {
      pending.length = 0;
      position = start = target;
      epoch++;
    },
    capture(end) {
      const mark = { epoch, start };
      start = end;
      return mark;
    },
    acknowledge(count, sent, mark) {
      // Only a complete recorder slice is a checkpoint. Start a little
      // earlier rather than losing frames still being flushed by the encoder.
      if (mark && mark.epoch === epoch) {
        pending.push({ sent, start: mark.start });
        if (pending.length > 192) pending.shift();
      }
      while (pending.length && pending[0].sent <= count)
        position = pending.shift().start;
    },
  };
}

// Display the same encoded timeline instead of the host's raw, ahead-of-buffer
// source. Feed each fragment only once the guest has acknowledged appending it.
function createHostMonitor(el, api) {
  if (!el("monitor")) return;
  const keys = {
    movie: "monitor",
    video: "monitorVideo",
    still: "monitorStill",
    movieState: "monitorState",
    reserve: "monitorReserve",
    sound: "monitorSound",
    volume: "monitorVolume",
  };
  let append;
  const player = createDirectPlayer(
    {
      isMonitor: true,
      waitForEnd: true,
      onPart(fn) {
        append = fn;
      },
      appended: () => true,
      failVideo: api.failVideo,
    },
    (key) => el(keys[key]),
  );
  return {
    append: (...args) => append(...args),
    start(id) {
      player.authorize(id);
    },
    clear() {
      player.authorize(undefined);
    },
    suspend() {
      player.authorize(undefined, true);
    },
    dispose: player.dispose,
  };
}

// Slow ACKs: hold the source before the hard queue limits. Pause the recorder
// too: encoding silence during backpressure would keep filling the queue.
// Never resume a user pause, a disposed encoder or a previous admission.
function createSourceBrake(clip, button, active, pipelined = false) {
  const video = clip.video;
  let held = false,
    restarting = false;
  return (age, queued, parts) => {
    if (!active() || restarting || video.ended || video.seeking) return held;
    if (
      !held &&
      !video.paused &&
      !clip.pauseRequested &&
      !button.disabled &&
      (pipelined
        ? age >= 2300 || queued >= 896 * 1024 || parts >= 28
        : age >= 1500 || queued >= 192 * 1024 || parts >= 6)
    ) {
      held = true;
      button.disabled = true;
      button.textContent = "Ждём сеть…";
      video.pause();
    } else if (
      held &&
      (pipelined
        ? age < 1200 && queued < 256 * 1024 && parts <= 8
        : age < 400 && queued < 64 * 1024 && parts <= 1)
    ) {
      held = false;
      restarting = true;
      const restore = () => {
        restarting = false;
        if (!active()) return;
        button.textContent = video.paused ? "Продолжить" : "Пауза";
        button.disabled = false;
      };
      if (clip.pauseRequested) restore();
      else
        void video.play().then(restore, () => {
          if (active()) clip.pauseRequested = true;
          restore();
        });
    }
    return held;
  };
}

// Charge drawing and timer jitter to this frame's budget. Reset after a
// stall instead of trying to encode a burst of missed frames.
function nextCaptureTime(
  previous,
  finished,
  fps,
  started = finished,
  clock = {},
) {
  const period = 1000 / fps;
  const late = started - previous;
  const quarter = period / 4;
  const carry = clock.fps === fps ? clock.carry : 0;
  const recent = clock.fps === fps ? clock.recent : 0;
  clock.fps = fps;
  clock.carry = 0;
  // Don't chase an isolated spike. Recover a large partial delay only
  // if another slow wake-up occurred in the preceding two intervals.
  // Spread the correction across two ticks to avoid sampling the same
  // source frame twice on alternating delays. Never repay a missed tick.
  clock.recent =
    late >= period ? 0 : late > quarter ? 2 : Math.max(0, recent - 1);
  let due = started + period;
  if (late < period && (late <= period / 2 || recent > 0)) {
    due -= Math.min(late, quarter) + carry;
    clock.carry = Math.min(quarter, Math.max(0, late - quarter));
  }
  // Include draw cost in the frame budget, but always yield to IPC.
  return Math.max(due, finished + 4);
}

// Chromium on Windows can leave a fully decoded file playing at exactly
// duration without dispatching ended after a network hold. Do not infer EOF
// from a stalled clock, rounded display time, a seek or a user's pause.
function sourceAtEnd(clip, now, since) {
  const v = clip.video;
  if (
    clip.pauseRequested ||
    v.paused ||
    v.seeking ||
    v.readyState < 2 ||
    !Number.isFinite(v.duration) ||
    v.duration <= 0 ||
    v.currentTime !== v.duration
  )
    return undefined;
  return since ?? now;
}

// Both sources share one bounded encoder, queue and grant. No device capture.
function createDirectBroadcast(api, el) {
  const canvas = el("previewVideo"),
    ctx = canvas.getContext("2d", { alpha: false }),
    status = el("movieState");
  const duration = 12000,
    frameMs = 1000 / 15;
  let id, run, suspended;
  const local = createLocalClip(el, publish);
  const selector = el("streamQuality");
  const monitor = createHostMonitor(el, api);
  function stopEncoder(r) {
    r.wake = undefined;
    clearTimeout(r.startup);
    clearTimeout(r.timer);
    clearTimeout(r.end);
    r.events.abort();
    if (r.recorder && r.recorder.state !== "inactive") r.recorder.stop();
  }
  function release(r) {
    stopEncoder(r);
    local.authorize(undefined);
    r.stream?.getTracks().forEach((track) => track.stop());
    if (r.audio?.state && r.audio.state !== "closed")
      void r.audio.close().catch(() => {});
  }
  function reset() {
    const old = run ?? suspended;
    run = suspended = undefined;
    id = undefined;
    local.authorize(undefined);
    if (old) {
      old.parts.length = 0;
      release(old);
    }
    canvas.width = 640;
    canvas.height = 360;
    canvas.hidden = true;
    el("seek").disabled = false;
    el("sources").hidden = false;
    status.textContent = "";
  }
  function fail(r) {
    if (run !== r) return;
    reset();
    el("movie").hidden = true;
    void api.failVideo(r.id);
  }
  function draw(ms) {
    const progress = Math.min(1, ms / duration);
    ctx.fillStyle = "#16102b";
    ctx.fillRect(0, 0, 640, 360);
    ctx.font = "bold 20px system-ui";
    ctx.fillStyle = "#c8acff";
    ctx.fillText("SPECTEMUS  /  P2P", 40, 55);
    ctx.font = "bold 72px system-ui";
    ctx.fillStyle = "#fff";
    ctx.fillText((ms / 1000).toFixed(2) + " с", 40, 170);
    ctx.fillStyle = "#3b3051";
    ctx.fillRect(40, 261, 560, 8);
    ctx.fillStyle = "#fab375";
    ctx.fillRect(40, 261, 560 * progress, 8);
    ctx.beginPath();
    ctx.arc(40 + 560 * progress, 265, 14, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = "18px system-ui";
    ctx.fillStyle = "#c8acff";
    ctx.fillText("640 × 360    •    15 кадров/с    •    440 Гц", 40, 324);
  }
  // 0.7.2 pump: fill available credit instead of waiting one RTT per piece.
  // Read blobs in recorder order. ACKs can overlap, decoder appends cannot.
  const limit = monitor ? 12 : 1;
  // Two packets, including both 8-byte wire headers, fit the 96 KiB cap.
  const payload = monitor ? 48 * 1024 - 8 : 48 * 1024;
  function pump(r) {
    for (let i = 0; i < Math.min(limit, r.parts.length); i++) {
      const part = r.parts[i];
      if (part.ready) continue;
      if (!part.blob.size && i) break;
      part.ready = r.read = r.read
        .then(async () => {
          if (run !== r) return;
          const bytes = new Uint8Array(await part.blob.arrayBuffer());
          if (run !== r) return;
          if (bytes.length && !r.finished)
            r.quality?.recorded(bytes, part.slice.capturedAt, part.last);
          const seq = r.seq++;
          const demo = !seq && !r.clip && !!bytes.length;
          part.slice.sentAt ??= performance.now();
          const tail = monitor && !bytes.length;
          if (tail) r.draining = true;
          const localEnd = tail ? monitor.append(r.id, seq, bytes) : null;
          const sentAt = performance.now();
          const reply = monitor
            ? api.sendPart(r.id, seq, bytes, demo)
            : api.sendPart(r.id, seq, bytes);
          part.flight = {
            bytes,
            seq,
            demo,
            tail,
            localEnd,
            sentAt,
            reply: Promise.resolve(reply).catch(() => false),
          };
        })
        .catch(() => fail(r));
    }
  }
  async function drain(r) {
    if (r.busy || r !== run) return;
    r.busy = true;
    try {
      while (run === r && r.parts.length) {
        pump(r);
        const part = r.parts[0];
        const { slice, last } = part;
        r.pending = slice;
        await part.ready;
        if (run !== r) return;
        const { bytes, seq, demo, tail, localEnd, sentAt, reply } = part.flight;
        const receipt = await reply;
        if (receipt?.recovering) {
          // Either the room update or this IPC reply may arrive first.
          // An old encoder cannot suspend its successor or advance its clock.
          if (run === r) control.authorize(undefined, true);
          return;
        }
        if (!receipt) throw Error();
        if (run !== r) return;
        r.lastProgress = performance.now();
        if (tail) {
          await localEnd;
          if (run !== r) return;
          r.draining = false;
          if (r.next) return control.authorize(r.next);
        }
        if (monitor && bytes.length)
          await monitor.append(
            r.id,
            seq,
            bytes,
            demo,
            receipt.displayed,
            performance.now() - sentAt,
          );
        if (run !== r) return;
        r.checkpoints?.acknowledge(
          receipt.displayed,
          seq + 1,
          last && slice.mark,
        );
        r.parts.shift();
        r.pending = undefined;
        r.queued -= bytes.length;
        // An ACK can free the queue just after the 200 ms brake poll.
        // Wake once; tick still verifies the brake and the active session.
        if (r.wake && r.queued < 256 * 1024 && r.parts.length <= 8) r.wake();
        r.sent += bytes.length;
        if (last && bytes.length && r.quality && !r.finished) {
          r.quality.sample({ ...slice, now: performance.now() });
        }
        const profile = r.quality?.profile;
        const quality = profile
          ? (selector && selector.value !== "0" ? "Выбрано · " : "Авто · ") +
            profile.height +
            "p · до " +
            profile.fps +
            " кадр/с · "
          : "";
        status.textContent = bytes.length
          ? quality + "Доставлено гостю: " + Math.ceil(r.sent / 1024) + " КиБ"
          : "Видео доставлено полностью";
      }
    } catch {
      fail(r);
    } finally {
      r.busy = false;
    }
  }
  function enqueue(r, blob) {
    if (run !== r) return;
    const pieces = Math.max(1, Math.ceil(blob.size / payload));
    if (
      r.queued + blob.size > (monitor ? 1536 : 384) * 1024 ||
      r.parts.length + pieces > (monitor ? 48 : 16)
    ) {
      if (!monitor || !r.clip || blob.size > 1536 * 1024) return fail(r);
      // Do not skip bytes of a WebM stream or turn congestion into a dead room.
      control.authorize(undefined, true);
      void api.failVideo(r.id, "CONGESTION");
      return;
    }
    r.queued += blob.size;
    const slice = {
      size: blob.size,
      capturedAt: performance.now(),
      mark: r.checkpoints?.capture(r.clip.video.currentTime),
    };
    if (blob.size && !r.finished)
      r.quality?.produced(blob.size, slice.capturedAt);
    if (blob.size === 0) r.parts.push({ blob, slice });
    for (let i = 0; i < blob.size; i += payload)
      r.parts.push({
        blob: blob.slice(i, i + payload),
        slice,
        last: i + payload >= blob.size,
      });
    pump(r);
    void drain(r);
  }

  function drawVideo(video, { width, height }) {
    if (video.seeking || video.readyState < 2) return;
    if (canvas.width !== width) {
      canvas.width = width;
      canvas.height = height;
    }
    const scale = Math.min(
      width / video.videoWidth,
      height / video.videoHeight,
    );
    const w = video.videoWidth * scale,
      h = video.videoHeight * scale;
    if (w < width || h < height) {
      ctx.fillStyle = "black";
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(video, (width - w) / 2, (height - h) / 2, w, h);
  }
  async function publish(clip, previous) {
    if (!id || run) return;
    const r = (run = {
      id,
      seq: 0,
      sent: 0,
      parts: [],
      read: Promise.resolve(),
      queued: 0,
      clip,
      events: new AbortController(),
    });
    el("sources").hidden = true;
    canvas.hidden = false;
    status.textContent = "Подготовка показа…";
    monitor?.start(id);
    if (clip) clip.fail = () => fail(r);
    else local.authorize(undefined);
    r.startup = setTimeout(() => fail(r), 5500);
    try {
      let dest;
      if (previous?.stream) {
        r.audio = previous.audio;
        r.stream = previous.stream;
      } else {
        r.audio = new AudioContext({ sampleRate: 48000 });
        await r.audio.resume();
        if (run !== r) return;
        dest = r.audio.createMediaStreamDestination();
      }
      if (clip) {
        if (!previous?.stream) {
          const source = r.audio.createMediaElementSource(clip.video);
          source.connect(dest);
          if (!monitor) source.connect(r.audio.destination);
          // Attach everything before the first asynchronous play. A
          // MediaElementSource cannot be created twice for the same video.
          // One capture per draw, not a second, unsynchronised 24 Hz timer.
          r.stream = canvas.captureStream(monitor ? 0 : 24);
          r.stream.addTrack(dest.stream.getAudioTracks()[0]);
        }
        r.checkpoints = createDirectCheckpoints(clip.video.currentTime);
        if (!previous?.paused) await clip.video.play();
        if (run !== r) return;
        el("pause").textContent = previous?.paused ? "Продолжить" : "Пауза";
        el("seek").disabled = false;
        clip.video.addEventListener(
          "seeking",
          () => {
            r.checkpoints.seek(clip.video.currentTime);
            r.atEnd = undefined;
          },
          { signal: r.events.signal },
        );
        if (monitor) r.capture = r.stream.getVideoTracks()[0];
        r.quality = createDirectQuality(
          clip.video,
          !!selector,
          monitor && el("monitorVideo"),
          Boolean(previous?.stream),
        );
        if (selector) {
          const choose = () => {
            if (!r.quality.choose(Number(selector.value))) {
              selector.value = "0";
              r.quality.choose(0);
            }
          };
          choose();
          selector.addEventListener("change", choose, {
            signal: r.events.signal,
          });
        }
        if (monitor)
          r.brake = createSourceBrake(
            clip,
            el("pause"),
            () => run === r && !r.finished,
            true,
          );
        for (const event of ["seeking", "pause", "playing"]) {
          clip.video.addEventListener(event, r.quality.reset, {
            signal: r.events.signal,
          });
        }
        r.capture?.requestFrame();
        drawVideo(clip.video, r.quality.profile);
      } else {
        const tone = r.audio.createOscillator(),
          gain = r.audio.createGain();
        tone.frequency.value = 440;
        gain.gain.value = monitor ? 0.025 : 0.09;
        tone.connect(gain).connect(dest);
        tone.start();
        draw(0);
      }
      if (!clip) {
        r.stream = canvas.captureStream(15);
        r.stream.addTrack(dest.stream.getAudioTracks()[0]);
      }
      const recorder = (r.recorder = new MediaRecorder(r.stream, {
        // Only a buffered movie uses the shared monitor/guest codec.
        // The standalone sender and the quiet demo keep their VP8 format.
        mimeType:
          monitor && clip ? bufferedMovieMime() : "video/webm;codecs=vp8,opus",
        videoBitsPerSecond:
          selector && clip
            ? clip.video.videoHeight >= 1080
              ? monitor
                ? 1950000
                : 2400000
              : clip.video.videoHeight >= 720
                ? 1550000
                : 640000
            : 480000,
        audioBitsPerSecond: monitor && clip ? 128000 : 48000,
        // After a gap in the captured video, a decoder may have to wait
        // for the next keyframe. Limit that tail for buffered movies.
        videoKeyFrameIntervalDuration: monitor && clip ? 500 : 2000,
      }));

      recorder.ondataavailable = ({ data }) => {
        if (data.size) enqueue(r, data);
      };
      recorder.onerror = () => fail(r);
      recorder.onstop = () => {
        if (run !== r) return;
        if (!r.finished) return fail(r);
        enqueue(r, new Blob());
      };
      const start = performance.now();
      clearTimeout(r.startup);
      recorder.start(450);
      if (clip) el("pause").disabled = false;
      function finish() {
        if (r !== run || r.finished) return;
        r.finished = true;
        if (!clip) draw(duration);
        // Keep the source until main confirms the final packet. If the
        // channel dies while draining, replay from the last displayed part.
        if (clip && monitor) {
          el("pause").disabled = el("seek").disabled = true;
          stopEncoder(r);
        } else release(r);
      }
      if (clip)
        clip.video.addEventListener("ended", finish, {
          signal: r.events.signal,
        });
      let due = start + frameMs;
      const clock = {};
      function tick() {
        r.wake = undefined;
        if (run !== r || r.finished) return;
        if (clip) {
          // A slice may span several in-flight packets. The age of the
          // slice includes progress on its predecessors, not just a stall.
          const now = performance.now();
          if (monitor) {
            r.atEnd = sourceAtEnd(clip, now, r.atEnd);
            if (r.atEnd !== undefined && now - r.atEnd >= 650) return finish();
          }
          const progress = r.pending
            ? Math.max(
                r.pending.capturedAt,
                monitor ? (r.lastProgress ?? 0) : 0,
              )
            : now;
          if (r.pending) {
            const waiting = r.parts[limit];
            r.quality.stalled(
              r.pending.capturedAt,
              now,
              !!waiting && now - waiting.slice.capturedAt > 250,
              progress,
            );
          }
          const held = r.brake?.(now - progress, r.queued, r.parts.length);
          if (held && recorder.state === "recording") recorder.pause();
          if (!held && recorder.state === "paused") recorder.resume();
          if (r.capture) r.quality.capture(now, held, now - due);
          r.quality.observe(performance.now(), held, now - progress);
          r.capture?.requestFrame();
          drawVideo(clip.video, r.quality.profile);
          if (held) {
            clock.fps = undefined;
            due = performance.now() + 200;
            r.timer = setTimeout(tick, 200);
            r.wake = () => {
              r.wake = undefined;
              clearTimeout(r.timer);
              due = performance.now();
              r.timer = setTimeout(tick, 0);
            };
            return;
          }
          if (r.capture) {
            const finished = performance.now();
            due = nextCaptureTime(
              due,
              finished,
              r.quality.profile.fps,
              now,
              clock,
            );
            r.timer = setTimeout(tick, Math.ceil(due - finished));
            return;
          }
        } else draw(Math.min(duration, performance.now() - start));
        r.timer = setTimeout(
          tick,
          clip ? 1000 / r.quality.profile.fps : frameMs,
        );
      }
      r.timer = setTimeout(tick, frameMs);
      if (!clip) r.end = setTimeout(finish, duration);
    } catch {
      fail(r);
    }
  }
  el("broadcast").onclick = () => {
    if (!el("broadcast").hidden) void publish();
  };
  window.addEventListener("pagehide", reset);
  const control = {
    dispose() {
      window.removeEventListener("pagehide", reset);
      monitor?.dispose();
      reset();
    },
    authorize(grant, recovering = false) {
      if (grant && run?.draining && !recovering) {
        run.next = grant;
        return;
      }
      if (recovering) monitor?.suspend();
      else if (!grant) monitor?.clear();
      if (recovering && run?.clip && (!run.finished || monitor)) {
        const old = run;
        suspended = old;
        id = run = undefined;
        const video = old.clip.video;
        old.clip.generation++;
        old.paused = old.clip.pauseRequested;
        stopEncoder(old);
        if (!old.stream && old.audio && old.audio.state !== "closed")
          void old.audio.close().catch(() => {});
        old.parts.length = 0;
        video.pause();
        if (
          // In a buffered room the source can be seconds ahead even when
          // paused. A user seek already resets the checkpoint to its target.
          (monitor || !old.paused) &&
          !video.seeking &&
          Number.isFinite(old.checkpoints?.position)
        )
          video.currentTime = old.checkpoints.position;
        el("pause").disabled = el("seek").disabled = true;
        status.textContent = "Пауза до восстановления связи";
        return;
      }
      if (recovering && suspended) return;
      if (grant && suspended) {
        const previous = suspended;
        suspended = undefined;
        id = grant;
        void publish(previous.clip, previous);
        return;
      }
      if (id === grant && !suspended) return;
      const finished = !!grant && run?.finished;
      reset();
      id = grant;
      local.authorize(grant);
      if (finished)
        status.textContent = "Показ завершён. Выберите следующее видео.";
      el("movie").hidden = !id;
    },
  };
  return control;
}
