import { configure } from "./src/dependencies.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { prepare } from "./src/pack.ts";

import { api, createAddon } from "./test-addon.ts";

for (const paired of [true, false]) {
  const label = paired ? "TypeScript paired packs" : "TypeScript single pack";
  const token = paired ? "entity.getVelocity" : "world.getAllPlayers";
  const method = token.split(".")[1];
  test(label + " language service", t => {
    const { project, dir } = createAddon(t, paired ? "paired" : "behavior");
    configure(project);
    const config = join(dir, "tsconfig.json");
    const options = ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, dir, {}, config);
    const service = ts.createLanguageService({
      ...ts.sys,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      getScriptFileNames: () => options.fileNames,
      getCompilationSettings: () => options.options,
      getScriptVersion: () => "0",
      getCurrentDirectory: () => dir,
      getDefaultLibFileName: ts.getDefaultLibFilePath,
      getScriptSnapshot(path) {
        const source = ts.sys.readFile(path);
        return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
      }
    });
    t.after(() => service.dispose());
    const path = join(dir, "scripts/main.ts");
    const text = readFileSync(path, "utf8");
    const pos = text.indexOf(token) + token.indexOf(".") + 1;
    assert.ok(text.includes(token));
    const entries = service.getCompletionsAtPosition(path, pos, {})?.entries ?? [];
    assert.ok(entries.some(entry => entry.name === method));
    assert.equal(service.getSemanticDiagnostics(path).length, 0);
  });
  test(label + " archive preserves source IDs and versions", t => {
    const { project } = createAddon(t, paired ? "paired" : "behavior");
    const path = join(project, "bedrock.json");
    const source = readFileSync(path, "utf8");
    const config = JSON.parse(source);
    const result = prepare(project);
    assert.equal(result.extension, paired ? "mcaddon" : "mcpack");
    assert.equal(result.version, "0.1");
    const archive = unzipSync(result.bytes);
    for (const pack of result.packs) {
      const files = paired ? unzipSync(archive[pack.kind + ".mcpack"]) : archive;
      const manifest = JSON.parse(Buffer.from(files["manifest.json"]).toString());
      const behavior = pack.kind === "behavior_packs";
      const original = behavior ? config.behavior : config.resource;
      assert.equal(manifest.header.uuid, original.uuid);
      assert.equal(manifest.modules[0].uuid, original.modules[0].uuid);
      assert.deepEqual(manifest.header.version, [0, 1, 0]);
      assert.deepEqual(manifest.modules[0].version, [0, 1, 0]);
      assert.deepEqual(manifest.header.min_engine_version, [1, 26, 70]);
      assert.equal(manifest.metadata.product_type, "addon");
      assert.ok(!files["bedrock.json"] && !files["scripts/main.ts"]);
      if (behavior) assert.ok(files["scripts/main.js"]);
      if (behavior && paired) assert.deepEqual(manifest.dependencies.at(-1), {uuid: config.resource.uuid, version:[0,1,0]});
      assert.match(Buffer.from(files["texts/en_US.lang"]).toString(), /Example 0\.1\n/);
    }
    assert.equal(readFileSync(path, "utf8"), source);
  });
}
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { unzipSync } from "fflate";

test("missing bedrock.json is rejected even with a manifest", t => {
  const { project } = createAddon(t, "behavior");
  renameSync(join(project, "bedrock.json"), join(project, "manifest.json"));
  assert.throws(() => prepare(project), /Missing bedrock.json/);
});

test("JavaScript input is rejected", t => {
  const { dir } = createAddon(t, "behavior");
  renameSync(join(dir, "scripts/main.ts"), join(dir, "scripts/main.js"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({compilerOptions: {allowJs:true}, include:["scripts/*.js"]}));
  assert.throws(() => prepare(dir), /Only TypeScript/);
});

test("mismatched translations are rejected", t => {
  const { dir, project } = createAddon(t, "paired");
  writeFileSync(join(dir, "texts/ru_RU.lang"), "pack.name=Example");
  assert.throws(() => prepare(project), /Locale keys differ/);
});

import { watchProject } from "./src/watch.ts";
import { once } from "node:events";
import { EventEmitter } from "node:events";

test("watch keeps the last valid DEV script and recovers on save", { timeout: 30000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), "bedrock-watch-"));
  const { project: root } = createAddon(t, "behavior");
  const dest = join(temp, "development_behavior_packs", basename(root) + "-dev");
  const script = join(root, "scripts/main.ts");
  const output = join(dest, "scripts/main.js");
  const events = new EventEmitter();
  const signal = (message: string) => {
    if (message.startsWith("DEV ready")) events.emit("ready");
  };
  const manifest = readFileSync(join(root, "bedrock.json"), "utf8");
  writeFileSync(script, "const value: number = 1;");
  const watcher = watchProject(root, temp, signal, message => events.emit("failed", message));
  try {
    const original = readFileSync(output, "utf8");
    const dev = readFileSync(join(dest, "manifest.json"), "utf8");
    assert.notEqual(JSON.parse(dev).header.uuid, JSON.parse(manifest).behavior.uuid);
    assert.match(readFileSync(join(dest, "texts/ru_RU.lang"), "utf8"), /Example 0\.1 Dev\n/);
    const failed = once(events, "failed");
    writeFileSync(script, "const value: number = false;");
    assert.match((await failed)[0], /TS2322/);
    assert.equal(readFileSync(output, "utf8"), original);
    const ready = once(events, "ready");
    writeFileSync(script, "const value: number = 2;");
    await ready;
    assert.match(readFileSync(output, "utf8"), /value = 2/);
    assert.equal(readFileSync(join(dest, "manifest.json"), "utf8"), dev);
    assert.equal(readFileSync(join(root, "bedrock.json"), "utf8"), manifest);
  } finally {
    watcher.close();
    rmSync(temp, { recursive: true });
  }
});

test("Watch refreshes editor paths when the declared API changes", { timeout: 60000 }, async t => {
  const { project, dir } = createAddon(t, "paired");
  const base = mkdtempSync(join(tmpdir(), "bb-types-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(project, "bedrock.json");
  const editor = join(dir, ".bedrock", "tsconfig.json");
  const original = readFileSync(join(dir, "tsconfig.json"), "utf8");
  const events = new EventEmitter();
  const watcher = watchProject(project, base, message => {
    if (message.startsWith("DEV ready")) events.emit("ready");
  }, message => events.emit("error", Error(message)));
  t.after(() => watcher.close());
  const apiPath = () => JSON.parse(readFileSync(editor, "utf8")).compilerOptions.paths["@minecraft/server"][0];
  assert.ok(apiPath().includes(`/server-${api.server}/`));
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.dependencies["@minecraft/server"] = api.previous;
  const ready = once(events, "ready");
  writeFileSync(file, JSON.stringify(config));
  await ready;
  assert.ok(apiPath().includes(`/server-${api.previous}/`));
  assert.equal(readFileSync(join(dir, "tsconfig.json"), "utf8"), original);
});

test("only stable Minecraft dependencies can enter the cache", t => {
  const { project } = createAddon(t, "behavior");
  const file = join(project, "bedrock.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  for (const dependencies of [{other: "1.0.0"}, {"@minecraft/../other": "1.0.0"}, {"@minecraft/server": "2.0.0-beta"}]) {
    writeFileSync(file, JSON.stringify({ ...config, dependencies }));
    assert.throws(() => configure(project), /stable @minecraft/);
  }
});

import { execFileSync } from "node:child_process";

test("CLI rebuilds the same version and imports only matching archives", t => {
  const { project } = createAddon(t, "behavior");
  const profile = mkdtempSync(join(tmpdir(), "bb-import-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const base = join(profile, "Minecraft Bedrock/Users/Shared/games/com.mojang");
  mkdirSync(base, { recursive: true });
  const run = (action: string, ...flags: string[]) => execFileSync(process.execPath,
    [join(import.meta.dirname, "src/cli.ts"), action, project, ...flags],
    { env: { ...process.env, APPDATA: profile }, stdio: "pipe" });
  run("build");
  const script = join(project, "scripts/main.ts");
  const archive = join(project, "libs", basename(project) + "-0.1.mcpack");
  const original = readFileSync(archive);
  writeFileSync(script, "const value: number = false;");
  assert.throws(() => run("build"), /TS2322/);
  assert.deepEqual(readFileSync(archive), original);
  writeFileSync(script, "const value: number = 42;");
  assert.throws(() => run("import"), /Archive differs/);
  run("build");
  run("import");
  const installed = join(base, "behavior_packs", basename(project) + "-0.1/scripts/main.js");
  assert.match(readFileSync(installed, "utf8"), /value = 42/);
});

import { latestStable } from "./src/compatibility.ts";

test("compatibility picks the newest stable API across major versions", () => {
  assert.equal(latestStable(["2.10.0", "2.9.0", "2.11.0-beta", "3.0.0-preview.1"]), "2.10.0");
  assert.equal(latestStable(["3.0.0", "2.12.0", "3.1.0-rc.1"]), "3.0.0");
  assert.throws(() => latestStable(["3.0.0-beta"]), /stable/);
});
import "./src/publish.test.ts";
import "./src/dependencies.test.ts";
