// A bounded synthetic source. No capture of the desktop, camera or microphone.
function createTestPattern(api, el) {
  const canvas = el("previewVideo"),
    ctx = canvas.getContext("2d"),
    status = el("movieState");
  const duration = 12000,
    frameMs = 1000 / 15;
  let id, run;
  function release(r) {
    clearInterval(r.timer);
    clearTimeout(r.end);
    if (r.recorder?.state === "recording") r.recorder.stop();
    r.stream?.getTracks().forEach((track) => track.stop());
    if (r.audio?.state && r.audio.state !== "closed")
      void r.audio.close().catch(() => {});
  }
  function reset() {
    const old = run;
    run = undefined;
    if (old) {
      old.parts.length = 0;
      release(old);
    }
    ctx.clearRect(0, 0, 640, 360);
    canvas.hidden = true;
    el("broadcast").hidden = false;
    status.textContent = "";
  }
  function fail(r) {
    if (run !== r) return;
    reset();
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
  async function drain(r) {
    if (r.busy || r !== run) return;
    r.busy = true;
    try {
      while (run === r && r.parts.length) {
        const blob = r.parts.shift();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (run !== r) return;
        if (!(await api.sendPart(r.id, r.seq++, bytes))) throw Error();
        if (run !== r) return;
        r.queued -= bytes.length;
        r.sent += bytes.length;
        status.textContent = bytes.length
          ? "Доставлено гостю: " + Math.ceil(r.sent / 1024) + " КиБ"
          : "Ролик доставлен полностью";
      }
    } catch {
      fail(r);
    } finally {
      r.busy = false;
    }
  }
  function enqueue(r, blob) {
    if (run !== r) return;
    const pieces = Math.max(1, Math.ceil(blob.size / 49152));
    if (r.queued + blob.size > 384 * 1024 || r.parts.length + pieces > 16)
      return fail(r);
    r.queued += blob.size;
    if (blob.size === 0) r.parts.push(blob);
    for (let i = 0; i < blob.size; i += 49152)
      r.parts.push(blob.slice(i, i + 49152));
    void drain(r);
  }

  el("broadcast").onclick = async () => {
    if (!id || run) return;
    const r = (run = { id, seq: 0, sent: 0, parts: [], queued: 0 });
    el("broadcast").hidden = true;
    canvas.hidden = false;
    status.textContent = "Подготовка тестовой трансляции…";
    try {
      r.audio = new AudioContext({ sampleRate: 48000 });
      await r.audio.resume();
      if (run !== r) return;
      const dest = r.audio.createMediaStreamDestination();
      const tone = r.audio.createOscillator(),
        gain = r.audio.createGain();
      tone.frequency.value = 440;
      gain.gain.value = 0.09;
      tone.connect(gain).connect(dest);
      tone.start();
      draw(0);
      r.stream = canvas.captureStream(15);
      r.stream.addTrack(dest.stream.getAudioTracks()[0]);
      const recorder = (r.recorder = new MediaRecorder(r.stream, {
        mimeType: "video/webm;codecs=vp8,opus",
        videoBitsPerSecond: 480000,
        audioBitsPerSecond: 48000,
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
      recorder.start(450);
      r.timer = setInterval(
        () => draw(Math.min(duration, performance.now() - start)),
        frameMs,
      );
      r.end = setTimeout(() => {
        r.finished = true;
        draw(duration);
        release(r);
      }, duration);
    } catch {
      fail(r);
    }
  };
  window.addEventListener("pagehide", reset);
  return {
    authorize(grant) {
      if (id === grant) return;
      reset();
      id = grant;
      el("movie").hidden = !id;
    },
  };
}
