import { configure } from "./dependencies.ts";
import { projectPacks, readProject } from "./project.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { strToU8, zipSync, unzipSync } from "fflate";
import { compile, type Files, type Dependency } from "./scripts.ts";

type Identity = { uuid: string; version: number[] };
type Manifest = {
  header: Identity & { name: string; description: string; min_engine_version?: number[] | string };
  modules: (Identity & { type: string; entry?: string })[];
  dependencies?: Dependency[];
};
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export function encodeManifest(data: unknown) {
  return JSON.stringify(data, null, 2).replace(/\[\s*(\d+),\s*(\d+),\s*(\d+)\s*\]/g, "[$1, $2, $3]") + "\n";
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

export function preparePacks(project: string, titleSuffix = "") {
  const config = readProject(project);
  configure(project, config);
  const inputs: { root: string; manifest: Manifest }[] = projectPacks(project, config);
  const packs = inputs.map(({root, manifest}) => {
    const resource = manifest.modules.some(m => m.type === "resources");
    return { root, manifest, kind: resource ? "resource_packs" : "behavior_packs", files: {} as Files };
  });
  const version = packs[0].manifest.header.version;
  const displayBase = version[2] === 0 ? version.slice(0, 2) : version;
  const displayVersion = displayBase.join(".") + (config.version.match(/-.+$/)?.[0] ?? "");
  const ids = new Set<string>();
  for (const { manifest, root, files } of packs) {
    for (const part of [manifest.header, ...manifest.modules]) {
      if (!uuid.test(part.uuid) || ids.has(part.uuid.toLowerCase())) throw Error("Invalid or duplicate UUID in " + root);
      ids.add(part.uuid.toLowerCase());
    }
    const dependencies = manifest.dependencies ?? [];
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
      const text = readFileSync(path, "utf8");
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
      if (!title?.includes(placeholder) || !values.has(manifest.header.description))
        throw Error("Check pack name, version and description in " + name);
      const prefix = manifest.header.name + "=";
      const localized = titleSuffix ? text.replace(/^.+$/gm, line => line.startsWith(prefix) ? line + titleSuffix : line) : text;
      files[name] = strToU8(localized.replaceAll(placeholder, displayVersion));
    }
    const scripts = manifest.modules.filter(m => m.type === "script");
    if (scripts.length) compile(root, dependencies, files);
    for (const mod of scripts) if (!mod.entry || !files[mod.entry]) throw Error("Missing entry: " + mod.entry);
    files["manifest.json"] = strToU8(encodeManifest(manifest));
  }
  return { packs, version: displayVersion };
}

export function prepare(project: string) {
  const { packs, version } = preparePacks(project);
  const bundles: Files = {};
  for (const { kind, files } of packs) bundles[kind + ".mcpack"] = archive(files);
  const multi = packs.length > 1;
  return { packs, version, extension: multi ? "mcaddon" : "mcpack",
    bytes: multi ? archive(bundles) : Object.values(bundles)[0] };
}
