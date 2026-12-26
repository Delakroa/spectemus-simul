const api = window.spectemusP2pGuest;
const el = (id) => document.getElementById(id);
const player = createDirectPlayer(api, el);
let state;
function render(next) {
  state = next;
  player.authorize(
    next.connection.mediaId,
    next.connection.phase === "RECOVERING",
  );
  const { phase, connection } = state;
  const joining = phase === "connecting";
  el("input").hidden = joining || phase === "review";
  el("review").hidden = phase !== "review";
  el("stop").hidden = !el("input").hidden;
  el("stop").textContent = joining ? "Выйти" : "Вернуться";
  el("fingerprint").textContent = state.hostFingerprint ?? "";
  el("compare").hidden = connection.phase !== "WAITING";
  el("compare").textContent =
    connection.phase === "WAITING" ? comparison(connection.code) : "";
  el("status").textContent = joining
    ? connectionLabel(connection.phase)
    : {
        input: "Приглашение хоста",
        invalid: "Ссылка недействительна или устарела",
        badName: "Введите имя: до 32 букв или цифр",
        expired: "Срок ссылки истёк",
        review: "Сверьте отпечаток хоста",
      }[phase];
}
el("preview").onclick = () => {
  const link = el("link").value.trim();
  el("link").value = "";
  void api.preview(link, el("name").value.trim());
};
el("confirm").onclick = () =>
  void api.confirm(state.reviewId, el("recover").checked);
el("stop").onclick = () => void api.stop();
api.onState(render);
void api.snapshot().then((next) => {
  if (!state) render(next);
});
