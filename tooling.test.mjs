import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

const require = createRequire(import.meta.url);
const cliRequire = createRequire(require.resolve("vercel/package.json"));
const pythonRequire = createRequire(
  cliRequire.resolve("@vercel/python-analysis"),
);
const funRequire = createRequire(cliRequire.resolve("@vercel/fun"));
const python = pythonRequire("@vercel/python-analysis");

async function withFixture(run) {
  const directory = await mkdtemp(join(tmpdir(), "redirect-tooling-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Python discovery preserves workspace members and exclusions", async () => {
  await withFixture(async (rootDir) => {
    await writeFile(
      join(rootDir, "pyproject.toml"),
      '[project]\nname = "workspace"\nversion = "1.0.0"\n[tool.uv.workspace]\nmembers = ["packages/*"]\nexclude = ["packages/excluded"]\n',
    );
    for (const name of ["included", "excluded"]) {
      const entrypointDir = join(rootDir, "packages", name);
      await mkdir(entrypointDir, { recursive: true });
      await writeFile(
        join(entrypointDir, "pyproject.toml"),
        python.stringifyManifest(python.createMinimalManifest({ name })),
      );
      const result = await python.discoverPythonPackage({
        rootDir,
        entrypointDir,
      });
      assert.equal(result.manifest.data.project.name, name);
      assert.equal(
        result.workspaceManifest.data.project.name,
        name === "included" ? "workspace" : "excluded",
      );
    }
    const lock = python.parseUvLock(
      'version = 1\n[[package]]\nname = "flask"\nversion = "3.1.0"\nsource = { registry = "https://pypi.org/simple" }\n',
    );
    assert.deepEqual(
      python.classifyPackages({ lockFile: lock }).publicPackages,
      ["flask"],
    );
    const yaml = pythonRequire("js-yaml");
    assert.equal(
      yaml.load("name: fixture", { filename: "fixture.yaml" }).name,
      "fixture",
    );
    assert.throws(() => yaml.load("a: [", { filename: "fixture.yaml" }));
  });
});

test("malformed TOML terminates with a parser error", () => {
  const parser = pythonRequire.resolve("smol-toml");
  const result = spawnSync(
    process.execPath,
    ["-e", `require(${JSON.stringify(parser)}).parse('a=[1 #')`],
    { timeout: 2000, encoding: "utf8" },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TomlError/);
});

test("fun's event dependency preserves finish events and rejects aborted waits", async () => {
  const once = funRequire("@tootallnate/once").default;
  const emitter = new EventEmitter();
  const finished = once(emitter, "finish");
  emitter.emit("finish", "ok");
  assert.deepEqual(await finished, ["ok"]);
  const controller = new AbortController();
  const aborted = once(emitter, "finish", { signal: controller.signal });
  controller.abort();
  const result = await Promise.race([
    aborted.then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 250)),
  ]);
  assert.equal(result, "rejected");
});

for (const runtime of ["node", "python"]) {
  test(
    "fun extracts a streamed " + runtime + " runtime with strip 1",
    async () => {
      await withFixture(async (directory) => {
        const source = join(directory, "source");
        const destination = join(directory, "destination");
        await mkdir(join(source, "runtime-root", "bin"), { recursive: true });
        await mkdir(destination);
        await writeFile(
          join(source, "runtime-root", "bin", runtime),
          "fixture",
        );
        const archivePath = join(directory, "node.tar.gz");
        const packed = spawnSync("tar", [
          "-czf",
          archivePath,
          "-C",
          source,
          "runtime-root",
        ]);
        assert.equal(packed.status, 0);
        const archive = await readFile(archivePath);
        const fetchPath = funRequire.resolve("node-fetch");
        const previous = require.cache[fetchPath];
        require.cache[fetchPath] = {
          id: fetchPath,
          filename: fetchPath,
          loaded: true,
          exports: async (url) => {
            assert.equal(
              new URL(url).hostname,
              runtime === "node" ? "nodejs.org" : "python-binaries.zeit.sh",
            );
            return { ok: true, body: Readable.from(archive) };
          },
        };
        try {
          const installer = funRequire(
            join(
              dirname(cliRequire.resolve("@vercel/fun")),
              `install-${runtime}.js`,
            ),
          );
          const install =
            runtime === "node"
              ? installer.installNode
              : installer.installPython;
          await install(
            destination,
            runtime === "node" ? "24.19.0" : "3.12",
            "linux",
            "x64",
          );
          assert.equal(
            await readFile(join(destination, "bin", runtime), "utf8"),
            "fixture",
          );
        } finally {
          if (previous) require.cache[fetchPath] = previous;
          else delete require.cache[fetchPath];
        }
      });
    },
  );
}

test("node-pre-gyp packages and reinstalls a binary from disk and HTTP", async () => {
  const nftRequire = createRequire(cliRequire.resolve("@vercel/nft"));
  const binary = nftRequire.resolve("@mapbox/node-pre-gyp/bin/node-pre-gyp");
  await withFixture(async (directory) => {
    const run = (command, mirror) =>
      promisify(execFile)(process.execPath, [binary, command], {
        cwd: directory,
        timeout: 5000,
        env: { ...process.env, npm_config_fixture_binary_host_mirror: mirror },
      });
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        main: "index.js",
        binary: {
          module_name: "fixture",
          module_path: "binding",
          package_name: "fixture.tar.gz",
          host: "https://example.invalid/",
        },
      }),
    );
    const binding = join(directory, "binding");
    const addon = join(binding, "fixture.node");
    await mkdir(binding);
    await writeFile(addon, "fixture binary");
    const stage = join(directory, "build", "stage");
    const disk = pathToFileURL(stage + "/").href;
    await run("package", disk);
    await rm(addon);
    await run("install", disk);
    assert.equal(await readFile(addon, "utf8"), "fixture binary");
    const archive = await readFile(join(stage, "fixture.tar.gz"));
    const server = createServer((request, response) => response.end(archive));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await rm(addon);
      await run("install", `http://127.0.0.1:${server.address().port}/`);
      assert.equal(await readFile(addon, "utf8"), "fixture binary");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(addon);
    await assert.rejects(
      run("install", pathToFileURL(directory + "/").href),
      /Cannot find file/,
    );
  });
});

test("NFT tracing preserves local dependencies without an optional Rollup peer", async () => {
  await withFixture(async (directory) => {
    await writeFile(
      join(directory, "entry.cjs"),
      'module.exports = require("./dependency.cjs");',
    );
    await writeFile(join(directory, "dependency.cjs"), "module.exports = 42;");
    const { nodeFileTrace } = cliRequire("@vercel/nft");
    const traced = await nodeFileTrace([join(directory, "entry.cjs")], {
      base: directory,
    });
    assert(traced.fileList.has("dependency.cjs"));
  });
});

test("the CLI's ts-morph consumer preserves glob selection and config errors", async () => {
  const nodeRequire = createRequire(cliRequire.resolve("@vercel/node"));
  const { Project } = nodeRequire("ts-morph");
  const { getConfig } = nodeRequire("@vercel/static-config");
  const project = new Project({ useInMemoryFileSystem: true });
  project.createSourceFile(
    "/api/included.ts",
    'export const config = { runtime: "edge", regions: ["iad1"] };',
  );
  project.createSourceFile("/api/excluded.ts", "export const value = 1;");
  project.createSourceFile("/api/nested/other.ts", "export const value = 2;");
  assert.deepEqual(
    project
      .getSourceFiles(["/api/**/*.ts", "!/api/excluded.ts"])
      .map((file) => file.getFilePath())
      .sort(),
    ["/api/included.ts", "/api/nested/other.ts"],
  );
  assert.deepEqual(getConfig(project, "/api/included.ts"), {
    runtime: "edge",
    regions: ["iad1"],
  });
  project.createSourceFile(
    "/api/invalid.ts",
    "export const config = { runtime: 42 };",
  );
  assert.throws(() => getConfig(project, "/api/invalid.ts"), /Invalid data/);
  assert.throws(() => getConfig(project, "/api/missing.ts"), /not found/i);
});

test("NFT's glob consumer preserves assets, ignores, and unresolved warnings", async () => {
  await withFixture(async (directory) => {
    await mkdir(join(directory, "assets", "nested"), { recursive: true });
    await mkdir(join(directory, "assets", "node_modules"), { recursive: true });
    for (const file of [
      "one.txt",
      ".hidden.txt",
      "nested/two.txt",
      "node_modules/skip.txt",
    ])
      await writeFile(join(directory, "assets", file), "fixture");
    await writeFile(
      join(directory, "entry.cjs"),
      'const fs = require("fs"); const path = require("path"); fs.readdirSync(path.join(__dirname, "assets")); require("missing-fixture-dependency");',
    );
    const nftRequire = createRequire(cliRequire.resolve("@vercel/nft"));
    const { glob } = nftRequire("glob");
    assert.deepEqual(
      (
        await glob("assets/**/*.txt", {
          cwd: directory,
          dot: true,
          nodir: true,
          ignore: "**/node_modules/**",
        })
      ).sort(),
      ["assets/.hidden.txt", "assets/nested/two.txt", "assets/one.txt"],
    );
    await assert.rejects(glob(42), TypeError);
    const { nodeFileTrace } = cliRequire("@vercel/nft");
    const traced = await nodeFileTrace([join(directory, "entry.cjs")], {
      base: directory,
    });
    for (const file of [
      "assets/one.txt",
      "assets/.hidden.txt",
      "assets/nested/two.txt",
    ])
      assert(traced.fileList.has(file), `Missing traced asset: ${file}`);
    assert.equal(traced.fileList.has("assets/node_modules/skip.txt"), false);
    assert(
      [...traced.warnings].some((warning) =>
        warning.message.includes("missing-fixture-dependency"),
      ),
    );
  });
});
