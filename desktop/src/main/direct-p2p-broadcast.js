// Both sources share one bounded encoder, queue and grant. No device capture.
function createDirectBroadcast(api, el) {
  const canvas = el("previewVideo"),
    ctx = canvas.getContext("2d"),
    status = el("movieState");
  const duration = 12000,
    frameMs = 1000 / 15;
  let id, run;
  const local = createLocalClip(el, publish);
  function release(r) {
    clearTimeout(r.startup);
    clearInterval(r.timer);
    clearTimeout(r.end);
    if (r.recorder?.state === "recording") r.recorder.stop();
    local.authorize(undefined);
    r.stream?.getTracks().forEach((track) => track.stop());
    if (r.audio?.state && r.audio.state !== "closed")
      void r.audio.close().catch(() => {});
  }
  function reset() {
    const old = run;
    run = undefined;
    id = undefined;
    local.authorize(undefined);
    if (old) {
      old.parts.length = 0;
      release(old);
    }
    ctx.clearRect(0, 0, 640, 360);
    canvas.hidden = true;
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
    const pieces = Math.max(1, Math.ceil(blob.size / 49152));
    if (r.queued + blob.size > 384 * 1024 || r.parts.length + pieces > 16)
      return fail(r);
    r.queued += blob.size;
    if (blob.size === 0) r.parts.push(blob);
    for (let i = 0; i < blob.size; i += 49152)
      r.parts.push(blob.slice(i, i + 49152));
    void drain(r);
  }

  function drawVideo(video) {
    if (video.seeking || video.readyState < 2) return;
    const scale = Math.min(640 / video.videoWidth, 360 / video.videoHeight);
    const w = video.videoWidth * scale,
      h = video.videoHeight * scale;
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, 640, 360);
    ctx.drawImage(video, (640 - w) / 2, (360 - h) / 2, w, h);
  }
  async function publish(clip) {
    if (!id || run) return;
    const r = (run = { id, seq: 0, sent: 0, parts: [], queued: 0 });
    el("sources").hidden = true;
    canvas.hidden = false;
    status.textContent = "Подготовка показа…";
    if (clip) clip.fail = () => fail(r);
    else local.authorize(undefined);
    r.startup = setTimeout(() => fail(r), 5500);
    try {
      r.audio = new AudioContext({ sampleRate: 48000 });
      await r.audio.resume();
      if (run !== r) return;
      const dest = r.audio.createMediaStreamDestination();
      if (clip) {
        const source = r.audio.createMediaElementSource(clip.video);
        source.connect(dest);
        source.connect(r.audio.destination);
        await clip.video.play();
        if (run !== r) return;
        drawVideo(clip.video);
      } else {
        const tone = r.audio.createOscillator(),
          gain = r.audio.createGain();
        tone.frequency.value = 440;
        gain.gain.value = 0.09;
        tone.connect(gain).connect(dest);
        tone.start();
        draw(0);
      }
      r.stream = canvas.captureStream(15);
      r.stream.addTrack(dest.stream.getAudioTracks()[0]);
      const recorder = (r.recorder = new MediaRecorder(r.stream, {
        mimeType: "video/webm;codecs=vp8,opus",
        videoBitsPerSecond: 480000,
        audioBitsPerSecond: 48000,
        videoKeyFrameIntervalDuration: 2000,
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
        release(r);
      }
      if (clip)
        clip.video.addEventListener("ended", finish, {
          signal: clip.events.signal,
        });
      r.timer = setInterval(() => {
        if (clip) drawVideo(clip.video);
        else draw(Math.min(duration, performance.now() - start));
      }, frameMs);
      if (!clip) r.end = setTimeout(finish, duration);
    } catch {
      fail(r);
    }
  }
  el("broadcast").onclick = () => {
    if (!el("broadcast").hidden) void publish();
  };
  window.addEventListener("pagehide", reset);
  return {
    authorize(grant) {
      if (id === grant) return;
      reset();
      id = grant;
      local.authorize(grant);
      el("movie").hidden = !id;
    },
  };
}
