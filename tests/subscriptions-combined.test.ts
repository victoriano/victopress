/**
 * Two-list public signup (Complex Facts + personal blog): forms, endpoints
 * and the confirm page, end to end with a fake R2 bucket and a fake email
 * provider. No network, no real data, no real email.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getStorage } from "~/lib/content-engine";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import {
  confirmComplexFactsToken,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import type { ComplexFactsSubscriber } from "~/lib/complex-facts/settings.server";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import { confirmNewsletterToken } from "~/lib/newsletter/newsletter-service.server";
import {
  getNewsletterSubscriber,
  saveNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import {
  listsParam,
  parseListsParam,
  readSignupLists,
} from "~/lib/subscriptions/combined-signup.server";
import { action as blogSubscribe } from "~/routes/api.newsletter.subscribe";
import { action as blogSubscribeV1 } from "~/routes/api.v1.newsletter.subscribe";
import { action as factsSubscribe } from "~/routes/api.v1.complex-facts.subscribe";
import {
  action as confirmAction,
  loader as confirmLoader,
} from "~/routes/subscriptions.confirm";

import { FakeR2Bucket } from "./subscriptions-bucket";

const SECRET = "test-secret-with-at-least-32-characters!!";
const proxySecret = "p".repeat(40);
const vars = {
  COMPLEX_FACTS_PROXY_SECRET: proxySecret,
  // Blog list (Resend) — fictitious values.
  RESEND_API_KEY: "re_fake_key",
  NEWSLETTER_FROM_EMAIL: "Victoriano Izquierdo <me@example.test>",
  NEWSLETTER_TOKEN_SECRET: SECRET,
  PUBLIC_NEWSLETTER_URL: "https://photos.victoriano.me",
  // Complex Facts list (fake Cloudflare Email API).
  COMPLEX_FACTS_EMAIL_ENABLED: "true",
  COMPLEX_FACTS_CF_ACCOUNT_ID: "acc",
  COMPLEX_FACTS_CF_EMAIL_TOKEN: "tok",
  COMPLEX_FACTS_FROM_EMAIL: "Victoriano Izquierdo <facts@example.test>",
};

type Sent = { url: string; body: Record<string, any> };
let sent: Sent[] = [];
let ipCounter = 1;
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith("https://api.cloudflare.com/") && !url.startsWith("https://api.resend.com/")) {
      throw new Error(`unexpected network call in test: ${url}`);
    }
    sent.push({ url, body: JSON.parse(String(init?.body || "{}")) });
    return new Response(JSON.stringify({ success: true, id: "fake" }), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function setup(extra: Record<string, string> = {}) {
  const bucket = new FakeR2Bucket();
  const context = { cloudflare: { env: { ...vars, ...extra, CONTENT_BUCKET: bucket } } };
  const storage = getStorage(context as never);
  const facts = complexFactsNewsletterStorage(storage);
  const request = new Request("https://photos.victoriano.me/");
  return {
    bucket,
    context,
    storage,
    facts,
    blogConfig: resolveNewsletterConfig(context, request),
    factsConfig: resolveComplexFactsNewsletterConfig(context, request),
  };
}

const ip = () => `198.51.100.${ipCounter++ % 250}`;

function formPost(
  route: (args: any) => Promise<Response>,
  context: unknown,
  path: string,
  fields: Array<[string, string]>,
  clientIp = ip(),
) {
  const body = new URLSearchParams(fields);
  return route({
    context,
    params: {},
    request: new Request(`https://photos.victoriano.me${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "cf-connecting-ip": clientIp,
        "x-complex-facts-client-ip": clientIp, "x-complex-facts-proxy-key": proxySecret,
        "x-newsletter-verified": "turnstile-v1" },
      body,
    }),
  });
}

function jsonPost(context: unknown, body: unknown, clientIp = ip()) {
  return factsSubscribe({
    context,
    params: {},
    request: new Request("https://photos.victoriano.me/api/v1/complex-facts/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": clientIp,
        "x-complex-facts-client-ip": clientIp, "x-complex-facts-proxy-key": proxySecret,
        "x-newsletter-verified": "turnstile-v1" },
      body: JSON.stringify(body),
    }),
  } as never);
}

const BOTH: Array<[string, string]> = [["lists_form", "1"], ["lists", "facts"], ["lists", "blog"]];

function confirmLink(mail: Sent): URL {
  const html = String(mail.body.html || "");
  const href = html.match(/href="([^"]+subscriptions\/confirm[^"]+)"/)?.[1] || "";
  return new URL(href.replaceAll("&amp;", "&"));
}

async function records(env: ReturnType<typeof setup>, email: string) {
  const id = await newsletterSubscriberId(email);
  return {
    id,
    blog: await getNewsletterSubscriber(env.storage, id),
    facts: await getNewsletterSubscriber(env.facts, id) as ComplexFactsSubscriber | null,
  };
}

function openConfirm(env: ReturnType<typeof setup>, link: URL) {
  return confirmLoader({ context: env.context, params: {}, request: new Request(link) } as never);
}

function postConfirm(env: ReturnType<typeof setup>, link: URL, fields: Array<[string, string]>) {
  return confirmAction({
    context: env.context,
    params: {},
    request: new Request(link, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  } as never);
}

describe("list choice parsing", () => {
  test("legacy, empty, unknown and canonical", () => {
    expect(readSignupLists(null, [])).toBeUndefined();
    expect(readSignupLists("1", [])).toEqual([]);
    expect(readSignupLists("1", ["blog", "facts", "blog"])).toEqual(["facts", "blog"]);
    expect(readSignupLists(null, ["blog"])).toEqual(["blog"]);
    expect(readSignupLists("1", ["facts", "news"])).toBeNull();
    expect(listsParam(["facts", "blog"])).toBe("blog,facts");
    expect(parseListsParam("blog,facts")).toEqual(["facts", "blog"]);
    for (const bad of ["facts,blog", "blog,blog", "blog,facts,x", "", null, "Blog"]) {
      expect(parseListsParam(bad)).toBeNull();
    }
  });
});

describe("both lists from the blog form", () => {
  test("one email through the Complex Facts adapter, nothing active before Confirm", async () => {
    const env = setup();
    const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "Ana.Prueba@Example.test"], ["locale", "es"], ["source", "test-form"], ...BOTH,
    ]);
    expect(response.status).toBe(202);
    expect(await response.json() as unknown).toEqual({ ok: true, message: "Revisa tu correo para confirmar la suscripción." });

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("api.cloudflare.com");
    const mail = sent[0].body;
    expect(mail.subject).toBe("Confirma tus suscripciones");
    expect(mail.text).toContain("- Complex Facts");
    expect(mail.text).toContain("- Blog personal de Victoriano");
    expect(mail.text).toContain("Los correos del blog personal incluyen una imagen invisible");
    expect(mail.html).toContain("Los correos del blog personal incluyen una imagen invisible");
    const link = confirmLink(sent[0]);
    expect(link.origin).toBe("https://photos.victoriano.me");
    expect(link.pathname).toBe("/subscriptions/confirm");
    expect(link.searchParams.get("lists")).toBe("blog,facts");

    const { blog, facts } = await records(env, "ana.prueba@example.test");
    expect(blog?.status).toBe("pending");
    expect(facts?.status).toBe("pending");
    expect(facts?.openTracking).toBe("denied");
  });

  test("GET shows both lists ticked and changes nothing; POST confirms each chosen list", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "bea@example.test"], ["locale", "es"], ...BOTH,
    ]);
    const link = confirmLink(sent[0]);
    const before = JSON.stringify([...env.bucket.objects.entries()]);

    const page = await openConfirm(env, link);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("be•••@example.test");
    expect(html).toContain("Los correos del blog personal incluyen una imagen invisible");
    expect(html).not.toContain("bea@example.test");
    expect(html).toContain('name="lists" value="facts" checked');
    expect(html).toContain('name="lists" value="blog" checked');
    expect(html).toContain('name="openTracking" value="on">');
    expect(html).not.toContain('name="openTracking" value="on" checked');
    expect(html).not.toContain("<script");
    expect(page.headers.get("Cache-Control")).toContain("no-store");
    expect(JSON.stringify([...env.bucket.objects.entries()])).toBe(before);

    const done = await postConfirm(env, link, [["lists", "facts"], ["lists", "blog"]]);
    expect(done.status).toBe(200);
    const text = await done.text();
    expect(text).toContain("Complex Facts: suscripción confirmada");
    expect(text).toContain("Blog personal de Victoriano: suscripción confirmada");
    const { blog, facts } = await records(env, "bea@example.test");
    expect(blog?.status).toBe("active");
    expect(facts?.status).toBe("active");
    expect(facts?.openTracking).toBe("denied");

    // Second press: nothing changes, nothing is reported as new.
    const again = await postConfirm(env, link, [["lists", "facts"], ["lists", "blog"]]);
    expect(await again.text()).toContain("ya estabas suscrito");
  });

  test("an unticked list stays pending and is never activated", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "carla@example.test"], ["locale", "en"], ...BOTH,
    ]);
    expect(sent[0].body.subject).toBe("Confirm your subscriptions");
    expect(sent[0].body.text).toContain("- Victoriano’s personal blog");
    const link = confirmLink(sent[0]);
    const done = await postConfirm(env, link, [["lists", "facts"]]);
    const text = await done.text();
    expect(text).toContain("Victoriano’s personal blog: not confirmed (you unticked it)");
    const { blog, facts } = await records(env, "carla@example.test");
    expect(facts?.status).toBe("active");
    expect(blog?.status).toBe("pending");
  });

  test("nothing ticked on the confirm page subscribes to nothing", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "dani@example.test"], ["locale", "es"], ...BOTH,
    ]);
    const done = await postConfirm(env, confirmLink(sent[0]), []);
    expect(await done.text()).toContain("no se te ha suscrito a nada");
    const { blog, facts } = await records(env, "dani@example.test");
    expect(blog?.status).toBe("pending");
    expect(facts?.status).toBe("pending");
  });

  test("open measurement only when the owner ticks it on the confirm page", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "eva@example.test"], ["locale", "es"], ["openTracking", "on"], ...BOTH,
    ]);
    // A signup field never grants it.
    expect((await records(env, "eva@example.test")).facts?.openTracking).toBe("denied");
    await postConfirm(env, confirmLink(sent[0]), [["lists", "facts"], ["lists", "blog"], ["openTracking", "on"]]);
    expect((await records(env, "eva@example.test")).facts?.openTracking).toBe("granted");
  });

  test("a tampered lists parameter or token is refused and changes nothing", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "fran@example.test"], ["locale", "es"], ...BOTH,
    ]);
    const link = confirmLink(sent[0]);
    for (const lists of ["facts", "blog", "facts,blog", ""]) {
      const bad = new URL(link);
      bad.searchParams.set("lists", lists);
      expect((await openConfirm(env, bad)).status).toBe(400);
      expect((await postConfirm(env, bad, [["lists", "facts"], ["lists", "blog"]])).status).toBe(400);
    }
    const badToken = new URL(link);
    badToken.searchParams.set("token", `${link.searchParams.get("token")}x`);
    expect((await postConfirm(env, badToken, [["lists", "facts"]])).status).toBe(400);
    const { blog, facts } = await records(env, "fran@example.test");
    expect(blog?.status).toBe("pending");
    expect(facts?.status).toBe("pending");
  });

  test("a combined link never works on the single-list confirm pages", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "gema@example.test"], ["locale", "es"], ...BOTH,
    ]);
    const token = confirmLink(sent[0]).searchParams.get("token") || "";
    expect(await confirmComplexFactsToken({ storage: env.storage, config: env.factsConfig, token }))
      .toBe("invalid");
    expect((await confirmNewsletterToken({ storage: env.storage, config: env.blogConfig, token })).result)
      .toBe("invalid");
    const { blog, facts } = await records(env, "gema@example.test");
    expect(blog?.status).toBe("pending");
    expect(facts?.status).toBe("pending");
  });

  test("an existing active subscription is not touched nor named; answer is identical", async () => {
    const env = setup();
    const id = await newsletterSubscriberId("hugo@example.test");
    const active = {
      version: 1,
      id,
      email: "hugo@example.test",
      status: "active" as const,
      locale: "es" as const,
      source: "old",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      confirmedAt: "2026-01-01T00:00:00.000Z",
    };
    await saveNewsletterSubscriber(env.storage, active as never);
    const blogBefore = JSON.stringify(await getNewsletterSubscriber(env.storage, id));
    expect(blogBefore).toContain('"status":"active"');

    const known = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "hugo@example.test"], ["locale", "es"], ...BOTH,
    ]);
    const unknown = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "nuevo@example.test"], ["locale", "es"], ...BOTH,
    ]);
    expect(known.status).toBe(unknown.status);
    expect(await known.text()).toBe(await unknown.text());

    expect(JSON.stringify(await getNewsletterSubscriber(env.storage, id))).toBe(blogBefore);
    const hugoMail = sent.find((mail) => mail.body.to === "hugo@example.test" ||
      JSON.stringify(mail.body.to).includes("hugo@example.test"));
    expect(hugoMail).toBeDefined();
    expect(hugoMail!.body.subject).toBe("Confirma tu suscripción a Complex Facts");
    expect(hugoMail!.body.text).not.toContain("dos newsletters");
    expect(hugoMail!.body.text).toContain("- Complex Facts");
    expect(hugoMail!.body.text).not.toContain("Blog personal");
    expect(hugoMail!.body.text).not.toContain("imagen invisible");
    expect(confirmLink(hugoMail!).searchParams.get("lists")).toBe("facts");
  });

  test("active on both lists: neutral 202 and no email at all", async () => {
    const env = setup();
    const id = await newsletterSubscriberId("ines@example.test");
    const base = {
      version: 1, id, email: "ines@example.test", status: "active" as const, locale: "es" as const, source: "old",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      confirmedAt: "2026-01-01T00:00:00.000Z",
    };
    await saveNewsletterSubscriber(env.storage, base as never);
    await saveNewsletterSubscriber(env.facts, { ...base, openTracking: "granted" } as never);
    const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "ines@example.test"], ["locale", "es"], ...BOTH,
    ]);
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(0);
    expect((await records(env, "ines@example.test")).facts?.openTracking).toBe("granted");
  });

  test("an unsubscribed reader is not reactivated without confirming", async () => {
    const env = setup();
    const id = await newsletterSubscriberId("juan@example.test");
    await saveNewsletterSubscriber(env.facts, {
      version: 1, id, email: "juan@example.test", status: "unsubscribed", locale: "es", source: "old",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z",
      unsubscribedAt: "2026-02-01T00:00:00.000Z",
    } as never);
    expect((await records(env, "juan@example.test")).facts?.status).toBe("unsubscribed");
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "juan@example.test"], ["locale", "es"], ...BOTH,
    ]);
    expect((await records(env, "juan@example.test")).facts?.status).toBe("pending");
  });
});

describe("choice and legacy compatibility", () => {
  test("marker without any list: 400 and nothing stored or sent", async () => {
    const env = setup();
    const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "kike@example.test"], ["locale", "es"], ["lists_form", "1"],
    ]);
    expect(response.status).toBe(400);
    expect((await response.json() as { message: string }).message).toBe("Elige al menos una lista.");
    const json = await jsonPost(env.context, { email: "kike@example.test", locale: "en", lists: [], lists_form: "1" });
    expect(json.status).toBe(400);
    expect((await json.json() as { message: string }).message).toBe("Choose at least one list.");
    expect(sent).toHaveLength(0);
    expect(env.bucket.objects.size).toBe(0);
  });

  test("unknown list value: 400", async () => {
    const env = setup();
    const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "lola@example.test"], ["lists_form", "1"], ["lists", "everything"],
    ]);
    expect(response.status).toBe(400);
    expect((await jsonPost(env.context, { email: "lola@example.test", lists: ["facts", 3] })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("old blog form without the marker keeps the blog-only Resend flow", async () => {
    const env = setup();
    for (const route of [blogSubscribe, blogSubscribeV1]) {
      sent = [];
      const response = await formPost(route, env.context, "/api/v1/newsletter/subscribe", [
        ["email", `old-${sent.length}-${Math.random().toString(36).slice(2, 6)}@example.test`],
        ["locale", "es"],
      ]);
      expect(response.status).toBe(202);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain("api.resend.com");
      expect(JSON.stringify(sent[0].body)).toContain("/newsletter/confirm");
    }
    expect([...env.bucket.objects.keys()].some((key) => key.includes("newsletters/complex-facts/subscribers")))
      .toBe(false);
  });

  test("old Complex Facts client without lists keeps the single-list flow", async () => {
    const env = setup();
    const response = await jsonPost(env.context, { email: "mario@example.test", locale: "es" });
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].body.html)).toContain("/complex-facts/newsletter/confirm");
    const { blog, facts } = await records(env, "mario@example.test");
    expect(blog).toBeNull();
    expect(facts?.status).toBe("pending");
  });

  test("blog form with only Complex Facts ticked runs the Complex Facts flow only", async () => {
    const env = setup();
    await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "nora@example.test"], ["lists_form", "1"], ["lists", "facts"],
    ]);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].body.html)).toContain("/complex-facts/newsletter/confirm");
    const { blog, facts } = await records(env, "nora@example.test");
    expect(blog).toBeNull();
    expect(facts?.status).toBe("pending");
  });

  test("facts form with only the blog ticked runs the blog flow only", async () => {
    const env = setup();
    const response = await jsonPost(env.context, { email: "olga@example.test", locale: "en", lists: ["blog"], lists_form: "1" });
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("api.resend.com");
    const { blog, facts } = await records(env, "olga@example.test");
    expect(blog?.status).toBe("pending");
    expect(blog?.locale).toBe("en");
    expect(facts).toBeNull();
  });

  test("facts form with both lists sends one combined email", async () => {
    const env = setup();
    const response = await jsonPost(env.context, { email: "pablo@example.test", locale: "es", lists: ["facts", "blog"], lists_form: "1" });
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(confirmLink(sent[0]).searchParams.get("lists")).toBe("blog,facts");
  });

  test("the Facts endpoint keeps its request limit on a blog-only selection", async () => {
    const env = setup();
    for (let i = 0; i < 9; i++) {
      const response = await jsonPost(env.context, {
        email: `blogonly${i}@example.test`, lists_form: "1", lists: ["blog"],
      }, "203.0.113.11");
      expect(response.status).toBe(i < 8 ? 202 : 429);
    }
    expect(sent).toHaveLength(8);
  });

  test("honeypot answers 202 and does nothing", async () => {
    const env = setup();
    const a = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "bot@example.test"], ["company", "ACME"], ...BOTH,
    ]);
    const b = await jsonPost(env.context, { email: "bot@example.test", website: "x", lists: ["facts", "blog"] });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(sent).toHaveLength(0);
    expect(env.bucket.objects.size).toBe(0);
  });

  test("per-client limit applies whenever Complex Facts is chosen", async () => {
    const env = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
        ["email", `rate${i}@example.test`], ...BOTH,
      ], "203.0.113.9");
      statuses.push(response.status);
      if (response.status === 429) expect(response.headers.get("Retry-After")).toBe("3600");
    }
    expect(statuses.slice(0, 8).every((status) => status === 202)).toBe(true);
    expect(statuses[8]).toBe(429);
  });

  test("blog list not configured: both lists answer 503 and store nothing", async () => {
    const env = setup({ RESEND_API_KEY: "" });
    const response = await formPost(blogSubscribe, env.context, "/api/newsletter/subscribe", [
      ["email", "quique@example.test"], ...BOTH,
    ]);
    expect(response.status).toBe(503);
    expect(sent).toHaveLength(0);
    const { blog, facts } = await records(env, "quique@example.test");
    expect(blog).toBeNull();
    expect(facts).toBeNull();
  });
});
