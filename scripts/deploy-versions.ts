/**
 * Upload every phase of a release before the maintenance, so that inside it a
 * phase change only moves traffic between versions that already exist.
 *
 * Order matters: `live` is uploaded last, so once the deployment is over the
 * newest version is the deployed one. A secret or variable edit starts from
 * the newest version, and must never start from the maintenance Worker.
 */
export const deployPhases = ["maintenance", "verify", "live"] as const;
export type DeployPhase = (typeof deployPhases)[number];

/**
 * "versions": traffic moves between uploaded versions. "full": this release
 * cannot be uploaded ahead, and every phase is a `wrangler deploy`.
 */
export type PreparedRelease =
  | { mode: "versions"; ids: Record<DeployPhase, string> }
  | { mode: "full" };

/**
 * `wrangler versions upload` refuses a release that creates, renames or deletes
 * a Durable Object class (10211), and a Worker that was never deployed (10007).
 * Any other failure is a real one, found before the platform was touched.
 */
export function needsFullDeploy(error: unknown): boolean {
  const said = error instanceof Error ? `${error.message}\n${(error as Error & { stderr?: string }).stderr ?? ""}` : String(error);
  return /\[code:\s+(?:10007|10211)\]/.test(said);
}

/** The version `wrangler versions upload` created, from its `WRANGLER_OUTPUT_FILE_PATH` lines. */
export function uploadedVersionId(output: string): string {
  for (const line of output.split("\n").reverse()) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; version_id?: unknown };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === "version-upload" && typeof entry.version_id === "string" && /^[0-9a-f-]{36}$/.test(entry.version_id)) {
      return entry.version_id;
    }
  }
  throw new Error("Wrangler did not report the uploaded version ID");
}

export async function prepareRelease(deps: {
  upload(phase: DeployPhase): Promise<string>;
  /** Routes, custom domains and crons do not travel with a version. */
  triggers(): Promise<void>;
  /** Compile one phase without touching Cloudflare. */
  compile(phase: DeployPhase): Promise<void>;
  log?: (line: string) => void;
}): Promise<PreparedRelease> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const ids = {} as Record<DeployPhase, string>;
  try {
    for (const phase of deployPhases) {
      ids[phase] = await deps.upload(phase);
      log(`Uploaded the ${phase} version ${ids[phase]}; live traffic is unchanged.`);
    }
  } catch (error) {
    if (!needsFullDeploy(error)) throw error;
    log("This release cannot be uploaded ahead (Durable Object class change, or a first deployment); every phase will be a full deploy.");
    // Compile every phase before changing the live Worker or database.
    for (const phase of deployPhases) await deps.compile(phase);
    return { mode: "full" };
  }
  await deps.triggers();
  return { mode: "versions", ids };
}
