import { describe, expect, test } from "bun:test";
import { R2StorageAdapter } from "~/lib/content-engine/storage/r2-adapter";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import { importComplexFactsUnsubscribes } from "~/lib/complex-facts/subscribers.server";
import { complexFactsManageUrl, resolveComplexFactsNewsletterConfig } from "~/lib/complex-facts/newsletter.server";
import { inspectComplexFactsManageToken } from "~/lib/complex-facts/manage.server";
import type { ComplexFactsSubscriber } from "~/lib/complex-facts/settings.server";
import { createNewsletterToken, newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import { confirmNewsletterToken } from "~/lib/newsletter/newsletter-service.server";
import { importNewsletterSubscriberCsv } from "~/lib/newsletter/subscriber-import.server";
import {
  getNewsletterSubscriber, listNewsletterSubscribers, mergeNewsletterSubscriberIndex,
  prepareNewsletterSubscription, removeNewsletterSubscribers, saveNewsletterSubscriber,
  subscriberRevision, unsubscribeNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import { directoryFilters, removalSelection, subscriberDirectory, type DirectoryContact } from "~/lib/newsletter/directory.server";
import { NEWSLETTER_CONSENT_VERSION } from "~/lib/newsletter/types";
import { createAdminSessionToken } from "~/utils/admin-auth";
import { action, loader } from "~/routes/admin.subscribers._index";
import { loader as details } from "~/routes/admin.subscribers.$id";
import { FakeR2Bucket } from "./subscriptions-bucket";

const host = "https://photos.victoriano.me";
const url = host + "/admin/subscribers";
const stamp = "2026-11-08T10:00:00.000Z";
const admin = { username: "test-admin", password: "example-admin-password-not-real" };

async function reader(email: string, extra: Partial<ComplexFactsSubscriber> = {}): Promise<ComplexFactsSubscriber> {
  return {
    version: 1, id: await newsletterSubscriberId(email.trim().toLowerCase()), email,
    status: "active", locale: "es", source: "example.test", consentVersion: NEWSLETTER_CONSENT_VERSION,
    consentedAt: stamp, createdAt: stamp, updatedAt: stamp, ...extra,
  };
}

async function setup() {
  const bucket = new FakeR2Bucket();
  const storage = new R2StorageAdapter(bucket as unknown as R2Bucket);
  const facts = complexFactsNewsletterStorage(storage);
  const pair = await reader("ana@example.test", { name: "Ana", openTracking: "granted" });
  const former = await reader("former@example.test", { status: "unsubscribed", unsubscribedAt: stamp });
  const pending = await reader("pending@example.test", { status: "pending" });
  await saveNewsletterSubscriber(facts, pair);
  await saveNewsletterSubscriber(facts, former);
  await saveNewsletterSubscriber(facts, pending);
  await saveNewsletterSubscriber(storage, await reader("ANA@EXAMPLE.TEST", { name: "Ana del blog", locale: "en" }));
  await saveNewsletterSubscriber(storage, await reader("ana+tag@example.test", { locale: "en" }));
  await saveNewsletterSubscriber(storage, await reader(former.email, { locale: "en" }));
  const cookie = "admin_auth=" + await createAdminSessionToken(admin);
  const context = { cloudflare: { env: {
    CONTENT_BUCKET: bucket, ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password,
  } } };
  const lookup = (query = "") => subscriberDirectory(storage, directoryFilters(new URLSearchParams(query)));
  const list = (path = url, authorized = true) => loader({
    request: new Request(path, { headers: authorized ? { Cookie: cookie } : {} }), context, params: {},
  } as never);
  const detail = (id: string) => details({
    request: new Request(url + "/" + id, { headers: { Cookie: cookie } }), context, params: { id },
  } as never);
  const post = (body: FormData, origin = host, authorized = true) => action({
    request: new Request(url, { method: "POST", body,
      headers: { ...(origin && { Origin: origin }), ...(authorized && { Cookie: cookie }) },
    }), context, params: {},
  } as never);
  return { bucket, storage, facts, pair, former, pending, lookup, list, post, detail };
}

const removal = (rows: DirectoryContact[], scope = "both") => {
  const form = new FormData();
  form.set("intent", "remove");
  form.set("confirmed", "remove");
  form.set("scope", scope);
  for (const row of rows) {
    for (const m of row.memberships) {
      if (scope === "both" || m.list === scope) form.append(m.list, m.id + "." + m.revision);
    }
  }
  return form;
};
const asResponse = (err: unknown): Response => {
  if (err instanceof Response) return err;
  throw err;
};

describe("Subscribers directory", () => {
  test("normalizes the mailbox without merging an alias, keeping both distinct memberships", async () => {
    const { lookup } = await setup();
    const { stats, result } = await lookup();
    expect(stats).toMatchObject({ total: 4, active: 3, both: 1, facts: { active: 1, pending: 1, unsubscribed: 1 }, blog: { active: 3 } });
    expect(result.rows.map((r) => r.email).sort()).toEqual(["ana+tag@example.test", "ana@example.test", "former@example.test", "pending@example.test"]);
    const record = result.rows.find((row) => row.email === "ana@example.test")!;
    expect(record.memberships).toMatchObject([
      { list: "facts", status: "active", locale: "es", openTracking: "granted" },
      { list: "blog", status: "active", locale: "en", openTracking: null },
    ]);
    expect(JSON.stringify(result.rows)).not.toContain("consentedAt");
  });
  test("finds names from either list, dual active and mixed states, with filters scoped to one membership", async () => {
    const { lookup } = await setup();
    for (const [filters, expected] of [
      ["q=Ana+DEL+blog", 1], ["q=ANA", 2], ["q=ana%2Btag", 1], ["list=both", 1],
      ["list=blog&locale=en&status=active", 3], ["list=facts&status=unsubscribed", 1],
      ["status=unsubscribed&locale=en", 0], ["list=facts&status=pending", 1],
      ["list=blog&tracking=granted", 0], ["tracking=granted&locale=en", 0], ["tracking=denied", 2],
    ] as const) expect((await lookup(filters)).result.total).toBe(expected);
    const former = (await lookup("status=unsubscribed")).result.rows[0];
    expect(former.memberships[0].unsubscribedAt).toBe(stamp);
    expect(former.memberships[1].status).toBe("active");
  });
  test("paginates by distinct address and clamps page numbers", async () => {
    const { lookup, facts } = await setup();
    const batch = await Promise.all(Array.from({ length: 48 }, (_,i) => reader("more"+i+"@example.test")));
    for (const r of batch) await saveNewsletterSubscriber(facts, r, { skipIndex: true });
    await mergeNewsletterSubscriberIndex(facts, batch);
    const first = (await lookup("page=-1")).result;
    const last = (await lookup("page=999")).result;
    expect(first.rows).toHaveLength(50);
    expect(first.page).toBe(1);
    expect(last.rows).toHaveLength(2);
    expect(last.page).toBe(2);
    expect(new Set([...first.rows, ...last.rows].map((r) => r.id)).size).toBe(52);
  });
  test("list and detail are private, anonymous GET and POST are refused", async () => {
    const { list, post, lookup, detail, pair } = await setup();
    const form = removal((await lookup()).result.rows);
    for (const response of [await list(url, false).catch(asResponse), await post(form, host, false).catch(asResponse)]) {
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toContain("/admin/login");
      expect(await response.text()).not.toContain("@");
    }
    for (const response of [await list(), await detail(pair.id)]) {
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(await response.text()).toContain(pair.email);
    }
    expect((await lookup()).stats.total).toBe(4);
  });
});

describe("Subscriber selection and removal", () => {
  test("a full page of dual memberships removes only the 50 reviewed addresses", async () => {
    const { storage, facts, lookup, post } = await setup();
    const added = await Promise.all(Array.from({ length: 51 }, (_, n) =>
      reader("page-" + String(n).padStart(2, "0") + "@example.test")));
    for (const list of [storage, facts]) {
      for (const record of added) await saveNewsletterSubscriber(list, record, { skipIndex: true });
      await mergeNewsletterSubscriberIndex(list, added);
    }
    const page = await lookup("q=page-&list=both");
    const second = await lookup("q=page-&list=both&page=2");
    expect(page.result.rows.length).toBe(50);
    const selected = removal(page.result.rows);
    expect(removalSelection(selected, storage)).toHaveLength(100);
    expect((await new Response(selected).arrayBuffer()).byteLength).toBeLessThan(32_768);
    const result = await post(selected);
    expect(result.status).toBe(200);
    expect((await result.json()).message).toContain("100 suscripciones de 50 direcciones");
    expect((await lookup("q=page-")).result.rows).toEqual(second.result.rows);
    expect((await lookup()).stats).toMatchObject({ total: 5, active: 4, both: 2 });
  });
  test("same origin and affirmative confirmation are required before writing", async () => {
    const { lookup, post, bucket } = await setup();
    const form = removal((await lookup()).result.rows);
    const before = [...bucket.objects.entries()];
    expect((await post(form, "https://other.example.test")).status).toBe(403);
    expect((await post(form, "")).status).toBe(403);
    form.delete("confirmed");
    expect((await post(form)).status).toBe(400);
    expect([...bucket.objects.entries()]).toEqual(before);
  });
  test("rejects mismatched scopes, duplicates, malformed revisions and over 50 addresses", async () => {
    const { lookup, storage } = await setup();
    const pair = (await lookup("list=both")).result.rows;
    const form = removal(pair);
    form.set("scope", "facts");
    expect(removalSelection(form, storage)).toBeNull();
    form.delete("blog");
    const id = String(form.get("facts"));
    form.append("facts", id);
    expect(removalSelection(form, storage)).toBeNull();
    form.set("facts", "wrong");
    expect(removalSelection(form, storage)).toBeNull();
    form.delete("facts");
    for (let i=0; i<51; i++) form.append("facts", i.toString(16).padStart(64,"0")+"."+"b".repeat(64));
    expect(removalSelection(form, storage)).toBeNull();
  });
  test("removing one membership leaves the other byte-for-byte unchanged", async () => {
    const { storage, facts, lookup, post, pair, bucket, detail } = await setup();
    const before = await getNewsletterSubscriber(storage, pair.id);
    const response = await post(removal((await lookup("list=both")).result.rows, "facts"));
    expect(response.status).toBe(200);
    expect((await response.json()).message).toContain("1 suscripción");
    expect(await getNewsletterSubscriber(storage, pair.id)).toEqual(before);
    expect(await getNewsletterSubscriber(facts, pair.id)).toBeNull();
    expect((await lookup()).stats).toMatchObject({ total: 4, active: 3, both: 0 });
    const data = await (await detail(pair.id)).json();
    expect(data.reader).toBeNull();
    expect(data.blog?.email.toLowerCase()).toBe(pair.email);
    const marked = [...bucket.objects].find(([k]) => k.endsWith(pair.id+".json") && k.includes("complex-facts"))![1];
    expect(Object.keys(JSON.parse(marked.body)).sort()).toEqual(["removed","removedAt"]);
  });
  test("bulk removal affects only the exact selection, survives index rebuilds and replay is harmless", async () => {
    const { lookup, post, storage, facts, bucket, pair, former, detail } = await setup();
    const form = removal((await lookup()).result.rows.filter((r) => [pair.id, former.id].includes(r.id)));
    expect((await post(form)).status).toBe(200);
    expect((await post(form)).status).toBe(409);
    expect((await detail(pair.id).catch(asResponse)).status).toBe(404);
    for (const key of [...bucket.objects.keys()]) if (key.includes("/indexes/")) await bucket.delete(key);
    expect((await listNewsletterSubscribers(storage)).map((r) => r.email)).toEqual(["ana+tag@example.test"]);
    expect((await listNewsletterSubscribers(facts)).map((r) => r.email)).toEqual(["pending@example.test"]);
    expect(JSON.stringify([...bucket.objects])).not.toContain("former@example.test");
  });
  test("a change since the preview prevents any write across the entire selection", async () => {
    const { lookup, post, storage, facts, pair } = await setup();
    const form = removal((await lookup()).result.rows);
    await unsubscribeNewsletterSubscriber({ storage, id: pair.id });
    expect((await post(form)).status).toBe(409);
    expect((await getNewsletterSubscriber(facts, pair.id))?.status).toBe("active");
    expect((await lookup()).stats.total).toBe(4);
  });
  test("a concurrent update between the checks and write is not overwritten; a partial result is reported", async () => {
    const { bucket, lookup, post, pair, facts, storage } = await setup();
    const put = bucket.put.bind(bucket);
    const form = removal((await lookup("list=both")).result.rows);
    let injected = false;
    bucket.put = async (key, data, options) => {
      if (!injected && key.includes("complex-facts") && key.endsWith(pair.id + ".json")) {
        injected = true;
        await put(key, JSON.stringify({ ...pair, locale:"en" }));
      }
      return put(key, data, options);
    };
    const response = await post(form);
    expect(response.status).toBe(409);
    expect((await response.json()).message).toContain("1 de 2");
    expect((await getNewsletterSubscriber(facts, pair.id))?.locale).toBe("en");
    expect(await getNewsletterSubscriber(storage, pair.id)).toBeNull();
    expect((await lookup("list=facts&locale=en")).result.total).toBe(1);
  });
  test("a concurrent signup is retained when the index is updated", async () => {
    const { storage, lookup, post, bucket } = await setup();
    const put = bucket.put.bind(bucket);
    let injected = false;
    bucket.put = async (key, data, options) => {
      if (!injected && key.includes("/newsletter/indexes/")) {
        injected = true;
        await saveNewsletterSubscriber(storage, await reader("during@example.test"));
      }
      return put(key, data, options);
    };
    expect((await post(removal((await lookup("list=both")).result.rows, "blog"))).status).toBe(200);
    expect((await lookup("q=during")).result.total).toBe(1);
    expect((await lookup("list=both")).result.total).toBe(0);
  });
});

describe("Suppression and opt-in", () => {
  test("a preference link from before deletion never gives access to a new enrollment", async () => {
    const { storage, facts, pair } = await setup();
    const config = resolveComplexFactsNewsletterConfig({ cloudflare: { env: {
      NEWSLETTER_TOKEN_SECRET: "test-only-complex-facts-management-00001",
    } } }, new Request(host));
    const earlier = new Date(Date.now() - 20000);
    const later = new Date(Date.now() + 20000);
    const link = async (now: Date) => new URL(await complexFactsManageUrl({ config, subscriberId: pair.id, now })).searchParams.get("token")!;
    const before = await link(earlier);
    const inspect = (token: string) => inspectComplexFactsManageToken({ storage, config, token, now: later });
    expect((await inspect(before))?.email).toBe(pair.email);
    await removeNewsletterSubscribers([{ storage:facts, id:pair.id, revision:await subscriberRevision(pair) }]);
    expect(await inspect(before)).toBeNull();
    await prepareNewsletterSubscription({ storage:facts, id:pair.id, email:pair.email, locale:"es", source:"new", now:later });
    expect(await inspect(before)).toBeNull();
    expect((await inspect(await link(later)))?.email).toBe(pair.email);
  });
  test("deleted addresses do not return on reimport or stale updates, even if they had opted out", async () => {
    const { storage, facts, lookup, former, post } = await setup();
    const form = removal((await lookup("status=unsubscribed")).result.rows, "facts");
    expect((await post(form)).status).toBe(200);
    await expect(saveNewsletterSubscriber(facts, former)).rejects.toThrow();
    await mergeNewsletterSubscriberIndex(facts, [former]);
    const csv = "Email,Start date,Subscription source (free)\n"+former.email+",2025-11-02T00:00:00Z,archive";
    await importNewsletterSubscriberCsv({ storage:facts, locale:"en", csv });
    expect(await getNewsletterSubscriber(facts, former.id)).toBeNull();
    const prepared = await prepareNewsletterSubscription({ storage:facts, id:former.id, email:former.email, locale:"es",source:"new" });
    expect(prepared.subscriber.status).toBe("pending");
    expect(prepared.subscriber.name).toBeUndefined();
    await importNewsletterSubscriberCsv({ storage:facts, locale:"en", csv });
    expect((await getNewsletterSubscriber(facts, former.id))?.status).toBe("pending");
    await importComplexFactsUnsubscribes({
      storage,
      csv:"Email,Unsubscribed at\n"+former.email+",2026-12-01T10:00:00.000Z",
    });
    expect((await getNewsletterSubscriber(facts,former.id))?.status).toBe("unsubscribed");
  });
  test("single-list confirmation cannot accept a joint pending request, even with the same timestamp", async () => {
    const { storage } = await setup();
    const now = new Date();
    const config = resolveNewsletterConfig({ cloudflare: { env: {
      NEWSLETTER_FROM_EMAIL: "news@example.test", NEWSLETTER_TOKEN_SECRET:"test-only-credential-simulated-123456", RESEND_API_KEY:"fake-key",
    } } }, new Request(host));
    const email = "together@example.test", id = await newsletterSubscriberId(email);
    const token = await createNewsletterToken({ secret:config.tokenSecret, purpose:"confirm",subscriberId:id,now:now.getTime(),expiresInSeconds:72*3600 });
    await prepareNewsletterSubscription({storage, id, email, source:"form", locale:"es", flow:"combined", now});
    expect((await confirmNewsletterToken({storage, config, token, now})).result).toBe("invalid");
    expect((await getNewsletterSubscriber(storage, id))?.status).toBe("pending");
  });
  test("removal allows only a new request and rejects the previous confirmation link", async () => {
    const { storage } = await setup();
    const config = resolveNewsletterConfig({ cloudflare:{env:{
      NEWSLETTER_FROM_EMAIL: "news@example.test", NEWSLETTER_TOKEN_SECRET:"test-only-credential-simulated-123456", RESEND_API_KEY:"fake-key",
    } } }, new Request(host));
    const now = new Date();
    const email = "new@example.test", id = await newsletterSubscriberId(email);
    const common = {storage,id,email,source:"new",locale:"es" as const};
    const request = await prepareNewsletterSubscription({...common,now});
    const old = await createNewsletterToken({ secret:config.tokenSecret, purpose:"confirm",subscriberId:id,now:now.getTime(),expiresInSeconds:72*3600 });
    expect(await removeNewsletterSubscribers([{storage,id,revision:await subscriberRevision(request.subscriber)}])).toEqual({removed:1,stale:false});
    const later = new Date(now.getTime()+1000);
    await prepareNewsletterSubscription({...common,now:later});
    expect((await confirmNewsletterToken({storage,config,token:old,now:later})).result).toBe("invalid");
    const recent = await createNewsletterToken({secret:config.tokenSecret,purpose:"confirm",subscriberId:id,now:later.getTime(),expiresInSeconds:72*3600});
    expect((await confirmNewsletterToken({storage,config,token:recent,now:later})).result).toBe("confirmed");
  });
});
