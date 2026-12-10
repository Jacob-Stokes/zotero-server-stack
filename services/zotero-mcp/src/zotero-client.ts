// Zotero Web API v3 client. Auth via a personal API key from
// https://www.zotero.org/settings/keys. All calls target api.zotero.org —
// the library state reflected is the user's synced cloud library, which
// the Zotero desktop (self-hosted or native) keeps in sync.
//
// Docs: https://www.zotero.org/support/dev/web_api/v3/start

import { inflateRawSync } from "node:zlib";

/** Return the first file in a zip archive, using its central directory. */
export function unzipFirst(buf: Buffer): Buffer {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: end of central directory not found");
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error("zip: bad central directory");
  const method = buf.readUInt16LE(cd + 10);
  const size = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return inflateRawSync(data);
  throw new Error(`zip: unsupported compression method ${method}`);
}

export class ZoteroError extends Error {
  constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly status: number,
    public readonly detail: any,
  ) {
    super(`${method} ${path} → ${status}`);
  }
}

export class ZoteroClient {
  constructor(
    private baseUrl: string,
    private userId: string | number,
    private token: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  /** Prefix a library-relative path with /users/<id>. */
  userPath(suffix: string): string {
    return `/users/${this.userId}${suffix.startsWith("/") ? suffix : "/" + suffix}`;
  }

  private async req<T = any>(method: string, path: string, body?: any, extraHeaders: Record<string, string> = {}): Promise<{ data: T; headers: Headers }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Zotero-API-Version": "3",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Accept: "application/json",
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const raw = res.status === 204 ? "" : await res.text();
    if (!res.ok) {
      let detail: any;
      try { detail = raw ? JSON.parse(raw) : ""; } catch { detail = raw; }
      // Key-inspection routes contain the credential in the URL. Never carry
      // that value into logs, MCP errors, or a reflected upstream response.
      const redact = (value: string) => value.split(this.token).join("[REDACTED]");
      const safeDetail = JSON.parse(redact(JSON.stringify(detail)));
      throw new ZoteroError(method, redact(path), res.status, safeDetail);
    }
    if (!raw) return { data: undefined as any, headers: res.headers };
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("application/json") ? JSON.parse(raw) : raw;
    return { data: data as T, headers: res.headers };
  }

  get<T = any>(path: string) { return this.req<T>("GET", path); }
  post<T = any>(path: string, body: any, headers: Record<string, string> = {}) { return this.req<T>("POST", path, body, headers); }
  put<T = any>(path: string, body: any, headers: Record<string, string> = {}) { return this.req<T>("PUT", path, body, headers); }
  patch<T = any>(path: string, body: any, headers: Record<string, string> = {}) { return this.req<T>("PATCH", path, body, headers); }
  delete<T = any>(path: string, headers: Record<string, string> = {}) { return this.req<T>("DELETE", path, undefined, headers); }

  /** Download an attachment file as text (follows the redirect to file storage). */
  async getFileText(path: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.token}`, "Zotero-API-Version": "3" },
      redirect: "follow",
    });
    if (!res.ok) throw new ZoteroError("GET", path, res.status, (await res.text()).slice(0, 200));
    const buf = Buffer.from(await res.arrayBuffer());
    // Zotero keeps some uploads as a zip holding the single file.
    return (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50 ? unzipFirst(buf) : buf).toString("utf8");
  }
}

/**
 * Zotero requires If-Unmodified-Since-Version on single-item update/delete —
 * it's not optional the way its docs' wording ("optimistic concurrency")
 * suggests, and there's no wildcard to skip the check (Zotero rejects "*"
 * outright; found by calling it). When the caller doesn't supply a version
 * ("omit to force"), this fetches the item's current one so the write goes
 * through as an unconditional-in-practice write, not a real optimistic-lock
 * check — there's a race if something else modifies the item in between,
 * the same as any other "last write wins" default would have.
 */
/**
 * The library's current version, from the Last-Modified-Version header.
 * Library-wide writes such as deleting a tag need it in
 * If-Unmodified-Since-Version: omitting the header is a 428 and "*" a 400.
 */
export async function libraryVersion(client: ZoteroClient): Promise<number> {
  const { headers } = await client.get(client.userPath("/items?limit=1&format=versions"));
  const v = Number(headers.get("Last-Modified-Version"));
  if (!Number.isFinite(v) || v <= 0) throw new Error("Zotero returned no Last-Modified-Version");
  return v;
}

export async function resolveVersion(client: ZoteroClient, path: string): Promise<number> {
  const { data } = await client.get<{ version: number }>(path);
  return data.version;
}

export async function runBounded<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<Array<{ ok: boolean; item: T; result?: R; error?: string }>> {
  const out: Array<{ ok: boolean; item: T; result?: R; error?: string }> = [];
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      try { out[i] = { ok: true, item: items[i], result: await fn(items[i]) }; }
      catch (e: any) { out[i] = { ok: false, item: items[i], error: e?.message ?? String(e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
