import { projectPacks, readProject } from "./project.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compile, type Dependency } from "./scripts.ts";

const cache = resolve(import.meta.dirname, "../.compatibility");
const engine = new Map([
  ["@minecraft/server@2.0.0", "1.21.90"],
  ["@minecraft/server@2.1.0", "1.21.100"]
]);
const stable = /^\d+\.\d+\.\d+$/;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function compare(a: string, b: string) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export function candidates(versions: string[], current: string) {
  if (!stable.test(current)) throw Error("Expected a stable API version: " + current);
  return versions.filter(v => stable.test(v) && v.split(".")[0] === current.split(".")[0]
    && compare(v, current) <= 0).sort(compare);
}

function npm(args: string[]) {
  const cli = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const windows = process.platform === "win32";
  return execFileSync(windows ? process.execPath : "npm", [
    ...(windows ? [cli] : []), ...args, "--ignore-scripts", "--no-audit", "--no-fund",
    "--fetch-retries=1", "--prefer-offline"
  ], { cwd: cache, encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8388608 });
}

function types(name: string, current: string) {
  if (!["@minecraft/server", "@minecraft/server-ui"].includes(name) || !stable.test(current))
    throw Error("Unsupported dependency: " + name + "@" + current);
  const dir = join(cache, name.slice(11) + "-" + current);
  const index = join(dir, "package.json");
  const path = (v: string) => join(dir, "node_modules", "api-" + v);
  let versions = existsSync(index) ? candidates(read(index).versions, current) : [];
  if (!versions.includes(current) || versions.some(v => !existsSync(join(path(v), "index.d.ts")))) {
    console.log("Caching stable types for", name, "through", current);
    versions = candidates(JSON.parse(npm(["view", name, "versions", "--json"])), current);
    if (!versions.includes(current)) throw Error("Version unavailable: " + current);
    mkdirSync(dir, { recursive: true });
    const dependencies = Object.fromEntries(versions.map(v => ["api-" + v, "npm:" + name + "@" + v]));
    writeFileSync(index, JSON.stringify({ private: true, versions, dependencies }));
    npm(["install", "--prefix", dir, "--legacy-peer-deps"]);
  }
  return versions.map(version => ({ name, version, path: path(version) }));
}

type Choice = ReturnType<typeof types>[number];

function* combinations(groups: Choice[][], selected: Choice[] = []): Generator<Choice[]> {
  if (groups.length === selected.length) yield selected;
  else for (const option of groups[selected.length]) yield* combinations(groups, [...selected, option]);
}

export function compatibility(project: string) {
  const config = readProject(project);
  const pack = config && projectPacks(project, config)[0];
  const root = pack?.root ?? (existsSync(join(project, "manifest.json")) ? project : join(project, "behavior_pack"));
  const manifest = pack?.manifest ?? read(join(root, "manifest.json"));
  const deps: Dependency[] = (manifest.dependencies ?? []).filter((d: Dependency) => d.module_name);
  if (!deps.length) throw Error("No Script API dependencies declared");
  console.log("Bedrock: Check Compatibility |", basename(project));
  mkdirSync(cache, { recursive: true });
  const groups = deps.map(d => types(d.module_name!, String(d.version)));
  function check(options: Choice[]) {
    const label = options.map(o => o.name + "@" + o.version).join(", ");
    try {
      compile(root, options.map(o => ({ module_name: o.name, version: o.version })), {},
        Object.fromEntries(options.map(o => [o.name, [o.path]])));
      console.log("PASS", label);
      return true;
    } catch (error) {
      if (!(error instanceof Error) || !/error TS\d+/.test(error.message)) throw error;
      console.log("FAIL", label, "\n" + error.message.trim().split("\n").slice(0, 4).join("\n"));
      return false;
    }
  }
  const current = groups.map(g => g.at(-1)!);
  if (!check(current)) throw Error("Declared API versions failed type checking");
  for (const options of combinations(groups)) {
    if (!options.every((o, i) => o === current[i]) && !check(options)) continue;
    console.log("Lowest passing combination (same major, manifest order):");
    for (const o of options) console.log(o.name, o.version);
    const mapped = options.map(o => engine.get(o.name + "@" + o.version));
    const minimum = mapped.every(v => v !== undefined) ? mapped.sort(compare).at(-1) : undefined;
    const declared = manifest.header.min_engine_version;
    const game = Array.isArray(declared) ? declared.join(".") : declared;
    console.log("Declared Minecraft:", game);
    console.log("Estimated Minecraft from API:", minimum ?? "unknown (incomplete mapping)");
    if (minimum && game && compare(game, minimum) < 0) console.warn("Declared Minecraft is below the API estimate");
    console.log("Script types only. Resources and runtime behavior were not tested. No project changes.");
    return;
  }
}

