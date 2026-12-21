import { api, ApiError } from "./api";

type Row = Record<string, string | number | null>;
type Header = Record<string, unknown>;
export type ExportInfo = {
  jobId: string;
  headerJson: string;
  tables: string[];
  counts: Record<string, number>;
  filename: string;
};
type Page = {
  rows: { seq: number; table_name: string; payload_json: string }[];
  cursor: number;
  done: boolean;
};
const invalid = () => new Error("请选择有效的 JSON 备份文件");
const encoder = new TextEncoder();

/** A JSON reader holds one value, rather than loading the full file or an entire table. */
class JsonReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";
  private offset = 0;
  private ended = false;
  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }
  async peek(): Promise<string> {
    while (this.offset === this.buffer.length && !this.ended) {
      const next = await this.reader.read();
      this.buffer = next.done ? this.decoder.decode() : this.decoder.decode(next.value, { stream: true });
      this.offset = 0;
      this.ended = !!next.done;
    }
    return this.buffer[this.offset] ?? "";
  }
  async whitespace() {
    while (/\s/.test(await this.peek()) && (await this.peek())) this.offset++;
  }
  async expect(char: string) {
    await this.whitespace();
    if ((await this.peek()) !== char) throw invalid();
    this.offset++;
  }
  async value(): Promise<unknown> {
    await this.whitespace();
    const first = await this.peek();
    if (!first) throw invalid();
    const parts: string[] = [];
    let start = this.offset,
      depth = 0,
      quoted = false,
      escaped = false,
      size = 0;
    const append = () => {
      const piece = this.buffer.slice(start, this.offset);
      parts.push(piece);
      size += piece.length;
      if (size > 16 * 1024 * 1024) throw new Error("单条记录超过数据库可支持的大小");
    };
    for (;;) {
      if (this.offset === this.buffer.length) {
        append();
        await this.peek();
        start = this.offset;
      }
      const char = this.buffer[this.offset];
      if (!char || (!quoted && depth === 0 && /[\s,}\]]/.test(char))) {
        append();
        break;
      }
      this.offset++;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') {
          quoted = false;
          if (depth === 0) {
            append();
            break;
          }
        }
      } else if (char === '"') quoted = true;
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") {
        depth--;
        if (depth === 0) {
          append();
          break;
        }
      }
    }
    try {
      return JSON.parse(parts.join(""));
    } catch {
      throw invalid();
    }
  }
  async done() {
    await this.whitespace();
    if (await this.peek()) throw invalid();
  }
  async close() {
    await this.reader.cancel();
  }
}

export async function readShopBackup(
  stream: ReadableStream<Uint8Array>,
  callbacks: {
    header: (header: Header) => Promise<void>;
    row: (table: string, row: Row) => Promise<void>;
    tableEnd: (table: string, count: number) => Promise<void>;
  },
): Promise<Record<string, number>> {
  const reader = new JsonReader(stream),
    header: Header = {},
    keys = new Set<string>(),
    counts: Record<string, number> = {};
  try {
    await reader.expect("{");
    let first = true,
      seenTables = false;
    for (;;) {
      await reader.whitespace();
      if ((await reader.peek()) === "}") {
        await reader.expect("}");
        break;
      }
      if (!first) await reader.expect(",");
      first = false;
      const key = await reader.value();
      if (typeof key !== "string" || keys.has(key)) throw invalid();
      keys.add(key);
      await reader.expect(":");
      if (key !== "tables") {
        if (seenTables) throw invalid();
        Object.defineProperty(header, key, { value: await reader.value(), enumerable: true });
        continue;
      }
      seenTables = true;
      await callbacks.header(header);
      await reader.expect("{");
      let firstTable = true;
      for (;;) {
        await reader.whitespace();
        if ((await reader.peek()) === "}") {
          await reader.expect("}");
          break;
        }
        if (!firstTable) await reader.expect(",");
        firstTable = false;
        const table = await reader.value();
        if (typeof table !== "string" || Object.hasOwn(counts, table)) throw invalid();
        Object.defineProperty(counts, table, { value: 0, writable: true, enumerable: true });
        await reader.expect(":");
        await reader.expect("[");
        let firstRow = true;
        for (;;) {
          await reader.whitespace();
          if ((await reader.peek()) === "]") {
            await reader.expect("]");
            break;
          }
          if (!firstRow) await reader.expect(",");
          firstRow = false;
          const row = await reader.value();
          if (!row || typeof row !== "object" || Array.isArray(row)) throw invalid();
          await callbacks.row(table, row as Row);
          counts[table]!++;
        }
        await callbacks.tableEnd(table, counts[table]!);
      }
    }
    if (!seenTables) throw invalid();
    await reader.done();
    return counts;
  } finally {
    await reader.close();
  }
}

export type ShopBackupDigest = {
  header: Header;
  counts: Record<string, number>;
  /** The whole backup, already parsed client-side; upload just re-streams it. */
  file: Blob;
};

/**
 * Phase one, entirely client-side: parse the whole backup before the first
 * request. A structurally invalid file never creates a job and never sends a
 * part, so a bad file cannot consume Worker requests or import quota.
 */
export async function verifyShopBackup(
  file: Blob,
  progress: (count: number) => void,
): Promise<ShopBackupDigest> {
  const counts: Record<string, number> = {};
  let header: Header | undefined;
  let total = 0;
  await readShopBackup(file.stream(), {
    async header(value) {
      header = value;
    },
    async row(table) {
      counts[table] = (counts[table] ?? 0) + 1;
      total++;
    },
    async tableEnd(table) {
      counts[table] = counts[table] ?? 0;
    },
  });
  if (!header) throw invalid();
  progress(total);
  return { header, counts, file };
}

/**
 * Phase two: create the job once and send its parts. The table keys are
 * checked against the server contract before any part is sent, so a file the
 * importer would reject is abandoned after one small request.
 */
export async function uploadShopBackup(
  path: string,
  digest: ShopBackupDigest,
  progress: (count: number) => void,
): Promise<{ jobId: string; counts: Record<string, number>; parts: number }> {
  // An early v14 exported identity pricing without bots. A missing table must
  // preserve the destination's bots, while an explicitly empty table replaces them.
  const legacy = digest.header.version === 14 && !Object.hasOwn(digest.counts, "shop_bots");
  const job = await api<{ jobId: string; tables: string[]; ignoredTables?: string[] }>(`${path}/imports`, {
    method: "POST",
    body: JSON.stringify(legacy ? { ...digest.header, legacyIdentityPricing: true } : digest.header),
  });
  const jobId = job.jobId;
  const tables = job.tables;
  const counts = { ...digest.counts };
  // Older files carry tables the platform has since removed.
  for (const table of job.ignoredTables ?? []) delete counts[table];
  // v2 business backups created before report archiving have no metadata table.
  if (
    digest.header.version === 2 &&
    digest.header.scope === "business" &&
    tables.includes("checkout_report_states") &&
    !Object.hasOwn(counts, "checkout_report_states")
  )
    counts.checkout_report_states = 0;
  if (Object.keys(counts).sort().join(",") !== [...tables].sort().join(",")) {
    await api(`${path}/imports/${jobId}`, { method: "DELETE" }).catch(() => {});
    throw invalid();
  }
  let part = 0,
    total = 0,
    activeTable = "",
    rows: Row[] = [],
    bytes = 2;
  const flush = async () => {
    if (!rows.length) return;
    const body = JSON.stringify({ table: activeTable, part, rows });
    // One unusually large row still fits D1's per-value limit; all ordinary parts are small.
    if (encoder.encode(body).length > 2 * 1024 * 1024) throw new Error("单条记录超过数据库可支持的大小");
    // Mobile networks occasionally mangle a request body; the server accepts
    // an identical part replay for free, so retry once before giving up.
    try {
      await api(`${path}/imports/${jobId}/parts`, { method: "POST", body });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 400) throw error;
      await api(`${path}/imports/${jobId}/parts`, { method: "POST", body });
    }
    part++;
    rows = [];
    bytes = 2;
    progress(total);
  };
  try {
    await readShopBackup(digest.file.stream(), {
      async header() {},
      async row(table, row) {
        if (job.ignoredTables?.includes(table)) return;
        if (activeTable !== table) {
          await flush();
          activeTable = table;
        }
        const size = encoder.encode(JSON.stringify(row)).length + 1;
        if (rows.length && (bytes + size > 256 * 1024 || rows.length >= 1000)) await flush();
        rows.push(row);
        bytes += size;
        total++;
      },
      async tableEnd() {
        await flush();
      },
    });
    return { jobId, counts, parts: part };
  } catch (error) {
    await api(`${path}/imports/${jobId}`, { method: "DELETE" }).catch(() => {});
    throw error;
  }
}

/** Each page request has bounded Worker memory and an independent subrequest budget. */
const exportStorageKey = (path: string) => `prism.export:${path}`;export async function cancelShopExport(path: string, jobId: string) {
  try {
    await api(`${path}/exports/${encodeURIComponent(jobId)}`, { method: "DELETE", keepalive: true });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  if (typeof sessionStorage !== "undefined" && sessionStorage.getItem(exportStorageKey(path)) === jobId)
    sessionStorage.removeItem(exportStorageKey(path));
}
/** Only cancel the interrupted task remembered by this tab, never another tab's live export. */
export async function recoverInterruptedShopExport(path: string) {
  const navigation = typeof window === "undefined" ? undefined :
    window.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (navigation?.type === "navigate") {
    // A newly opened tab can inherit sessionStorage from its opener. Do not cancel the opener's task.
    sessionStorage.removeItem(exportStorageKey(path));
    return;
  }
  const jobId = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(exportStorageKey(path));
  if (jobId) await cancelShopExport(path, jobId);
}
export async function downloadShopBackup(
  path: string,
  scope: string,
  progress: (count: number) => void,
  options: { signal?: AbortSignal; onStart?: (info: ExportInfo) => void } = {},
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let info: ExportInfo | undefined;
  const leave = () => {
    abort();
    if (!info) return;
    const url = `${path}/exports/${encodeURIComponent(info.jobId)}/cancel`;
    // Navigation cannot wait for finally; keepalive/beacon is best effort, with lease expiry as the fallback.
    if (typeof navigator === "undefined" || !navigator.sendBeacon?.(url))
      void api(url, { method: "POST", keepalive: true }).catch(() => {});
  };
  options.signal?.addEventListener("abort", abort);
  if (options.signal?.aborted) abort();
  if (typeof window !== "undefined") window.addEventListener("pagehide", leave);
  try {
    controller.signal.throwIfAborted();
    // Let creation finish so a cancellation during the initial count can still release its known job.
    info = await api<ExportInfo>(`${path}/exports`, { method: "POST", body: JSON.stringify({ scope }) });
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(exportStorageKey(path), info.jobId);
    options.onStart?.(info);
    progress(0);
    controller.signal.throwIfAborted();
    const chunks: BlobPart[] = [info.headerJson.slice(0, -1) + ',"tables":{'];
    let cursor = 0,
      index = 0,
      open = false,
      hasRows = false,
      total = 0;
    for (;;) {
      const page = await api<Page>(`${path}/exports/${info.jobId}/page?after=${cursor}`, { signal: controller.signal });
      if (page.done) break;
      if (page.cursor <= cursor || !page.rows.length) throw invalid();
      cursor = page.cursor;
      const pieces: string[] = [];
      for (const row of page.rows) {
        while (info.tables[index] !== row.table_name) {
          if (index >= info.tables.length) throw invalid();
          pieces.push(open ? "]" : `${JSON.stringify(info.tables[index])}:[]`, ",");
          index++;
          open = false;
          hasRows = false;
        }
        if (!open) {
          pieces.push(`${JSON.stringify(info.tables[index])}:[`);
          open = true;
        }
        if (hasRows) pieces.push(",");
        pieces.push(row.payload_json);
        hasRows = true;
        total++;
      }
      chunks.push(pieces.join(""));
      progress(total);
    }
    if (open) {
      chunks.push("]");
      index++;
    }
    while (index < info.tables.length) {
      if (index > 0) chunks.push(",");
      chunks.push(`${JSON.stringify(info.tables[index++])}:[]`);
    }
    chunks.push("}}");
    const expected = Object.values(info.counts).reduce((sum, n) => sum + n, 0);
    if (total !== expected) throw new Error("备份记录数量不一致，请重新导出");
    return { info, blob: new Blob(chunks, { type: "application/json" }) };
  } finally {
    options.signal?.removeEventListener("abort", abort);
    if (typeof window !== "undefined") window.removeEventListener("pagehide", leave);
    if (info) await cancelShopExport(path, info.jobId).catch(() => {});
  }
}
