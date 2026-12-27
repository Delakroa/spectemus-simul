// The File and its blob URL belong to this window and to one admission only.
function createLocalClip(el, publish) {
  const hint = el("fileState"),
    seek = el("seek"),
    share = el("share"),
    pause = el("pause");
  const formats = [".mp4", ".m4v", ".webm", ".mkv", ".mov"];
  const help =
    "MP4, M4V, WebM, MKV и MOV · до 4K. Проверим поддержку перед показом.";
  let grant,
    current,
    choosing = 0;
  function clear() {
    choosing++;
    const old = current;
    current = undefined;
    if (old) {
      clearTimeout(old.timeout);
      old.events.abort();
      old.video.pause();
      old.video.removeAttribute("src");
      old.video.load();
      old.video.remove();
      URL.revokeObjectURL(old.url);
    }
    hint.textContent = "";
    el("controls").hidden = true;
    el("discard").hidden = true;
    el("broadcast").hidden = false;
  }
  function reject(message) {
    clear();
    hint.textContent = message;
  }
  function time(t) {
    return (
      Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0")
    );
  }
  function select(file) {
    clear();
    if (
      !file.size ||
      !formats.some((ext) => file.name.toLowerCase().endsWith(ext))
    )
      return reject("Выберите непустое видео MP4, M4V, WebM, MKV или MOV.");
    const video = document.createElement("video");
    const clip = (current = {
      video,
      pauseRequested: false,
      generation: 0,
      events: new AbortController(),
      url: URL.createObjectURL(file),
    });
    const options = { signal: clip.events.signal };
    function invalid() {
      if (current !== clip) return;
      if (clip.live) clip.fail();
      else
        reject(
          "Видео не открылось. Возможно, не поддерживается кодек. Попробуйте MP4 (H.264/AAC) или WebM (VP8/Opus).",
        );
    }
    function guard() {
      if (
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        !video.videoWidth ||
        !video.videoHeight ||
        Math.max(video.videoWidth, video.videoHeight) > 4096 ||
        Math.min(video.videoWidth, video.videoHeight) > 2160
      ) {
        invalid();
        return false;
      }
      return true;
    }
    function position() {
      if (!clip.ready) return;
      seek.value = video.currentTime;
      el("position").textContent =
        "Позиция · " + time(video.currentTime) + " / " + time(video.duration);
      share.disabled =
        video.seeking || video.ended || video.currentTime >= video.duration;
    }
    el("broadcast").hidden = true;
    el("discard").hidden = false;
    hint.textContent = "Открываем видео на этом компьютере…";
    video.disablePictureInPicture = true;
    video.preload = "auto";
    video.hidden = true;
    video.addEventListener("error", invalid, options);
    video.addEventListener("loadedmetadata", guard, options);
    video.addEventListener("resize", guard, options);
    video.addEventListener(
      "loadeddata",
      () => {
        if (!guard()) return;
        clearTimeout(clip.timeout);
        clip.ready = true;
        const quality = el("streamQuality");
        if (quality?.options) {
          for (const option of quality.options) {
            const h = Number(option.value);
            option.disabled =
              h > video.videoHeight || (h * 16) / 9 > video.videoWidth;
          }
          if (quality.selectedOptions[0]?.disabled) quality.value = "0";
          const highest = [...quality.options]
            .filter((option) => !option.disabled)
            .at(-1);
          quality.options[0].textContent =
            Number(highest?.value) > 0
              ? "Авто · до " + highest.value + "p"
              : "Авто";
        }
        video.hidden = false;
        pause.hidden = true;
        share.hidden = false;
        el("controls").hidden = false;
        hint.textContent =
          video.videoWidth +
          " × " +
          video.videoHeight +
          " · Только у вас. Выберите начало показа.";
        seek.max = video.duration;
        position();
      },
      { ...options, once: true },
    );
    for (const event of ["timeupdate", "seeked"])
      video.addEventListener(event, position, options);
    clip.timeout = setTimeout(invalid, 8000);
    el("localPreview").replaceChildren(video);
    video.src = clip.url;
  }
  el("discard").onclick = () => {
    if (!grant || current?.live) return;
    clear();
    hint.textContent = help;
  };
  el("choose").onclick = () => {
    if (!grant || current?.live) return;
    const ticket = grant,
      request = ++choosing,
      input = document.createElement("input");
    input.type = "file";
    input.accept = formats.join(",");
    input.onchange = () => {
      const file = input.files[0];
      if (file && grant === ticket && request === choosing && !current?.live)
        select(file);
    };
    input.click();
  };
  seek.oninput = () => {
    if (!current?.ready || seek.disabled) return;
    const v = current.video;
    share.disabled = true;
    v.currentTime = Math.min(v.duration, Math.max(0, seek.valueAsNumber));
  };
  share.onclick = () => {
    const clip = current;
    if (
      !grant ||
      !clip?.ready ||
      clip.live ||
      share.disabled ||
      clip.video.seeking
    )
      return;
    clip.live = true;
    clip.video.hidden = true;
    hint.textContent = "Идёт показ";
    share.hidden = true;
    pause.hidden = false;
    pause.disabled = true;
    pause.textContent = "Пауза";
    publish(clip);
  };
  pause.onclick = async () => {
    const clip = current;
    if (!clip?.live || pause.disabled) return;
    const v = clip.video;
    if (!v.paused) {
      clip.pauseRequested = true;
      v.pause();
      pause.textContent = "Продолжить";
      return;
    }
    const generation = clip.generation;
    const same = () => current === clip && clip.generation === generation;
    clip.pauseRequested = false;
    pause.disabled = true;
    try {
      await v.play();
      if (same()) pause.textContent = "Пауза";
    } catch {
      if (same()) clip.fail();
    } finally {
      if (same()) pause.disabled = false;
    }
  };
  return {
    authorize(id) {
      clear();
      grant = id;
      if (grant) hint.textContent = help;
    },
  };
}
