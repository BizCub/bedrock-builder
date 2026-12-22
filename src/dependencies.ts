import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { projectPacks, readProject, type Project } from "./project.ts";

const cache = resolve(import.meta.dirname, "../.cache");
export const stable = /^\d+\.\d+\.\d+$/;
export type Api = { module_name: string; version: string };

export function npm(args: string[]) {
  const cli = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const windows = process.platform === "win32";
  mkdirSync(cache, { recursive: true });
  return execFileSync(windows ? process.execPath : "npm", [
    ...(windows ? [cli] : []), ...args, "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=1"
  ], { cwd: cache, encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 8388608 });
}

export const registry = { cache, npm };

function install({ module_name: name, version }: Api, { cache, npm }: typeof registry) {
  if (!/^@minecraft\/[a-z0-9][a-z0-9-]*$/.test(name) || typeof version !== "string" || !stable.test(version))
    throw Error("Expected a stable @minecraft dependency: " + name + "@" + version);
  const dir = join(cache, name.slice(11) + "-" + version);
  const path = join(dir, "node_modules", name);
  function ready(base: string) {
    const file = join(base, "package.json");
    if (!existsSync(file)) return false;
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    return pkg.name === name && pkg.version === version && existsSync(join(base, pkg.types ?? pkg.typings ?? "index.d.ts"));
  }
  if (ready(path)) return path;
  if (existsSync(dir)) throw Error("Invalid API cache. Remove and retry: " + dir);
  mkdirSync(cache, { recursive: true });
  const temp = mkdtempSync(join(cache, ".install-"));
  try {
    console.log("Installing", name + "@" + version);
    writeFileSync(join(temp, "package.json"), JSON.stringify({ private: true, dependencies: { [name]: version } }));
    npm(["install", "--prefix", temp, "--prefer-offline"]);
    if (!ready(join(temp, "node_modules", name))) throw Error("Missing type declarations for " + name);
    try { renameSync(temp, dir); }
    catch (error) { if (!ready(path)) throw error; }
  } finally {
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
  }
  return path;
}

export function typePaths(modules: Api[], source = registry) {
  return Object.fromEntries(modules.map(m => [m.module_name, [install(m, source).replaceAll("\\", "/")]]));
}

export function configure(project: string, config: Project = readProject(project), source = registry) {
  const declared = Object.entries(config.dependencies ?? {}).map(([module_name, version]) => ({ module_name, version }));
  if (!config.behavior?.modules.some(m => m.type === "script")) return [];
  const root = projectPacks(project, config)[0].root;
  const paths = typePaths(declared, source);
  const dir = join(root, ".bedrock");
  const file = join(dir, "tsconfig.json");
  const data = JSON.stringify({
    extends: resolve(import.meta.dirname, "../bedrock.json").replaceAll("\\", "/"),
    compilerOptions: { paths }
  }, null, 2) + "\n";
  if (!existsSync(file) || readFileSync(file, "utf8") !== data) {
    mkdirSync(dir, { recursive: true });
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  }
  return declared;
}
