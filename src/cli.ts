import { publish, ensureChangelog, isPublish } from "./publish.ts";
import { compatibility } from "./compatibility.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { isDeepStrictEqual } from "node:util";
import { prepare } from "./pack.ts";
import { watchProject } from "./watch.ts";

const workspace = resolve(import.meta.dirname, "../..");
type Build = ReturnType<typeof prepare>;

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
      throw Error("Archive differs from sources: " + path);
  }
}

function gameFolder() {
  if (!process.env.APPDATA) throw Error("Minecraft Bedrock for Windows required");
  const base = join(process.env.APPDATA, "Minecraft Bedrock/Users/Shared/games/com.mojang");
  if (!existsSync(base)) throw Error("Bedrock profile not found: " + base);
  return base;
}

async function main() {
  const [action, project, ...flags] = process.argv.slice(2);
  if ((!isPublish(action) && !["build", "watch", "compatibility"].includes(action)) || !project || flags.length)
    throw Error("Usage: build <project> | watch <project> | compatibility <project> | publish[-github|-curseforge] <project>");
  const root = resolve(workspace, project);
  if (existsSync(join(root, "bedrock.json")) && action !== "compatibility") ensureChangelog(root);
  const slug = basename(root).replace(/-bedrock$/, "");
  if (action === "compatibility") return compatibility(root);
  if (action === "watch") return watchProject(root, gameFolder());
  const build = prepare(root);
  console.log("Validated:", slug, build.version, build.extension);
  const outputDir = isPublish(action) ? join(root, "libs", "publish") : join(root, "libs");
  const path = join(outputDir, slug + "-" + build.version + "." + build.extension);
  mkdirSync(outputDir, { recursive: true });
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, build.bytes, { flag: "wx" });
  try {
    verify(temp, build);
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  if (isPublish(action)) return publish(action, root, path, build);

  console.log(path);
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
