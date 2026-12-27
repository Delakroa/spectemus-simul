import { useLayoutEffect, useRef } from "react";
import { FolderOpen, Maximize, Play } from "lucide-react";
import type { MediaControl, RoomState } from "./directBridge";

// The existing player owns these elements (and their hidden states) for a
// single admission. Room ticks must never remount a playing video.
export function DirectMedia({ room }: { room: RoomState }) {
  const { id, role, connection } = room;
  const ref = useRef<MediaControl | null>(null);
  const movie = useRef<HTMLDivElement>(null);
  const recovering = connection.phase === "RECOVERING";
  useLayoutEffect(() => {
    const bridge = window.spectemusRoom;
    const call =
      (cmd: string) =>
      (...args: unknown[]) =>
        bridge.invoke(cmd, id, ...args).catch(() => false);
    let unsubscribe: (() => void) | undefined;
    const factory = role === "host" ? window.createDirectBroadcast : window.createDirectPlayer;
    const elements = movie.current!;
    const controller = factory(
      {
        waitForEnd: true,
        sendPart: call("sendPart"),
        appended: call("appended"),
        failVideo: call("failVideo"),
        onPart: (listener) => {
          unsubscribe = bridge.onPart(listener);
        },
      },
      (key) => (key === "movie" ? elements : elements.querySelector<HTMLElement>("#" + key)),
    );
    ref.current = controller;
    return () => {
      unsubscribe?.();
      controller.dispose();
      ref.current = null;
    };
  }, [id, role]);
  useLayoutEffect(() => {
    ref.current?.authorize(connection.mediaId, recovering);
  }, [connection.mediaId, recovering]);
  function expand() {
    const item = movie.current;
    if (!item) return;
    void (document.fullscreenElement ? document.exitFullscreen() : item.requestFullscreen()).catch(
      () => {},
    );
  }
  return (
    <div id="movie" ref={movie} hidden>
      {role === "host" ? (
        <>
          <div className="direct-buttons" id="sources">
            <button className="button button--primary" id="choose">
              <FolderOpen size={18} />
              Выбрать файл
            </button>
            <button className="button" id="discard" hidden>
              Убрать файл
            </button>
            <button className="button" id="broadcast">
              <Play size={16} />
              Тестовый ролик · 12 с
            </button>
          </div>
          <p id="fileState" role="status" />
          <div id="localPreview" />
          <canvas id="previewVideo" width="640" height="360" hidden />
          <div id="monitor" hidden>
            <video id="monitorVideo" muted playsInline disablePictureInPicture />
            <canvas id="monitorStill" hidden />
            <p id="monitorState" role="status" />
            <p id="monitorReserve" hidden />
            <div className="direct-buttons">
              <button className="button" id="monitorSound">
                Включить звук
              </button>
              <input
                id="monitorVolume"
                type="range"
                min="0"
                max="1"
                defaultValue="0.7"
                step="0.01"
                aria-label="Громкость хоста"
              />
              <button className="button" onClick={expand} aria-label="Полный экран">
                <Maximize size={16} />
              </button>
            </div>
          </div>
          <div id="controls" hidden>
            <label className="direct-quality">
              Качество для гостя
              <select id="streamQuality" defaultValue="0">
                <option value="0">Авто · до 1080p</option>
                {[360, 720, 1080].map((h) => (
                  <option key={h} value={h}>
                    {h}p
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="seek" id="position">
              Позиция в видео
            </label>
            <input id="seek" type="range" min="0" step="any" defaultValue="0" />
            <div className="direct-buttons">
              <button className="button button--primary" id="share">
                Начать показ со звуком
              </button>
              <button className="button" id="pause" hidden>
                Пауза
              </button>
            </div>
          </div>
          <p id="movieState" role="status" />
        </>
      ) : (
        <>
          <video id="video" muted playsInline disablePictureInPicture />
          <canvas id="still" hidden />
          <p id="movieState" role="status" />
          <p id="reserve" />
          <div className="direct-buttons">
            <button className="button" id="sound">
              Включить звук
            </button>
            <input
              id="volume"
              aria-label="Громкость"
              type="range"
              min="0"
              max="1"
              defaultValue="0.4"
              step="0.01"
            />
            <button className="button" onClick={expand} aria-label="Полный экран">
              <Maximize size={16} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
