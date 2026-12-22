import { publish, ensureChangelog, isPublish } from "./publish.ts";
import { compatibility } from "./compatibility.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { isDeepStrictEqual } from "node:util";
import { prepare } from "./pack.ts";
import { watchProject } from "./watch.ts";

const workspace = resolve(import.meta.dirname, "../..");
type Build = ReturnType<typeof prepare>;

function save(path: string, build: Build) {
  const original = new Map<string, Buffer>();
  const file = Buffer.from(build.bytes);
  if (existsSync(path) && !build.changes.size) {
    verify(path, build);
    return;
  }
  writeFileSync(path, file, { flag: "wx" });
  try {
    if (!readFileSync(path).equals(file)) throw Error("Output verification failed");
    for (const [name, text] of build.changes) {
      original.set(name, readFileSync(name));
      writeFileSync(name, text);
    }
  } catch (error) {
    for (const [name, data] of original) writeFileSync(name, data);
    unlinkSync(path);
    throw error;
  }
}

function matches(name: string, expected: Uint8Array, actual: Uint8Array) {
  if (Buffer.from(expected).equals(actual)) return true;
  return name === "manifest.json" && isDeepStrictEqual(
    JSON.parse(Buffer.from(expected).toString()), JSON.parse(Buffer.from(actual).toString()));
}

function verify(path: string, build: Build) {
  const data = readFileSync(path);
  const bundles = build.packs.length > 1 ? unzipSync(data) : undefined;
  for (const { kind, files } of build.packs) {
    const entries = unzipSync(bundles ? bundles[kind + ".mcpack"] : data);
    if (Object.keys(entries).length !== Object.keys(files).length ||
        Object.keys(files).some(key => !entries[key] || !matches(key, files[key], entries[key])))
      throw Error("Different archive already exists. Use --prototype for a new build: " + path);
  }
}

function gameFolder() {
  if (!process.env.APPDATA) throw Error("Minecraft Bedrock for Windows required");
  const base = join(process.env.APPDATA, "Minecraft Bedrock/Users/Shared/games/com.mojang");
  if (!existsSync(base)) throw Error("Bedrock profile not found: " + base);
  return base;
}

function install(slug: string, build: Build) {
  const base = gameFolder();
  for (const { kind, files, manifest } of build.packs) {
    const folder = join(base, kind);
    mkdirSync(folder, { recursive: true });
    let dest = join(folder, slug + "-" + build.version);
    for (const dir of readdirSync(folder, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const path = join(folder, dir.name, "manifest.json");
      if (!existsSync(path)) continue;
      let other;
      try { other = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); }
      catch { continue; }
      if (other.header?.uuid === manifest.header.uuid) dest = dirname(path);
    }
    if (!existsSync(dest)) {
      const tmp = dest + ".installing";
      mkdirSync(tmp);
      for (const [name, bytes] of Object.entries(files)) {
        const path = join(tmp, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes, { flag: "wx" });
      }
      renameSync(tmp, dest);
    }
    for (const [name, bytes] of Object.entries(files))
      if (!matches(name, bytes, readFileSync(join(dest, name)))) throw Error("Installed pack differs: " + dest);
    console.log("Installed and verified:", dest);
  }
}

async function main() {
  const [action, project, ...flags] = process.argv.slice(2);
  if ((!isPublish(action) && !["build", "validate", "import", "watch", "compatibility"].includes(action)) || !project ||
      flags.some(f => action !== "build" || !["--prototype", "--import"].includes(f)))
    throw Error("Usage: build <project> [--prototype] [--import] | validate <project> | import <project> | watch <project> | compatibility <project> | publish[-github|-curseforge] <project>");
  const root = resolve(workspace, project);
  if (existsSync(join(root, "bedrock.json")) && action !== "compatibility") ensureChangelog(root);
  const slug = basename(root).replace(/-bedrock$/, "");
  if (action === "compatibility") return compatibility(root);
  if (action === "watch") return watchProject(root, gameFolder());
  const build = prepare(root, flags.includes("--prototype"));
  console.log("Validated:", slug, build.version, build.extension);
  if (action === "validate") return;
  const outputDir = isPublish(action) ? join(root, "libs", "publish") : join(root, "libs");
  const path = join(outputDir, slug + "-" + build.version + "." + build.extension);
  if (isPublish(action)) {
    mkdirSync(outputDir, { recursive: true });
    const temp = path + "." + process.pid + ".tmp";
    writeFileSync(temp, build.bytes, { flag: "wx" });
    try {
      verify(temp, build);
      renameSync(temp, path);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
    return publish(action, root, path, build);
  }
  if (action === "build") {
    mkdirSync(outputDir, { recursive: true });
    save(path, build);
  } else verify(path, build);

  console.log(path);
  if (action === "import" || flags.includes("--import")) install(slug, build);
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
