# SPS-758. Обновление зависимостей перед работой с локальным видео

[Полный Security Scan на a86c5a4](https://github.com/Delakroa/spectemus-simul/actions/runs/51948129330)
показал 11 строк по семи уведомлениям. Одна строка соответствует конкретной
версии зависимости, а не отдельному способу атаки на приложение.

## Что обновлено

| Зависимость                                                               | Было                          | Стало                 |
| ------------------------------------------------------------------------- | ----------------------------- | --------------------- |
| [Spring Boot](https://github.com/advisories/GHSA-qrf8-rpgm-gx6r)          | 4.1.2                         | 4.1.4                 |
| [Spring Security Web](https://github.com/advisories/GHSA-jvvm-h938-83p5)  | 7.1.2                         | 7.1.4                 |
| [Tomcat Embedded](https://github.com/advisories/GHSA-hjgg-fgrg-v37h)      | 11.0.27                       | 11.0.30               |
| [Vite](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)                 | 6.4.5 / 8.1.6                 | 6.4.6 / 8.1.7         |
| [semver](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)               | 5.7.2 / 6.3.1 / 7.7.4 / 7.8.5 | 5.7.3 / 6.3.2 / 7.8.6 |
| [http-cache-semantics](https://github.com/advisories/GHSA-f27v-pv5m-c5g6) | 4.2.0                         | 4.3.0                 |
| [parse5](https://github.com/advisories/GHSA-wp8c-jm64-5g84)               | 8.0.1                         | 8.1.1                 |

Spring Boot 4.1.3 оставлял Tomcat 11.0.27. Взяли согласованный набор
[BOM 4.1.4](https://repo.maven.apache.org/maven2/org/springframework/boot/spring-boot-dependencies/4.1.4/spring-boot-dependencies-4.1.4.pom).
В собранном JAR проверены все три модуля Tomcat (core, el, websocket).
Logback и PostgreSQL больше не запрашивают устаревшие версии вручную:
BOM выбирает 1.5.38 и 42.7.15. Java 25 сохранена.

Vite обновлён отдельно в интерфейсе и прототипе. В pnpm ограничены только
затронутые диапазоны внутри каждой основной версии. При обновлении родителей
убрать переопределения, когда дерево разрешается без уязвимых версий.
Тесты проверяют semver в реальных цепочках сборщика, повторное использование
HTTP-ответа, обе ветки Vite и разбор Unicode и HTML-сущностей через jsdom.

## Проверки

```sh
pnpm install --frozen-lockfile
pnpm audit
osv-scanner scan source -L pnpm-lock.yaml -L backend/gradle.lockfile
pnpm test:dependency-security
pnpm check
pnpm --dir desktop test:p2p
pnpm --dir desktop test:p2p-invite
pnpm --dir desktop test:p2p-admission
pnpm --dir desktop test:p2p-video
```

Локально на одном Mac: OSV-Scanner 2.3.8 проверил 662 npm-пакета и
152 Java-пакета без находок. Прошли 196 серверных тестов и четыре проверки
Electron с локальными узлами: прямой путь, приглашение, допуск и видео.
Гость декодировал 176 кадров и звук, подтвердил 26 из 26 частей.
Проверены остановка, истечение допуска и имитация смены маршрута.
Физическая Windows, две внешние сети и установщики здесь не проверялись.

Перед слиянием обязательны зелёные проверки PR и отдельный запуск
`security-scan.yml` через `workflow_dispatch` на том же SHA ветки.
В PR сравниваются только новые находки. Правила сканера, исключения и
контрольный тест с уязвимой зависимостью не менялись.

## Границы и откат

Изменений API, протокола P2P, сети или схемы БД нет. Откат — вернуть коммит
целиком с обоими файлами фиксации версий. Это вернёт исходные находки;
до исправления выпускать такую сборку не следует.
