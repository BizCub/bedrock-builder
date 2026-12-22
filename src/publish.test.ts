import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "./pack.ts";
import { ensureChangelog, gameVersions, publish, releaseType } from "./publish.ts";

test("Bedrock versions and release channels", () => {
  assert.equal(releaseType("0.1.3"), "release");
  assert.equal(releaseType("1.0.0-alpha.1"), "alpha");
  assert.equal(releaseType("1.0.0-beta.2"), "beta");
  const list = ["1.21.99", "1.21.100", "26.40", "26.70", "26.80-beta"].map((name, id) => ({ name, id }));
  assert.deepEqual(gameVersions(list, "1.21.100"), [1, 2, 3]);
  assert.deepEqual(gameVersions(list, "1.26.70"), [3]);
});

test("publishing uses one archive and waits for CurseForge before starting GitHub", async () => {
  const root = mkdtempSync(join(tmpdir(), "bb-publish-"));
  try {
    writeFileSync(join(root, "bedrock.json"), JSON.stringify({
      version: "0.1.3-beta.2", minEngineVersion: "1.21.100", authors: ["Test"],
      curseforgeProjectId: 123, githubRepository: "example/project",
      resource: { uuid: "046f30fd-218d-4047-bfdc-baaf8360ccb7",
        modules: [{ type: "resources", uuid: "8dde4e9c-e9b2-4ace-ad55-676862147cd8" }] }
    }));
    mkdirSync(join(root, "texts"));
    writeFileSync(join(root, "pack_icon.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    writeFileSync(join(root, "texts/languages.json"), '["en_US","ru_RU"]');
    for (const lang of ["en_US", "ru_RU"])
      writeFileSync(join(root, "texts", lang + ".lang"), "pack.name=Example ${version}\npack.description=Example");
    ensureChangelog(root);
    const notes = join(root, "CHANGELOG.md");
    assert.equal(readFileSync(notes, "utf8"), "");
    writeFileSync(notes, "Notes");
    ensureChangelog(root);
    const build = prepare(root);
    assert.equal(build.version, "0.1.3-beta.2");
    assert.deepEqual(build.packs[0].manifest.header.version, [0, 1, 3]);
    assert.equal(prepare(root, true).version, "0.1.4-beta.2");
    const path = join(root, "example.mcpack");
    writeFileSync(path, build.bytes);
    const calls: string[] = [];
    let fail = true;
    const mock: typeof fetch = async (url, init) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/game/versions")) return Response.json([{ name: "26.70", id: 88 }]);
      if (endpoint.endsWith("/123/upload-file")) {
        calls.push("cf");
        if (fail) return Response.json({}, { status: 403 });
        const form = init!.body as FormData;
        const metadata = JSON.parse(String(form.get("metadata")));
        assert.equal(metadata.displayName, "Example 0.1.3-beta.2");
        assert.equal(metadata.changelog, "Notes");
        assert.equal(metadata.releaseType, "beta");
        assert.deepEqual(new Uint8Array(await (form.get("file") as Blob).arrayBuffer()), build.bytes);
        return Response.json({ id: 1234 });
      }
      if (endpoint.endsWith("/releases")) {
        calls.push("draft");
        const draft = JSON.parse(String(init!.body));
        assert.equal(draft.tag_name, "v0.1.3-beta.2");
        assert.equal(draft.prerelease, true);
        assert.equal(draft.draft, true);
        return Response.json({ id: 345 });
      }
      if (endpoint.includes("/345/assets?")) {
        calls.push("asset");
        assert.deepEqual(new Uint8Array(await (init!.body as Blob).arrayBuffer()), build.bytes);
        return Response.json({ state: "uploaded" });
      }
      assert.equal(init!.method, "PATCH");
      calls.push("release");
      return Response.json({});
    };
    const run = (action: Parameters<typeof publish>[0]) => publish(action, root, path, build, mock, () => "dummy", () => {});
    await assert.rejects(run("publish"), /403/);
    assert.deepEqual(calls.splice(0), ["cf"]);
    fail = false;
    await run("publish");
    assert.deepEqual(calls.splice(0), ["cf", "draft", "asset", "release"]);
    await run("publish-github");
    assert.deepEqual(calls.splice(0), ["draft", "asset", "release"]);
    await run("publish-curseforge");
    assert.deepEqual(calls, ["cf"]);
  } finally {
    rmSync(root, { recursive: true });
  }
});
