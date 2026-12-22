import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function createAddon(t: TestContext, paired: boolean) {
  const project = mkdtempSync(join(tmpdir(), "bb-addon-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const dir = paired ? join(project, "behavior_pack") : project;
  const builder = import.meta.dirname;
  const versions = JSON.parse(readFileSync(join(builder, "package.json"), "utf8")).dependencies;
  const api = { module_name: "@minecraft/server", version: versions["@minecraft/server"] };
  const script = { type: "script", uuid: randomUUID(), language: "javascript", entry: "scripts/main.js" };
  const json = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));
  for (const folder of paired ? [dir, join(project, "resource_pack")] : [dir]) {
    mkdirSync(join(folder, "texts"), { recursive: true });
    writeFileSync(join(folder, "pack_icon.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    json(join(folder, "texts/languages.json"), ["en_US", "ru_RU"]);
    for (const lang of ["en_US", "ru_RU"])
      writeFileSync(join(folder, "texts", lang + ".lang"), "pack.name=Example ${version}\npack.description=Test");
  }
  if (paired) {
    json(join(project, "bedrock.json"), {
      version: "0.1.0", minEngineVersion: "1.26.70", authors: ["Test"],
      githubRepository: "example/addon", curseforgeProjectId: 123,
      dependencies: { [api.module_name]: api.version },
      behavior: { uuid: randomUUID(), modules: [script] },
      resource: { uuid: randomUUID(), modules: [{ type: "resources", uuid: randomUUID() }] }
    });
  } else {
    const version = [0, 1, 0];
    json(join(dir, "manifest.json"), {
      format_version: 2,
      header: { name: "pack.name", description: "pack.description", uuid: randomUUID(), version, min_engine_version: [1, 26, 70] },
      modules: [{ ...script, version }], dependencies: [api, { module_name: "@minecraft/server-ui", version: versions["@minecraft/server-ui"] }]
    });
  }
  mkdirSync(join(dir, "scripts"));
  const file = paired ? "main.ts" : "main.js";
  json(join(dir, "tsconfig.json"), {
    extends: join(builder, "bedrock.json"), include: ["scripts/" + file],
    compilerOptions: paired ? {} : { allowJs: true, checkJs: true }
  });
  writeFileSync(join(dir, "scripts", file), paired
    ? 'import type { Entity } from "@minecraft/server";\nexport function velocity(entity: Entity) { return entity.getVelocity(); }'
    : 'import { world } from "@minecraft/server";\nimport { ActionFormData } from "@minecraft/server-ui";\nnew ActionFormData();\nworld.getAllPlayers();');
  return { project, dir, file };
}
