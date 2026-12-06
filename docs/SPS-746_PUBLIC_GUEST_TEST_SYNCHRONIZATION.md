# SPS-746 — синхронизация гостевого UI-теста

## Причина

После merge SPS-745 [Quality Gate main 47639744476](https://github.com/Delakroa/spectemus-simul/actions/runs/47639744476)
упал в первом тесте `InternetRoomPage`: ожидание заголовка «Ждём фильм»
закончилось, когда DOM ещё показывал «Подключаем просмотр». Тот же tree
прошёл PR CI и локальные проверки; 157 desktop-тестов main прошли.
Новый native store не импортируется frontend-кодом и не подключён к startup.

## Изменение и критерий готовности

Гостевой тест явно управляет завершением token request. React-обновления
рендера и завершения запроса проходят через async `act`, а не зависят от
односекундного polling timeout первого `findByRole`.

Проверяем оба состояния: до token response — подключение, без вызова
LiveKit; после ответа — «Ждём фильм». Проверки cookie API, отсутствия LAN
fallback, host UI и device secret сохраняются. Product-код, feature flags,
общие test timeouts и retries не меняются.

## Проверки

```bash
pnpm --filter @spectemus-simul/frontend exec vitest run src/pages/InternetRoomPage.test.tsx
pnpm check
```

Целевой suite прошёл 10/10 повторов по 19 тестов (190 проверок), в том числе
параллельно с полным локальным прогоном. Временное удаление async `act` вокруг
завершения token request дало ожидаемый failure на «Ждём фильм». Мутация
не сохранялась. Полный `pnpm check` и итоговые PR/main CI фиксируются в PR.
Installer и физическая матрица — N/A для изменения только теста.
