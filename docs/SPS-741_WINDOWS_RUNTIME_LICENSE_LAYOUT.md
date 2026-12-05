# SPS-741 — лицензии Windows runtime после разделения пакетов MSYS2

## Цель и границы

Восстановить упаковку Windows media sidecar, сохранив обязательную проверку
лицензий всех поставляемых runtime DLL. Версии FFmpeg, проверка его подписи,
media pipeline и настройки сети не меняются. Тикет построен поверх SPS-740;
итоговый installer-прогон должен проверить оба изменения вместе.

## Причина

[Windows job](https://github.com/Delakroa/spectemus-simul/actions/runs/47553222404)
собрал и установил FFmpeg, но остановился при копировании
`share/licenses/gcc-libs/COPYING3`. Теперь `gcc-libs` — метапакет, а DLL
и лицензии находятся в отдельных пакетах
[libgcc](https://packages.msys2.org/packages/mingw-w64-x86_64-libgcc) и
[libstdc++](https://packages.msys2.org/packages/mingw-w64-x86_64-libstdc%2B%2B).
[Рецепт MSYS2](https://github.com/msys2/MINGW-packages/blob/master/mingw-w64-gcc/PKGBUILD)
устанавливает GPLv3 и GCC Runtime Library Exception для каждого пакета.

## Решение

- Поддержать старое расположение `gcc-libs` и новое `libgcc` / `libstdc++`.
- При наличии нового расположения требовать обе полные пары лицензий;
  не скрывать неполный новый пакет запасным старым каталогом.
- Сохранить прежние имена файлов в installer. Общая пара лицензий допустима
  только после побайтового сравнения текстов обоих новых пакетов. Различие
  требует отдельного решения и останавливает сборку.
- Проверить наличие и непустое содержимое всех DLL и лицензий до копирования.
  Отсутствие runtime или лицензии по-прежнему завершает сборку с ошибкой.

## Проверки и критерий готовности

```bash
bash -n scripts/build-media-sidecar.sh
node --test scripts/build-media-sidecar.test.mjs
pnpm check
```

Регрессия: новый layout проходит; старый остаётся совместимым; отсутствующая,
пустая или отличающаяся лицензия, неполный split layout и отсутствующая DLL
отклоняются до копирования. Отдельно проверяется, что legacy-каталог не
маскирует неполный split layout.

Окончательное evidence — успешный трёхплатформенный `Desktop installer` на
итоговом дереве: Windows NSIS и macOS ARM/Intel. Windows installed-app smoke
по-прежнему запускает FFmpeg/FFprobe без MSYS2 в `PATH` и требует лицензии.
До результата прогона этот gate не считается закрытым.

Локально: целевые тесты 18/18, `bash -n` и `pnpm check` — exit 0.

## Контракты и откат

REST/WebSocket, migration, конфигурация продукта — N/A: меняется только
build-time staging. Откат — вернуть функцию и тесты вместе; на современных
MSYS2 runner это снова вызовет исходную ошибку, а не исправит её.
