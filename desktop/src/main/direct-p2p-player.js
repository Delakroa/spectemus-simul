// Account for encoded input until Chromium reports that the corresponding
// history is gone. Keep one second of overlap for partial WebM clusters.
function createPlaybackWindow() {
  const parts = [];
  let retained = 0;
  return {
    reserve(bytes) {
      if (retained + bytes > 3 * 1024 * 1024 || parts.length >= 192)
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

function createDirectPlayer(api, el) {
  const video = el("video"),
    status = el("movieState");
  const mime = 'video/webm; codecs="vp8,opus"';
  let run;
  function clear() {
    const old = run;
    run = undefined;
    if (old) {
      old.events.abort();
      if (old.source?.readyState === "open" && old.buffer?.updating) {
        try {
          old.buffer.abort();
        } catch {
          /* detached during shutdown */
        }
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
      if (old.url) URL.revokeObjectURL(old.url);
    }
    video.muted = true;
    el("sound").textContent = "Включить звук";
    status.textContent = "";
  }
  function fail(r) {
    if (run !== r) return;
    clear();
    void api.failVideo(r.id);
  }
  function once(target, event, r, begin) {
    return new Promise((resolve, reject) => {
      const { signal } = r.events;
      const cancel = () => reject(Error("CLOSED"));
      signal.addEventListener("abort", cancel, { once: true });
      target.addEventListener(
        event,
        () => {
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
    r.buffer.addEventListener("error", () => fail(r), {
      signal: r.events.signal,
    });
  }
  api.onPart(async (id, seq, bytes) => {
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
        if (!r.started && r.buffer.buffered.length) {
          r.started = true;
          void video.play().catch(() => {
            if (run === r)
              status.textContent =
                "Нажмите «Включить звук» для воспроизведения";
          });
        }
      } else {
        if (!r.started) throw Error();
        r.source.endOfStream();
      }
      r.seq++;
      r.busy = false;
      if (!(await api.appended(id, seq))) fail(r);
    } catch {
      fail(r);
    }
  });
  el("sound").onclick = () => {
    video.muted = !video.muted;
    video.volume = Number(el("volume").value);
    el("sound").textContent = video.muted ? "Включить звук" : "Выключить звук";
    if (video.src && !video.ended) void video.play().catch(() => {});
  };
  el("volume").oninput = () => {
    video.volume = Number(el("volume").value);
  };
  window.addEventListener("pagehide", clear);
  return {
    authorize(id) {
      if (id === run?.id) return;
      clear();
      el("movie").hidden = !id;
      if (!id) return;
      const r = (run = { id, seq: 0, events: new AbortController() });
      const options = { signal: r.events.signal };
      video.addEventListener("error", () => fail(r), options);
      video.addEventListener(
        "playing",
        () => {
          status.textContent =
            "Прямой показ · " + video.videoWidth + " × " + video.videoHeight;
        },
        options,
      );
      video.addEventListener(
        "ended",
        () => {
          status.textContent = "Просмотр завершён";
        },
        options,
      );
      r.history = createPlaybackWindow();
      status.textContent = "Ждём запуска видео у хоста";
    },
  };
}
