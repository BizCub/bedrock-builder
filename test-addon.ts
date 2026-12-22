import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export const api = { server: "2.12.0", ui: "2.4.0", previous: "2.1.0" };

export function createAddon(t: TestContext, kind: "paired" | "behavior" | "resource", options = { version: "0.1.0", minEngineVersion: "1.26.70" }) {
  const paired = kind === "paired";
  const project = mkdtempSync(join(tmpdir(), "bb-addon-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const dir = paired ? join(project, "behavior_pack") : project;
  const script = { type: "script", uuid: randomUUID(), language: "javascript", entry: "scripts/main.js" };
  const json = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));
  for (const folder of paired ? [dir, join(project, "resource_pack")] : [dir]) {
    mkdirSync(join(folder, "texts"), { recursive: true });
    writeFileSync(join(folder, "pack_icon.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    json(join(folder, "texts/languages.json"), ["en_US", "ru_RU"]);
    for (const lang of ["en_US", "ru_RU"])
      writeFileSync(join(folder, "texts", lang + ".lang"), "pack.name=Example ${version}\npack.description=Test");
  }
  json(join(project, "bedrock.json"), {
    ...options, authors: ["Test"],
    githubRepository: "example/addon", curseforgeProjectId: 123,
    dependencies: kind === "resource" ? undefined : { "@minecraft/server": api.server, ...(!paired && { "@minecraft/server-ui": api.ui }) },
    behavior: kind === "resource" ? undefined : { uuid: randomUUID(), modules: [script] },
    resource: kind !== "behavior" ? { uuid: randomUUID(), modules: [{ type: "resources", uuid: randomUUID() }] } : undefined
  });
  const file = "main.ts";
  if (kind === "resource") return { project, dir };
  mkdirSync(join(dir, "scripts"));
  json(join(dir, "tsconfig.json"), {
    extends: "./.bedrock/tsconfig.json", include: ["scripts/" + file]
  });
  writeFileSync(join(dir, "scripts", file), paired
    ? 'import type { Entity } from "@minecraft/server";\nexport function velocity(entity: Entity) { return entity.getVelocity(); }'
    : 'import { world } from "@minecraft/server";\nimport { ActionFormData } from "@minecraft/server-ui";\nnew ActionFormData();\nworld.getAllPlayers();');
  return { project, dir };
}
