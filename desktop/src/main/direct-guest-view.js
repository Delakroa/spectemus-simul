const guest = window.spectemusGuest;
const form = document.getElementById("invite");
const link = document.getElementById("link");
const confirm = document.getElementById("confirm");
const fingerprint = document.getElementById("fingerprint");
const status = document.getElementById("status");
const retry = document.getElementById("retry");
const reset = document.getElementById("reset");
const join = document.getElementById("join");
const messages = {
  DIRECT_INVITE_INVALID:
    "Ссылка не похожа на действительное приглашение Spectemus Simul.",
  DIRECT_INVITE_EXPIRED: "Срок ссылки истёк. Попросите хоста прислать новую.",
  DIRECT_INVITE_NOT_YET_VALID:
    "Ссылка ещё не действует. Проверьте дату и время.",
  DIRECT_INVITE_UNAVAILABLE:
    "Приглашение уже использовано или отозвано. Попросите новую ссылку.",
  DIRECT_ROOM_FULL: "Свободных мест в комнате нет.",
  DIRECT_ROOM_UNAVAILABLE: "Комната закрыта или её срок истёк.",
  DIRECT_SESSION_UNAVAILABLE: "Гостевой доступ больше не действует.",
  DIRECT_SESSION_EXPIRED: "Срок гостевой сессии истёк.",
  DIRECT_CONNECTION_UNTRUSTED:
    "Не удалось подтвердить ключ хоста. Не продолжайте по этой ссылке.",
  DIRECT_PEER_KEY_MISMATCH: "Ключ соединения не совпадает с приглашением.",
  DIRECT_PROTOCOL_INVALID: "Приложение хоста вернуло несовместимый ответ.",
  DIRECT_RATE_LIMITED: "Хост ограничил частоту подключений. Попробуйте позже.",
};
let state;
function render(next) {
  state = next;
  if (!state) return;
  form.hidden = !["idle", "failed"].includes(state.phase);
  confirm.hidden = state.phase !== "confirm";
  fingerprint.textContent = confirm.hidden ? "" : state.hostFingerprint;
  retry.hidden = state.phase !== "offline";
  reset.hidden = form.hidden === false && state.phase === "idle";
  reset.textContent =
    state.phase === "connected" ? "Отключиться" : "Другая ссылка";
  status.textContent =
    {
      connecting: "Устанавливаем защищённое соединение…",
      connected: "Гостевой доступ подтверждён.",
      reconnecting: `Связь прервалась. Восстанавливаем соединение: попытка ${state.attempt} из 3.`,
      offline:
        messages[state.code] ??
        "Хост пока не отвечает. Можно повторить подключение.",
      failed:
        messages[state.code] ??
        "Не удалось подключиться. Если приглашение уже использовано, попросите новую ссылку.",
    }[state.phase] ?? "";
}
function call(promise) {
  void promise.catch(() => {
    status.textContent = "Не удалось выполнить действие. Откройте окно заново.";
  });
}
guest.onState(render);
call(
  guest.snapshot().then((initial) => {
    if (!state) render(initial);
  }),
);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = link.value;
  link.value = "";
  call(guest.preview(value));
});
join.addEventListener("click", () => call(guest.join(state?.hostFingerprint)));
retry.addEventListener("click", () => call(guest.retry()));
reset.addEventListener("click", () => call(guest.reset()));
