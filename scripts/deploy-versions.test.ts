import { expect, test } from "bun:test";
import { needsFullDeploy, prepareRelease, uploadedVersionId, type DeployPhase } from "./deploy-versions";

function fixture(failure?: { at: DeployPhase | "triggers"; message: string }) {
  const calls: string[] = [];
  const run = async (name: string) => {
    calls.push(name);
    if (failure && name === (failure.at === "triggers" ? "triggers" : `upload:${failure.at}`)) throw new Error(failure.message);
  };
  return {
    calls,
    prepare: () => prepareRelease({
      upload: async (phase) => { await run(`upload:${phase}`); return `id-${phase}`; },
      triggers: () => run("triggers"),
      compile: (phase) => run(`compile:${phase}`),
      log: () => {},
    }),
  };
}

test("every phase is uploaded ahead, live last so the newest version is never the maintenance Worker", async () => {
  const { calls, prepare } = fixture();
  expect(await prepare()).toEqual({ mode: "versions", ids: { maintenance: "id-maintenance", verify: "id-verify", live: "id-live" } });
  expect(calls).toEqual(["upload:maintenance", "upload:verify", "upload:live", "triggers"]);
});

for (const code of [10211, 10007]) {
  test(`a release Cloudflare cannot take as a version (${code}) is compiled whole and deployed the old way`, async () => {
    const { calls, prepare } = fixture({ at: "maintenance", message: `Version upload failed. [code: ${code}]` });
    expect(await prepare()).toEqual({ mode: "full" });
    expect(calls).toEqual(["upload:maintenance", "compile:maintenance", "compile:verify", "compile:live"]);
  });
}

test("any other upload or trigger failure stops the release instead of falling back", async () => {
  for (const at of ["verify", "triggers"] as const) {
    const { calls, prepare } = fixture({ at, message: "Script startup exceeded CPU time limit. [code: 10021]" });
    await expect(prepare()).rejects.toThrow("10021");
    expect(calls.some((call) => call.startsWith("compile:"))).toBe(false);
  }
  expect(needsFullDeploy(new Error("D1 binding 10211 is invalid [code: 10021]"))).toBe(false);
});

test("the uploaded version ID is read from Wrangler's output lines", () => {
  const id = "37f4db15-4bb2-43de-ae6c-088c0d7bb9c5";
  const output = [
    JSON.stringify({ type: "wrangler-session", version: 1 }),
    JSON.stringify({ type: "version-upload", version: 1, version_id: id }),
    "",
  ].join("\n");
  expect(uploadedVersionId(output)).toBe(id);
  for (const broken of ["", "not json", JSON.stringify({ type: "version-upload", version_id: null })]) {
    expect(() => uploadedVersionId(broken)).toThrow("version ID");
  }
});
