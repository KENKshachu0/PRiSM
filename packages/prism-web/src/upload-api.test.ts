import { afterEach, expect, test } from "bun:test";
import { ApiError, uploadApi } from "./api";

const original = globalThis.XMLHttpRequest;
afterEach(() => { globalThis.XMLHttpRequest = original; });

function transport() {
  let current: FakeRequest;
  class FakeRequest {
    upload = { onprogress: null as ((event: ProgressEvent) => void) | null, onload: null as (() => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    status = 201;
    responseText = JSON.stringify({ data: { key: "uploaded-key" } });
    headers: Record<string, string> = {};
    withCredentials = false;
    timeout = 0;
    method = "";
    path = "";
    body = "";
    constructor() { current = this; }
    open(method: string, path: string) { this.method = method; this.path = path; }
    setRequestHeader(key: string, value: string) { this.headers[key] = value; }
    getResponseHeader() { return "2"; }
    send(body: string) { this.body = body; }
  }
  globalThis.XMLHttpRequest = FakeRequest as unknown as typeof XMLHttpRequest;
  return () => current!;
}

test("upload reports byte progress, preserves credentials, and waits for the key after 100%", async () => {
  const request = transport();
  const progress: number[] = [];
  let completed = false;
  const answer = uploadApi("/api/v1/shops/test/player/proof-uploads", { proof: "image" }, value => progress.push(value))
    .then(value => { completed = true; return value; });
  const xhr = request();
  expect(xhr.method).toBe("POST");
  expect(xhr.withCredentials).toBe(true);
  expect(xhr.timeout).toBe(120_000);
  expect(xhr.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(xhr.body)).toEqual({ proof: "image" });
  xhr.upload.onprogress?.({ lengthComputable: false, loaded: 10, total: 0 } as ProgressEvent);
  xhr.upload.onprogress?.({ lengthComputable: true, loaded: 25, total: 100 } as ProgressEvent);
  xhr.upload.onload?.();
  await Promise.resolve();
  expect(progress).toEqual([0.25, 1]);
  expect(completed).toBe(false);
  xhr.onload?.();
  expect(await answer).toEqual({ key: "uploaded-key" });
});

test("upload keeps server error codes and retry delays", async () => {
  const request = transport();
  const answer = uploadApi("/upload", {}, () => {});
  request().status = 429;
  request().responseText = JSON.stringify({ error: { code: "RATE_LIMITED", message: "Wait" } });
  request().onload?.();
  try { await answer; throw new Error("Expected upload rejection"); }
  catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 2000 });
  }
});

test("upload timeout and network failure reject without a successful response", async () => {
  for (const failure of ["ontimeout", "onerror"] as const) {
    const request = transport();
    const answer = uploadApi("/upload", {}, () => {});
    request()[failure]?.();
    await expect(answer).rejects.toBeInstanceOf(TypeError);
  }
});
