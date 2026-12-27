import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Film, LogIn, Plus, Power, QrCode, Users, Wifi, WifiOff } from "lucide-react";
import { AppFrame, Brand } from "../components/AppFrame";
import { HomeHero } from "../components/HomeHero";
import { DirectMedia } from "./DirectMedia";
import type { Qr, RoomState } from "./directBridge";

declare const __P2P_BUILD__: string;
const api = window.spectemusRoom;
const call = (command: string, id: number, ...args: unknown[]) =>
  api.invoke(command, id, ...args).catch(() => false);
const time = (s = 0) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");

function Lobby() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const recover = useRef<HTMLInputElement>(null);
  async function enter(e: FormEvent<HTMLFormElement>, host: boolean) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const name = String(data.get("name")).trim();
    const link = String(data.get("link")).trim();
    if (!/^[A-Za-zА-Яа-яЁё0-9_. -]{1,32}$/.test(name) || !/[A-Za-zА-Яа-яЁё0-9]/.test(name)) {
      setError(
        "В имени нужны буквы или цифры. Можно добавить пробел, точку, дефис или подчёркивание.",
      );
      return;
    }
    if (!host && !link) {
      setError("Вставьте ссылку, которую вам прислал хост.");
      return;
    }
    setError("");
    setBusy(true);
    const reconnect = recover.current?.checked === true;
    const ok = host
      ? await call("create", 0, name, reconnect)
      : await call("join", 0, link, name, reconnect);
    if (!ok) {
      setBusy(false);
      setError("Не удалось открыть комнату. Проверьте имя и приглашение.");
    }
  }
  return (
    <div className="home home--entry together">
      <HomeHero>
        <span className="service-status">Вдвоём через интернет · Прямая связь</span>
      </HomeHero>
      <section className="room-workspace" aria-labelledby="entryTitle">
        <div className="room-workspace__heading">
          <div>
            <p className="eyebrow">На обоих компьютерах — Spectemus Simul</p>
            <h2 id="entryTitle">Начните совместный просмотр</h2>
          </div>
        </div>
        <div className="room-actions">
          <form className="room-form" onSubmit={(e) => void enter(e, true)}>
            <label htmlFor="hostName">Создать комнату</label>
            <div className="room-form__row">
              <input
                id="hostName"
                name="name"
                aria-label="Ваше имя хоста"
                autoComplete="off"
                maxLength={32}
                placeholder="Ваше имя"
                defaultValue="Хост"
                required
              />
              <button className="button button--primary" id="create" disabled={busy}>
                <Plus size={18} />
                Создать
              </button>
            </div>
          </form>
          <form className="room-form" onSubmit={(e) => void enter(e, false)}>
            <label htmlFor="link">Войти гостем</label>
            <div className="room-form__grid">
              <input
                id="link"
                name="link"
                type="password"
                maxLength={800}
                autoComplete="off"
                placeholder="Ссылка от хоста"
                required
              />
              <input
                name="name"
                aria-label="Ваше имя гостя"
                id="guestName"
                autoComplete="off"
                maxLength={32}
                placeholder="Ваше имя"
                defaultValue="Гость"
                required
              />
              <button className="button" id="join" disabled={busy}>
                <LogIn size={18} />
                Войти
              </button>
            </div>
          </form>
        </div>
        {error && <p role="alert">{error}</p>}
        <p>
          Фильм идёт напрямую между компьютерами. При создании комнаты или подтверждении входа узлы
          поиска и STUN увидят ваш IP.
        </p>
        <label className="recover">
          <input ref={recover} type="checkbox" defaultChecked />
          Повторять подключение через узлы поиска и STUN при сбоях, пока комната открыта
        </label>
      </section>
    </div>
  );
}

function Invite({ room }: { room: RoomState }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [qr, setQr] = useState<Qr>();
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const image = canvas.current;
    if (!qr || !image) return;
    const { size, pixels } = qr;
    image.width = image.height = (size + 8) * 4;
    const ctx = image.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, image.width, image.height);
    ctx.fillStyle = "#000";
    pixels.forEach((v, i) => {
      if (v) ctx.fillRect((4 + (i % size)) * 4, (4 + Math.floor(i / size)) * 4, 4, 4);
    });
  }, [qr]);
  async function share(cmd: "copy" | "qr") {
    setError("");
    if (cmd === "qr" && qr) {
      setQr(undefined);
      return;
    }
    const value = await call(cmd, room.id, room.inviteId);
    if (!value) {
      setError("Приглашение недоступно. Проверьте срок ссылки.");
      return;
    }
    if (cmd === "copy") setCopied(true);
    else setQr(value as Qr);
  }
  return (
    <>
      <h3>Пригласите гостя</h3>
      <p>Отправьте ссылку в личном сообщении. Срок ссылки — ещё {time(room.secondsLeft)}.</p>
      <div className="direct-buttons">
        <button className="button button--primary" id="copy" onClick={() => void share("copy")}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? "Скопировано" : "Скопировать ссылку"}
        </button>
        <button
          className="button"
          id="qr"
          aria-label={qr ? "Скрыть QR-код" : "Показать QR-код"}
          aria-expanded={!!qr}
          onClick={() => void share("qr")}
        >
          <QrCode size={18} />
        </button>
      </div>
      {qr && <canvas id="qrCode" aria-label="QR-код приглашения" ref={canvas} />}
      {error && <p role="alert">{error}</p>}
      <p>Для сверки по телефону назовите гостю свой отпечаток:</p>
      <code id="fingerprint">{room.hostFingerprint}</code>
      <details>
        <summary>Заменить ссылку</summary>
        <p>Старая ссылка перестанет работать.</p>
        <button className="button" onClick={() => void call("renew", room.id, room.inviteId)}>
          Создать новую ссылку
        </button>
      </details>
    </>
  );
}
function nextStep(room: RoomState): readonly [string, string, boolean?] {
  const { phase, connection, role } = room;
  const host = role === "host";
  if (phase === "creating") return ["Создаём комнату", "Готовим приглашение…"];
  if (phase === "review")
    return [
      "Сверьте отпечаток",
      "Попросите хоста прочитать отпечаток по телефону. Если он совпадает, запросите вход. Хост увидит ваше имя.",
    ];
  if (phase === "expired")
    return [
      "Время ссылки истекло",
      host ? "Создайте новую ссылку и отправьте гостю." : "Попросите у хоста новую ссылку.",
      true,
    ] as const;
  if (phase === "incompatible")
    return [
      "Версии не совпадают",
      "Установите одинаковую версию Spectemus Simul на оба компьютера. Попросите хоста создать новую ссылку.",
      true,
    ];
  if (phase === "invalid" || phase === "badName")
    return [
      "Не удалось открыть приглашение",
      "Проверьте, что ссылка скопирована целиком, не истекла и создана в этой версии приложения.",
      true,
    ] as const;
  if (phase === "failed" || phase === "closed")
    return [
      phase === "failed" ? "Не удалось создать комнату" : "Время комнаты истекло",
      "Вернитесь на главную и создайте новую комнату.",
      true,
    ] as const;
  switch (connection.phase) {
    case "OFF":
    case "SEARCHING":
      if (connection.retrying)
        return [
          "Пробуем ещё раз",
          "Прямой канал не открылся с первой попытки. Оставьте оба приложения открытыми, ссылка остаётся прежней.",
        ];
      return host
        ? [
            "Ждём гостя",
            "Когда гость запросит вход, здесь появится код для сверки. После подтверждения можно будет выбрать видео.",
          ]
        : [
            "Ищем хоста",
            "Попросите хоста оставить комнату открытой. Код для сверки появится здесь.",
          ];
    case "HELLO":
    case "REQUEST":
    case "RECEIPT":
      return ["Подключаемся", window.connectionLabel(connection.phase)];
    case "PENDING":
      return [
        connection.name + " просит войти",
        "Сверьте код с гостем. Разрешайте вход только при совпадении.",
      ];
    case "WAITING":
      return ["Назовите код хосту", "Когда хост подтвердит вход, плеер откроется автоматически."];
    case "ADMITTED":
      return ["Подключено", ""];
    case "RECOVERING":
      return ["Восстанавливаем связь", "Оставьте комнату открытой. Новая ссылка не нужна."];
    case "NO_DIRECT_PATH":
      return [
        "Компьютеры нашли друг друга",
        "Прямой канал не открылся. Это может зависеть от сети одного из участников. Видео через посредника не отправляется. " +
          (host && room.inviteId
            ? "Повторите поиск, а гостя попросите ещё раз открыть ссылку."
            : "Согласуйте повтор с хостом и откройте приглашение снова."),
        true,
      ];
    case "RECOVERY_TIMEOUT":
      return [
        "Связь не восстановилась",
        "Не удалось повторно соединиться за минуту. Проверьте сеть на обоих устройствах и создайте новую комнату.",
        true,
      ];
    case "DECLINED":
    case "PEER_LEFT":
      return [
        window.connectionLabel(connection.phase),
        "Для нового просмотра понадобится другая комната.",
        true,
      ] as const;
    default:
      return [
        connection.phase === "DENIED"
          ? "Прямое соединение не установлено"
          : window.connectionLabel(connection.phase),
        host && room.inviteId
          ? "Повторите поиск и попросите гостя снова войти по той же ссылке."
          : host
            ? "Создайте новую комнату для повторного подключения."
            : "Сверьтесь с хостом. Если он ещё ждёт гостя, вернитесь на главную и снова вставьте ссылку. Иначе попросите новую.",
        true,
      ] as const;
  }
}

function Room({ room, leave }: { room: RoomState; leave: () => void }) {
  const { id, connection: c } = room;
  const [reported, setReported] = useState(false);
  const host = room.role === "host",
    admitted = c.phase === "ADMITTED",
    recovering = c.phase === "RECOVERING";
  const [title, hint, failed] = nextStep(room);
  useLayoutEffect(() => {
    if (!recovering || !c.routeRequestId) return;
    // The approval and Leave buttons live outside the fullscreen player.
    const reveal = () => {
      if (document.fullscreenElement?.id === "movie") {
        void document.exitFullscreen().catch(() => {});
      } else {
        document.getElementById("confirmRoute")?.scrollIntoView({ block: "nearest" });
      }
    };
    document.addEventListener("fullscreenchange", reveal);
    reveal();
    return () => document.removeEventListener("fullscreenchange", reveal);
  }, [recovering, c.routeRequestId]);
  const review = room.phase === "review";
  const comparing = c.phase === "PENDING" || c.phase === "WAITING";
  const invite =
    host && room.inviteId && !failed && !comparing && ["OFF", "SEARCHING"].includes(c.phase);
  return (
    <div className="home home--room together">
      <section className="room-workspace room-workspace--active">
        <div className="room-workspace__heading">
          <div>
            <p className="eyebrow">Приватная комната · {host ? "Хост" : "Гость"}</p>
            <h1>Совместный просмотр</h1>
          </div>
          <div className="room-workspace__actions">
            <span
              className={
                "room-connection room-connection--" +
                (admitted ? "open" : failed ? "error" : "connecting")
              }
              role="status"
            >
              {failed ? <WifiOff size={17} /> : <Wifi size={17} />}
              {admitted
                ? "Прямая связь"
                : failed
                  ? "Нет связи"
                  : invite
                    ? "Ждём гостя"
                    : review
                      ? "Проверка ссылки"
                      : comparing
                        ? "Сверка кода"
                        : recovering
                          ? "Переподключение"
                          : "Подключение"}
            </span>
            <button className="button" id="leave" onClick={leave}>
              <Power size={16} />
              {failed && !room.inviteId
                ? "На главную"
                : host
                  ? "Закрыть комнату"
                  : review
                    ? "Назад"
                    : "Выйти"}
            </button>
          </div>
        </div>
        <div className="room-dashboard">
          <section className="room-card direct-stage">
            <h3>{host && admitted ? "Видеофайл" : "Просмотр"}</h3>
            {!admitted && !recovering && (
              <div className="direct-empty">
                <Film size={34} />
                <h2>{title}</h2>
                <p>{hint}</p>
                {review && (
                  <>
                    <code id="fingerprint">{room.hostFingerprint}</code>
                    <button
                      id="confirm"
                      className="button button--primary"
                      onClick={() => void call("confirm", id, room.reviewId)}
                    >
                      Отпечаток совпадает · Запросить вход
                    </button>
                  </>
                )}
                {comparing && (
                  <>
                    <strong id="comparison">
                      {c.code?.slice(0, 4)} {c.code?.slice(4)}
                    </strong>
                    {host && (
                      <div className="direct-buttons">
                        <button
                          id="allow"
                          className="button button--primary"
                          onClick={() => void call("decide", id, c.requestId, true)}
                        >
                          Разрешить вход
                        </button>
                        <button
                          id="deny"
                          className="button"
                          onClick={() => void call("decide", id, c.requestId, false)}
                        >
                          Отклонить
                        </button>
                      </div>
                    )}
                  </>
                )}
                {failed && host && room.inviteId && (
                  <button className="button button--primary" onClick={() => void call("retry", id)}>
                    Повторить поиск
                  </button>
                )}
                {host && room.phase === "expired" && (
                  <button
                    className="button button--primary"
                    onClick={() => void call("renew", id, undefined)}
                  >
                    Новая ссылка
                  </button>
                )}
                {failed && (
                  <button
                    className="button"
                    onClick={() => void call("report", id).then((ok) => setReported(!!ok))}
                  >
                    {reported ? "Отчёт скопирован" : "Скопировать диагностику"}
                  </button>
                )}
              </div>
            )}
            {recovering && c.routeRequestId && (
              <div role="alert">
                <h2>Сеть изменилась. Поиск приостановлен</h2>
                <p>
                  Если вы использовали VPN, убедитесь, что он подключён. При продолжении узлы поиска
                  и STUN увидят ваш текущий IP. На восстановление есть минута с момента обрыва. Если
                  не хотите продолжать, выйдите из комнаты.
                </p>
                <button
                  className="button button--primary"
                  id="confirmRoute"
                  onClick={() => void call("confirmRoute", id, c.routeRequestId)}
                >
                  Продолжить в новой сети
                </button>
              </div>
            )}
            {recovering && !c.routeRequestId && (
              <p role="status">
                {title}. {hint}
              </p>
            )}
            <DirectMedia room={room} />
          </section>
          <aside className="room-card direct-people">
            {invite ? (
              <Invite room={room} key={room.inviteId} />
            ) : (
              <>
                <h3>
                  <Users size={18} /> Участники
                </h3>
                <strong>{room.name} · вы</strong>
                {(admitted || comparing || recovering) && (
                  <span>{host ? c.name || "Гость" : "Хост"}</span>
                )}
                {admitted && (
                  <>
                    <p>
                      {host
                        ? "После окончания видео можно выбрать следующее. В тестовом ролике тон по умолчанию выключен."
                        : "Видео выбирает хост. Звук и громкость регулируются под плеером только для вас."}
                    </p>
                  </>
                )}
              </>
            )}
          </aside>
        </div>
      </section>
    </div>
  );
}

export function DirectRoomPage() {
  const [room, setRoom] = useState<RoomState>();
  const closed = useRef(0);
  useLayoutEffect(() => {
    document.title = "Spectemus Simul · " + __P2P_BUILD__;
  }, []);
  useLayoutEffect(
    () =>
      api.onState((state) => {
        if (state.id > closed.current) setRoom(state);
      }),
    [],
  );
  async function leave() {
    if (!room) return;
    if (await call("leave", room.id)) {
      closed.current = room.id;
      setRoom((current) => (current?.id === room.id ? undefined : current));
    }
  }
  return (
    <AppFrame
      brand={
        <span className="brand">
          <Brand />
          <small id="buildVersion" className="brand__byline">
            {__P2P_BUILD__}
          </small>
        </span>
      }
      nav={
        !room && api.canLan ? (
          <button
            id="openLan"
            className="button"
            onClick={() => void call("lan", 0)}
            title="Для одной домашней сети. Гость откроет ссылку в браузере."
          >
            Дома · Гость в браузере
          </button>
        ) : null
      }
    >
      {room ? <Room key={room.id} room={room} leave={() => void leave()} /> : <Lobby />}
    </AppFrame>
  );
}
