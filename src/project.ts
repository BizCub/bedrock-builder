import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Pack = {
  uuid: string;
  modules: { uuid: string; type: string; language?: string; entry?: string }[];
};

export type Project = {
  version: string;
  minEngineVersion: string;
  authors: string[];
  dependencies: Record<string, string>;
  githubRepository: string | null;
  curseforgeProjectId: number | null;
  behavior?: Pack;
  resource?: Pack;
};

function packVersion(version: string) {
  const base = version.split("-")[0];
  return base.split(".").length === 2 ? base + ".0" : base;
}

export function readProject(root: string): Project {
  const file = join(root, "bedrock.json");
  if (!existsSync(file)) throw Error("Missing bedrock.json in " + root);
  const p: Project = JSON.parse(readFileSync(file, "utf8"));
  if (typeof p.version !== "string" || !/^\d+\.\d+(?:\.\d+)?(?:-(?:alpha|beta)(?:\.\d+)?)?$/.test(p.version))
    throw Error("Expected x.y or x.y.z with optional -alpha.N or -beta.N in " + file);
  for (const value of [packVersion(p.version), p.minEngineVersion]) {
    if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(value) || value.split(".").some(n => Number(n) > 65535))
      throw Error("Invalid version in " + file);
  }
  if (!p.behavior && !p.resource) throw Error("No packs in " + file);
  if (!Array.isArray(p.authors) || !p.authors.length || p.authors.some(a => typeof a !== "string" || !a.trim()))
    throw Error("Invalid authors in " + file);
  if (p.githubRepository != null && !/^[\w.-]+\/[\w.-]+$/.test(p.githubRepository))
    throw Error("Expected githubRepository in owner/repository format");
  if (p.curseforgeProjectId != null && (!Number.isSafeInteger(p.curseforgeProjectId) || p.curseforgeProjectId <= 0))
    throw Error("Expected positive curseforgeProjectId");
  return p;
}

export function projectPacks(root: string, p: Project) {
  return (["behavior", "resource"] as const).flatMap(key => {
    const pack = p[key];
    if (!pack) return [];
    const folder = p.behavior && p.resource ? join(root, key + "_pack") : root;
    if (!pack.modules?.length || pack.modules.some(m => (m.type === "resources") !== (key === "resource")))
      throw Error("Invalid modules: " + key);
    const version = packVersion(p.version).split(".").map(Number);
    const dependencies = key === "behavior" ? [
      ...Object.entries(p.dependencies ?? {}).map(([module_name, version]) => ({ module_name, version })),
      ...(p.resource ? [{ uuid: p.resource.uuid, version }] : [])
    ] : [];
    return [{ root: folder, manifest: {
      format_version: 2,
      header: { name: "pack.name", description: "pack.description", uuid: pack.uuid,
        version, min_engine_version: p.minEngineVersion.split(".").map(Number) },
      modules: pack.modules.map(m => ({ ...m, version })),
      ...(dependencies.length ? { dependencies } : {}),
      metadata: { authors: p.authors, product_type: "addon" }
    }}];
  });
}
