import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { api, createAddon } from "../test-addon.ts";
import { configure } from "./dependencies.ts";
import { compatibility } from "./compatibility.ts";
import { prepare } from "./pack.ts";

function temporaryRegistry(t: TestContext) {
  const cache = mkdtempSync(join(tmpdir(), "bb-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const calls: string[] = [];
  function npm(args: string[]) {
    if (args[0] === "view") {
      assert.equal(args[1], "@minecraft/server");
      calls.push("view");
      return JSON.stringify([api.previous, api.server, "3.0.0-beta"]);
    }
    assert.deepEqual(args.slice(0, 2), ["install", "--prefix"]);
    const root = args[2];
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const name = "@minecraft/server";
    const version = pkg.dependencies[name];
    calls.push(version);
    const dir = join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, types: "index.d.ts" }));
    const method = version === api.previous ? "legacy" : "modern";
    writeFileSync(join(dir, "index.d.ts"), `export interface Entity { getVelocity(): number; ${method}(): number; }`);
    return "";
  }
  return { cache, npm, calls };
}

test("missing API is installed once and reused offline by another project", t => {
  const source = temporaryRegistry(t);
  const first = createAddon(t, "paired");
  const second = createAddon(t, "paired");
  configure(first.project, undefined, source);
  assert.deepEqual(source.calls, [api.server]);
  configure(second.project, undefined, { ...source, npm: () => assert.fail("Unexpected npm call") });
  const paths = (dir: string) => JSON.parse(readFileSync(join(dir, ".bedrock/tsconfig.json"), "utf8")).compilerOptions.paths;
  assert.deepEqual(paths(second.dir), paths(first.dir));
  const pkg = join(paths(second.dir)["@minecraft/server"][0], "package.json");
  assert.equal(JSON.parse(readFileSync(pkg, "utf8")).version, api.server);
});

test("compatibility compiles both API versions and preserves declared editor types", t => {
  const source = temporaryRegistry(t);
  const { project, dir } = createAddon(t, "paired");
  const file = join(project, "bedrock.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.dependencies["@minecraft/server"] = api.previous;
  writeFileSync(file, JSON.stringify(config));
  configure(project, config, source);
  const snapshot = () => [file, join(dir, "tsconfig.json"), join(dir, ".bedrock/tsconfig.json")].map(p => readFileSync(p, "utf8"));
  const before = snapshot();
  compatibility(project, source);
  assert.deepEqual(source.calls, [api.previous, "view", api.server]);
  assert.deepEqual(snapshot(), before);
  const errors = t.mock.method(console, "error", () => {});
  for (const [method, label] of [["legacy", "Latest stable"], ["modern", "Declared"]]) {
    writeFileSync(join(dir, "scripts/main.ts"), `import type { Entity } from "@minecraft/server"; export function run(e: Entity) { e.${method}(); }`);
    assert.throws(() => compatibility(project, source), /compatibility check failed/);
    assert.equal(errors.mock.callCount(), 1);
    assert.deepEqual(errors.mock.calls[0].arguments.slice(0, 2), ["FAIL", label]);
    assert.match(String(errors.mock.calls[0].arguments[2]), /TS2339/);
    errors.mock.resetCalls();
    assert.deepEqual(snapshot(), before);
  }
});

test("build rejects imports absent from bedrock.json", t => {
  const { project, dir } = createAddon(t, "paired");
  writeFileSync(join(dir, "scripts/main.ts"), 'import { ActionFormData } from "@minecraft/server-ui"; new ActionFormData();');
  assert.throws(() => prepare(project), /Undeclared module: @minecraft\/server-ui/);
});

test("archive excludes editor files, generated types, builds and changelog", t => {
  const { project } = createAddon(t, "behavior");
  for (const folder of [".vscode", ".bedrock", "libs"]) {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, "test.json"), "{}");
  }
  writeFileSync(join(project, "CHANGELOG.md"), "Notes");
  const files = unzipSync(prepare(project).bytes);
  assert.ok(files["scripts/main.js"]);
  for (const name of Object.keys(files))
    assert.doesNotMatch(name, /^(?:(?:\.vscode|\.bedrock|libs)\/|CHANGELOG\.md$)/);
});
