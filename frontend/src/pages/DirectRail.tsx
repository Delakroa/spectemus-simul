import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { MessageSquare, Mic, MicOff, Send, Users, Volume2 } from "lucide-react";
import { DirectStats } from "./DirectStats";
import { createVoice } from "./directVoice";
import type { RoomState } from "./directBridge";

type Voice = ReturnType<typeof createVoice>;
const api = window.spectemusRoom;
function VoicePanel({ id, socialId }: { id: number; socialId: string }) {
  const ref = useRef<Voice | undefined>(undefined);
  const [mode, setMode] = useState<"off" | "listen" | "starting" | "speak">("off");
  const [volume, setVolume] = useState(0.7);
  const [error, setError] = useState("");
  const [hearing, setHearing] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  function stop() {
    ref.current?.close();
    ref.current = undefined;
    window.clearTimeout(timer.current);
    setMode("off");
    setHearing(false);
  }
  useLayoutEffect(() => {
    const unsubscribe = api.onConversation?.((grant, kind, data) => {
      if (grant !== socialId || kind !== "voice" || !ref.current) return;
      if (!ref.current.play(data)) return;
      setHearing(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setHearing(false), 600);
    });
    const close = () => ref.current?.close();
    window.addEventListener("pagehide", close);
    return () => {
      unsubscribe?.();
      window.removeEventListener("pagehide", close);
      window.clearTimeout(timer.current);
      close();
      ref.current = undefined;
    };
  }, [socialId]);
  async function start(mic: boolean) {
    setError("");
    stop();
    let voice: Voice | undefined;
    try {
      voice = ref.current = createVoice();
      voice.volume(volume);
      setMode("starting");
      await voice.listen();
      if (voice !== ref.current) return;
      if (mic)
        await voice.capture(
          async () => (await api.invoke("armMic", id, socialId)) === true,
          (bytes) => {
            void api.invoke("voice", id, socialId, bytes).catch(() => {});
          },
          () => {
            if (ref.current === voice) {
              stop();
              setError("Микрофон отключён.");
            }
          },
        );
      if (ref.current === voice) setMode(mic ? "speak" : "listen");
    } catch {
      if (ref.current !== voice) return;
      stop();
      setError(
        mic
          ? "Не удалось включить микрофон. Проверьте разрешение в настройках системы."
          : "Не удалось включить голос.",
      );
    }
  }
  const speaking = mode === "speak";
  return (
    <section className="room-card direct-voice">
      <h3>
        <Mic size={17} />
        Голосовой чат
      </h3>
      <div className="direct-buttons">
        <button
          id="speak"
          className={"button" + (speaking ? " button--danger" : "")}
          onClick={() => (speaking || mode === "starting" ? stop() : void start(true))}
        >
          {speaking ? <MicOff size={16} /> : <Mic size={16} />}
          {speaking ? "Выйти из разговора" : mode === "starting" ? "Отменить" : "Включить микрофон"}
        </button>
        {mode !== "starting" && (
          <button
            id="listen"
            className="button"
            onClick={() => (mode === "listen" ? stop() : void start(false))}
          >
            {mode === "listen"
              ? "Выйти из разговора"
              : speaking
                ? "Выключить микрофон"
                : "Слушать собеседника"}
          </button>
        )}
      </div>
      {mode !== "off" && (
        <label>
          <Volume2 size={16} />
          <input
            aria-label="Громкость собеседника"
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={volume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              ref.current?.volume(v);
            }}
          />
        </label>
      )}
      <p role="status" id="voiceState" data-mode={mode} data-receiving={hearing}>
        {error ||
          (speaking
            ? "Приём голоса и микрофон включены"
            : mode === "starting"
              ? "Включаем голос…"
              : mode === "listen"
                ? "Вы слушаете · микрофон выключен"
                : "Голосовой чат выключен. Звук фильма — в плеере.")}
      </p>
    </section>
  );
}

type Message = { mine: boolean; text: string; time: string };
export function DirectRail({ room }: { room: RoomState }) {
  const { id, socialId, connection: c } = room;
  const peer = room.role === "host" ? c.name || "Гость" : "Хост";
  const [tab, setTab] = useState<"chat" | "people">("chat");
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  function add(mine: boolean, text: string) {
    const time = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    setMessages((old) => [...old.slice(-99), { mine, text, time }]);
  }
  useLayoutEffect(
    () =>
      api.onConversation?.((grant, kind, data) => {
        if (socialId && grant === socialId && kind === "chat" && typeof data === "string")
          add(false, data);
      }),
    [socialId],
  );
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages, tab]);
  async function send(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!socialId || busy || !text) return;
    setBusy(true);
    setError(false);
    if (await api.invoke("chat", id, socialId, text).catch(() => false)) {
      add(true, text);
      setDraft("");
    } else setError(true);
    setBusy(false);
  }
  return (
    <aside className="direct-people direct-rail">
      <section className="room-card room-card--chat">
        <div className="direct-buttons">
          <button className="button" aria-pressed={tab === "chat"} onClick={() => setTab("chat")}>
            <MessageSquare size={16} />
            Чат · {messages.length}
          </button>
          <button
            className="button"
            aria-pressed={tab === "people"}
            onClick={() => setTab("people")}
          >
            <Users size={16} />
            Участники
          </button>
        </div>
        {tab === "people" ? (
          <div className="direct-roster">
            <strong>{room.name} · вы</strong>
            <span>
              {peer} · {socialId ? "в комнате" : "переподключение"}
            </span>
          </div>
        ) : (
          <>
            <div role="log" aria-label="Чат комнаты" ref={list} id="directMessages">
              {!messages.length && <p>{peer} в комнате. Сообщения хранятся только до выхода.</p>}
              {messages.map((m, i) => (
                <div className={m.mine ? "mine" : ""} key={i}>
                  <small>
                    {m.mine ? "Вы" : peer} · {m.time}
                  </small>
                  {m.text}
                </div>
              ))}
            </div>
            <form className="direct-compose" onSubmit={send}>
              <input
                id="chatDraft"
                value={draft}
                maxLength={500}
                disabled={busy}
                onChange={(e) => setDraft(e.target.value)}
                aria-label="Сообщение"
                placeholder="Написать сообщение…"
              />
              <button
                id="sendChat"
                className="button button--primary"
                aria-label="Отправить"
                disabled={!socialId || busy || !draft.trim()}
              >
                <Send size={17} />
              </button>
            </form>
            {error && <p role="alert">Отправка не подтверждена. Текст сохранён.</p>}
          </>
        )}
      </section>
      {socialId ? (
        <VoicePanel key={socialId} id={id} socialId={socialId} />
      ) : (
        <p>Связь прервалась. После восстановления включите голос заново.</p>
      )}
      <DirectStats key={room.connection.mediaId} room={room} />
    </aside>
  );
}
