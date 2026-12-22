import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { encodeManifest, preparePacks } from "./pack.ts";
import type { Files } from "./scripts.ts";

function devId(key: string) {
  const bytes = createHash("sha256").update("BedrockBuilder:dev:" + key).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8),
    bytes.subarray(8, 10), bytes.subarray(10, 16)].map(part => part.toString("hex")).join("-");
}

function syncFiles(folder: string, files: Files, id: string) {
  const marker = join(folder, ".bedrock-builder.json");
  let previous: string[] = [];
  if (existsSync(folder)) {
    if (lstatSync(folder).isSymbolicLink() || !existsSync(marker)) throw Error("Unmanaged folder: " + folder);
    const state = JSON.parse(readFileSync(marker, "utf8"));
    if (state.id !== id) throw Error("Unexpected DEV identifier: " + folder);
    previous = state.files;
  }
  const names = Object.keys(files);
  const pathFor = (name: string) => {
    const path = resolve(folder, name);
    if (!path.startsWith(resolve(folder) + sep)) throw Error("Invalid DEV path: " + name);
    for (let parent = dirname(path); parent !== folder; parent = dirname(parent)) {
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw Error("Unexpected link: " + parent);
    }
    return path;
  };
  const updates = { ...files, ".bedrock-builder.json": Buffer.from(JSON.stringify({ id, files: names })) };
  for (const [name, data] of Object.entries(updates)) {
    const path = pathFor(name);
    if (existsSync(path) && readFileSync(path).equals(data)) continue;
    mkdirSync(dirname(path), { recursive: true });
    const temp = path + "." + randomUUID() + ".tmp";
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, path);
  }
  for (const name of previous) {
    if (!names.includes(name) && existsSync(pathFor(name))) unlinkSync(pathFor(name));
  }
}

export function deployDev(root: string, base: string) {
  const { packs } = preparePacks(root, " Dev");
  const slug = basename(root).replace(/-bedrock$/, "");
  const ids = new Map(packs.map(p => [p.manifest.header.uuid, devId(slug + ":" + p.kind)]));
  for (const { kind, files, manifest } of packs) {
    const header = manifest.header;
    header.uuid = ids.get(header.uuid)!;
    manifest.modules.forEach((mod, index) => { mod.uuid = devId(header.uuid + ":" + index); });
    for (const dep of manifest.dependencies ?? []) {
      if (dep.uuid && ids.has(dep.uuid)) dep.uuid = ids.get(dep.uuid);
    }
    files["manifest.json"] = Buffer.from(encodeManifest(manifest));
    const folder = resolve(base, "development_" + kind, slug + "-dev");
    syncFiles(folder, files, header.uuid);
  }
}

export function watchProject(root: string, base: string, log = console.log, report = console.error) {
  const update = () => {
    try {
      deployDev(root, base);
      log("DEV ready: " + basename(root) + " | Run /reload for script changes");
    } catch (error) {
      report(error instanceof Error ? error.message : String(error));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(root, { recursive: true }, (_, name) => {
    if (name && (name === "libs" || name.startsWith("libs/") || name.startsWith("libs\\"))) return;
    if (name && name.split(/[\\/]/).some(p => p.startsWith(".") || ["node_modules", "dist", "build"].includes(p))) return;
    clearTimeout(timer);
    timer = setTimeout(update, 200);
  });
  watcher.on("close", () => clearTimeout(timer));
  log("Watching " + root + " | Ctrl+C to stop");
  update();
  return watcher;
}
