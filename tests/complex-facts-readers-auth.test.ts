/**
 * Access control for the Complex Facts readers admin (list and detail).
 *
 * Only fictitious data: an in-memory R2 binding with readers on
 * example.test addresses. No network, no real storage, no email.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { R2StorageAdapter } from "~/lib/content-engine/storage/r2-adapter";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import { saveNewsletterSubscriber } from "~/lib/newsletter/subscriber-store.server";
import { NEWSLETTER_CONSENT_VERSION, type NewsletterSubscriber } from "~/lib/newsletter/types";
import { createAdminSessionToken } from "~/utils/admin-auth";
import * as listRoute from "~/routes/admin.complex-facts.subscribers._index";
import * as detailRoute from "~/routes/admin.complex-facts.subscribers.$id";

// Namespace imports keep this file loadable before the `headers` export exists.
const { loader: listLoader } = listRoute;
const { action: detailAction, loader: detailLoader } = detailRoute;
const listHeaders = (listRoute as Record<string, unknown>).headers;
const detailHeaders = (detailRoute as Record<string, unknown>).headers;

const HOST = "https://photos.victoriano.me";
const ADMIN = { username: "admin-test", password: "fictitious-admin-password-0001" };
const LIST_PATH = "/admin/complex-facts/subscribers";

/** Minimal R2 binding over a map that records every key read. */
class RecordingBucket {
  objects = new Map<string, string>();
  reads: string[] = [];
  private object(key: string) {
    const body = this.objects.get(key);
    if (body === undefined) return null;
    return {
      key,
      etag: String(body.length),
      size: body.length,
      uploaded: new Date("2026-12-01T10:00:00.000Z"),
      httpMetadata: {},
      customMetadata: {},
      text: async () => body,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    };
  }
  async get(key: string) { this.reads.push(key); return this.object(key); }
  async head(key: string) { this.reads.push(key); return this.object(key); }
  async put(key: string, data: string | ArrayBuffer) {
    this.objects.set(key, typeof data === "string" ? data : new TextDecoder().decode(data));
    return this.object(key);
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list(options: { prefix?: string; delimiter?: string } = {}) {
    const prefix = options.prefix || "";
    this.reads.push(`list:${prefix}`);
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
  newsletterReads() {
    return this.reads.filter((key) => key.includes("newsletter"));
  }
  snapshot() {
    return JSON.stringify([...this.objects.entries()].sort());
  }
}

function reader(email: string, id: string, status: NewsletterSubscriber["status"]): NewsletterSubscriber {
  return {
    version: 1,
    id,
    email,
    status,
    locale: "es",
    source: "test",
    consentVersion: NEWSLETTER_CONSENT_VERSION,
    consentedAt: "2026-11-01T09:00:00.000Z",
    createdAt: "2026-11-01T09:00:00.000Z",
    updatedAt: "2026-11-02T09:00:00.000Z",
    ...(status === "active" ? { confirmedAt: "2026-11-01T09:05:00.000Z" } : {}),
    ...(status === "unsubscribed" ? { unsubscribedAt: "2026-11-20T18:30:00.000Z" } : {}),
  };
}

async function setup() {
  const bucket = new RecordingBucket();
  const storage = complexFactsNewsletterStorage(new R2StorageAdapter(bucket as unknown as R2Bucket));
  const activeId = await newsletterSubscriberId("reader-one@example.test");
  const goneId = await newsletterSubscriberId("reader-two@example.test");
  await saveNewsletterSubscriber(storage, reader("reader-one@example.test", activeId, "active"));
  await saveNewsletterSubscriber(storage, reader("reader-two@example.test", goneId, "unsubscribed"));
  bucket.reads = [];
  const context = {
    cloudflare: {
      env: {
        ADMIN_USERNAME: ADMIN.username,
        ADMIN_PASSWORD: ADMIN.password,
        CONTENT_BUCKET: bucket,
      },
    },
  };
  return { bucket, context, activeId, goneId };
}

type Setup = Awaited<ReturnType<typeof setup>>;
type Route = {
  name: string;
  path: (s: Setup) => string;
  run: (s: Setup, request: Request) => Promise<Response>;
};

const routes: Route[] = [
  {
    name: "list",
    path: () => LIST_PATH,
    run: (s, request) => listLoader({ request, context: s.context, params: {} } as never),
  },
  {
    name: "detail",
    path: (s) => `${LIST_PATH}/${s.activeId}`,
    run: (s, request) =>
      detailLoader({
        request,
        context: s.context,
        params: { id: new URL(request.url).pathname.split("/").at(-1)!.replace(/\.data$/, "") },
      } as never),
  },
];

async function outcome(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

function expectLoginRedirect(response: Response, path: string) {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location") || "", HOST);
  expect(location.pathname).toBe("/admin/login");
  expect(location.searchParams.get("redirectTo")).toBe(path);
}

afterEach(() => setSystemTime());

for (const route of routes) {
  describe(`readers ${route.name}: anonymous and invalid access`, () => {
    const cases: Array<[string, (s: Setup) => Promise<Request>]> = [
      ["document request without cookie", async (s) => new Request(HOST + route.path(s))],
      ["Remix single fetch data request (.data)", async (s) => new Request(`${HOST}${route.path(s)}.data`)],
      [
        "legacy Remix data request (?_data=)",
        async (s) => new Request(`${HOST}${route.path(s)}?_data=routes%2Fadmin.complex-facts.subscribers`),
      ],
      [
        "forged session cookie",
        async (s) => new Request(HOST + route.path(s), { headers: { Cookie: "admin_auth=eyJ1c2VybmFtZSI6ImFkbWluLXRlc3QifQ.forged" } }),
      ],
      [
        "session signed with a previous password",
        async (s) => {
          const token = await createAdminSessionToken({ username: ADMIN.username, password: "previous-password-value-0002" });
          return new Request(HOST + route.path(s), { headers: { Cookie: `admin_auth=${token}` } });
        },
      ],
      [
        "Basic auth with a wrong password",
        async (s) => new Request(HOST + route.path(s), {
          headers: { Authorization: `Basic ${btoa(`${ADMIN.username}:wrong-password`)}` },
        }),
      ],
      [
        "Pages preview hostname is not exempt",
        async (s) => new Request(`https://0123abcd.victopress.pages.dev${route.path(s)}`),
      ],
    ];

    for (const [label, makeRequest] of cases) {
      test(`${label} redirects to login without reading readers`, async () => {
        const s = await setup();
        const request = await makeRequest(s);
        const response = await outcome(() => route.run(s, request));
        expectLoginRedirect(response, new URL(request.url).pathname);
        expect(await response.text()).toBe("");
        expect(s.bucket.newsletterReads()).toEqual([]);
      });
    }

    test("an expired session redirects to login", async () => {
      const s = await setup();
      const token = await createAdminSessionToken(ADMIN);
      setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
      const response = await outcome(() =>
        route.run(s, new Request(HOST + route.path(s), { headers: { Cookie: `admin_auth=${token}` } })));
      expectLoginRedirect(response, route.path(s));
      expect(s.bucket.newsletterReads()).toEqual([]);
    });
  });

  describe(`readers ${route.name}: authenticated access`, () => {
    test("a valid session gets the data with private, no-store and noindex headers", async () => {
      const s = await setup();
      const token = await createAdminSessionToken(ADMIN);
      const response = await outcome(() =>
        route.run(s, new Request(HOST + route.path(s), { headers: { Cookie: `admin_auth=${token}` } })));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      const body = JSON.stringify(await response.json());
      expect(body).toContain(s.activeId);
      expect(body).toContain("reader-one@example.test");
      expect(body).not.toContain("maskedEmail");
      if (route.name === "detail") expect(body).not.toContain("reader-two@example.test");
    });

    test("valid Basic auth is accepted the same way", async () => {
      const s = await setup();
      const response = await outcome(() =>
        route.run(s, new Request(HOST + route.path(s), {
          headers: { Authorization: `Basic ${btoa(`${ADMIN.username}:${ADMIN.password}`)}` },
        })));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
  });
}

describe("readers detail: no existence oracle and protected actions", () => {
  test("an unknown id redirects anonymous users (same as a known id) and is 404 only after login", async () => {
    const s = await setup();
    const unknown = `${LIST_PATH}/${"0".repeat(64)}`;
    const anonymous = await outcome(() =>
      detailLoader({ request: new Request(HOST + unknown), context: s.context, params: { id: "0".repeat(64) } } as never));
    expectLoginRedirect(anonymous, unknown);

    const token = await createAdminSessionToken(ADMIN);
    const authed = await outcome(() =>
      detailLoader({
        request: new Request(HOST + unknown, { headers: { Cookie: `admin_auth=${token}` } }),
        context: s.context,
        params: { id: "0".repeat(64) },
      } as never));
    expect(authed.status).toBe(404);
  });

  for (const intent of ["unsubscribe", "revoke-tracking", "locale"]) {
    test(`anonymous POST intent=${intent} redirects and changes nothing`, async () => {
      const s = await setup();
      const before = s.bucket.snapshot();
      const path = `${LIST_PATH}/${s.activeId}`;
      const response = await outcome(() =>
        detailAction({
          request: new Request(HOST + path, {
            method: "POST",
            body: new URLSearchParams({ intent, locale: "en" }),
          }),
          context: s.context,
          params: { id: s.activeId },
        } as never));
      expectLoginRedirect(response, path);
      expect(s.bucket.snapshot()).toBe(before);
      expect(s.bucket.newsletterReads()).toEqual([]);
    });
  }
});

describe("readers routes: response headers reach the browser", () => {
  // Remix builds document and .data headers from the route's `headers`
  // export; loader headers alone are dropped when the route has none.
  for (const [name, headersFn] of [["list", listHeaders], ["detail", detailHeaders]] as const) {
    test(`${name} exports private, no-store and noindex headers`, () => {
      expect(typeof headersFn).toBe("function");
      const result = new Headers((headersFn as (args: unknown) => HeadersInit)({
        loaderHeaders: new Headers(),
        parentHeaders: new Headers({ "Content-Language": "es" }),
        actionHeaders: new Headers(),
        errorHeaders: undefined,
      }));
      expect(result.get("Cache-Control")).toContain("no-store");
      expect(result.get("Cache-Control")).toContain("private");
      expect(result.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(result.get("Referrer-Policy")).toBe("no-referrer");
    });
  }
});
