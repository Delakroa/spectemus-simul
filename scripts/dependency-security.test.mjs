import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);
const desktop = createRequire(
  new URL("../desktop/package.json", import.meta.url),
);
const builder = createRequire(desktop.resolve("electron-builder"));
const app = createRequire(builder.resolve("app-builder-lib"));
const builderGet = createRequire(app.resolve("@electron/get"));
const frontend = createRequire(
  new URL("../frontend/package.json", import.meta.url),
);
const rebuild = createRequire(app.resolve("@electron/rebuild"));
const gyp = createRequire(rebuild.resolve("node-gyp"));
const builderUtil = createRequire(builder.resolve("builder-util"));
const spawn = builderUtil("cross-spawn");
const tar = app("tar");
const minimatch = app("minimatch");
const asar = app("@electron/asar");
const asarRequire = createRequire(app.resolve("@electron/asar"));
const electron = createRequire(desktop.resolve("electron"));
const electronGet = createRequire(electron.resolve("@electron/get"));

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "spectemus-dependency-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("actual tooling resolves the reviewed security versions", () => {
  assert.equal(builderUtil("cross-spawn/package.json").version, "7.1.1");
  assert.equal(app("minimatch/package.json").version, "11.0.30");
  assert.equal(app("js-yaml/package.json").version, "4.3.3");
  assert.equal(app("tar/package.json").version, "8.2.3");
  assert.equal(gyp("tar/package.json").version, "8.2.3");
  assert.equal(gyp("undici/package.json").version, "6.29.2");
  assert.equal(electronGet("undici/package.json").version, "7.30.5");
  assert.equal(asarRequire("glob/package.json").version, "15.0.19");
  assert.equal(asarRequire("minimatch/package.json").version, "11.0.30");
  const matcher = createRequire(asarRequire.resolve("minimatch"));
  assert.equal(matcher("brace-expansion/package.json").version, "5.1.6");
  const root = createRequire(new URL("../package.json", import.meta.url));
  assert.equal(root("ws/package.json").version, "8.23.4");
});

test("builder expands bundled assets and excludes tests with its installed YAML and glob", async (t) => {
  const root = await temporary(t);
  const { files, ignore } = app("js-yaml").load(
    'files: ["src/**/*.{js,mjs}"]\nignore: ["**/*.test.mjs"]',
  );
  await mkdir(join(root, "src"));
  for (const name of ["entry.mjs", "entry.test.mjs", "player.js", "notes.txt"])
    await writeFile(join(root, "src", name), "fixture");
  const assets = await asarRequire("glob").glob(files, { cwd: root, ignore });
  assert.deepEqual(assets.map((p) => p.replaceAll("\\", "/")).sort(), [
    "src/entry.mjs",
    "src/player.js",
  ]);
});

test("builder and Electron downloads retain their patched semver major", () => {
  const pool = createRequire(app.resolve("tiny-async-pool"));
  for (const [consumer, minimum] of [
    [pool, "5.7.3"],
    [builderGet, "6.3.2"],
    [app, "7.8.6"],
    [electronGet, "7.8.6"],
  ]) {
    const semver = consumer("semver");
    const { version } = consumer("semver/package.json");
    assert.ok(semver.satisfies(version, "^" + minimum), version);
    assert.ok(semver.satisfies("24.1.0", ">=22 <25"));
    assert.equal(semver.satisfies("25.0.0", ">=22 <25"), false);
  }
});

test("builder download cache respects Vary when reusing a fresh response", () => {
  const got = createRequire(builderGet.resolve("got"));
  const cache = createRequire(got.resolve("cacheable-request"));
  const CachePolicy = cache("http-cache-semantics");
  const req = {
    method: "GET",
    url: "https://example.invalid/build",
    headers: { accept: "application/zip" },
  };
  const policy = (vary) =>
    new CachePolicy(req, {
      status: 200,
      headers: { "cache-control": "max-age=600", vary },
    });
  assert.ok(policy("Accept").satisfiesWithoutRevalidation(req));
  assert.equal(policy("Accept, *").satisfiesWithoutRevalidation(req), false);
});

test("frontend and media POC use their respective patched Vite lines", () => {
  const poc = createRequire(
    new URL("../poc/media-capture-livekit/package.json", import.meta.url),
  );
  const semver = app("semver");
  assert.ok(semver.satisfies(frontend("vite/package.json").version, "^8.1.7"));
  assert.ok(semver.satisfies(poc("vite/package.json").version, "^6.4.6"));
});

test("frontend jsdom parses Unicode and entities with the updated HTML parser", () => {
  const { JSDOM } = frontend("jsdom");
  const label = JSDOM.fragment("<p>Mac &amp; Windows 🎬</p>");
  assert.equal(label.textContent, "Mac & Windows 🎬");
});

test("minimatch literal escaping cannot negate or discard a file name", () => {
  for (const name of ["!secret.txt", "#notes.md", "movie[1].mp4"]) {
    const pattern = minimatch.escape(name);
    assert.equal(minimatch.minimatch(name, pattern), true, name);
    assert.equal(minimatch.minimatch("unrelated.txt", pattern), false, name);
  }
});

test("minimatch options cannot poison a later caller's default matcher", () => {
  const options = JSON.parse('{"__proto__":{"nocase":true}}');
  minimatch.minimatch("UPPER-SPS740.TXT", "upper-sps740.txt", options);
  assert.equal(
    minimatch.minimatch("UPPER-SPS740.TXT", "upper-sps740.txt"),
    false,
  );
});

test("glob honors absolute ignore rules when the root contains literal braces", async (t) => {
  const root = await temporary(t);
  const source = join(root, "project{a,b}");
  await mkdir(source);
  await writeFile(join(source, "keep.txt"), "keep");
  await writeFile(join(source, "secret.txt"), "exclude");
  const files = await asarRequire("glob").glob("*", {
    cwd: source,
    root: source,
    ignore: ["/secret.txt"],
  });
  assert.deepEqual(files, ["keep.txt"]);
});

test("actual builder stream packaging and public ASAR APIs remain compatible", async (t) => {
  const root = await temporary(t);
  const file = join(root, "main.js");
  const contents = "module.exports = 'fixture';\n";
  await writeFile(file, contents);
  const { AsarPackager } = app("app-builder-lib/out/asar/asarUtil.js");
  const packager = new AsarPackager({}, { resourcePath: root });
  await packager.executeElectronAsar([
    {
      path: "main.js",
      type: "file",
      unpacked: false,
      stat: await stat(file),
      streamGenerator: () => createReadStream(file),
    },
  ]);
  assert.equal(
    asar.extractFile(packager.outFile, "main.js").toString(),
    contents,
  );
  assert.ok(
    asar
      .listPackage(packager.outFile)
      .map((file) => file.replaceAll("\\", "/"))
      .includes("/main.js"),
  );
  assert.equal(
    asar.statFile(packager.outFile, "main.js").size,
    Buffer.byteLength(contents),
  );
  const source = join(root, "source"),
    output = join(root, "output");
  await mkdir(source);
  await writeFile(join(source, "package.json"), '{"name":"fixture"}');
  const archive = join(root, "public.asar");
  await asar.createPackage(source, archive);
  asar.extractAll(archive, output);
  assert.equal(
    await readFile(join(output, "package.json"), "utf8"),
    '{"name":"fixture"}',
  );
});

for (const mode of ["sync", "async"]) {
  test(`legacy temp ${mode} cleanup deletes only its literal temporary path`, async (t) => {
    const root = await temporary(t);
    const squirrel = createRequire(
      app.resolve("electron-builder-squirrel-windows"),
    );
    const installer = createRequire(squirrel.resolve("electron-winstaller"));
    const temp = installer("temp").track();
    t.after(() => temp.cleanupSync());
    const directory = temp.mkdirSync({ dir: root, prefix: "[x]{a,b}-" });
    await writeFile(join(directory, "nested.txt"), "remove");
    const survivor = join(root, "survivor.txt");
    await writeFile(survivor, "keep");
    if (mode === "sync") temp.cleanupSync();
    else
      await new Promise((done, reject) =>
        temp.cleanup((error) => (error ? reject(error) : done())),
      );
    await assert.rejects(access(directory), { code: "ENOENT" });
    assert.equal(await readFile(survivor, "utf8"), "keep");
  });
}

test("cross-spawn preserves metacharacters as native executable arguments", () => {
  const inputs = [
    '" & echo INJECTION_SENTINEL & "',
    "%SPECTEMUS_TEST%",
    "a|b^c",
  ];
  const result = spawn.sync(
    process.execPath,
    [
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
      ...inputs,
    ],
    {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), inputs);
});

test(
  "Windows batch forwarding cannot turn an argument into another command",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = await temporary(t);
    const shim = join(root, "forward.cmd");
    await writeFile(
      shim,
      `@echo off\r\n"${process.execPath}" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
    );
    const input = '" & echo INJECTION_SENTINEL & "';
    for (const command of [shim, `"${shim}"`]) {
      const result = spawn.sync(command, [input], {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [input]);
    }
  },
);

test(
  "builder tar file API preserves an internal symlink",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await temporary(t);
    const source = join(root, "source"),
      output = join(root, "output");
    await mkdir(source);
    await mkdir(output);
    await writeFile(join(source, "runtime"), "fixture-runtime");
    await symlink("runtime", join(source, "current"));
    const archive = join(root, "builder.tgz");
    await tar.create(
      {
        file: archive,
        cwd: source,
        portable: true,
        gzip: true,
        prefix: "bundle",
      },
      ["."],
    );
    await tar.extract({ file: archive, cwd: output, strip: 1 });
    assert.equal(
      await readFile(join(output, "current"), "utf8"),
      "fixture-runtime",
    );
    assert.equal(await readlink(join(output, "current")), "runtime");
  },
);

async function headerFixture(
  t,
  {
    gzip = true,
    padding = false,
    badChecksum = false,
    closeConnection = false,
  } = {},
) {
  const root = await temporary(t);
  const source = join(root, "source");
  await mkdir(join(source, "include", "node"), { recursive: true });
  await writeFile(
    join(source, "include", "node", "node.h"),
    "fixture-header\n",
  );
  await writeFile(join(source, "include", "node", "config.gypi"), "{}\n");
  await writeFile(
    join(source, "include", "node", "ignored.txt"),
    "must-not-extract\n",
  );
  const archive = join(root, "headers.tgz");
  await tar.create(
    {
      file: archive,
      cwd: source,
      portable: true,
      gzip,
      prefix: "node-v24.0.0",
    },
    ["include"],
  );
  if (padding) await appendFile(archive, Buffer.alloc(256 * 1024, 65));
  const bytes = await readFile(archive);
  const library = Buffer.from("fixture-node-library");
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  const archiveName = "node-v24.0.0-headers.tar.gz";
  const sum = badChecksum ? "0".repeat(64) : digest(bytes);
  const checksums =
    [
      `${sum}  ${archiveName}`,
      ...["x86", "x64", "arm64"].map(
        (arch) => `${digest(library)}  win-${arch}/node.lib`,
      ),
    ].join("\n") + "\n";
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (closeConnection) response.setHeader("Connection", "close");
    if (request.url === `/v24.0.0/${archiveName}`) response.end(bytes);
    else if (request.url === "/v24.0.0/SHASUMS256.txt") response.end(checksums);
    else if (/^\/v24\.0\.0\/win-(x86|x64|arm64)\/node\.lib$/.test(request.url))
      response.end(library);
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  );
  const devDir = join(root, "headers");
  const args = [
    rebuild.resolve("node-gyp/bin/node-gyp.js"),
    "install",
    "--target=24.0.0",
    `--devdir=${devDir}`,
    `--dist-url=http://127.0.0.1:${server.address().port}`,
    "--noproxy=127.0.0.1",
  ];
  return { root, archive, devDir, args, requests };
}

async function installHeaders(fixture, extra = []) {
  return execute(process.execPath, [...fixture.args, ...extra], {
    timeout: 15_000,
    maxBuffer: 256 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    },
  });
}

async function assertHeaders(fixture) {
  const include = join(fixture.devDir, "24.0.0", "include", "node");
  assert.equal(
    await readFile(join(include, "node.h"), "utf8"),
    "fixture-header\n",
  );
  await assert.rejects(access(join(include, "ignored.txt")), {
    code: "ENOENT",
  });
}

test(
  "real node-gyp installs a local tarball with tar 8",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await headerFixture(t);
    await installHeaders(fixture, [`--tarball=${fixture.archive}`]);
    await assertHeaders(fixture);
  },
);

test(
  "real node-gyp installs downloaded gzip headers and verifies their checksum",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await headerFixture(t);
    await installHeaders(fixture);
    await assertHeaders(fixture);
    assert.ok(fixture.requests.includes("/v24.0.0/SHASUMS256.txt"));
  },
);

test(
  "streamed extraction drains data after archive EOF before finishing the checksum",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await headerFixture(t, { gzip: false, padding: true });
    await installHeaders(fixture);
    await assertHeaders(fixture);
  },
);

test(
  "a mismatched checksum still fails closed and rolls back installed headers",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await headerFixture(t, {
      gzip: false,
      padding: true,
      badChecksum: true,
    });
    await assert.rejects(installHeaders(fixture), (error) => {
      assert.match(error.stderr, /not match remote/);
      return true;
    });
    await assert.rejects(
      access(join(fixture.devDir, "24.0.0", "include", "node", "node.h")),
      { code: "ENOENT" },
    );
  },
);

test(
  "real node-gyp survives a closed HTTP connection while the body is backpressured",
  { timeout: 20_000 },
  async (t) => {
    const fixture = await headerFixture(t, {
      gzip: false,
      padding: true,
      closeConnection: true,
    });
    await installHeaders(fixture);
    await assertHeaders(fixture);
  },
);

for (const [label, consumer] of [
  ["node-gyp", gyp],
  ["Electron download", electronGet],
]) {
  test(
    `${label} undici does not crash when a peer closes a backpressured response`,
    { timeout: 10_000 },
    async (t) => {
      const bytes = Buffer.alloc(512 * 1024, 65);
      const expected = createHash("sha256").update(bytes).digest("hex");
      const server = createServer((_request, response) => {
        response.setHeader("Content-Length", String(bytes.length));
        response.setHeader("Connection", "close");
        response.end(bytes);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(
        () =>
          new Promise((done) => {
            server.close(done);
            server.closeAllConnections();
          }),
      );
      const source = `const {Agent,fetch}=require(${JSON.stringify(consumer.resolve("undici"))});
      (async()=>{const agent=new Agent();try{const response=await fetch(process.argv[1],{dispatcher:agent});
      await new Promise(done=>setTimeout(done,50));const bytes=await response.arrayBuffer();
      process.stdout.write(require("node:crypto").createHash("sha256").update(Buffer.from(bytes)).digest("hex"));
      }finally{await agent.close()}})().catch(error=>{console.error(error);process.exitCode=1});`;
      const result = await execute(
        process.execPath,
        ["-e", source, `http://127.0.0.1:${server.address().port}/`],
        { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true },
      );
      assert.equal(result.stdout, expected);
    },
  );
}
