# SPS-740 — обновить уязвимые зависимости без регресса сборки

## Источник

Полный [Security Scan main](https://github.com/Delakroa/spectemus-simul/actions/runs/47549525382)
на `4580cb740851350836a395512e44662184b9e49b` сообщил 26 advisories в четырёх
npm-пакетах: 1 Critical, 22 High и 3 Medium. Проверка PR сравнивает только
новые находки, поэтому зелёный PR scan не означал чистый полный scan.

Это сведения об установленных версиях, а не доказательство достижимости
каждой атаки в продукте. Вместо исключений обновляем пакеты и проверяем
затронутые пути сборки. Намеренная уязвимая fixture для fail-closed smoke
остаётся без изменений.

## Обновления

| Пакет          | Было   | Стало   | Потребитель и способ обновления                          |
| -------------- | ------ | ------- | -------------------------------------------------------- |
| cross-spawn    | 7.0.6  | 7.1.1   | Electron tooling, ESLint; override только диапазона `^7` |
| minimatch      | 11.0.4 | 11.0.10 | Overrides потребителей `^9`, `^10` и `^11`               |
| tar            | 7.5.22 | 8.0.2   | app-builder-lib и node-gyp; override диапазона `^7`      |
| ws             | 8.21.0 | 8.23.1  | Прямая dev-зависимость корня                             |
| @electron/asar | 3.4.1  | 4.3.4   | Родитель устаревшего glob; override диапазона `^3`       |
| glob           | 7.2.3  | 14.0.6  | Через ASAR 4; безопасный pin диапазона `^14`             |
| undici 6       | 6.29.1 | 6.29.2  | node-gyp; security patch в той же линии                  |
| undici 7       | 7.30.2 | 7.30.5  | Electron download и jsdom; security patch                |

Проверены первичные advisories для
[cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
[minimatch](https://github.com/advisories/GHSA-c859-jr93-m5j4),
[tar](https://github.com/advisories/GHSA-7c32-79xj-j3jp) и
[ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
Lockfile обновлён штатным `pnpm install`.

Дополнительный npm audit обнаружил более свежие advisories для
[cross-spawn 7.1.0](https://github.com/advisories/GHSA-w3gc-668g-rf8f),
[minimatch 11.0.6–11.0.9](https://github.com/advisories/GHSA-3924-r96c-gp9w) и
[glob до 14.0.5](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g).
Итоговые версии выше учитывают и эти находки, а не только исходный отчёт OSV.

## Устранение старого glob

ASAR обновлён через поддерживаемую версию родителя, без подмены callback API
старого glob современным Promise API. Проверены реальные вызовы
`AsarPackager.executeElectronAsar` и публичные create/read/extract API ASAR.

Вторая ветвь glob 7 приходила через `electron-winstaller → temp → rimraf 2`.
В `temp` очистка получает конкретные временные пути, а не шаблоны. Узкий
`patches/temp@0.9.4.patch` использует `fs.rm`/`fs.rmSync` с прежним callback
контрактом и ограниченными повторами; зависимость от rimraf удалена через
адресный override. Тесты проверяют sync/async cleanup каталога с буквальными
скобками в имени и сохранение соседнего файла. Старые glob, rimraf и inflight
больше не нужны дереву зависимостей.

## Совместимость tar 8

В [tar 8 изменён API](https://github.com/isaacs/node-tar/releases/tag/v8.0.0):
потоковая распаковка получает `input` и возвращает Promise, а не Node.js
Writable. Вызовы app-builder-lib с `file` остаются совместимыми; потоковый
вызов node-gyp 12.4.0 без адаптации падает с `extract needs input or file`.
Это воспроизведено до правки на локальном HTTP-сервере с тестовым архивом.

`patches/node-gyp@12.4.0.patch` меняет только этот вызов. Передача данных
остаётся в `pipeline`; tar получает async iterable. Завершение чтения tar
не закрывает поток подсчёта SHA-256, а остаток загрузки дочитывается перед
проверкой контрольной суммы. Ошибка распаковки или checksum по-прежнему
откатывает установку заголовков. Фильтр `.h`/`.gypi` не меняется.

Patch закреплён через `patchedDependencies` с hash в lockfile. При обновлении
родителя нужно проверить его tar API и удалить patch, когда адаптация станет
ненужной. Слепой перенос patch на другую версию node-gyp не допускается.
Для tar 8 нужен Node.js 22+; CI и installer используют Node.js 24.

## Завершение HTTP-соединения под backpressure

Граничный тест загрузки архива с `Connection: close` воспроизвёл аварийный
выход node-gyp: undici 6.29.1 бросал `AssertionError` из socket listener,
пока распаковщик применял backpressure. Это
[исправлено в undici 6.29.2](https://github.com/nodejs/undici/releases/tag/v6.29.2).
Соответствующая линия 7.x также обновлена до
[7.30.5](https://github.com/nodejs/undici/releases/tag/v7.30.5), включающей
[security fixes 7.30.4](https://github.com/nodejs/undici/releases/tag/v7.30.4).

Регрессионный тест запускает настоящий CLI в дочернем процессе и проверяет
успешную установку после закрытия соединения сервером. Отдельно проверены
HTTP-клиенты из зависимостей node-gyp и Electron download. Возврат к
keep-alive-only тесту не считается исправлением падения.

## Проверки

```bash
pnpm install --frozen-lockfile
pnpm test:dependency-security
pnpm check
```

Целевые тесты используют библиотеки, разрешённые из реальных Electron
tooling-пакетов, и запускают настоящий CLI node-gyp. Покрыты локальный архив,
загрузка gzip-архива, дочитывание данных после tar EOF, неверный checksum с
откатом, фильтрация файлов, внутренний symlink, буквальное экранирование
имён и изоляция cache minimatch, правила ignore glob, упаковка ASAR,
literal cleanup temp и аргументы cross-spawn. HTTP-фикстура слушает только loopback;
реальные заголовки Node.js и внешние серверы тесту не нужны.

Тест `.cmd` выполняется на Windows, symlink — на Unix. Команда включена в
корневые `test`/`test:ci` и в оба installer jobs. На Mac целевой прогон:
16 passed, 1 Windows-only skipped. `pnpm audit --json`: exit 0,
0 info/low/moderate/high/critical. `pnpm check` и frozen install — exit 0.
Полный OSV scan и трёхплатформенная сборка
фиксируются по фактическому результату CI, не подменяются локальными тестами.

Первый installer-прогон выявил неверное ожидание разделителя в тесте
`asar.listPackage` на Windows; сравнение теперь нормализует разделители,
проверки содержимого архива сохранены. Mac ARM job был отменён до запуска:
GitHub больше не поддерживает `macos-14`. По
[объявлению GitHub](https://blog.github.com/changelog/2026-10-01-github-actions-macos-14-runner-image-retirement/)
он заменён на стандартный ARM runner `macos-15`; Intel остаётся на
`macos-15-intel`. Для macOS build явно задан
`MACOSX_DEPLOYMENT_TARGET=14.0`, чтобы перенос runner не повышал цель сборки
media sidecar по умолчанию. Это не заменяет проверку на физическом Mac с
более старой системой.

## Границы и откат

LAN, Internet-контракты, media pipeline, роутер и настройки сети не меняются.
Migration и новые product API — N/A. Security workflow, fail-closed smoke и
правила подавления находок не ослабляются.

Откат — вернуть версии, overrides и patchedDependencies вместе с lockfile.
Он снова откроет исходные findings; это не допустимый способ сделать scan
зелёным. SPS-738 остаётся отдельной веткой до восстановления общего gate.
