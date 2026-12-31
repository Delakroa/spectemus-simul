# Контракты Spectemus Simul

## Назначение

Каталог содержит source of truth для REST API, WebSocket events и общей модели ошибок. Product-код бэкенда и фронтенда должен изменяться вместе с контрактами и проходить `pnpm contracts:check`.

## Состав

- `openapi.yaml`: OpenAPI 3.1 для system API, room lifecycle и product media-token boundary.
- `schemas/common.schema.json`: общие room, participant и media models.
- `schemas/problem-details.schema.json`: единая REST/WebSocket error model.
- `schemas/websocket-client-event.schema.json`: допустимые команды browser -> backend.
- `schemas/websocket-server-event.schema.json`: события backend -> browser.
- `schemas/direct-native-invite.schema.json`: профиль подписанного native
  приглашения, пока без endpoint, URL handler и включения Internet mode.
- `schemas/direct-guest-transport.schema.json`: DTO отдельного native TLS
  transport SPS-748; не Java backend, не LAN и не центральный `/api/v2`.
- `schemas/p2p-probe.schema.json`: отдельный RTCDataChannel SPS-753,
  версия 1. Хост посылает `probe`, гость отвечает одним `ack` с тем же
  `nonce`. Только компактный JSON без пробелов и повторных ключей, до
  128 символов. Пример: `examples/direct/p2p-probe.json`. Успешный обмен
  подтверждает доступность канала, не личность участника и не доступ к фильму.
- `examples/`: валидные contract fixtures.

`x-implementation-status: planned` в OpenAPI означает согласованный будущий endpoint, а не доступную реализацию.

## REST

- Версия API находится в path: `/api/v1`.
- JSON является единственным request/response format product API.
- Ошибки возвращаются как `application/problem+json`.
- Browser session хранится в opaque cookie `wt_session`.
- Production cookie обязана иметь `HttpOnly`, `Secure` и `SameSite=Strict`.
- Host secret передаётся отдельно и никогда не включается в invite path.
- `POST /api/v1/rooms` требует `Idempotency-Key`.
- `GET /api/v1/rooms/{roomId}` восстанавливает текущего participant и room snapshot по session cookie.
- `POST /api/v1/rooms/{roomId}/livekit-token` выдаёт LiveKit JWT по session cookie и роли participant.
- `POST /api/v1/rooms/{roomId}/leave` удаляет текущего guest participant по session cookie.
- `POST /api/v1/rooms/{roomId}/close` требует host session cookie и `X-Host-Secret`.
- Внешние ответы не содержат локальные пути, movie bytes, stack trace или инфраструктурные секреты.

## Planned Internet mode (`/api/v2`)

`/api/v2` описывает public Internet mode. Account/invite foundation и
`livekit-token` реализованы в коде, но по умолчанию выключены
(`PUBLIC_ACCESS_ENABLED=false`, `PUBLIC_LIVEKIT_ENABLED=false`). Поверхность не
меняет LAN endpoints `/api/v1` и не включает регистрацию или публичный доступ
сама по себе.

- Account session хранится отдельно в opaque cookie `wt_account`; она не заменяет
  текущую room cookie `wt_session`.
- Email challenge возвращает одинаковый `202` для нового и существующего email.
  Raw одноразовый code не возвращается и не попадает в browser storage.
- Invite URL имеет вид `/join#invite=<token>`: fragment не уходит HTTP server-у.
  Frontend передаёт raw token только write-only полем `POST /api/v2/invite-redemptions`.
- До `PublicLiveKitTokenResponse` обязательна active account membership. Revoke
  invite или member-а запрещает выпуск новых tokens; отключение уже
  подключённого participant остаётся отдельным runtime-тикетом.
- Public `roomName` — opaque HMAC-derived name, не LAN `RoomId` и не сырой UUID.
- Public room не принимает и не возвращает movie bytes, local path, movie title,
  email или LiveKit API secret.

## Прямое native-приглашение (SPS-743)

Это независимый контракт, не `/api/v1` и не центральный `/api/v2`.
Payload помещается в JWS Compact с точным protected header из schema и
передаётся во fragment native-ссылки. Schema проверяет структуру; runtime
дополнительно проверяет глобальность IP, каноническое кодирование, ключ,
подпись, сроки и pin TLS peer. Подписанный публичный `tlsCertificate` позволяет
проверять TLS с собственным per-connection CA без `rejectUnauthorized=false`.
Пример содержит публичный ключ RFC 8037, публичный тестовый сертификат и
фиктивные идентификаторы/секрет; адрес не используется для сетевого запроса.
Дата сертификата в примере проверяется только как schema fixture. Runtime-тесты
генерируют свежие сертификаты и явно передают часы проверки.

Самоподпись ключом из ссылки не удостоверяет её отправителя. Первой ссылке
нужен доверенный канал доставки; сохранённый fingerprint проверяется отдельно.
Подробные границы: [SPS-743](../docs/SPS-743_NATIVE_DIRECT_INVITATION_TRUST.md).

## Native TLS transport (SPS-748–750)

Native transport SPS-748 описан в OpenAPI путями `/api/v1/direct/*` со статусом
`native-library`: это отдельная служба на машине хоста, не маршруты Java backend.
SPS-750 запускает её только по явной команде в приложении хоста. Только TLS 1.3
после проверки pin, без cookies/Origin/query. Redeem одноразовый без retry;
bearer сессии проверяется при каждом GET и остаётся в main. Ответы `no-store`.
Body ограничен 2048 байтами, заголовки 4096 байтами и 32 полями, запросы имеют
дедлайн 5 секунд. Плохой запрос закрывает соединение. Owner-команд в сети нет.
При отзыве и истечении комнаты transport закрывает связанные соединения.
Восстановление существующей сессии (SPS-749) повторяет только GET на новом TLS
с исходными сертификатом и pin. Срок приглашения относится к POST; GET возможен
до срока сессии и только пока хост принимает прежний bearer. Контракт не меняется.

## P2P: приглашение хоста (SPS-755)

Отдельный профиль `spectemus-simul://p2p-join/#invite=<compact JWS>`.
Подписанные байты — UTF-8 JSON без пробелов, base64url без padding.
Защищённый заголовок — ровно `{"alg":"EdDSA","typ":"spectemus-p2p-invite.v1+jws"}`.
Порядок полей payload задаёт список `required` в
[схеме](schemas/p2p-invite.schema.json). Время — секунды Unix, до 600 секунд
жизни включительно, правая граница исключена. Нужна проверка подписи Ed25519
по каноническому SPKI и отдельная сверка SHA-256 отпечатка хоста.
[Пример](examples/direct/p2p-invite.json) иллюстрирует только структуру.
Нельзя передавать ссылку узлам знакомства. Подпись не шифрует содержимое
и сама по себе не подтверждает личность или действующий допуск.
Погашение и отзыв проверяет хост, см. [SPS-755](../docs/SPS-755_P2P_HOST_INVITATION.md).

## P2P: передача с опережением (SPS-776)

RC4 требует подписанный `mediaVersion: 7` и `spectemus-p2p-video-v7`
с обеих сторон. Фильм — WebM VP9/Opus, тестовый ролик — VP8/Opus.
Старая сборка с профилем 6 несовместима: отказ до поиска второго устройства.
Без отката к прежнему профилю. Формат сообщений канала 44
остаётся v4. Изменён порядок обмена: до 12 частей по 48 КиБ могут ждать
ответа одновременно. На каждой стороне действует прежний бюджет RC3.
Гость подаёт данные декодеру последовательно, подтверждает каждую часть
строго по очереди после добавления. Хост принимает ответ только для головы
очереди по номеру текущего канала и проверяет монотонность показанного
префикса. Конец фильма отправляется только после последнего ответа на данные;
ответ на конец приходит после показа хвоста. Смена подключения отменяет все
ожидания и требует нового допуска. Отдельные каналы чата и голоса не изменены.

## P2P: общение после допуска (SPS-775)

Подписанный профиль комнаты RC3 — `mediaVersion: 5`, поиск
`spectemus-p2p-video-v5`. Нет отката на v4. На канале 44 остаётся
формат пакета v4, но до 15 МиБ и 512 частей за 30 с на пару, включая
повторный вход. Два дополнительных канала доступны в обе стороны после
допуска, только на том же подтверждённом соединении:

- 45, упорядоченный, надёжный: одна [строка](schemas/p2p-chat.schema.json)
  на сообщение, до 5 в секунду, автор определяется стороной канала.
- 46, по порядку, без повторных передач: блок из 1024 отсчётов PCM16 LE,
  моно 16 кГц, ровно 2048 байт, до 22 блоков в секунду.

Неподходящие данные отбрасываются. Ни один канал не даёт прав управления
показом, не продлевает допуск и не сохраняет содержимое на диск.

## P2P: допуск на канале (SPS-756)

Отдельный упорядоченный RTCDataChannel 43, профиль
`spectemus-admission-v1`. Только текст до 384 символов: компактный JSON
без повторов. [Схема](schemas/p2p-admission.schema.json),
[структурные примеры](examples/direct/p2p-admission.json), не настоящие подписи.
После успешной транспортной пробы: `hello` хоста → `request` гостя →
`decision` хоста после клика → `receipt` гостя. Один запрос, одно решение.
Идентификаторы соединения вычисляются локально, в пакетах не принимаются.
Поля подписи и подтверждения — base64url без padding. Протокол не передаёт
исходное приглашение, файловые пути, медиаданные или ключ подписи.
Условия отказа и привязка описаны в [SPS-756](../docs/SPS-756_P2P_GUEST_ADMISSION.md).

В [SPS-762](../docs/SPS-762_P2P_VIEWING_RECOVERY.md) после обрыва начатого
показа на **новом** проверенном канале 43 применяется отдельная цепочка
`resume` (вызов хоста) → `answer` (ответ гостя) → `ready` → `confirmed`.
У первых двух сообщений есть собственный случайный nonce (16 байтов).
У всех четырёх есть proof (32 байта), связанный с направлением, новым DTLS
и вызовами. Для обычного допуска эти сообщения недопустимы и наоборот.
Сообщение `leave` без данных допустимо только после допуска на действующем
соединении и может только завершить показ. При потере сообщения доступ
у отправителя всё равно отозван. Восстановление требует поддержки обоих
клиентов, отката к погашенной ссылке нет.

## P2P: пробный ролик (SPS-757)

С [SPS-763](../docs/SPS-763_P2P_DISPLAYED_POSITION.md) действует отдельный
профиль знакомства `spectemus-p2p-video-v3`, без автоматического
отката. На том же прямом WebRTC-соединении после допуска используется
надёжный упорядоченный RTCDataChannel 44 `spectemus-video-v3`. Только
бинарные сообщения. Заголовок: два байта ASCII SV, версия 3 (байт), вид
(байт), порядковый номер (uint32 big-endian с нуля). Хост посылает вид 1
(данные WebM VP8/Opus от 1 до 49152 байт) либо 2 (конец после данных).
Гость отвечает видом 3 с номером принятой части после добавления в плеер.
Тело подтверждения — ровно 4 байта: uint32 big-endian, число начальных
частей потока, до конца которых дошёл показ. Ноль — отметки пока нет.
Значение не убывает и не превышает число отправленных частей данных;
конец без тела и не увеличивает это число. Это не время в исходном файле
и не команда перемотки. Одна передача, до 23 040 частей данных
за сеанс, до 192 частей и 3 МиБ в любом скользящем окне 30 секунд.
Номера не сбрасываются внутри канала. После восстановления новый канал
начинает с отдельного разрешения, WebM-заголовка и номера 0; счётчики
лимитов передачи остаются общими. Одновременно ожидает подтверждения не более одной
части. Смена формата намеренная: обе стороны должны поддерживать v3.
Пока действует допуск, успешное добавление данных у гостя и соответствующее
подтверждение у хоста продлевают локальные сроки до 60 секунд без отдельной
команды; предел комнаты не продлевается. До допуска, после
закрытия и при нарушении порядка передача запрещена.
[Примеры байтов](examples/direct/p2p-video.json) и
[проверка границ](../desktop/src/main/p2p-video-packet.mjs).

В [SPS-759](../docs/SPS-759_P2P_LOCAL_VIDEO.md) источником может быть
локальное видео хоста. Формат канала и лимиты те же. Приходят только
заново закодированные изображение и звук; пути, имени, исходного контейнера
и команд управления от гостя в протоколе нет.

## WebSocket

Endpoint: `/api/v1/rooms/{roomId}/events`. Upgrade использует same-origin session cookie. Дополнительный credential в query string запрещён.

Транспорт принимает только UTF-8 JSON text messages размером не более 16 KiB. Binary messages и payload, не прошедшие schema validation, закрываются protocol error без изменения состояния.

Общие правила:

- `schemaVersion` определяет версию envelope, текущая версия: `1`;
- `eventId` используется для дедупликации;
- `roomVersion` является authoritative server version;
- client отправляет `expectedRoomVersion`, но не назначает новую server version;
- события с меньшим `roomVersion` клиент игнорирует;
- после reconnect сервер первым отправляет `room.snapshot`;
- `participant.heartbeat` продлевает authoritative presence TTL;
- вход нового guest participant приходит как `participant.joined`;
- изменения presence приходят как `participant.online` и `participant.offline`;
- явный выход guest приходит как `participant.left`, после чего WebSocket-сессия ушедшего участника закрывается;
- обрыв соединения host переводит комнату в `HOST_DISCONNECTED` и приходит как `host.disconnected {reconnectDeadline}`; возврат host в пределах grace period приходит как `host.reconnected {participantId, status, updatedAt}`, а истечение grace закрывает комнату через `room.closed {reason: HOST_TIMEOUT}`;
- закрытие комнаты приходит как `room.closed`, после чего WebSocket-сессия закрывается;
- текстовое сообщение отправляется как `chat.message` (client) и транслируется всем сессиям как `chat.message` (server) с серверными `messageId`, `displayName` и `sentAt`;
- превышение лимита чата или невалидный текст возвращаются как `error` server event (`RATE_LIMITED` / `VALIDATION_FAILED`) без закрытия сессии;
- неизвестный server event с валидным envelope безопасно игнорируется;
- неизвестный client command отклоняется;
- `participantId` берётся из session и сверяется с payload;
- `occurredAt` передаётся в UTC в формате RFC 3339.

## Ошибки

Модель расширяет RFC 9457 полями:

- `code`: стабильный машинный код;
- `correlationId`: UUID для диагностики;
- `retryable`: допустимость безопасного повтора;
- `violations`: ошибки отдельных полей.

Стартовый каталог:

| HTTP | Code                               | Retryable | Назначение                                                         |
| ---: | ---------------------------------- | :-------: | ------------------------------------------------------------------ |
|  400 | `MALFORMED_REQUEST`                |    нет    | Некорректный JSON или структура запроса                            |
|  401 | `AUTHENTICATION_REQUIRED`          |    нет    | Нет действующей session                                            |
|  401 | `AUTH_CHALLENGE_REJECTED`          |    нет    | Code/challenge недействителен без раскрытия причины                |
|  403 | `ACCESS_DENIED`                    |    нет    | Недостаточно прав                                                  |
|  404 | `ROOM_UNAVAILABLE`                 |    нет    | Комната недоступна без раскрытия её существования                  |
|  404 | `INVITE_UNAVAILABLE`               |    нет    | Invite неверен, истёк, отозван или исчерпан                        |
|  404 | `MEMBERSHIP_REQUIRED`              |    нет    | Нет active membership без oracle public room                       |
|  409 | `IDEMPOTENCY_CONFLICT`             |    нет    | Key повторен с другим payload                                      |
|  409 | `ROOM_FULL`                        |    нет    | Достигнут participant limit                                        |
|  409 | `ACCOUNT_LIMIT_REACHED`            |    нет    | Достигнут безопасный лимит account/room                            |
|  409 | `ROOM_STATE_CONFLICT`              |    да     | Операция основана на устаревшей room version                       |
|  422 | `VALIDATION_FAILED`                |    нет    | Предметная валидация не прошла                                     |
|  429 | `RATE_LIMITED`                     |    да     | Превышен rate limit                                                |
|  503 | `PUBLIC_LIVEKIT_DISCONNECT_FAILED` |    да     | Revoke сохранён, disconnect через LiveKit Admin API не подтверждён |
|  500 | `INTERNAL_ERROR`                   |    да     | Безопасная внутренняя ошибка                                       |

Frontend отображает локализованный текст по `code`. Неизвестный code обрабатывается как generic error с `correlationId`; raw `detail` не считается готовым пользовательским текстом.

## Совместимость

Обратимо совместимы:

- новый необязательный response field;
- новый server event type;
- новый error code с сохранением HTTP semantics.

Требуют новой API или schema version:

- удаление или переименование поля;
- изменение типа или смысла поля;
- превращение optional field в required;
- изменение HTTP method/path/status semantics;
- изменение WebSocket envelope.

## Проверка

```bash
pnpm contracts:check
```

Проверка входит в `pnpm check` и CI Quality Gate.
