/** In-memory binding for newsletter tests. No network or provider credentials. */
export class FakeR2Bucket {
  objects = new Map<string, { body: string; etag: string }>();
  private nextEtag = 1;
  private object(key: string) {
    const value = this.objects.get(key);
    if (!value) return null;
    return {
      key,
      etag: value.etag,
      size: value.body.length,
      uploaded: new Date("2026-12-01T10:00:00.000Z"),
      httpMetadata: {},
      customMetadata: {},
      text: async () => value.body,
      arrayBuffer: async () => new TextEncoder().encode(value.body).buffer,
    };
  }
  async get(key: string) { return this.object(key); }
  async head(key: string) { return this.object(key); }
  async put(key: string, data: string | ArrayBuffer, options?: { onlyIf?: unknown }) {
    const current = this.objects.get(key);
    const only = options?.onlyIf;
    if (only instanceof Headers && only.get("If-None-Match") === "*" && current) return null;
    if (only && !(only instanceof Headers) && (only as { etagMatches?: string }).etagMatches !== current?.etag) return null;
    const body = typeof data === "string" ? data : new TextDecoder().decode(data);
    this.objects.set(key, { body, etag: String(this.nextEtag++) });
    return this.object(key);
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list(options: { prefix?: string; delimiter?: string } = {}) {
    const prefix = options.prefix || "";
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const prefixes = new Set<string>();
    const objects = [];
    for (const key of keys) {
      const rest = key.slice(prefix.length);
      if (options.delimiter && rest.includes(options.delimiter)) {
        prefixes.add(prefix + rest.slice(0, rest.indexOf(options.delimiter) + 1));
      } else {
        objects.push(this.object(key)!);
      }
    }
    return { objects, delimitedPrefixes: [...prefixes], truncated: false };
  }
}
