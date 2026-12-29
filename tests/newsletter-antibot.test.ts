import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeR2Bucket } from "./subscriptions-bucket";
import { getStorage } from "~/lib/content-engine";
import { throttleComplexFactsClient } from "~/lib/complex-facts/throttle.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import { getNewsletterSubscriber } from "~/lib/newsletter/subscriber-store.server";
import { action as submit } from "~/routes/api.newsletter.subscribe";
import { action as submitV1 } from "~/routes/api.v1.newsletter.subscribe";
import { action as facts } from "~/routes/api.v1.complex-facts.subscribe";
import { loader as open, action as confirm } from "~/routes/newsletter.confirm";

const origin = "https://photos.victoriano.me";
const key = "x".repeat(40);
const clientIP = "192.0.2.10";
const proxyHeaders = {
  "x-newsletter-verified": "turnstile-v1",
  "x-complex-facts-client-ip": clientIP,
  "x-complex-facts-proxy-key": key,
};
function create() {
  const bucket = new FakeR2Bucket();
  const context = {
    cloudflare: {
      env: {
        CONTENT_BUCKET: bucket,
        COMPLEX_FACTS_PROXY_SECRET: key,
        RESEND_API_KEY: "fake-key",
        NEWSLETTER_TOKEN_SECRET: "u".repeat(40),
        PUBLIC_NEWSLETTER_URL: origin,
        NEWSLETTER_FROM_EMAIL: "Blog <test@example.test>",
      },
    },
  };
  return { context, bucket, storage: getStorage(context as never) };
}
const real = globalThis.fetch;
const checks: { token: string; headers: Headers; redirect?: string }[] = [];
const deliveries: { html: string; text: string }[] = [];
beforeEach(() => {
  checks.length = 0;
  deliveries.length = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (String(input) === "https://victoriano.me/api/newsletter/verification") {
      const token = String(init?.body);
      checks.push({ token, headers: new Headers(init?.headers), redirect: init?.redirect });
      if (token === "down") throw new Error("Offline");
      if (token === "503") return Response.json({ verified: true }, { status: 503 });
      if (token === "empty") return Response.json({ success: true });
      return Response.json({
        verified: token === "ok" && checks.filter((x) => x.token === token).length === 1,
      });
    }
    if (String(input) === "https://api.resend.com/emails") {
      deliveries.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "fake-id" });
    }
    throw new Error("Unexpected request");
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = real;
});

const mail = "fiction@example.test";
type Context = ReturnType<typeof create>["context"];
function blog(context: Context, fields: string, headers: Record<string, string> = {}, v1 = false) {
  return (v1 ? submitV1 : submit)({
    context,
    params: {},
    request: new Request(origin + (v1 ? "/api/v1/newsletter/subscribe" : "/api/newsletter/subscribe"), {
      method: "POST",
      headers: { "cf-connecting-ip": clientIP, ...headers },
      body: new URLSearchParams("email=" + encodeURIComponent(mail) + "&locale=es&" + fields),
    }),
  } as never);
}

describe("blog signup protection", () => {
  test("legacy, current, versioned and combined forms reject absent verification without writing or sending", async () => {
    const { context, bucket } = create();
    for (const v1 of [false, true])
      for (const fields of ["", "lists=blog", "lists=facts&lists=blog", "lists=facts"]) {
        const response = await blog(context, fields, {}, v1);
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(await response.text()).not.toContain(mail);
      }
    expect(bucket.objects.size).toBe(0);
    expect(checks).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });

  test("proof cannot be supplied by a form parameter, unauthenticated header, or alternate endpoint", async () => {
    const { context, bucket } = create();
    for (const forged of [
      { ...proxyHeaders, "x-complex-facts-proxy-key": "z".repeat(40) },
      { ...proxyHeaders, "x-newsletter-verified": "" },
      { ...proxyHeaders, "x-complex-facts-client-ip": "" },
    ]) {
      expect((await blog(context, "lists=blog&verified=true", forged)).status).toBe(403);
      for (const json of [true, false]) {
        const request = new Request(origin + "/api/v1/complex-facts/subscribe", {
          method: "POST",
          headers: { ...forged, ...(json ? { "Content-Type": "application/json" } : {}) },
          body: json
            ? JSON.stringify({ email: mail, lists: ["facts", "blog"] })
            : new URLSearchParams({ email: mail, lists: "blog" }),
        });
        expect((await facts({ request, context, params: {} } as never)).status).toBe(403);
      }
    }
    expect(bucket.objects.size).toBe(0);
    expect(checks).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });

  test("trap fields are neutral, no verification or email", async () => {
    const { context, bucket } = create();
    for (const field of ["company", "website"])
      expect((await blog(context, field + "=bot")).status).toBe(202);
    expect(bucket.objects.size).toBe(0);
    expect(checks).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });

  test("absent config, bad/ambiguous replies and service outage always fail closed", async () => {
    const { context, bucket } = create();
    const send = (token: string) => blog(context, "lists=blog&cf-turnstile-response=" + token);
    for (const value of ["a".repeat(2049), "ok&cf-turnstile-response=ok"])
      expect((await send(value)).status).toBe(403);
    expect(checks).toHaveLength(0);
    for (const value of ["empty", "bad"]) expect((await send(value)).status).toBe(403);
    for (const value of ["503", "down"]) expect((await send(value)).status).toBe(503);
    context.cloudflare.env.COMPLEX_FACTS_PROXY_SECRET = "short";
    expect((await send("ok")).status).toBe(503);
    expect(bucket.objects.size).toBe(0);
    expect(deliveries).toHaveLength(0);
  });

  test("the direct photo blog sends only the one-use proof for verification", async () => {
    const { context, storage } = create();
    const request = () => blog(context, "lists=blog&cf-turnstile-response=ok");
    expect((await request()).status).toBe(202);
    expect((await request()).status).toBe(403);
    expect(checks).toHaveLength(2);
    expect(checks[0].token).toBe("ok");
    expect(checks[0].headers.get("x-complex-facts-proxy-key")).toBe(key);
    expect(checks[0].redirect).toBe("error");
    expect(deliveries).toHaveLength(1);
    expect((await getNewsletterSubscriber(storage, await newsletterSubscriberId(mail)))?.status).toBe(
      "pending"
    );
  });

  test("direct, versioned, old and proxy submissions share eight slots per client, persisted across requests", async () => {
    const { context, bucket } = create();
    for (let i = 0; i < 9; i++) {
      const request = new Request(origin + "/api/newsletter/subscribe", {
        method: "POST",
        headers: { ...proxyHeaders, "cf-connecting-ip": "192.0.2." + (30 + i) },
        body: new URLSearchParams({
          email: "reader" + i + "@example.test",
          ...(i % 3 ? { lists: "blog" } : {}),
        }),
      });
      const response = await (i % 2 ? submit : submitV1)({ request, context, params: {} } as never);
      expect(response.status).toBe(i < 8 ? 202 : 429);
      if (i === 8) expect(response.headers.get("retry-after")).toBe("3600");
    }
    expect((await blog(context, "cf-turnstile-response=ok")).status).toBe(429);
    expect(deliveries).toHaveLength(8);
    expect(JSON.stringify([...bucket.objects])).not.toContain(clientIP);
    expect(
      (await blog(context, "", { ...proxyHeaders, "x-complex-facts-client-ip": "192.0.2.210" })).status
    ).toBe(202);
    expect(deliveries).toHaveLength(9);
  });

  test("a malformed optional Facts setting never disables the blog request limit", async () => {
    const { context } = create();
    Object.assign(context.cloudflare.env, { COMPLEX_FACTS_TOKEN_SECRET: "short" });
    for (let i = 0; i < 8; i++) expect((await blog(context, "lists=blog", proxyHeaders)).status).toBe(202);
    expect((await blog(context, "lists=blog", proxyHeaders)).status).toBe(429);
    expect(deliveries).toHaveLength(1);
    // If neither key can serve as a rate-limit secret we must not write or send.
    const empty = create();
    empty.context.cloudflare.env.NEWSLETTER_TOKEN_SECRET = "";
    expect((await blog(empty.context, "lists=blog", proxyHeaders)).status).toBe(503);
    expect(empty.bucket.objects.size).toBe(0);
    expect(deliveries).toHaveLength(1);
  });

  test("concurrent requests cannot claim the last slot twice", async () => {
    const { storage } = create();
    const hit = () =>
      throttleComplexFactsClient({
        storage,
        address: clientIP,
        secret: key,
        now: new Date("2026-12-01T10:00:00Z"),
      });
    for (let i = 0; i < 7; i++) await hit();
    const outcomes = await Promise.allSettled([hit(), hit(), hit(), hit(), hit()]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const earlier = new Date("2026-12-01T09:59:59Z");
    await expect(
      throttleComplexFactsClient({ storage, address: clientIP, secret: key, now: earlier })
    ).rejects.toThrow("Too many requests");
    await throttleComplexFactsClient({
      storage,
      address: clientIP,
      secret: key,
      now: new Date("2026-12-01T11:00:00Z"),
    });
  });
});

describe("a link scan cannot confirm a blog subscriber", () => {
  test("GET, HEAD, missing intent and cross-site submit leave the address pending, only deliberate POST activates", async () => {
    const { context, bucket, storage } = create();
    expect((await blog(context, "lists=blog", proxyHeaders)).status).toBe(202);
    const link = deliveries[0].html.match(/href="([^"]+\/newsletter\/confirm\?[^"]+)"/)?.[1];
    if (!link) throw new Error("Missing confirm link");
    const id = await newsletterSubscriberId(mail);
    const before = JSON.stringify([...bucket.objects.entries()]);
    for (const method of ["GET", "HEAD", "GET"]) {
      const response = await open({ request: new Request(link, { method }), context, params: {} } as never);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('name="intent" value="confirm"');
      expect(html).toContain("Confirma tu suscripción al blog");
      expect(html).not.toContain(mail);
      expect(html).not.toContain("<script");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    const send = (intent: string, site = "same-origin") =>
      confirm({
        request: new Request(link, {
          method: "POST",
          headers: { "sec-fetch-site": site },
          body: new URLSearchParams({ intent }),
        }),
        context,
        params: {},
      } as never);
    expect((await send("")).status).toBe(400);
    expect((await send("confirm", "cross-site")).status).toBe(403);
    expect(JSON.stringify([...bucket.objects.entries()])).toBe(before);
    expect((await getNewsletterSubscriber(storage, id))?.status).toBe("pending");
    expect(await (await send("confirm")).text()).toContain("Suscripción confirmada");
    expect((await getNewsletterSubscriber(storage, id))?.status).toBe("active");
    const after = JSON.stringify([...bucket.objects.entries()]);
    expect(await (await send("confirm")).text()).toContain("Ya estabas suscrito");
    expect(JSON.stringify([...bucket.objects.entries()])).toBe(after);
    expect(deliveries).toHaveLength(1);
  });
});
