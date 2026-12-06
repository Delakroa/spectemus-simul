# SPS-744 — ограниченное прямое TLS-соединение

## Цель и граница

Добавить main-only клиент, который соединяется только с endpoint проверенного
native-приглашения SPS-743. До завершения TLS и проверки реального peer key
он не выдаёт socket или гостевой credential вызывающему коду.

Это библиотека без подключения к IPC, renderer, URL handler или product mode.
Она не открывает listener, не меняет роутер/firewall, не реализует HTTP,
redirect, membership, media, reconnect или LAN fallback. Внешние службы не
используются; WAN-доступность по-прежнему требует отдельного proof SPS-738.

## Критерий готовности

- Принимается только объект, выданный `parseDirectInvitation`, не похожий DTO.
- Адрес, порт и единственный доверенный сертификат берутся из приглашения;
  вызывающий код не может заменить их настройками подключения.
- Только TLS 1.3, `rejectUnauthorized=true`, точный service name и `http/1.1`.
  После handshake проверяются authorization, protocol, ALPN и реальный SPKI pin.
- До подключения и перед выдачей credential повторно проверяется срок ссылки.
- Есть общий timeout, отмена до/во время/после handshake и идемпотентный close.
  Все ошибки закрывают socket, не оставляют timer или подписку AbortSignal.
- Ошибка содержит стабильный code без URL, credential, адреса или SSL detail.
- Тесты включают реальные TLS-соединения только по loopback: success,
  неправильный сертификат, несовместимый protocol и отсутствие ALPN.
  Отдельно проверяются гонки, закрытие, timeout, malformed input и сериализация.
- Выполнены локальный `pnpm check`, self-review и зелёные PR/security checks.

## Контракт native-кода

`connectDirectPeer(invitation, {signal, timeoutMs, now}, dependencies)` принимает
только оригинальный объект парсера (WeakSet brand). `now` и `connectTls` в
dependencies предназначены для native-тестов, не для renderer или IPC.
Лимит подключения по умолчанию — 5 секунд, максимум — 10; он покрывает весь
handshake и проверяется монотонными часами даже при задержке callback.
Публичный IP и порт берутся из неизменяемого приглашения. Нет DNS discovery,
proxy из environment, redirect, CA download, TLS session reuse или fallback.
Для данного соединения задан единственный CA из подписанного приглашения;
системные и внешние CA к нему не добавляются.

После успешного handshake native-код получает непрозрачный объект:
`getSocketForNativeTransport()`, `getCredentialForNativeTransport()`,
`summary()` и `close()`. Socket и credential выдаются только явными методами,
не через JSON/inspect/structuredClone. Эти объекты нельзя отдавать renderer.
Повторная выдача credential проверяет expiry; закрытое соединение не выдаёт
ни socket, ни credential. Ошибка повторной выдачи также закрывает socket.
`close()` снимает abort-подписку сразу, не ожидая
асинхронного события socket close. После resolve AbortSignal остаётся связан
с жизненным циклом socket до close/error/abort.

Клиент не отправляет application bytes сам. Он даёт проверенный TLS socket,
но не авторизует гостя на сервере: будущий entry-протокол обязан проверить
credential, expiry и active membership до доступа к комнате. Для будущего
HTTP-слоя отдельно нужны ограничения заголовков, body, idle/read timeout и
явный запрет redirect. Этот срез не заменяет их handshake-таймаутом.
Порог read backpressure — highWaterMark 64 KiB; без consumer действует
штатная остановка чтения, не фоновое чтение всего ответа. Это не абсолютный
лимит памяти TLS-процесса.

Ошибки не сохраняют исходный SSL error/cause, endpoint или токен.
`DIRECT_CONNECTION_INVALID_INPUT` означает неверный native-вызов,
`DIRECT_CONNECTION_ABORTED` — отмену, `DIRECT_CONNECTION_TIMEOUT` — общий
лимит, `DIRECT_CONNECTION_FAILED` — сетевой/TLS отказ,
`DIRECT_CONNECTION_UNTRUSTED` — провал дополнительной проверки после
handshake, `DIRECT_CONNECTION_CLOSED` — попытку использовать закрытый socket.
Безопасные codes `DirectInvitationError` сохраняются с новым безопасным текстом.

## Проверки

```bash
node --test desktop/src/main/direct-tls.test.mjs
pnpm check
```

Локально: TLS-клиент — 23/23, вместе с приглашениями — 49/49. Та же связка
прошла 49/49 в Electron 43.8.7 / Node 24.22.1 на Mac. Реальные соединения
идут только через `127.0.0.1`; подмена адреса на loopback возможна лишь через
тестовую dependency, не через options подключения.

Саморевью проверено четырьмя временными мутациями в отдельных процессах:
пропуск peer pin дал 3 падающих теста, TLS authorization — 1, уничтожения
socket — 9, отключение strict certificate verification — 2. Мутации не
попадают в исходники. Проверены отмена внутри dial factory, отмена во время
финальной проверки expiry, поздние события, очистка подписки до socket close,
неявная сериализация и безопасные ошибки. Полный локальный `pnpm check`
и CI итогового коммита фиксируются в PR.

Installer и физический прогон — N/A: пользовательский flow ещё не подключён. Product
endpoints/events, backend migrations и runtime-конфигурация — N/A по той же
причине. Старый LAN и выключенный центральный Internet-контур не меняются.

## Дальше и откат

Следующий независимый срез — сохранение identity хоста и доверенных ключей
в main-хранилище с safeStorage. Затем нужны guest-only entry и серверная
авторизация. Подключать пользовательский flow можно только после сетевого
proof; недоступный WAN не считается исправленным этим TLS-клиентом.
Откат — удалить неиспользуемый клиент и WeakSet brand/assertActive helpers;
сохранённых данных и миграций в этом срезе нет.
