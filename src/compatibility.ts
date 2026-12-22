import { basename } from "node:path";
import { configure, registry, stable, typePaths, type Api } from "./dependencies.ts";
import { compile } from "./scripts.ts";
import { projectPacks, readProject } from "./project.ts";

function compare(a: string, b: string) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export function latestStable(versions: string[]) {
  const latest = versions.filter(v => stable.test(v)).sort(compare).at(-1);
  if (!latest) throw Error("No stable API version found");
  return latest;
}

export function compatibility(project: string, source = registry) {
  const config = readProject(project);
  const declared = configure(project, config, source);
  if (!declared.length) throw Error("No Script API dependencies declared");
  const { root } = projectPacks(project, config)[0];
  console.log("Bedrock: Check Compatibility |", basename(project));
  function check(label: string, modules: Api[]) {
    console.log(label, modules.map(m => m.module_name + "@" + m.version).join(", "));
    try {
      compile(root, modules, {}, typePaths(modules, source));
      console.log("PASS", label);
      return true;
    } catch (error) {
      console.error("FAIL", label, error instanceof Error ? error.message : error);
      return false;
    }
  }
  const currentOk = check("Declared", declared);
  const latest = declared.map(({ module_name }) => ({
    module_name,
    version: latestStable(JSON.parse(source.npm(["view", module_name, "versions", "--json", "--prefer-online"])))
  }));
  const same = latest.every((m, i) => m.version === declared[i].version);
  if (same) console.log("Declared versions are already the latest stable versions.");
  const latestOk = same ? currentOk : check("Latest stable", latest);
  console.log("Script types only. Resources and runtime behavior were not tested. Declared versions unchanged.");
  if (!currentOk || !latestOk) throw Error("Script API compatibility check failed");
}
