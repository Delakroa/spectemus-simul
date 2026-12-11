const host = window.spectemusDirectHost;
const el = (id) => document.getElementById(id);
let state,
  candidates = [];
const messages = {
  DIRECT_HOST_NETWORK_INVALID:
    "Проверьте выбранный адрес компьютера, публичный IP и порты. Частный IPv4 или адрес CGNAT нельзя использовать как публичный.",
  DIRECT_HOST_STORAGE_FAILED:
    "Не удалось открыть ключ хоста в защищённом хранилище системы.",
  DIRECT_HOST_CERTIFICATE_FAILED:
    "Не удалось выпустить локальный TLS-сертификат. Проверьте, что доступен keytool из Java приложения.",
  DIRECT_HOST_LISTEN_FAILED:
    "Не удалось открыть порт на выбранном локальном адресе.",
  DIRECT_HOST_PORT_IN_USE: "Локальный порт занят. Выберите другой.",
  DIRECT_HOST_INVITE_FAILED:
    "Не удалось выдать ссылку. Проверьте адрес и срок комнаты; число ссылок на комнату ограничено.",
  DIRECT_HOST_INVITE_UNAVAILABLE:
    "Эта ссылка истекла или отозвана. Выдайте новую.",
  DIRECT_HOST_LINK_COPIED: "Ссылка скопирована. Отправьте её гостю.",
  DIRECT_HOST_FINGERPRINT_COPIED:
    "Отпечаток скопирован. Передайте его отдельно по доверенному каналу.",
  DIRECT_HOST_INVITE_REVOKED: "Ссылка отозвана, доступ по ней прекращён.",
  DIRECT_HOST_CLIPBOARD_FAILED: "Не удалось скопировать в буфер обмена.",
  DIRECT_HOST_ROOM_CLOSED: "Комната закрыта или истекла.",
};
const call = (promise) =>
  void promise.catch(() => {
    el("status").textContent =
      "Не удалось выполнить действие. Откройте окно заново.";
  });
const time = (seconds) =>
  new Date(seconds * 1000).toLocaleTimeString("ru", {
    hour: "2-digit",
    minute: "2-digit",
  });
function render(next) {
  if (!next) return;
  const previous = state;
  state = next;
  el("setup").hidden = state.phase !== "idle";
  el("room").hidden = state.phase !== "active";
  el("stop").hidden = !["active", "starting"].includes(state.phase);
  el("stop").textContent =
    state.phase === "starting" ? "Отменить запуск" : "Закрыть комнату";
  el("status").textContent =
    messages[state.code] ??
    {
      starting: "Готовим ключ и открываем выбранный порт…",
      closing: "Закрываем комнату…",
      active: `Порт открыт до ${time(state.expiresAt)}. Доступ извне пока не проверен.`,
    }[state.phase] ??
    "";
  el("fingerprint").textContent = state.hostFingerprint ?? "";
  if (state.phase !== "active") el("invitations").replaceChildren();
  else renderInvitations(state.invitations);
  if (previous?.phase !== state.phase && state.phase === "active")
    el("issue").focus();
}
function button(text, action) {
  const result = document.createElement("button");
  result.type = "button";
  result.className = "secondary";
  result.textContent = text;
  result.addEventListener("click", action);
  return result;
}
function renderInvitations(invites) {
  const nodes = invites.map((invite, i) => {
    const item = document.createElement("li");
    const expired = invite.expiresAt * 1000 <= Date.now();
    item.textContent = `Ссылка ${i + 1} · ${invite.revoked ? "отозвана" : expired ? "истекла" : `до ${time(invite.expiresAt)}`}`;
    if (!invite.revoked) {
      const actions = document.createElement("div");
      actions.className = "actions";
      if (!expired)
        actions.append(
          button("Копировать ссылку", () =>
            call(host.copy("link", invite.inviteId)),
          ),
        );
      actions.append(
        button("Отозвать", () => call(host.revoke(invite.inviteId))),
      );
      item.append(actions);
    }
    return item;
  });
  el("invitations").replaceChildren(...nodes.reverse());
}
function chooseAddress(resetPublic = false) {
  const selected = candidates.find(
    ({ address }) => address === el("bind").value,
  );
  const ownPublic = selected && !selected.needsPublicAddress;
  el("public-address").readOnly = Boolean(ownPublic);
  el("public-port").readOnly = Boolean(ownPublic);
  if (ownPublic) {
    el("public-address").value = selected.address;
    el("public-port").value = el("port").value;
  } else if (resetPublic) el("public-address").value = "";
  el("start").disabled = !selected;
  el("address-info").textContent = !selected
    ? "Нет подходящего локального адреса. Проверьте подключение к сети."
    : ownPublic
      ? "Гость получит выбранный публичный IP и порт. Открытие комнаты не доказывает доступность извне."
      : "Для частного IPv4 введите публичный IPv4 и внешний порт уже настроенного входящего маршрута. Приложение не меняет роутер.";
}
async function loadSettings() {
  const { candidates: next, defaultPort } = await host.settings();
  candidates = next;
  const previous = el("bind").value;
  el("bind").replaceChildren(
    ...candidates.map(({ address }) => new Option(address, address)),
  );
  if (candidates.some(({ address }) => address === previous))
    el("bind").value = previous;
  el("port").value ||= defaultPort;
  el("public-port").value ||= defaultPort;
  chooseAddress(previous !== el("bind").value);
}
host.onState(render);
call(
  host.snapshot().then((initial) => {
    if (!state) render(initial);
  }),
);
call(loadSettings());
el("refresh").addEventListener("click", () => call(loadSettings()));
el("bind").addEventListener("change", () => chooseAddress(true));
el("port").addEventListener("input", () => chooseAddress());
el("setup").addEventListener("submit", (event) => {
  event.preventDefault();
  call(
    host.start({
      bind: el("bind").value,
      port: el("port").valueAsNumber,
      publicAddress: el("public-address").value.trim(),
      publicPort: el("public-port").valueAsNumber,
    }),
  );
});
el("issue").addEventListener("click", () => call(host.issue()));
el("copy-fingerprint").addEventListener("click", () =>
  call(host.copy("fingerprint", undefined)),
);
el("stop").addEventListener("click", () => call(host.stop()));
