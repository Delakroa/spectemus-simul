const api = window.spectemusP2pHost;
const el = (id) => document.getElementById(id);
const broadcast = createDirectBroadcast(api, el);
let state;
let request = 0;
const labels = {
  idle: "Можно создать комнату",
  creating: "Открываем защищённое хранилище…",
  ready: "Одноразовое приглашение",
  failed: "Не удалось безопасно создать приглашение. Повторите попытку.",
  expired: "Срок ссылки истёк",
  closed: "Время комнаты истекло",
  used: "Приглашение погашено",
  revoked: "Приглашение отозвано",
};

function showQr(visible) {
  el("admission").hidden =
    visible || (!state.inviteId && state.phase !== "used");
  el("code").hidden = !visible;
  el("intro").hidden = visible;
  el("identity").hidden = visible || !state.hostFingerprint;
  el("active").hidden =
    visible || !state.inviteId || state.connection.phase === "PENDING";
  el("manage").hidden =
    visible || (!state.hostFingerprint && state.phase !== "creating");
  if (!visible) el("canvas").width = 0;
}

function render(next) {
  const changed =
    state?.inviteId !== next.inviteId ||
    state?.phase !== next.phase ||
    state?.connection.phase !== next.connection.phase;
  state = next;
  broadcast.authorize(
    next.connection.mediaId,
    next.connection.phase === "RECOVERING",
  );
  if (changed) {
    request++;
    el("notice").textContent = "";
    showQr(false);
    el("status").textContent = labels[state.phase];
    el("start").hidden = !["idle", "failed", "closed"].includes(state.phase);
    el("issue").hidden = ["creating", "used"].includes(state.phase);
    el("revoke").hidden = !state.inviteId;
    el("fingerprint").textContent = state.hostFingerprint || "";
    const c = state.connection;
    const busy = [
      "SEARCHING",
      "REQUEST",
      "PENDING",
      "RECEIPT",
      "RECOVERING",
      "ADMITTED",
    ].includes(c.phase);
    el("connection").textContent =
      c.phase === "OFF" ? "" : connectionLabel(c.phase);
    el("search").hidden = busy || !state.inviteId;
    el("pending").hidden = c.phase !== "PENDING";
    el("compare").textContent =
      c.phase === "PENDING" ? c.name + " · " + comparison(c.code) : "";
    el("cancel").hidden = !busy || ["PENDING", "RECEIPT"].includes(c.phase);
    el("cancel").textContent = ["ADMITTED", "RECOVERING"].includes(c.phase)
      ? "Отключить гостя"
      : "Остановить поиск";
    el("issue").hidden = el("issue").hidden || c.phase === "PENDING";
  }
  const watching = ["ADMITTED", "RECOVERING"].includes(state.connection.phase);
  el("time").hidden = !watching && !state.inviteId;
  const seconds = watching ? state.roomSecondsLeft : state.secondsLeft;
  el("time").textContent =
    (watching ? "До закрытия комнаты " : "Действует ещё ") +
    Math.floor(seconds / 60) +
    ":" +
    String(seconds % 60).padStart(2, "0");
}

function draw({ size, pixels }) {
  const canvas = el("canvas");
  const scale = 3;
  canvas.width = canvas.height = (size + 8) * scale;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  pixels.forEach((value, i) => {
    if (value)
      ctx.fillRect(
        (4 + (i % size)) * scale,
        (4 + Math.floor(i / size)) * scale,
        scale,
        scale,
      );
  });
  showQr(true);
  el("hide").focus();
}

for (const action of ["start", "issue", "revoke", "stop", "copy", "qr"]) {
  el(action).onclick = async () => {
    const ticket = ++request;
    el("notice").textContent = "";
    try {
      const result = await api[action](state.inviteId);
      if (ticket !== request) return;
      if (action === "copy")
        el("notice").textContent = result
          ? "Ссылка скопирована"
          : "Не удалось скопировать ссылку";
      if (action === "qr") {
        if (result) draw(result);
        else el("notice").textContent = "QR-код недоступен";
      }
    } catch {
      if (ticket === request)
        el("notice").textContent = "Не удалось выполнить действие";
    }
  };
}
el("hide").onclick = () => {
  request++;
  showQr(false);
  el("qr").focus();
};
el("wait").onclick = () => void api.wait(state.inviteId, el("recover").checked);
el("allow").onclick = () => void api.decide(state.connection.requestId, true);
el("deny").onclick = () => void api.decide(state.connection.requestId, false);
el("cancel").onclick = () => void api.cancel();
api.onState(render);
void api.snapshot().then((next) => {
  if (!state) render(next);
});
