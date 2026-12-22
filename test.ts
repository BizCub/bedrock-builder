import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { prepare } from "./src/pack.ts";

import { createAddon } from "./test-addon.ts";

for (const paired of [true, false]) {
  const label = paired ? "TypeScript paired packs" : "JavaScript single pack";
  const token = paired ? "entity.getVelocity" : "world.getAllPlayers";
  const method = token.split(".")[1];
  test(label + " language service", t => {
    const {dir, file} = createAddon(t, paired);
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
    const path = join(dir, "scripts", file);
    const text = readFileSync(path, "utf8");
    const pos = text.indexOf(token) + token.indexOf(".") + 1;
    assert.ok(text.includes(token));
    const entries = service.getCompletionsAtPosition(path, pos, {})?.entries ?? [];
    assert.ok(entries.some(entry => entry.name === method));
    assert.equal(service.getSemanticDiagnostics(path).length, 0);
  });
  test(label + " prototype stays in memory", t => {
    const {project, dir} = createAddon(t, paired);
    const config = join(project, "bedrock.json");
    const source = paired ? config : join(dir, "manifest.json");
    const old = readFileSync(source, "utf8");
    const result = prepare(project, true);
    const {manifest, files} = result.packs[0];
    const before = JSON.parse(old);
    assert.notEqual(manifest.header.uuid, (before.behavior ?? before.header).uuid);
    assert.equal(result.extension, paired ? "mcaddon" : "mcpack");
    assert.equal(result.version, "0.1.1");
    if (paired) {
      const next = JSON.parse(result.changes.get(config)!);
      assert.equal(next.version, result.version);
      assert.equal(next.behavior.uuid, manifest.header.uuid);
      assert.equal(next.githubRepository, before.githubRepository);
      assert.equal(next.curseforgeProjectId, before.curseforgeProjectId);
      assert.equal(next.minEngineVersion, before.minEngineVersion);
      if (next.resource) assert.ok(manifest.dependencies?.some(d => d.uuid === next.resource.uuid));
      for (const pack of result.packs) {
        assert.ok(!pack.files["bedrock.json"]);
        assert.ok(!result.changes.has(join(pack.root, "manifest.json")));
      }
    }
    assert.ok(files["scripts/main.js"]);
    assert.equal(readFileSync(source, "utf8"), old);
  });
}
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";

test("linked packs update internal UUIDs and package both archives", () => {
  const root = mkdtempSync(join(tmpdir(), "bedrock-test-"));
  try {
    const rid = randomUUID();
    for (const type of ["resources", "data"]) {
      const folder = join(root, type === "data" ? "behavior_pack" : "resource_pack");
      mkdirSync(join(folder, "texts"), { recursive: true });
      const version = [0, 1, 0];
      const manifest = {
        header: { name: "name", description: "description", version: type === "data" ? version : undefined,
          min_engine_version: type === "data" ? [1, 26, 70] : undefined, uuid: type === "resources" ? rid : randomUUID() },
        modules: [{ type, uuid: randomUUID() }],
        dependencies: type === "data" ? [{ uuid: rid }] : []
      };
      writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
      writeFileSync(join(folder, "pack_icon.png"), Buffer.from("89504e470d0a1a0a", "hex"));
      writeFileSync(join(folder, "texts/languages.json"), '["en_US","ru_RU"]');
      for (const locale of ["en_US", "ru_RU"])
        writeFileSync(join(folder, "texts", locale + ".lang"), "name=Test [${version}]\ndescription=v${version}");
    }
    const result = prepare(root, true);
    assert.equal(result.extension, "mcaddon");
    const entries = unzipSync(result.bytes);
    const get = (name: string) => JSON.parse(Buffer.from(unzipSync(entries[name + ".mcpack"])["manifest.json"]).toString());
    const resource = get("resource_packs").header;
    assert.deepEqual(resource.version, [0, 1, 1]);
    assert.deepEqual(resource.min_engine_version, [1, 26, 70]);
    assert.ok(!result.changes.get(join(root, "resource_pack/manifest.json"))!.includes("min_engine_version"));
    for (const pack of result.packs) {
      assert.deepEqual(pack.manifest.modules[0].version, [0, 1, 1]);
      assert.equal(Buffer.from(pack.files["texts/en_US.lang"]).toString(), "name=Test [0.1.1]\ndescription=v0.1.1");
      const source = result.changes.get(join(pack.root, "manifest.json"))!;
      assert.equal(source.match(/"version"/g)?.length ?? 0, pack.kind === "behavior_packs" ? 1 : 0);
    }
    assert.equal(result.changes.size, 2);
    assert.notEqual(resource.uuid, rid);
    assert.deepEqual(get("behavior_packs").dependencies[0], {uuid: resource.uuid, version:[0,1,1]});
    writeFileSync(join(root, "behavior_pack/texts/ru_RU.lang"), "name=Test 0.1.0");
    assert.throws(() => prepare(root, true), /Locale keys differ/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

import { watchProject } from "./src/watch.ts";
import { once } from "node:events";
import { EventEmitter } from "node:events";

test("watch keeps the last valid DEV script and recovers on save", { timeout: 30000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "bedrock-watch-"));
  const root = join(temp, "example-bedrock");
  const dest = join(temp, "development_behavior_packs/example-dev");
  const script = join(root, "scripts/main.ts");
  const output = join(dest, "scripts/main.js");
  const events = new EventEmitter();
  const signal = (message: string) => {
    if (message.startsWith("DEV ready")) events.emit("ready");
  };
  const version = [0, 1, 0];
  const manifest = JSON.stringify({
    header: { name: "name", description: "description", version, uuid: randomUUID() },
    modules: [{ type: "script", entry: "scripts/main.js", version, uuid: randomUUID() }]
  });
  mkdirSync(join(root, "texts"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "manifest.json"), manifest);
  writeFileSync(join(root, "pack_icon.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(join(root, "texts/languages.json"), '["en_US","ru_RU"]');
  for (const lang of ["en_US", "ru_RU"])
    writeFileSync(join(root, "texts", lang + ".lang"), "name=Example 0.1.0\ndescription=Test");
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { types: [], lib: ["ES2020"], strict: true }, include: ["scripts/**/*.ts"]
  }));
  writeFileSync(script, "const value: number = 1;");
  const watcher = watchProject(root, temp, signal, message => events.emit("failed", message));
  try {
    const original = readFileSync(output, "utf8");
    const dev = readFileSync(join(dest, "manifest.json"), "utf8");
    assert.notEqual(JSON.parse(dev).header.uuid, JSON.parse(manifest).header.uuid);
    assert.match(readFileSync(join(dest, "texts/ru_RU.lang"), "utf8"), /Example 0.1.0/);
    const failed = once(events, "failed");
    writeFileSync(script, "const value: number = false;");
    assert.match((await failed)[0], /TS2322/);
    assert.equal(readFileSync(output, "utf8"), original);
    const ready = once(events, "ready");
    writeFileSync(script, "const value: number = 2;");
    await ready;
    assert.match(readFileSync(output, "utf8"), /value = 2/);
    assert.equal(readFileSync(join(dest, "manifest.json"), "utf8"), dev);
    assert.equal(readFileSync(join(root, "manifest.json"), "utf8"), manifest);
  } finally {
    watcher.close();
    rmSync(temp, { recursive: true });
  }
});

import { candidates } from "./src/compatibility.ts";

test("compatibility filters prereleases, other majors and newer versions", () => {
  assert.deepEqual(candidates(["2.10.0", "2.0.0-beta", "2.0.0", "1.9.0", "2.2.0", "2.11.0",
    "2.1.0-rc.1", "2.1.0-preview.1"], "2.10.0"), ["2.0.0", "2.2.0", "2.10.0"]);
  assert.throws(() => candidates([], "2.1.0-beta"), /stable/);
});
import "./src/publish.test.ts";
