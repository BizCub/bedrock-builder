import { projectPacks, readProject } from "./project.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { strToU8, zipSync, unzipSync } from "fflate";
import { compile, type Files, type Dependency } from "./scripts.ts";

type Identity = { uuid: string; version: number[] };
type Manifest = {
  header: Identity & { name: string; description: string; min_engine_version?: number[] | string };
  modules: (Identity & { type: string; entry?: string })[];
  dependencies?: Dependency[];
};
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export function encodeManifest(data: unknown, inherited = new Set<object>()) {
  return JSON.stringify(data, function (key, value) {
    return key === "version" && inherited.has(this) ? undefined : value;
  }, 2).replace(/\[\s*(\d+),\s*(\d+),\s*(\d+)\s*\]/g, "[$1, $2, $3]") + "\n";
}
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ignored = new Set(["bedrock.json", "node_modules", "dist", "build", "libs", "scripts", "manifest.json", "tsconfig.json",
  "package.json", "package-lock.json", "README.md", "LICENSE", "CHANGELOG.md"]);

function assets(root: string, files: Files, prefix = "") {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || (!prefix && ignored.has(entry.name))) continue;
    const key = prefix + entry.name;
    if (entry.isSymbolicLink()) throw Error("Unexpected link: " + key);
    if (entry.isDirectory()) assets(root, files, key + "/");
    else if (prefix || entry.name === "pack_icon.png" || entry.name.endsWith(".json"))
      files[key] = readFileSync(join(root, key));
  }
}

function archive(files: Files) {
  const bytes = zipSync(files, { level: 6 });
  const check = unzipSync(bytes);
  for (const [key, value] of Object.entries(files))
    if (!Buffer.from(value).equals(check[key])) throw Error("Archive mismatch: " + key);
  return bytes;
}

export function preparePacks(project: string, prototype = false) {
  const config = readProject(project);
  const roots = existsSync(join(project, "manifest.json")) ? [project] :
    ["behavior_pack", "resource_pack"].map(dir => join(project, dir)).filter(existsSync);
  const inputs: {root: string; manifest: Manifest}[] = config ? projectPacks(project, config)
    : roots.map(root => ({root, manifest: json(join(root, "manifest.json"))}));
  if (!inputs.length) throw Error("No packs in " + project);
  const packs = inputs.map(({root, manifest}) => {
    const resource = manifest.modules.some(m => m.type === "resources");
    return { root, manifest, kind: resource ? "resource_packs" : "behavior_packs", files: {} as Files };
  });
  const inherited = new Set<object>();
  if (!Array.isArray(packs[0].manifest.header.version)) throw Error("Missing primary header.version");
  const originalVersion = packs[0].manifest.header.version;
  const version = [...originalVersion];
  if (version.length !== 3 || !version.every(v => Number.isInteger(v) && v >= 0 && v <= 65535))
    throw Error("Invalid version");
  const previous = version.join(".");
  if (prototype) {
    if (version[0] !== 0 || version[2] === 65535) throw Error("Expected prototype 0.x.y");
    version[2]++;
  }
  const displayVersion = version.join(".") + (config?.version.match(/-.+$/)?.[0] ?? "");
  const ids = new Set<string>();
  const headers = new Map<string, string>();
  const changes = new Map<string, string>();
  if (new Set(packs.map(p => p.kind)).size !== packs.length) throw Error("Duplicate pack type");
  for (const { manifest, root } of packs) {
    const old = manifest.header.uuid;
    if (!manifest.modules.length) throw Error("Missing modules: " + root);
    for (const part of [manifest.header, ...manifest.modules]) {
      if (part.version === undefined) {
        inherited.add(part);
        part.version = originalVersion;
      }
      if (!uuid.test(part.uuid) || ids.has(part.uuid.toLowerCase()) || part.version.join(".") !== previous)
        throw Error("Invalid UUID or inconsistent version in " + root);
      ids.add(part.uuid.toLowerCase());
      if (prototype) Object.assign(part, { uuid: randomUUID(), version });
    }
    headers.set(old, manifest.header.uuid);
  }
  const engineVersion = packs.find(pack => pack.kind === "behavior_packs")?.manifest.header.min_engine_version;
  for (const { root, manifest, files, kind } of packs) {
    const dependencies = manifest.dependencies ?? [];
    for (const dep of dependencies) {
      if (!dep.uuid || !headers.has(dep.uuid)) continue;
      if (dep.version === undefined) inherited.add(dep);
      else if (!Array.isArray(dep.version) || dep.version.join(".") !== previous) throw Error("Pack dependency mismatch");
      dep.uuid = headers.get(dep.uuid);
      dep.version = version;
    }
    assets(root, files);
    if (!files["pack_icon.png"] || !Buffer.from(files["pack_icon.png"]).subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")))
      throw Error("Missing or invalid pack_icon.png");
    const langs: string[] = json(join(root, "texts/languages.json"));
    let keys: string | undefined;
    for (const required of ["en_US", "ru_RU"])
      if (!langs.includes(required)) throw Error("Missing locale " + required);
    for (const lang of langs) {
      if (!/^[a-zA-Z0-9_-]+$/.test(lang)) throw Error("Invalid locale " + lang);
      const name = "texts/" + lang + ".lang";
      const path = join(root, name);
      let text = readFileSync(path, "utf8");
      const values = new Map<string, string>();
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const at = line.indexOf("=");
        const key = line.slice(0, at);
        if (at <= 0 || values.has(key) || !line.slice(at + 1).trim()) throw Error("Invalid translation: " + line);
        values.set(key, line.slice(at + 1));
      }
      const current = JSON.stringify([...values.keys()].sort());
      if (keys && keys !== current) throw Error("Locale keys differ: " + root);
      keys = current;
      const title = values.get(manifest.header.name);
      const placeholder = "${version}";
      if (!(title?.includes(placeholder) || title?.endsWith(" " + previous)) || !values.has(manifest.header.description))
        throw Error("Check pack name, version and description in " + name);
      if (prototype && !title.includes(placeholder)) {
        const line = manifest.header.name + "=" + title;
        text = text.replace(line, () => line.slice(0, -previous.length) + version.join("."));
        changes.set(path, text);
      }
      files[name] = strToU8(text.replaceAll(placeholder, displayVersion));
    }
    const scripts = manifest.modules.filter(m => m.type === "script");
    if (scripts.length) compile(root, dependencies, files);
    for (const mod of scripts) if (!mod.entry || !files[mod.entry]) throw Error("Missing entry: " + mod.entry);
    if (prototype && !config) changes.set(join(root, "manifest.json"), encodeManifest(manifest, inherited));
    if (kind === "resource_packs" && packs.length > 1 && manifest.header.min_engine_version === undefined) {
      if (!engineVersion) throw Error("Missing behavior pack header.min_engine_version");
      manifest.header.min_engine_version = engineVersion;
    }
    files["manifest.json"] = strToU8(encodeManifest(manifest));
  }
  if (prototype && config) {
    config.version = displayVersion;
    for (const { kind, manifest } of packs) {
      const pack = kind === "behavior_packs" ? config.behavior! : config.resource!;
      pack.uuid = manifest.header.uuid;
      pack.modules.forEach((m, i) => { m.uuid = manifest.modules[i].uuid; });
    }
    changes.set(join(project, "bedrock.json"), JSON.stringify(config, null, 2) + "\n");
  }
  return { packs, changes, version: displayVersion };
}

export function prepare(project: string, prototype = false) {
  const { packs, changes, version } = preparePacks(project, prototype);
  const bundles: Files = {};
  for (const { kind, files } of packs) bundles[kind + ".mcpack"] = archive(files);
  const multi = packs.length > 1;
  return { packs, changes, version, extension: multi ? "mcaddon" : "mcpack",
    bytes: multi ? archive(bundles) : Object.values(bundles)[0] };
}
