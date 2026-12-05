import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(process.cwd(), "scripts", "build-media-sidecar.sh");
const signingKey = join(
  process.cwd(),
  "scripts",
  "ffmpeg-release-signing-key.asc",
);
const archiveSignature = join(
  process.cwd(),
  "scripts",
  "ffmpeg-8.1.2.tar.xz.asc",
);
const PINNED_FINGERPRINT = "FCF986EA15E6E293A5644F10B4322F04D67658D8";

function openPgpCrc24(bytes) {
  let checksum = 0xb704ce;

  for (const byte of bytes) {
    checksum ^= byte << 16;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum <<= 1;
      if (checksum & 0x1000000) {
        checksum ^= 0x1864cfb;
      }
    }
  }

  return checksum & 0xffffff;
}

test("закреплённый ключ FFmpeg имеет корректный OpenPGP ASCII-armour checksum", async () => {
  const armor = await readFile(signingKey, "utf8");
  const lines = armor.trim().split(/\r?\n/);
  const checksumLine = lines.find((line) => line.startsWith("="));
  const payload = lines
    .filter((line) => /^[A-Za-z0-9+/]+={0,2}$/.test(line))
    .join("");

  assert.ok(checksumLine, "ASCII-armour должен содержать checksum");
  assert.ok(payload, "ASCII-armour должен содержать payload");

  const checksum = openPgpCrc24(Buffer.from(payload, "base64"));
  const actualChecksum = Buffer.from([
    (checksum >>> 16) & 0xff,
    (checksum >>> 8) & 0xff,
    checksum & 0xff,
  ]).toString("base64");

  assert.equal(actualChecksum, checksumLine.slice(1));
});

test("закреплённая подпись архива FFmpeg имеет корректный OpenPGP ASCII-armour checksum", async () => {
  const armor = await readFile(archiveSignature, "utf8");
  const lines = armor.trim().split(/\r?\n/);
  const checksumLine = lines.find((line) => line.startsWith("="));
  const payload = lines
    .filter((line) => /^[A-Za-z0-9+/]+={0,2}$/.test(line))
    .join("");

  assert.ok(checksumLine, "ASCII-armour должен содержать checksum");
  assert.ok(payload, "ASCII-armour должен содержать payload");

  const checksum = openPgpCrc24(Buffer.from(payload, "base64"));
  const actualChecksum = Buffer.from([
    (checksum >>> 16) & 0xff,
    (checksum >>> 8) & 0xff,
    checksum & 0xff,
  ]).toString("base64");

  assert.equal(actualChecksum, checksumLine.slice(1));
});

/**
 * Готовит каталог с подставными curl и gpg и запускает скрипт с ним в начале PATH.
 * Проверка подписи выполняется до распаковки и сборки, поэтому при несовпадении ключа
 * скрипт обязан завершиться раньше, чем дойдёт до tar и configure.
 */
async function runWithStubs({ reportedFingerprint }) {
  const root = await mkdtemp(join(tmpdir(), "spectemus-media-sidecar-"));
  const binDirectory = join(root, "bin");
  await mkdir(binDirectory, { recursive: true });

  // curl создаёт пустой файл там, куда его просят записать (--output <path>), но
  // намеренно отказывает, если скрипт попробует снова скачать открытый ключ.
  await writeFile(
    join(binDirectory, "curl"),
    `#!/bin/sh
destination=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output) destination="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  *ffmpeg-devel.asc|*.tar.xz.asc) echo "Ключ или подпись не должны скачиваться" >&2; exit 91 ;;
esac
[ -n "$destination" ] && : > "$destination"
exit 0
`,
  );

  // gpg отвечает заданным отпечатком на --fingerprint и проверяет, что импортируется
  // закреплённый file из репозитория, а не скачанный runtime key.
  await writeFile(
    join(binDirectory, "gpg"),
    `#!/bin/sh
last=""
for argument in "$@"; do
  last="$argument"
  if [ "$argument" = "--fingerprint" ]; then
    echo "fpr:::::::::${reportedFingerprint}:"
    exit 0
  fi
done
case "$*" in
  *--import*) test "$last" = "$FFMPEG_SIGNING_KEY_PATH" || exit 92 ;;
esac
exit 0
`,
  );

  await chmod(join(binDirectory, "curl"), 0o755);
  await chmod(join(binDirectory, "gpg"), 0o755);

  const result = spawnSync(
    "bash",
    [
      script,
      "--output",
      join(root, "out"),
      "--source-output",
      join(root, "source"),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDirectory}:${process.env.PATH}`,
        FFMPEG_SIGNING_KEY_PATH: join(
          process.cwd(),
          "scripts",
          "ffmpeg-release-signing-key.asc",
        ),
      },
    },
  );

  await rm(root, { recursive: true, force: true });
  return result;
}

test("сборка media sidecar останавливается, если ключ подписи не совпал с закреплённым", async () => {
  const result = await runWithStubs({
    reportedFingerprint: "0000000000000000000000000000000000000000",
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /не совпал с закреплённым отпечатком/);
  assert.match(result.stderr, new RegExp(PINNED_FINGERPRINT));
  assert.doesNotMatch(result.stderr, /unbound variable/);
});

test("сборка media sidecar проходит проверку ключа при совпадении отпечатка", async () => {
  const result = await runWithStubs({
    reportedFingerprint: PINNED_FINGERPRINT,
  });

  // Дальше скрипт распаковывает пустой архив и падает уже на tar/configure — важно лишь,
  // что причина не в проверке ключа.
  assert.doesNotMatch(result.stderr, /не совпал с закреплённым отпечатком/);
  assert.doesNotMatch(result.stderr, /Ключ или подпись не должны скачиваться/);
});

test("загрузка FFmpeg повторяется после curl (35) и не публикует partial-файл", async () => {
  const root = await mkdtemp(join(tmpdir(), "spectemus-media-download-"));
  const binDirectory = join(root, "bin");
  const destination = join(root, "ffmpeg.tar.xz");
  const attemptsFile = join(root, "attempts");
  const urlsFile = join(root, "urls");

  try {
    await mkdir(binDirectory, { recursive: true });
    await writeFile(attemptsFile, "0");
    await writeFile(
      join(binDirectory, "curl"),
      `#!/usr/bin/env bash
set -euo pipefail
attempts="$(cat \"$CURL_FAKE_ATTEMPTS\")"
attempts=$((attempts + 1))
printf "%s" "$attempts" > "$CURL_FAKE_ATTEMPTS"
output=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--output" ]]; then output="$2"; shift 2; continue; fi
  url="$1"
  shift
done
printf "%s\\n" "$url" >> "$CURL_FAKE_URLS"
if [[ "$attempts" == "1" ]]; then
  printf "partial" > "$output"
  exit 35
fi
printf "complete" > "$output"
`,
    );
    await chmod(join(binDirectory, "curl"), 0o755);

    const result = spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; download_with_retry "$2" "$3" "$4"',
        "bash",
        script,
        destination,
        "https://official.example.test/ffmpeg.tar.xz",
        "https://mirror.example.test/ffmpeg.tar.xz",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDirectory}:${process.env.PATH}`,
          CURL_FAKE_ATTEMPTS: attemptsFile,
          CURL_FAKE_URLS: urlsFile,
          DOWNLOAD_RETRY_ATTEMPTS: "2",
          DOWNLOAD_RETRY_DELAY_SECONDS: "0",
        },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(destination, "utf8"), "complete");
    assert.equal(await readFile(attemptsFile, "utf8"), "2");
    assert.equal(
      await readFile(urlsFile, "utf8"),
      "https://official.example.test/ffmpeg.tar.xz\nhttps://mirror.example.test/ffmpeg.tar.xz\n",
    );
    await assert.rejects(readFile(`${destination}.partial`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("загрузка FFmpeg требует хотя бы один URL", () => {
  const result = spawnSync(
    "bash",
    [
      "-c",
      'source "$1"; download_with_retry "$2"',
      "bash",
      script,
      "/tmp/ffmpeg.tar.xz",
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Не указан URL для загрузки/);
});

async function windowsRuntimeFixture(t, layout = "legacy") {
  const root = await mkdtemp(join(tmpdir(), "spectemus-mingw-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = join(root, "mingw64");
  const output = join(root, "media");
  const licenseDirectories =
    layout === "legacy" ? ["gcc-libs"] : ["libgcc", "libstdc++"];

  await mkdir(join(prefix, "bin"), { recursive: true });
  await mkdir(join(prefix, "share/licenses/libwinpthread"), {
    recursive: true,
  });
  await mkdir(join(output, "bin"), { recursive: true });
  await Promise.all([
    writeFile(join(prefix, "bin/libgcc_s_seh-1.dll"), "gcc-runtime"),
    writeFile(join(prefix, "bin/libstdc++-6.dll"), "cpp-runtime"),
    writeFile(join(prefix, "bin/libwinpthread-1.dll"), "winpthread"),
    writeFile(
      join(prefix, "share/licenses/libwinpthread/COPYING"),
      "winpthread-license",
    ),
  ]);
  for (const directory of licenseDirectories) {
    const path = join(prefix, "share/licenses", directory);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "COPYING3"), "gpl");
    await writeFile(join(path, "COPYING.RUNTIME"), "runtime-exception");
  }
  return { root, prefix, output };
}

function stageWindowsRuntime({ output, prefix }) {
  return spawnSync(
    "bash",
    [
      "-c",
      'source "$1"; stage_windows_runtime_dependencies "$2" "$3"',
      "bash",
      script,
      output,
      prefix,
    ],
    {
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, MINGW_PREFIX: "" },
    },
  );
}

for (const layout of ["legacy", "split"]) {
  test(`Windows media sidecar содержит runtime и лицензии (${layout})`, async (t) => {
    const fixture = await windowsRuntimeFixture(t, layout);
    const { output } = fixture;
    const result = stageWindowsRuntime(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      await readFile(join(output, "bin/libgcc_s_seh-1.dll"), "utf8"),
      "gcc-runtime",
    );
    assert.equal(
      await readFile(join(output, "bin/libstdc++-6.dll"), "utf8"),
      "cpp-runtime",
    );
    assert.equal(
      await readFile(join(output, "bin/libwinpthread-1.dll"), "utf8"),
      "winpthread",
    );
    assert.equal(
      await readFile(join(output, "MINGW-GCC-COPYING3.txt"), "utf8"),
      "gpl",
    );
    assert.equal(
      await readFile(join(output, "MINGW-GCC-RUNTIME-EXCEPTION.txt"), "utf8"),
      "runtime-exception",
    );
    assert.equal(
      await readFile(join(output, "MINGW-WINPTHREAD-LICENSE.txt"), "utf8"),
      "winpthread-license",
    );
  });
}

for (const [label, mutate] of [
  [
    "missing license",
    (prefix) => rm(join(prefix, "share/licenses/libgcc/COPYING3")),
  ],
  [
    "empty license",
    (prefix) =>
      writeFile(join(prefix, "share/licenses/libstdc++/COPYING.RUNTIME"), ""),
  ],
  [
    "different license",
    (prefix) =>
      writeFile(
        join(prefix, "share/licenses/libstdc++/COPYING3"),
        "different-gpl",
      ),
  ],
  ["missing DLL", (prefix) => rm(join(prefix, "bin/libstdc++-6.dll"))],
  [
    "different runtime exception",
    (prefix) =>
      writeFile(
        join(prefix, "share/licenses/libstdc++/COPYING.RUNTIME"),
        "different-exception",
      ),
  ],
  [
    "empty winpthreads license",
    (prefix) =>
      writeFile(join(prefix, "share/licenses/libwinpthread/COPYING"), ""),
  ],
  [
    "incomplete split with legacy fallback",
    async (prefix) => {
      await rm(join(prefix, "share/licenses/libstdc++"), { recursive: true });
      const old = join(prefix, "share/licenses/gcc-libs");
      await mkdir(old);
      await writeFile(join(old, "COPYING3"), "gpl");
      await writeFile(join(old, "COPYING.RUNTIME"), "runtime-exception");
    },
  ],
]) {
  test(`Windows runtime отклоняет ${label} до копирования`, async (t) => {
    const fixture = await windowsRuntimeFixture(t, "split");
    await mutate(fixture.prefix);
    const result = stageWindowsRuntime(fixture);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Не найден|различаются/);
    await assert.rejects(
      readFile(join(fixture.output, "bin/libgcc_s_seh-1.dll")),
      { code: "ENOENT" },
    );
  });
}

test("Windows runtime требует MINGW_PREFIX", () => {
  const result = stageWindowsRuntime({
    output: "/tmp/unused-runtime",
    prefix: "",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MINGW_PREFIX не задан/);
});

test("Windows license comparison fails early when cmp is unavailable", () => {
  const result = spawnSync(
    "bash",
    [
      "-c",
      'source "$1"; PATH=""; require_windows_runtime_tools',
      "bash",
      script,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /нужен cmp.*diffutils/);
  assert.doesNotMatch(result.stderr, /различаются/);
});

test("Windows installer installs the license comparison tool explicitly", async () => {
  const workflow = await readFile(
    join(process.cwd(), ".github/workflows/desktop-installer.yml"),
    "utf8",
  );
  const msysInstall =
    /uses: msys2\/setup-msys2@[\s\S]*?install: >-([\s\S]*?)msystem:/.exec(
      workflow,
    )?.[1];
  assert.ok(msysInstall, "MSYS2 install block must exist");
  assert.match(msysInstall, /^\s+diffutils\s*$/m);
});

test("FFmpeg sidecar не зависит от случайных библиотек build runner", async () => {
  const source = await readFile(script, "utf8");

  assert.match(source, /"--disable-autodetect"/);
  assert.match(source, /"--enable-d3d11va"/);
  assert.match(source, /"--enable-mediafoundation"/);
  assert.ok(
    source.indexOf('"--disable-autodetect"') <
      source.indexOf('"--enable-shared"'),
    "автоопределение внешних библиотек отключается до настройки shared build",
  );
});

test("загрузка FFmpeg увеличивает паузу между временными сетевыми ошибками", async () => {
  const root = await mkdtemp(join(tmpdir(), "spectemus-media-backoff-"));
  const binDirectory = join(root, "bin");
  const destination = join(root, "ffmpeg.tar.xz");
  const attemptsFile = join(root, "attempts");
  const sleepFile = join(root, "sleep-delays");

  try {
    await mkdir(binDirectory, { recursive: true });
    await writeFile(attemptsFile, "0");
    await writeFile(
      join(binDirectory, "curl"),
      `#!/usr/bin/env bash
set -euo pipefail
attempts="$(cat \"$CURL_FAKE_ATTEMPTS\")"
attempts=$((attempts + 1))
printf "%s" "$attempts" > "$CURL_FAKE_ATTEMPTS"
output=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--output" ]]; then output="$2"; shift 2; continue; fi
  shift
done
if [[ "$attempts" -lt 3 ]]; then exit 35; fi
printf "complete" > "$output"
`,
    );
    await writeFile(
      join(binDirectory, "sleep"),
      `#!/usr/bin/env bash
printf "%s\\n" "$1" >> "$SLEEP_FAKE_DELAYS"
`,
    );
    await chmod(join(binDirectory, "curl"), 0o755);
    await chmod(join(binDirectory, "sleep"), 0o755);

    const result = spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; download_with_retry "$2" "$3"',
        "bash",
        script,
        destination,
        "https://example.test/ffmpeg.tar.xz.asc",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDirectory}:${process.env.PATH}`,
          CURL_FAKE_ATTEMPTS: attemptsFile,
          SLEEP_FAKE_DELAYS: sleepFile,
          DOWNLOAD_RETRY_ATTEMPTS: "3",
          DOWNLOAD_RETRY_DELAY_SECONDS: "2",
          DOWNLOAD_RETRY_MAX_DELAY_SECONDS: "60",
        },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(destination, "utf8"), "complete");
    assert.equal(await readFile(attemptsFile, "utf8"), "3");
    assert.equal(await readFile(sleepFile, "utf8"), "2\n4\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
