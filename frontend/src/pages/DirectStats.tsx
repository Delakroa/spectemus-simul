import { useEffect, useState } from "react";
import type { RoomState } from "./directBridge";

export function DirectStats({ room }: { room: RoomState }) {
  const { id, role, socialId } = room;
  const [info, setInfo] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!socialId) return;
    const player = document.getElementById(
      role === "host" ? "monitorVideo" : "video",
    ) as HTMLVideoElement | null;
    if (!player) return;
    const v = player;
    let waits = 0,
      ended = false,
      frames = 0,
      previous = performance.now();
    const waiting = () => {
      if (v.currentTime > 0 && !v.ended) waits++;
    };
    v.addEventListener("waiting", waiting);
    async function read() {
      if (!v.videoHeight || v.ended || ended) return;
      const now = performance.now(),
        q = v.getVideoPlaybackQuality();
      const decoded = q.totalVideoFrames - q.droppedVideoFrames;
      const fps = Math.max(0, Math.round(((decoded - frames) * 1000) / (now - previous)));
      frames = decoded;
      previous = now;
      let buffer = 0;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) > v.currentTime)
          buffer = Math.round((v.buffered.end(i) - v.currentTime) * 1000);
      }
      const metrics = [v.videoWidth, v.videoHeight, fps, buffer, q.droppedVideoFrames, waits];
      const reply = await window.spectemusRoom
        .invoke("metrics", id, socialId, metrics)
        .catch(() => null);
      if (!reply || typeof reply !== "object" || ended) return;
      const data = reply as Record<string, unknown>;
      const stats = [
        v.videoWidth + " × " + v.videoHeight,
        fps + " кадр/с",
        "запас " + (buffer / 1000).toFixed(1) + " с",
      ];
      if (typeof data.videoKbps === "number") stats.push(data.videoKbps + " кбит/с");
      if (typeof data.lastAckMs === "number") stats.push("подтверждение " + data.lastAckMs + " мс");
      stats.push("пропущено кадров: " + q.droppedVideoFrames, "ожиданий: " + waits);
      setInfo(stats.join(" · "));
    }
    const timer = window.setInterval(() => void read(), 2000);
    return () => {
      ended = true;
      window.clearInterval(timer);
      v.removeEventListener("waiting", waiting);
    };
  }, [id, role, socialId, room.connection.mediaId]);
  return (
    <details className="direct-metrics">
      <summary>Диагностика сеанса</summary>
      <p id="streamStats">{info || "Ждём данные плеера"}</p>
      <button
        className="button"
        onClick={() =>
          void window.spectemusRoom
            .invoke("report", id)
            .then((ok) => setCopied(!!ok))
            .catch(() => setCopied(false))
        }
      >
        {copied ? "Отчёт скопирован" : "Скопировать диагностику"}
      </button>
    </details>
  );
}
