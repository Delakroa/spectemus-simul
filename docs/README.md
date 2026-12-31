# Документация S² · Spectemus Simul

Эта папка хранит рабочую историю проекта: ADR, отчёты по тикетам, правила качества и заметки по совместимости. Документы ведутся на русском языке. Английские названия оставлены там, где это имена технологий, API-полей, команд, ролей или событий.

Пользовательскую установку и сценарий первого просмотра ищите в
[корневом README](../README.md). Эта папка предназначена для разработки,
архитектуры и проверки решений.

## Документы о продукте

- [PRODUCT_ROADMAP.md](PRODUCT_ROADMAP.md) — единый порядок развития: LAN
  quality, host-owned Internet mode и release gates.
- [SPS-736_HOST_OWNED_INTERNET_ROADMAP.md](SPS-736_HOST_OWNED_INTERNET_ROADMAP.md) —
  история перехода к комнате на компьютере хоста. Актуальные условия
  подключения и ограничения — в [инструкции к P2P](../README.md).
- [SPS-737_HOST_SEGMENT_TRANSPORT_POC.md](SPS-737_HOST_SEGMENT_TRANSPORT_POC.md) —
  изолированный local proof fMP4 → DataChannel → MSE без live encoder;
  межсетевой gate остаётся открытым.
- [SPS-743_NATIVE_DIRECT_INVITATION_TRUST.md](SPS-743_NATIVE_DIRECT_INVITATION_TRUST.md) —
  подписанное native-приглашение и проверка peer pin перед выдачей credential;
  без включения Internet mode и открытия сетевого listener.
- [SPS-744_NATIVE_DIRECT_TLS_CLIENT.md](SPS-744_NATIVE_DIRECT_TLS_CLIENT.md) —
  ограниченный native TLS-клиент: pin после handshake, timeout, отмена и cleanup;
  без product API и внешнего listener.
- [SPS-745_NATIVE_IDENTITY_SECURE_STORE.md](SPS-745_NATIVE_IDENTITY_SECURE_STORE.md) —
  постоянная Ed25519 identity и подтверждённые ключи в main-only хранилище;
  safeStorage, AES-GCM и отказ от автоматического сброса.
- [SPS-746_PUBLIC_GUEST_TEST_SYNCHRONIZATION.md](SPS-746_PUBLIC_GUEST_TEST_SYNCHRONIZATION.md) —
  явная синхронизация гостевого UI-теста после падения итогового main CI;
  без изменения runtime или включения центрального Internet-контура.
- [SPS-747_NATIVE_GUEST_AUTHORITY.md](SPS-747_NATIVE_GUEST_AUTHORITY.md) —
  одноразовые приглашения, гостевые сессии, отзыв и лимиты на компьютере хоста;
  main-only библиотека без listener и включения Internet mode.
- [SPS-748_NATIVE_TLS_GUEST_TRANSPORT.md](SPS-748_NATIVE_TLS_GUEST_TRANSPORT.md) —
  TLS-вход по приглашению, проверка гостевой сессии и закрытие соединений
  при отзыве; без автозапуска listener и подключения к UI.
- [SPS-749_NATIVE_GUEST_ENTRY_RECONNECT.md](SPS-749_NATIVE_GUEST_ENTRY_RECONNECT.md) —
  отдельное окно гостя, подтверждение отпечатка и восстановление сессии
  без повторного использования ссылки; без host startup и media.
- [SPS-776_BUFFERED_ROOM_RC4.md](SPS-776_BUFFERED_ROOM_RC4.md) — передача с опережением, проверка Full HD при длительных задержках и восстановление.
- [SPS-775_DIRECT_ROOM_RC3.md](SPS-775_DIRECT_ROOM_RC3.md) — прямая комната RC3: чат, голос, Full HD и диагностика.
- [SPS-774_UNIFIED_RC2.md](SPS-774_UNIFIED_RC2.md) — единый кандидат 0.8.0-rc.2.
- [SPS-773_P2P_PLAYBACK_STABILITY.md](SPS-773_P2P_PLAYBACK_STABILITY.md) — задержки при показе и смена фильма.
- [SPS-772_P2P_FIRST_CONTACT.md](SPS-772_P2P_FIRST_CONTACT.md) — первая попытка и повтор до входа гостя.
- [SPS-771_P2P_RELEASE_CANDIDATE.md](SPS-771_P2P_RELEASE_CANDIDATE.md) —
  сборки прямого просмотра 0.8.0-rc.1 и проверка публичного знакомства.
- [SPS-770_P2P_COMPATIBILITY.md](SPS-770_P2P_COMPATIBILITY.md) —
  проверка приглашений до поиска, MKV и MOV в прямой комнате.
- [SPS-769_P2P_PLAYBACK_SYNC.md](SPS-769_P2P_PLAYBACK_SYNC.md) —
  синхронизация по показанным кадрам и ожидание конца у обоих участников.
- [SPS-768_P2P_PLAYBACK_RECOVERY.md](SPS-768_P2P_PLAYBACK_RECOVERY.md) —
  сохранение фильма, паузы и выбора звука при потере связи, номер сборки в окне.
- [SPS-767_P2P_ROUTE_CONTINUITY.md](SPS-767_P2P_ROUTE_CONTINUITY.md) —
  проверка сети при восстановлении и независимость просмотра от узлов знакомства.
- [SPS-766_P2P_ROOM_CONTINUITY.md](SPS-766_P2P_ROOM_CONTINUITY.md) —
  несколько видео в одной комнате, синхронизация, громкость и локальный журнал.
- [SPS-765_P2P_MAIN_ROOM.md](SPS-765_P2P_MAIN_ROOM.md) —
  общий экран приложения для прямого просмотра: как подключиться и проверить показ.
- [SPS-764_P2P_PREVIEW_BUILDS.md](SPS-764_P2P_PREVIEW_BUILDS.md) —
  отдельные тестовые сборки прямого просмотра для Mac и Windows.
- [SPS-763_P2P_DISPLAYED_POSITION.md](SPS-763_P2P_DISPLAYED_POSITION.md) —
  восстановление с учётом показанного гостю кадра, буфера и перемоток.
- [SPS-762_P2P_VIEWING_RECOVERY.md](SPS-762_P2P_VIEWING_RECOVERY.md) —
  повторная проверка прямого пути и восстановление показа после обрыва.
- [SPS-761_P2P_ADAPTIVE_QUALITY.md](SPS-761_P2P_ADAPTIVE_QUALITY.md) —
  автоматический выбор качества по доставке и пополнение буфера у гостя.
- [SPS-760_P2P_VIEWING_SESSION.md](SPS-760_P2P_VIEWING_SESSION.md) —
  длительный прямой показ с продлением допуска и очисткой буфера гостя.
- [SPS-759_P2P_LOCAL_VIDEO.md](SPS-759_P2P_LOCAL_VIDEO.md) —
  локальный фрагмент после допуска: выбор, пауза и перемотка у хоста.
- [SPS-757_P2P_ADMITTED_VIDEO.md](SPS-757_P2P_ADMITTED_VIDEO.md) —
  пробный ролик со звуком по прямому каналу после согласия хоста.
- [SPS-756_P2P_GUEST_ADMISSION.md](SPS-756_P2P_GUEST_ADMISSION.md) —
  эксперимент: вход гостя с проверкой хоста и явным допуском на прямом канале.
- [SPS-754_P2P_NETWORK_ROUTE.md](SPS-754_P2P_NETWORK_ROUTE.md) —
  проверка системного маршрута для прямого подключения.
- [SPS-753_DIRECT_P2P_TRANSPORT.md](SPS-753_DIRECT_P2P_TRANSPORT.md) —
  транспортный стенд WebRTC без видео.
- [SPS-755_P2P_HOST_INVITATION.md](SPS-755_P2P_HOST_INVITATION.md) —
  экспериментальное создание P2P-комнаты хостом, одноразовая ссылка и QR-код
  без адреса, порта, допуска гостя или показа фильма.
- [SPS-750_NATIVE_DIRECT_HOST_ROOM.md](SPS-750_NATIVE_DIRECT_HOST_ROOM.md) —
  явный запуск прямой комнаты хостом, локальный TLS, одноразовые приглашения
  и отдельный отпечаток ключа; без внешних служб и передачи фильма.
- [SPS-738_DIRECT_REACHABILITY_GATE.md](SPS-738_DIRECT_REACHABILITY_GATE.md) —
  проверка прямой доступности без внешних сервисов и изменения роутера;
  ограниченная HTTP-проба не является защищённой комнатой.
- [WT-662_README_PRODUCT_GUIDE.md](WT-662_README_PRODUCT_GUIDE.md) — граница
  между публичным руководством пользователя и внутренней историей проекта.
- [WT-664_PRODUCT_ROADMAP_README.md](WT-664_PRODUCT_ROADMAP_README.md) —
  честная публичная дорожная карта LAN preview → просмотр из разных городов и
  расширение совместимости локального видео.
- [WT-665_COMPLETE_SPECTEMUS_RENAME.md](WT-665_COMPLETE_SPECTEMUS_RENAME.md) —
  решение о полном pre-release ребрендинге и его технические границы.
- [WT-653_PUBLIC_ACCESS_CONTRACTS.md](WT-653_PUBLIC_ACCESS_CONTRACTS.md) —
  безопасная граница account, membership и hash-only invite для Internet mode.
- [WT-654_PASSWORDLESS_ACCOUNTS_AND_INVITES.md](WT-654_PASSWORDLESS_ACCOUNTS_AND_INVITES.md) —
  passwordless account/invite foundation, fail-closed конфигурация и граница
  перед будущей Internet room runtime.
- [SPS-716_INTERNET_ROOM_RUNTIME_FOUNDATION.md](SPS-716_INTERNET_ROOM_RUNTIME_FOUNDATION.md) —
  явный выбор LAN и Internet за закрытым feature flag; Internet-приглашение не
  показывает управление host-а и не создаёт локальную комнату.
- [SPS-717_PUBLIC_ACCESS_CONFIG_FAIL_FAST.md](SPS-717_PUBLIC_ACCESS_CONFIG_FAIL_FAST.md) —
  неполная public-access конфигурация снова останавливает запуск: проверка
  читает параметр конструктора, а не ещё не присвоенное поле записи.
- [SPS-718_OSV_SECURITY_WORKFLOW_RELIABILITY.md](SPS-718_OSV_SECURITY_WORKFLOW_RELIABILITY.md) —
  OSV Security Scan без job outputs: PR сравнивает новые vulns, full scan
  остаётся fail-closed, реальные findings уходят в SPS-719.
- [SPS-719_DEPENDENCY_SECURITY_REMEDIATION.md](SPS-719_DEPENDENCY_SECURITY_REMEDIATION.md) —
  безопасные bump прямых зависимостей и узкие pnpm overrides; полный OSV scan
  снова без product findings.
- [SPS-740_DEPENDENCY_SECURITY_REFRESH.md](SPS-740_DEPENDENCY_SECURITY_REFRESH.md) —
  декабрьское обновление зависимостей, адаптация node-gyp к tar 8 и
  проверки совместимости сборки без ослабления Security Scan.
- [SPS-777_RC4_DEPENDENCY_REFRESH.md](SPS-777_RC4_DEPENDENCY_REFRESH.md) —
  устранение находок полного OSV перед RC4 и проверка упаковки Electron.
- [SPS-758_DEPENDENCY_SECURITY_REFRESH.md](SPS-758_DEPENDENCY_SECURITY_REFRESH.md) —
  обновление Spring Boot, Tomcat, Vite и зависимостей сборщика Electron;
  проверка обеих веток Vite и полного сканирования до слияния.
- [SPS-741_WINDOWS_RUNTIME_LICENSE_LAYOUT.md](SPS-741_WINDOWS_RUNTIME_LICENSE_LAYOUT.md) —
  поддержка разделённых пакетов MSYS2 при упаковке лицензий Windows runtime;
  пропущенные, пустые и несовпадающие лицензии останавливают сборку.
- [SPS-742_DIAGNOSTIC_LOG_TEST_SYNCHRONIZATION.md](SPS-742_DIAGNOSTIC_LOG_TEST_SYNCHRONIZATION.md) —
  тест ожидает фактическую фоновую запись stderr FFmpeg, а не один оборот
  event loop; продуктовый normalizer не меняется.
- [SPS-720_PUBLIC_LIVEKIT_TOKEN.md](SPS-720_PUBLIC_LIVEKIT_TOKEN.md) —
  короткоживущий LiveKit token для Internet-комнаты за fail-closed public
  LiveKit конфигурацией; Internet mode по-прежнему выключен.
- [SPS-721_PUBLIC_LIVEKIT_REVOKE_DISCONNECT.md](SPS-721_PUBLIC_LIVEKIT_REVOKE_DISCONNECT.md) —
  revoke member вызывает LiveKit RemoveParticipant; БД-revoke не откатывается
  при сбое Admin API.
- [SPS-722_INTERNET_GUEST_INVITE_ENTRY.md](SPS-722_INTERNET_GUEST_INVITE_ENTRY.md) —
  guest entry `/join#invite=` → email challenge → redemption → Internet-комната
  без media; флаг по умолчанию выключен.
- [SPS-723_INTERNET_HOST_ROOM_ENTRY.md](SPS-723_INTERNET_HOST_ROOM_ENTRY.md) —
  browser host entry через email account до public room и hash-only invite;
  LAN и media не затронуты.
- [SPS-724_DESKTOP_PUBLIC_ACCOUNT_BINDING.md](SPS-724_DESKTOP_PUBLIC_ACCOUNT_BINDING.md) —
  device-authorization привязка Electron host к public account без credential
  в URL и без ослабления Strict cookie.
- [SPS-739_DETERMINISTIC_DEVICE_BINDING_TESTS.md](SPS-739_DETERMINISTIC_DEVICE_BINDING_TESTS.md) —
  фиксированные часы в тестах привязки: сохранённые сессии не истекают
  из-за смены календарной даты; продуктовая проверка срока не меняется.
- [WT-690_PRODUCT_ROADMAP_STATE.md](WT-690_PRODUCT_ROADMAP_STATE.md) —
  фактический статус LAN hardening, public access foundation и внешний gate
  перед Internet mode.
- [WT-691_INVITE_TOKEN_VALIDATION.md](WT-691_INVITE_TOKEN_VALIDATION.md) —
  явная проверка обязательного токена при входе по приглашению.
- [SPS-692_HOST_PREVIEW_MUTE.md](SPS-692_HOST_PREVIEW_MUTE.md) —
  повторная привязка локального preview больше не включает выключенный звук;
  первый тикет с префиксом `SPS-`.
- [SPS-693_PHASE0_RUN_READINESS.md](SPS-693_PHASE0_RUN_READINESS.md) —
  готовность к физическому прогону Mac ↔ Windows: ad-hoc подпись preview,
  нормализация HEVC, логи сайдкаров, причина отказа ffmpeg, запуск сайдкаров в CI.
- [SPS-694_AGENTS_ENTRY_POINT.md](SPS-694_AGENTS_ENTRY_POINT.md) —
  `AGENTS.md` сведён к карте и правилам агента; конвенции остались в одном месте.
- [SPS-695_FFMPEG_DOWNLOAD_RESILIENCE.md](SPS-695_FFMPEG_DOWNLOAD_RESILIENCE.md) —
  повторяемая безопасная загрузка FFmpeg для desktop installer после временного
  сетевого сбоя.
- [SPS-696_AGENT_PUBLICATION_POLICY.md](SPS-696_AGENT_PUBLICATION_POLICY.md) —
  правило, когда агент может довести разрешённую задачу до PR и merge.
- [SPS-697_FFMPEG_SIGNATURE_DOWNLOAD_RECOVERY.md](SPS-697_FFMPEG_SIGNATURE_DOWNLOAD_RECOVERY.md) —
  recovery загрузки официальной подписи FFmpeg после installer-run Windows.
- [SPS-698_MACOS_BUNDLE_SYMLINKS.md](SPS-698_MACOS_BUNDLE_SYMLINKS.md) —
  packaging macOS sidecars без недопустимых ссылок за пределы `.app` bundle.
- [SPS-699_BUNDLED_FFMPEG_SIGNING_KEY.md](SPS-699_BUNDLED_FFMPEG_SIGNING_KEY.md) —
  известный открытый ключ FFmpeg хранится в проекте, поэтому installer не
  зависит от его повторной сетевой загрузки.
- [SPS-700_FFMPEG_KEY_ARMOUR_INTEGRITY.md](SPS-700_FFMPEG_KEY_ARMOUR_INTEGRITY.md) —
  исправление повреждённого OpenPGP armour и проверка его CRC-24 до runner-а.
- [SPS-701_FFMPEG_MIRROR_FALLBACK.md](SPS-701_FFMPEG_MIRROR_FALLBACK.md) —
  проверяемое переключение между официальным release-сервером FFmpeg и зеркалами.
- [SPS-702_PINNED_FFMPEG_ARCHIVE_SIGNATURE.md](SPS-702_PINNED_FFMPEG_ARCHIVE_SIGNATURE.md) —
  закреплённая detached-подпись исходного архива: сборщик больше не загружает её
  из сети.
- [SPS-703_LIVEKIT_RECONNECT_CONTROL.md](SPS-703_LIVEKIT_RECONNECT_CONTROL.md) —
  ручное переподключение LiveKit больше не теряется: кнопка есть и в запасном
  блоке, а свежая ошибка не вытесняет неисправленную ошибку другой области.
- [SPS-704_DESKTOP_FEEDBACK_PERSISTENCE.md](SPS-704_DESKTOP_FEEDBACK_PERSISTENCE.md) —
  отзывы desktop host переживают выход из приложения, а operator-эндпоинты
  получают токен установки: канал сбора дефектов перестал быть write-only.
- [SPS-705_TEMP_COPY_LIFECYCLE.md](SPS-705_TEMP_COPY_LIFECYCLE.md) —
  временная копия удаляется только когда действительно не нужна: свип один раз за
  запуск, одна активная запись, отказ удаления больше не молчит.
- [SPS-706_DISK_SPACE_PREFLIGHT.md](SPS-706_DISK_SPACE_PREFLIGHT.md) —
  подготовка отказывает до запуска ffmpeg с понятной ошибкой, если на диске не
  хватит места под оценённый объём копии.
- [SPS-707_TRANSCODE_ERROR_DIAGNOSTICS.md](SPS-707_TRANSCODE_ERROR_DIAGNOSTICS.md) —
  ошибка транскода различает отказ видео- и аудиокодека и сохраняет stderr
  ffmpeg в лог-каталог сайдкаров.
- [SPS-708_SAFE_MEDIA_REPLACEMENT.md](SPS-708_SAFE_MEDIA_REPLACEMENT.md) —
  выбор нового файла заблокирован во время live-показа, чтобы не рвать доступ
  гостя к уже опубликованной копии.
- [SPS-710_WEBSOCKET_IDLE_TIMEOUT.md](SPS-710_WEBSOCKET_IDLE_TIMEOUT.md) —
  gateway больше не закрывает установленный WebSocket между heartbeat-сообщениями.
- [SPS-711_WINDOWS_FFMPEG_RUNTIME.md](SPS-711_WINDOWS_FFMPEG_RUNTIME.md) —
  Windows installer содержит runtime-библиотеки FFmpeg, а smoke больше
  не подменяет их копиями из MSYS2 runner-а.
- [SPS-712_PLAYBACK_ENDED_POSITION.md](SPS-712_PLAYBACK_ENDED_POSITION.md) —
  при завершении фильма ползунок host-а и синхронизированная позиция guest-а
  доходят ровно до известной длительности.

## Быстрый порядок чтения

1. [CONVENTIONS.md](CONVENTIONS.md) — базовые правила разработки, приватности, контрактов и тестов.
2. [DEFINITION_OF_DONE.md](DEFINITION_OF_DONE.md) — критерии закрытия тикета.
3. [WT-004_MEDIA_PIPELINE_ADR.md](WT-004_MEDIA_PIPELINE_ADR.md) — ключевое решение по media pipeline.
4. [WT-106_CONTRACTS.md](WT-106_CONTRACTS.md) — contract-first граница REST, WebSocket и ошибок.
5. Документы `WT-201`-`WT-209` — реализованный room lifecycle и первый product UI для него.
6. Документы `WT-301+` — перенос media pipeline из PoC в product-код и стабилизация.

## P0: media proof of concept

- [WT-002_COMPATIBILITY_MATRIX.md](WT-002_COMPATIBILITY_MATRIX.md) — проверенные браузеры, форматы и действия.
- [WT-003_QUALITY_LATENCY.md](WT-003_QUALITY_LATENCY.md) — первые метрики качества и задержки.
- [WT-004_MEDIA_PIPELINE_ADR.md](WT-004_MEDIA_PIPELINE_ADR.md) — принятое решение по media pipeline.
- [WT-004_PRODUCT_STATE.md](WT-004_PRODUCT_STATE.md) — первый прототип playback-state поверх LiveKit data channel.

## P1: foundation

- [WT-101_MONOREPO.md](WT-101_MONOREPO.md) — структура monorepo.
- [WT-102_BACKEND_SKELETON.md](WT-102_BACKEND_SKELETON.md) — Spring Boot backend foundation.
- [WT-103_REACT_FRONTEND.md](WT-103_REACT_FRONTEND.md) — React frontend foundation.
- [WT-104_LOCAL_INFRASTRUCTURE.md](WT-104_LOCAL_INFRASTRUCTURE.md) — локальная Docker Compose среда.
- [WT-105_CI_QUALITY_GATE.md](WT-105_CI_QUALITY_GATE.md) — CI quality gate и security checks.
- [WT-106_CONTRACTS.md](WT-106_CONTRACTS.md) — контракты API, WebSocket events и ошибок.

## P2: room lifecycle

- [WT-201_CREATE_ROOM.md](WT-201_CREATE_ROOM.md) — создание комнаты, TTL и idempotency.
- [WT-202_GUEST_JOIN.md](WT-202_GUEST_JOIN.md) — вход гостя, session identity и вместимость комнаты.
- [WT-203_WEBSOCKET_SNAPSHOT.md](WT-203_WEBSOCKET_SNAPSHOT.md) — авторизованный WebSocket и snapshot при подключении.
- [WT-204_PRESENCE_HEARTBEAT.md](WT-204_PRESENCE_HEARTBEAT.md) — authoritative presence, heartbeat и online/offline fan-out.
- [WT-205_ROOM_CLOSE_EXPIRY.md](WT-205_ROOM_CLOSE_EXPIRY.md) — закрытие комнаты host-ом и expiry.
- [WT-206_PARTICIPANT_LEAVE.md](WT-206_PARTICIPANT_LEAVE.md) — явный выход guest participant и `participant.left`.
- [WT-207_PARTICIPANT_JOINED.md](WT-207_PARTICIPANT_JOINED.md) — событие `participant.joined` для активных WebSocket-сессий.
- [WT-208_FRONTEND_ROOM_EVENTS.md](WT-208_FRONTEND_ROOM_EVENTS.md) — frontend create/join UI и применение room WebSocket events.
- [WT-209_ROOM_SNAPSHOT_RESTORE.md](WT-209_ROOM_SNAPSHOT_RESTORE.md) — восстановление room session после refresh или открытия invite route.

## P3: media integration

- [WT-301_LIVEKIT_PRODUCT_TOKENS.md](WT-301_LIVEKIT_PRODUCT_TOKENS.md) — выдача LiveKit product tokens через backend room/access модель.
- [WT-302_LIVEKIT_CLIENT_CONNECTION.md](WT-302_LIVEKIT_CLIENT_CONNECTION.md) — подключение product frontend к LiveKit room через backend-issued token.
- [WT-303_FILE_DIAGNOSTICS.md](WT-303_FILE_DIAGNOSTICS.md) — диагностика локального видеофайла host-а перед публикацией.
- [WT-304_LIVEKIT_FILE_PUBLISH.md](WT-304_LIVEKIT_FILE_PUBLISH.md) — публикация выбранного локального файла host-а в LiveKit.
- [WT-305_GUEST_LIVEKIT_PLAYBACK.md](WT-305_GUEST_LIVEKIT_PLAYBACK.md) — просмотр remote video/audio tracks гостем.
- [WT-306_PLAYBACK_STATE_SYNC.md](WT-306_PLAYBACK_STATE_SYNC.md) — синхронизация host playback state через LiveKit data channel.

## P4: host UX

- [WT-401_HOST_CONTROLS.md](WT-401_HOST_CONTROLS.md) — управление воспроизведением для host: play/pause/seek, rollback при ошибке.
- [WT-402_HOST_RECONNECT.md](WT-402_HOST_RECONNECT.md) — reconnect host: `HOST_DISCONNECTED`, grace period, восстановление роли, закрытие по таймауту (`HOST_TIMEOUT`).
- [WT-403_TEXT_CHAT.md](WT-403_TEXT_CHAT.md) — текстовый чат комнаты: лимит длины, серверный rate limit, XSS-защита, системные сообщения, эфемерная история.
- [WT-404_VOICE_CHAT.md](WT-404_VOICE_CHAT.md) — voice chat: явное включение микрофона, mute/unmute, отдельные microphone tracks и cleanup.
- [WT-405_QUALITY_INDICATORS.md](WT-405_QUALITY_INDICATORS.md) — privacy-safe индикаторы качества LiveKit: bitrate, packet loss, jitter, RTT и warning states.
- [WT-406_FRONTEND_WEBSOCKET_RECONNECT.md](WT-406_FRONTEND_WEBSOCKET_RECONNECT.md) — frontend auto-reconnect room WebSocket, сохранение локального чата, восстановление host-публикации после LiveKit reconnect и Error UX с recovery-действиями.

## P5: stabilization

- [WT-501_BACKEND_TESTS.md](WT-501_BACKEND_TESTS.md) — backend tests: аудит покрытия по 7 областям и закрытие WebSocket-пробелов (duplicate/stale connection, identity mismatch).
- [WT-502_FRONTEND_TESTS.md](WT-502_FRONTEND_TESTS.md) — frontend tests: player state, cleanup, errors/reconnect, permissions и API contracts.
- [WT-503_MULTI_USER_E2E.md](WT-503_MULTI_USER_E2E.md) — multi-user E2E (Playwright): host + 2 гостя, presence и chat через реальный стек; отдельный `test:e2e` вне `check:ci`.
- [WT-504_NETWORK_RESILIENCE.md](WT-504_NETWORK_RESILIENCE.md) — network resilience: browser offline/reconnect E2E, chat recovery и manual matrix для latency/loss/TURN/VPN.
- [WT-505_SECURITY_HARDENING.md](WT-505_SECURITY_HARDENING.md) — security hardening: аудит модели угроз, CSP/security-заголовки на gateway, secret-scanning (gitleaks) в CI.
- [WT-506_OBSERVABILITY.md](WT-506_OBSERVABILITY.md) — observability: Micrometer room-метрики (WS/lifecycle/host/chat) через actuator/prometheus, privacy-safe.
- [WT-507_CAPACITY_TEST.md](WT-507_CAPACITY_TEST.md) — capacity test: host + 1/2/3 guest, hard limit `4/4`, отказ 5-го участника и runbook CPU/RAM/network.
- [WT-508_BETA_DEPLOYMENT.md](WT-508_BETA_DEPLOYMENT.md) — beta deployment: TLS, secrets, backups, monitoring, rollback, post-deploy smoke, ограничения и privacy/terms draft.

## P6: closed beta

- [WT-601_FEEDBACK.md](WT-601_FEEDBACK.md) — beta feedback: session outcome, reason, optional browser/network metadata, correlation receipt и smoke-check.
- [WT-602_PRODUCT_REVIEW.md](WT-602_PRODUCT_REVIEW.md) — product review: metrics/errors/requests/traffic cost, решение CONTINUE и follow-up backlog.

## P7: beta iteration

- [WT-603_BETA_EVIDENCE_RUN.md](WT-603_BETA_EVIDENCE_RUN.md) — beta evidence run: preflight, Chrome/Edge × host+1/host+3, TURN/UDP matrix, evidence report template и blocker triage.
- [WT-604_CLIENT_TELEMETRY.md](WT-604_CLIENT_TELEMETRY.md) — client telemetry: privacy-safe endpoint и frontend-события (first frame, publish/playback error, quality) для агрегированной Successful Watch Session Rate поверх WT-506 метрик.
- [WT-605_FEEDBACK_OPERATIONS.md](WT-605_FEEDBACK_OPERATIONS.md) — feedback operations: Redis TTL storage, operator export, triage fields и runbook просмотра beta feedback.
- [WT-606_BETA_SECURITY_HARDENING.md](WT-606_BETA_SECURITY_HARDENING.md) — beta security: Redis-backed rate limits (create/join/token/feedback/telemetry), env-управляемый CSP connect-src, HSTS, actuator за Spring Security.
- [WT-607_MEDIA_QOS_COST_BENCHMARK.md](WT-607_MEDIA_QOS_COST_BENCHMARK.md) — media QoS/cost benchmark: JSON-шаблон, summary script, traffic/cost thresholds и scaling gates.

P7 repo-side готов; реальные evidence/QoS отчёты заполняются во время beta/staging прогонов.

## P8: beta evidence & operator tooling

- [WT-608_PRODUCT_REVIEW_REFRESH.md](WT-608_PRODUCT_REVIEW_REFRESH.md) — повторный product review после закрытия P7: обновлённый evidence snapshot, статус beta-гейтов и решение CONTINUE к фактическому прогону invite-only beta. Локальная верификация evidence-пайплайна — в [evidence/](evidence/).
- [WT-609_OPERATOR_DASHBOARD.md](WT-609_OPERATOR_DASHBOARD.md) — operator dashboard поверх WT-605 feedback reports: token-gated UI, summary, filters, details, export и triage actions.

## P9: private review room foundation

- [WT-619_NATIVE_MEDIA_CAPABILITY_FOUNDATION.md](WT-619_NATIVE_MEDIA_CAPABILITY_FOUNDATION.md) — browser-native policy для локальных MP4/M4V и WebM, runtime diagnostics и честные границы codec support.
- [WT-620_PRIVATE_REVIEW_WORKSPACE.md](WT-620_PRIVATE_REVIEW_WORKSPACE.md) — отдельные entry/active room surfaces, media-first workspace, правый chat/participants rail, сворачиваемая диагностика и drag-and-drop local file dock.
- [WT-617_SECURE_SHARE_SHEET.md](WT-617_SECURE_SHARE_SHEET.md) — Copy/QR/Telegram/native Web Share поверх canonical public room URL и mobile desktop handoff без обещания mobile video.
- [WT-610_STAGING_BOOTSTRAP.md](WT-610_STAGING_BOOTSTRAP.md) — Linux VM staging bootstrap: official LiveKit Caddy/TURN foundation и отдельный loopback-only application layer перед реальным evidence run.
- [WT-621_LAN_ROOM_USABILITY.md](WT-621_LAN_ROOM_USABILITY.md) — читаемый LAN workspace, честный HTTPS-статус голоса и предупреждение для `localhost` invite.
- [WT-622_CROSS_PLATFORM_LAN_SETUP.md](WT-622_CROSS_PLATFORM_LAN_SETUP.md) — автоматическая LAN-конфигурация Windows/Mac, корректный LiveKit endpoint и проверка host → guest.
- [WT-623_UNIFIED_REVIEW_THEME.md](WT-623_UNIFIED_REVIEW_THEME.md) — единая тёмная private-review тема для entry, room и пользовательских status/form surfaces.
- [WT-624_WINDOWS_LAN_BOOTSTRAP.md](WT-624_WINDOWS_LAN_BOOTSTRAP.md) — одна Windows-команда с ограниченными Private firewall-правилами, Docker startup и LAN doctor.
- [WT-625_STABLE_CHAT_RAIL.md](WT-625_STABLE_CHAT_RAIL.md) — фиксированный desktop chat rail: история прокручивается внутри панели и не меняет сетку комнаты.
- [WT-626_MEDIA_AUDIO_CONTROLS.md](WT-626_MEDIA_AUDIO_CONTROLS.md) — локальные громкость и mute/unmute для просмотра, плюс recovery аудио после autoplay-block у guest.
- [WT-627_STAGE_CONTROLS_AND_STABLE_SEEK.md](WT-627_STAGE_CONTROLS_AND_STABLE_SEEK.md) — единый auto-hide glass-слой controls и последовательная host-перемотка без визуального рывка progress bar.
- [WT-628_PLAYBACK_RECOVERY.md](WT-628_PLAYBACK_RECOVERY.md) — host recovery выбранного файла: restart tracks без потери позиции или состояния паузы, включая LiveKit reconnect.
- [WT-629_GUEST_RECOVERY_SIGNAL.md](WT-629_GUEST_RECOVERY_SIGNAL.md) — guest сообщает host-у о зависшем видео через privacy-safe LiveKit data message; host сам подтверждает recovery.
- [WT-630_PLAYBACK_RECOVERY_TELEMETRY.md](WT-630_PLAYBACK_RECOVERY_TELEMETRY.md) — privacy-safe агрегированные метрики guest signal → host recovery start → success/failure, без истории сессии или media данных.
- [WT-631_RECOVERY_ACKNOWLEDGEMENT.md](WT-631_RECOVERY_ACKNOWLEDGEMENT.md) — адресное подтверждение guest-у о старте и результате recovery без раскрытия контента и без автоматического действия.
- [WT-632_RECOVERY_REQUEST_CORRELATION.md](WT-632_RECOVERY_REQUEST_CORRELATION.md) — correlation ID связывает recovery request со статусами и защищает новую попытку от запоздавшего результата предыдущей.
- [WT-633_RECOVERY_RESPONSE_TIMEOUT.md](WT-633_RECOVERY_RESPONSE_TIMEOUT.md) — guest получает явный unanswered после таймаута ответа host-а и может повторить recovery request.
- [WT-634_RECOVERY_RESULT_TIMEOUT.md](WT-634_RECOVERY_RESULT_TIMEOUT.md) — started получает конечный timed_out, если итоговый recovery status не дошёл до guest-а.
- [WT-635_WINDOWS_NODE24_PNPM_SPAWN.md](WT-635_WINDOWS_NODE24_PNPM_SPAWN.md) — Windows bootstrap запускает pnpm через ComSpec и не падает с spawn EINVAL на Node.js 24.
- [WT-636_LAN_RECOVERY_UUID_FALLBACK.md](WT-636_LAN_RECOVERY_UUID_FALLBACK.md) — HTTP LAN fallback создаёт recovery UUID без crypto.randomUUID().
- [WT-644_MACOS_HOST_LAUNCHER.md](WT-644_MACOS_HOST_LAUNCHER.md) — запуск host-а двойным кликом на macOS с проверкой Docker и LAN doctor.
- [WT-645_MACOS_DOCKER_AUTOSTART.md](WT-645_MACOS_DOCKER_AUTOSTART.md) — Mac launcher сам открывает Docker Desktop и ждёт его готовности.
- [WT-646_WINDOWS_DOCKER_AUTOSTART.md](WT-646_WINDOWS_DOCKER_AUTOSTART.md) — Windows launcher сам открывает Docker Desktop и ждёт его готовности.
- [WT-647_DESKTOP_HOST_ARCHITECTURE.md](WT-647_DESKTOP_HOST_ARCHITECTURE.md) — решение и поэтапный план обычного desktop host без Docker.
- [WT-648_DESKTOP_BACKEND_PROFILE.md](WT-648_DESKTOP_BACKEND_PROFILE.md) — single-process backend profile без Redis для будущего Electron host.
- [WT-649_ELECTRON_HOST_PROOF.md](WT-649_ELECTRON_HOST_PROOF.md) — Electron supervisor, local sidecars и LAN gateway без Docker.
- [WT-650_DESKTOP_INSTALLER_FOUNDATION.md](WT-650_DESKTOP_INSTALLER_FOUNDATION.md) — packaging, signed release gate и install smoke для DMG/NSIS.
- [WT-660_DESKTOP_GATEWAY_PORT_RECOVERY.md](WT-660_DESKTOP_GATEWAY_PORT_RECOVERY.md) — fallback LAN gateway при занятом `8088` без остановки чужого процесса.
- [WT-663_DESKTOP_VPN_LAN_SELECTION.md](WT-663_DESKTOP_VPN_LAN_SELECTION.md) — macOS VPN/tunnel-интерфейсы не создают ложную неоднозначность домашней сети.
- [WT-666_DESKTOP_LAN_QUALITY_REVIEW.md](WT-666_DESKTOP_LAN_QUALITY_REVIEW.md) — аудит desktop/LAN host: выбор сети без Terminal, cleanup sidecars, перезапуск и честное ограничение Windows firewall для fallback-порта.
- [WT-667_DESKTOP_SIDECAR_PORT_PREFLIGHT.md](WT-667_DESKTOP_SIDECAR_PORT_PREFLIGHT.md) — быстрый понятный отказ при конфликте backend/LiveKit TCP и UDP-портов.
- [WT-668_GATEWAY_TRUSTED_CLIENT_IP.md](WT-668_GATEWAY_TRUSTED_CLIENT_IP.md) — trusted client IP, timeout и корректный обрыв HTTP proxy.
- [WT-669_STABLE_BACKEND_ARTIFACT.md](WT-669_STABLE_BACKEND_ARTIFACT.md) — стабильное имя backend JAR для desktop development и packaging.
- [WT-670_INSTALLER_STABLE_JAR_PREFLIGHT.md](WT-670_INSTALLER_STABLE_JAR_PREFLIGHT.md) — исправление installer preflight после стабилизации имени backend JAR.
- [WT-671_LIVEKIT_READINESS_LAN_BOUNDARY.md](WT-671_LIVEKIT_READINESS_LAN_BOUNDARY.md) — TCP readiness signal-порта LiveKit и явная граница доверенной LAN-сети.
- [WT-672_DESKTOP_HEALTH_WITHOUT_REDIS.md](WT-672_DESKTOP_HEALTH_WITHOUT_REDIS.md) — desktop host запускается без Docker и Redis.
- [WT-673_DESKTOP_PUBLIC_INVITE_ORIGIN.md](WT-673_DESKTOP_PUBLIC_INVITE_ORIGIN.md) — Electron показывает host UI через loopback, но создаёт LAN invitation с выбранным Ethernet-адресом.
- [WT-674_ROOM_FEEDBACK_SHEET.md](WT-674_ROOM_FEEDBACK_SHEET.md) — beta-feedback открывается как тёмная панель активной комнаты и не удлиняет сценарий просмотра.
- [WT-675_DESKTOP_CLEANUP_AND_GUEST_VIDEO_AUTOPLAY.md](WT-675_DESKTOP_CLEANUP_AND_GUEST_VIDEO_AUTOPLAY.md) — desktop host подтверждает остановку sidecars, а guest video не зависит от autoplay с отдельной аудиодорожкой.
- [WT-676_ROOM_LIFECYCLE_TRANSITIONS.md](WT-676_ROOM_LIFECYCLE_TRANSITIONS.md) — закрытая комната не оставляет старый чат на экране, а повторная публикация видео сразу синхронизируется у guest-а.
- [WT-677_DESKTOP_SINGLE_INSTANCE.md](WT-677_DESKTOP_SINGLE_INSTANCE.md) — вторая копия приложения не запускает ещё один desktop host, а возвращает фокус в уже открытое окно.
- [WT-678_DESKTOP_OWNED_PROCESS_RECOVERY.md](WT-678_DESKTOP_OWNED_PROCESS_RECOVERY.md) — после аварийного завершения desktop host очищает только подтверждённые старые sidecars Spectemus.
- [WT-651_NATIVE_MEDIA_COMPATIBILITY_POC.md](WT-651_NATIVE_MEDIA_COMPATIBILITY_POC.md) — native-media hypothesis, POC harness, license gate и критерии решения.
- [WT-682_LOCAL_MEDIA_NORMALIZER.md](WT-682_LOCAL_MEDIA_NORMALIZER.md) — desktop normalizer: локальная временная H.264/AAC копия, loopback privacy boundary, отмена и LGPL packaging gate.
- [WT-684_DESKTOP_RUNTIME_RESILIENCE.md](WT-684_DESKTOP_RUNTIME_RESILIENCE.md) — desktop host устойчиво останавливается при закрытии окна, а сбой одного LAN-клиента не рвёт gateway или room fan-out.
- [WT-685_DESKTOP_SUPERVISOR_LIFECYCLE.md](WT-685_DESKTOP_SUPERVISOR_LIFECYCLE.md) — остановка во время preflight не создаёт sidecars, а поздно открытый gateway не остаётся в LAN без host-а.
- [WT-686_PLAYBACK_RECOVERY_RESILIENCE.md](WT-686_PLAYBACK_RECOVERY_RESILIENCE.md) — playback state переживает restart host-а, signal reconnect не выглядит как idle, а terminal LiveKit disconnect даёт явный retry.
- [WT-687_BACKEND_SESSION_CONSISTENCY.md](WT-687_BACKEND_SESSION_CONSISTENCY.md) — trusted proxy не отдаёт rate limit под контроль клиента, а desktop room сохраняет lifecycle при reconnect и WebSocket-гонке.
- [WT-688_GATEWAY_PROXY_RELIABILITY.md](WT-688_GATEWAY_PROXY_RELIABILITY.md) — gateway освобождает backend после обрыва клиента и не повреждает уже открытый WebSocket HTTP-ошибкой.
- [WT-689_LOCAL_PLAYBACK_INTERACTIONS.md](WT-689_LOCAL_PLAYBACK_INTERACTIONS.md) — seek и route restore завершают UI-действие даже при отсутствии browser callback или уходе пользователя со страницы.
- [SPS-713_CLEAR_ENDED_SEEK_DRAFT.md](SPS-713_CLEAR_ENDED_SEEK_DRAFT.md) — завершение видео очищает локальный черновик перемотки, поэтому бегунок доходит до конца шкалы.
- [SPS-714_DIRECT_HOST_AUDIO.md](SPS-714_DIRECT_HOST_AUDIO.md) — host слушает исходный файл без повторного аудио-loopback через захваченный preview.
- [SPS-715_ADAPTIVE_MEDIA_NORMALIZATION.md](SPS-715_ADAPTIVE_MEDIA_NORMALIZATION.md) — MKV и другие контейнеры проходят быстрый remux или частичное перекодирование вместо безусловной полной конвертации.
- [SPS-716_INTERNET_ROOM_RUNTIME_FOUNDATION.md](SPS-716_INTERNET_ROOM_RUNTIME_FOUNDATION.md) — закрытая граница LAN и Internet room: feature flag, отказ без отката в LAN и страница приглашения без управления host-а.
- [SPS-717_PUBLIC_ACCESS_CONFIG_FAIL_FAST.md](SPS-717_PUBLIC_ACCESS_CONFIG_FAIL_FAST.md) — включённый public access с пустой конфигурацией больше не проходит конструктор.
- [SPS-718_OSV_SECURITY_WORKFLOW_RELIABILITY.md](SPS-718_OSV_SECURITY_WORKFLOW_RELIABILITY.md) — OSV PR scan больше не падает на Maximum object size exceeded; full scan честно красный до SPS-719.
- [SPS-719_DEPENDENCY_SECURITY_REMEDIATION.md](SPS-719_DEPENDENCY_SECURITY_REMEDIATION.md) — Spring Boot 4.1.2, Electron/Vite/Vitest/Zod и узкие overrides закрывают OSV findings без suppressions.
- [SPS-720_PUBLIC_LIVEKIT_TOKEN.md](SPS-720_PUBLIC_LIVEKIT_TOKEN.md) — `/api/v2/.../livekit-token` с opaque room identity и отдельной wss-конфигурацией; LAN token не изменён.
- [SPS-721_PUBLIC_LIVEKIT_REVOKE_DISCONNECT.md](SPS-721_PUBLIC_LIVEKIT_REVOKE_DISCONNECT.md) — revoke member → RemoveParticipant; 503 при сбое disconnect без отката membership.
- [SPS-722_INTERNET_GUEST_INVITE_ENTRY.md](SPS-722_INTERNET_GUEST_INVITE_ENTRY.md) — guest invite entry до membership без LiveKit/media; LAN не затронут.
- [SPS-723_INTERNET_HOST_ROOM_ENTRY.md](SPS-723_INTERNET_HOST_ROOM_ENTRY.md) — browser host создаёт public room и public HTTPS invite без LAN fallback и media.
- [SPS-724_DESKTOP_PUBLIC_ACCOUNT_BINDING.md](SPS-724_DESKTOP_PUBLIC_ACCOUNT_BINDING.md) — desktop device binding через POST exchange, safeStorage и Bearer без cookie на loopback.
- [SPS-725_PUBLIC_LIVEKIT_CLIENT_CONNECTION.md](SPS-725_PUBLIC_LIVEKIT_CLIENT_CONNECTION.md) — browser cookie и desktop Bearer mint public LiveKit token, client connect без publish фильма.
- [SPS-726_PUBLIC_MEDIA_PUBLISH.md](SPS-726_PUBLIC_MEDIA_PUBLISH.md) — desktop HOST публикует локальный фильм в public LiveKit; guest remote playback вне тикета.
- [SPS-727_PUBLIC_GUEST_PLAYBACK.md](SPS-727_PUBLIC_GUEST_PLAYBACK.md) — guest воспроизводит movie-video/movie-audio в Internet-комнате без sync.
- [SPS-728_INTERNET_PLAYBACK_SYNC.md](SPS-728_INTERNET_PLAYBACK_SYNC.md) — Internet host play/pause/seek исходного видео и display-only sync для гостя.
- [SPS-729_PUBLIC_STAGING_TRANSPORT.md](SPS-729_PUBLIC_STAGING_TRANSPORT.md) — отдельный opt-in staging для Internet runtime с fail-closed настройками и закрытым LAN API.
- [SPS-730_INTERNET_CONNECTION_DIAGNOSTICS.md](SPS-730_INTERNET_CONNECTION_DIAGNOSTICS.md) — понятное состояние интернет-соединения и безопасный отчёт без токенов, ссылок и названия фильма.
- [SPS-731_PUBLIC_CONNECTION_TELEMETRY_FOUNDATION.md](SPS-731_PUBLIC_CONNECTION_TELEMETRY_FOUNDATION.md) — закрытая по умолчанию серверная основа агрегированных событий соединения для Internet-комнат.
- [SPS-732_PUBLIC_CONNECTION_TELEMETRY_CLIENT.md](SPS-732_PUBLIC_CONNECTION_TELEMETRY_CLIENT.md) — добровольная отправка агрегированных событий из browser и desktop без секретов в теле запроса.
- [WT-652_INTERNET_MODE_ARCHITECTURE.md](WT-652_INTERNET_MODE_ARCHITECTURE.md) — отдельный public Internet mode: account/invite, TLS/TURN, privacy, cost gates и последовательность запуска.
- [WT-653_PUBLIC_ACCESS_CONTRACTS.md](WT-653_PUBLIC_ACCESS_CONTRACTS.md) — контракт изолированного `/api/v2` для account, membership и hash-only invite; LAN API не меняется.
- [WT-657_DESKTOP_INSTALL_SMOKE.md](WT-657_DESKTOP_INSTALL_SMOKE.md) — CI монтирует DMG и устанавливает NSIS, затем проверяет runtime-компоненты готового приложения.
- [WT-658_BROWSER_MEDIA_COMPATIBILITY.md](WT-658_BROWSER_MEDIA_COMPATIBILITY.md) — experimental local decode/capture path для контейнеров за пределами MP4/M4V/WebM без ложного обещания «любой файл».
- [WT-659_DESKTOP_PREVIEW_EVIDENCE.md](WT-659_DESKTOP_PREVIEW_EVIDENCE.md) — successful three-platform preview build после WT-658 и границы того, что CI ещё не доказывает.

## Как обновлять документы

- Пишите пользовательский и проектный текст на русском.
- Сохраняйте английские идентификаторы без перевода: `roomId`, `participant.left`, `pnpm check`, `LiveKit`.
- В каждом тикете фиксируйте цель, область, реализованное поведение, проверки и известные ограничения.
- Исторические документы можно уточнять редакторски, но нельзя менять их смысл задним числом без отдельной причины.
