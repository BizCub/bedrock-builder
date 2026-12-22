import ts from "typescript";
import { join, relative, resolve, dirname } from "node:path";
import { readFileSync } from "node:fs";
import { strToU8 } from "fflate";

export type Files = Record<string, Uint8Array>;
export type Dependency = { module_name?: string; uuid?: string; version: string | number[] };

export function compile(root: string, dependencies: Dependency[], files: Files, paths?: ts.MapLike<string[]>) {
  const config = join(root, "tsconfig.json");
  const read = ts.readConfigFile(config, ts.sys.readFile);
  const format = (errors: readonly ts.Diagnostic[]) => ts.formatDiagnostics(errors, {
    getCurrentDirectory: process.cwd, getCanonicalFileName: x => x, getNewLine: () => "\n"
  });
  if (read.error) throw Error(format([read.error]));
  const source = join(root, "scripts");
  const outDir = join(root, ".virtual-output");
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root,
    { noEmit: false, noEmitOnError: true, rootDir: source, outDir }, config);
  if (parsed.errors.length) throw Error(format(parsed.errors));
  if (parsed.options.allowJs || parsed.options.checkJs) throw Error("Only TypeScript scripts are supported");
  if (paths) parsed.options.paths = { ...parsed.options.paths, ...paths };
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const declared = new Map(dependencies.map(d => [d.module_name, d.version]));
  for (const [name, version] of declared) {
    if (!name) continue;
    const file = ts.resolveModuleName(name, join(source, "main.ts"), parsed.options, ts.sys).resolvedModule;
    if (!file) throw Error("Missing types: " + name);
    const pkg = JSON.parse(readFileSync(join(dirname(file.resolvedFileName), "package.json"), "utf8"));
    if (pkg.name !== name || pkg.version !== version)
      throw Error(name + ": manifest " + version + ", installed " + pkg.version);
  }
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile) continue;
    for (const imp of ts.preProcessFile(file.text).importedFiles) {
      if (!imp.fileName.startsWith(".") && !declared.has(imp.fileName))
        throw Error("Undeclared module: " + imp.fileName);
    }
  }
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length) throw Error(format(errors));
  if (paths) return;
  const result = program.emit(undefined, (path, data) => {
    const name = relative(resolve(outDir), path).replaceAll("\\", "/");
    if (name.startsWith("..") || !name.endsWith(".js")) throw Error("Invalid output: " + name);
    files["scripts/" + name] = strToU8(data);
  });
  if (result.emitSkipped) throw Error(format(result.diagnostics));
}
