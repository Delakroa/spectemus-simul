import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

// Bench only. Generate known frames and an identifiable tone, never open user media.
export function createClipFixtures(
  dir,
  duration = 30,
  markTime = false,
  format = "mp4",
  fullHD = false,
) {
  assert(["mp4", "mkv", "mov"].includes(format));
  // Eight large patches encode the source quarter-second independently of
  // MediaRecorder and the guest's WebM clock. Only used in the recovery test.
  const marks = markTime
    ? Array.from({ length: 8 }, (_, bit) => {
        const box = "drawbox=x=" + bit * 140 + ":y=360:w=120:h=120";
        return (
          box +
          ":color=black:t=fill," +
          box +
          ":color=white:t=fill:enable='mod(floor(t*4/" +
          2 ** bit +
          "),2)'"
        );
      })
    : [];
  function make(name, args) {
    const file = join(dir, name);
    execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...args, file], {
      timeout: fullHD || duration > 126 ? 105000 : 30000,
    });
    return file;
  }
  return {
    duration,
    audioOnly: make("audio.mp4", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=1",
      "-c:a",
      "aac",
    ]),
    movie: make("fixture." + format, [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=" +
        (fullHD ? "1920x1080" : "1280x720") +
        ":rate=24:duration=" +
        duration,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=" + duration,
      "-vf",
      [
        "drawbox=x=0:y=0:w=300:h=300:color=red:t=fill:enable='lt(t,12)',drawbox=x=0:y=0:w=300:h=300:color=blue:t=fill:enable='gte(t,12)'",
        ...marks,
      ].join(","),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      ...(format === "mkv" ? [] : ["-movflags", "+faststart"]),
    ]),
    silent: make("silent.webm", [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=15:duration=15",
      "-c:v",
      "libvpx",
      "-deadline",
      "realtime",
      "-an",
    ]),
  };
}
export function checkLocalClip({
  host,
  guest,
  js,
  until,
  button,
  fixtures,
  counts,
}) {
  const local = (expr) => js(host, expr);
  const remote = (expr) => js(guest, expr);
  const source = "document.querySelector('#localPreview video')";
  const debuggerClient = host.webContents.debugger;
  async function pick(file) {
    // Replace only the OS picker. Chromium opens the real fixture from disk.
    await until(() => local("!!el('choose').offsetWidth"));
    debuggerClient.attach();
    try {
      await debuggerClient.sendCommand("Page.enable");
      await debuggerClient.sendCommand("Page.setInterceptFileChooserDialog", {
        enabled: true,
      });
      const opened = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("picker")), 2500);
        const handler = (_event, method, params) => {
          if (method !== "Page.fileChooserOpened") return;
          clearTimeout(timeout);
          debuggerClient.off("message", handler);
          resolve(params.backendNodeId);
        };
        debuggerClient.on("message", handler);
      });
      await host.webContents.executeJavaScript("el('choose').click()", true);
      const backendNodeId = await opened;
      await debuggerClient.sendCommand("DOM.setFileInputFiles", {
        files: [file],
        backendNodeId,
      });
    } finally {
      debuggerClient.detach();
    }
    if (file === fixtures.audioOnly) {
      await until(() =>
        local(
          "el('fileState').textContent.startsWith('Видео не открылось') && el('controls').hidden",
        ),
      );
    } else
      await until(() =>
        local("!!el('share').offsetWidth && !el('share').disabled"),
      );
  }
  async function seek(t) {
    await local(
      `el('seek').value=${t};el('seek').dispatchEvent(new Event('input'))`,
    );
    await until(() =>
      local(`!${source}.seeking && Math.abs(${source}.currentTime-${t}) < .15`),
    );
  }
  function pixel(channel) {
    return remote(`(()=>{
      const v=el("video"), ctx=document.createElement("canvas").getContext("2d");
      if(!v.videoWidth) return false;
      ctx.drawImage(v, 0, 0);
      return ctx.getImageData(32,32,1,1).data[${channel}] > 190;
    })()`);
  }
  async function play() {
    await host.webContents.executeJavaScript("el('share').click()", true);
    await until(() =>
      local(
        "!el('choose').offsetWidth && !el('share').offsetWidth && !!el('pause').offsetWidth",
      ),
    );
  }
  async function tone() {
    await until(
      () =>
        remote(`(()=>{
        const data = new Float32Array(an.frequencyBinCount);
        an.getFloatFrequencyData(data);
        const freq=data.indexOf(Math.max(...data))*ac.sampleRate/an.fftSize;
        return Math.abs(freq-660)<25 && Math.max(...data)>-70;
      })()`),
      3500,
    );
  }
  return {
    tone,
    seek,
    displayed() {
      return remote(`(()=>{
        const v=el("video"), c=document.createElement("canvas");
        c.width=128; c.height=72;
        const ctx=c.getContext("2d");
        ctx.drawImage(v, 0, 0, 128, 72);
        let value=0;
        for(let i=0;i<8;i++){
          if(ctx.getImageData(i*14+6,42,1,1).data[0]>128) value+=2**i;
        }
        return value/4;
      })()`);
    },
    async preview() {
      await pick(fixtures.audioOnly);
      assert.equal(counts.bytes, 0);
      await pick(fixtures.silent);
      await pick(fixtures.movie);
      await seek(2);
      await wait(550);
      assert.equal(counts.bytes, 0);
      assert(
        await remote("!el('video').getAttribute('src') && el('video').muted"),
      );
      await play();
      await until(() => pixel(0), 7000);
      console.log("guest red frame");
      await guest.webContents.executeJavaScript(
        `
        window.ac = new AudioContext();
        window.an = ac.createAnalyser();
        an.smoothingTimeConstant = 0;
        ac.createMediaElementSource(el("video")).connect(an);
        el("sound").click();
        ac.resume().then(()=>true)`,
        true,
      );
      await tone();
      console.log("guest tone 660 Hz");
      await button(host, "pause");
      const t = await local(source + ".currentTime");
      await wait(400);
      assert.equal(await local(source + ".currentTime"), t);
      await seek(15);
      const start = performance.now();
      const ahead = await remote(
        "el('video').buffered.end(0)-el('video').currentTime",
      );
      console.log("seek at pause", JSON.stringify({ t, ahead }));
      await until(() => pixel(2), 3500);
      console.log(
        "guest seek visible ms",
        Math.round(performance.now() - start),
      );
      await button(host, "pause");
      await until(() => local(source + ".currentTime > 15.2"));
      console.log("pause, seek to blue frame and resume");
    },
    async adaptive(stats, constrain) {
      assert.equal((await stats()).height, 360);
      async function resolution(height, timeout) {
        await until(async () => (await stats()).height === height, timeout);
        await until(
          () =>
            remote(
              "el('reserve').textContent.includes('× " +
                height +
                "') && !el('video').muted",
            ),
          1000,
        );
      }
      await resolution(720, 16000);
      const hd = await stats();
      constrain(true);
      const start = performance.now();
      await resolution(180, 12000);
      const low = await stats();
      await wait(4800);
      const stable = await stats();
      assert.equal(stable.height, 180);
      assert(
        stable.time - low.time > 3.5 &&
          stable.frames > low.frames + 20 &&
          stable.audio > low.audio,
      );
      const weakMs = performance.now() - start;
      console.log(
        "weak 225 kbps",
        JSON.stringify({
          weakMs,
          advanced: stable.time - hd.time,
          height: stable.height,
          frames: stable.frames,
          ahead: stable.end - stable.time,
        }),
      );
      constrain(false);
      const healthy = performance.now();
      await resolution(360, 16500);
      await resolution(720, 13000);
      const restored = await stats();
      assert(
        restored.audio > stable.audio &&
          restored.frames > stable.frames &&
          restored.end - restored.time < 10,
      );
      console.log(
        "recovered",
        JSON.stringify({ ...restored, ms: performance.now() - healthy }),
      );
    },
    async start(action) {
      if (action === "replace-invalid") await pick(fixtures.audioOnly);
      await pick(action === "cancel" ? fixtures.silent : fixtures.movie);
      if (action === "tail") await seek(fixtures.duration - 3);
      if (action === "short") await seek(fixtures.duration - 1);
      await play();
    },
    async released() {
      await until(() => local("!" + source + " && el('controls').hidden"));
    },
  };
}
