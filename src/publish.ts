import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readProject } from "./project.ts";
import type { prepare } from "./pack.ts";

type Action = "publish" | "publish-curseforge" | "publish-github";
type GameVersion = { name: string; id: number };
type Build = ReturnType<typeof prepare>;

export function isPublish(action: string): action is Action {
  return ["publish", "publish-curseforge", "publish-github"].includes(action);
}

export function ensureChangelog(root: string) {
  const file = join(root, "CHANGELOG.md");
  if (!existsSync(file)) writeFileSync(file, "", { flag: "wx" });
}

export function releaseType(version: string) {
  return version.includes("-beta") ? "beta" : version.includes("-alpha") ? "alpha" : "release";
}

function numericVersion(name: string) {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(name)) return;
  const parts = name.split(".").map(Number);
  if (parts[0] >= 26) parts.unshift(1);
  return parts;
}

export function gameVersions(list: GameVersion[], minimum: string) {
  const min = numericVersion(minimum)!;
  const ids = list.filter(({ name }) => {
    const v = numericVersion(name);
    if (!v) return false;
    for (let i = 0; i < Math.max(v.length, min.length); i++) {
      const delta = (v[i] ?? 0) - (min[i] ?? 0);
      if (delta) return delta > 0;
    }
    return true;
  }).map(v => v.id);
  if (!ids.length) throw Error("No matching Bedrock versions on CurseForge");
  return ids;
}

function readToken(site: string) {
  return readFileSync(join("C:/Tokens", site + ".txt"), "utf8").trim();
}

export async function publish(action: Action, root: string, path: string, build: Build,
  request: typeof fetch = fetch, token = readToken, log = console.log) {
  const project = readProject(root);
  if (!project) throw Error("Publishing requires bedrock.json");
  const pack = build.packs[0];
  const prefix = pack.manifest.header.name + "=";
  const displayName = Buffer.from(pack.files["texts/en_US.lang"]).toString()
    .split(/\r?\n/).find(line => line.startsWith(prefix))?.slice(prefix.length).trim();
  if (!displayName) throw Error("Missing English pack name");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8").trim();
  const bytes = readFileSync(path);
  if (!bytes.equals(build.bytes)) throw Error("Release archive changed");
  const file = new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" });
  const filename = basename(path);
  const type = releaseType(build.version);
  const send = async (url: string, init: RequestInit) => {
    const response = await request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw Error(new URL(url).hostname + ": HTTP " + response.status + " " + response.statusText);
    return response.json();
  };
  if (action !== "publish-github") {
    const id = project.curseforgeProjectId;
    if (!id) throw Error("Set curseforgeProjectId in bedrock.json");
    const headers = { "X-Api-Token": token("curseforge") };
    const base = "https://minecraft-bedrock.curseforge.com/api";
    const versions = await send(base + "/game/versions", { headers });
    const form = new FormData();
    form.set("metadata", JSON.stringify({
      displayName, changelog, changelogType: "markdown", releaseType: type,
      gameVersions: gameVersions(versions, project.minEngineVersion)
    }));
    form.set("file", file, filename);
    const result = await send(base + "/projects/" + id + "/upload-file", { method: "POST", headers, body: form });
    if (!Number.isSafeInteger(result.id) || result.id <= 0) throw Error("CurseForge returned no file ID");
    log("CurseForge accepted file", result.id);
  }
  if (action === "publish-curseforge") return;
  try {
    const repo = project.githubRepository;
    if (!repo) throw Error("Set githubRepository in bedrock.json");
    const auth = { Authorization: "Bearer " + token("github"), Accept: "application/vnd.github+json" };
    const headers = { ...auth, "Content-Type": "application/json" };
    const route = "/repos/" + repo + "/releases";
    const url = "https://api.github.com" + route;
    const draft = await send(url, { method: "POST", headers, body: JSON.stringify({
      tag_name: "v" + build.version, name: displayName, body: changelog, draft: true, prerelease: type !== "release"
    }) });
    if (!Number.isSafeInteger(draft.id)) throw Error("GitHub returned no release ID");
    const release = route + "/" + draft.id;
    const asset = await send("https://uploads.github.com" + release + "/assets?name=" + encodeURIComponent(filename),
      { method: "POST", headers: { ...auth, "Content-Type": file.type }, body: file });
    if (asset.state !== "uploaded") throw Error("GitHub asset upload incomplete");
    await send("https://api.github.com" + release, { method: "PATCH", headers, body: JSON.stringify({ draft: false }) });
    log("GitHub release published");
  } catch (error) {
    if (action === "publish") console.error("CurseForge already accepted the file. Retry GitHub only.");
    throw error;
  }
}
