/**
 * Complex Facts audience: signup language and open permission, manage links,
 * abuse limits, the SES campaign contract, open pixel and admin helpers.
 * Fake data only: in-memory storage, fake signer, fake fetch. No email is
 * sent and no R2, AWS or DNS resource is touched.
 */
import { describe, expect, test } from "bun:test";
import type { FileInfo, StorageAdapter } from "~/lib/content-engine";
import {
  complexFactsCampaignId,
  complexFactsCampaignStats,
  complexFactsOpenPixelUrl,
  complexFactsReaderHistory,
  complexFactsRecipientLinks,
  createComplexFactsCampaign,
  finishComplexFactsCampaign,
  getComplexFactsCampaign,
  listComplexFactsCampaigns,
  recordComplexFactsCampaignAccepted,
  trackComplexFactsOpen,
} from "~/lib/complex-facts/campaigns.server";
import {
  inspectComplexFactsManageToken,
  requestComplexFactsManageLink,
  searchComplexFactsReaders,
  unsubscribeComplexFactsReader,
  updateComplexFactsReader,
} from "~/lib/complex-facts/manage.server";
import {
  complexFactsManageUrl,
  confirmComplexFactsToken,
  confirmComplexFactsTokenDetailed,
  requestComplexFactsSubscription,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import { readerDate } from "~/lib/complex-facts/reader-admin";
import { importComplexFactsSubscribers } from "~/lib/complex-facts/subscribers.server";
import type { ComplexFactsSesSigner } from "~/lib/complex-facts/ses.server";
import {
  getComplexFactsSettings,
  setComplexFactsOpenTracking,
  type ComplexFactsSubscriber,
} from "~/lib/complex-facts/settings.server";
import {
  COMPLEX_FACTS_LIMITS,
  ComplexFactsRateLimitedError,
  complexFactsClientAddress,
  complexFactsMonthlyEmailKey,
  complexFactsMonthlyEmailUsage,
  reserveComplexFactsEmailSlot,
  reserveComplexFactsMonthlyEmail,
  throttleComplexFactsClient,
} from "~/lib/complex-facts/throttle.server";
import { isValidComplexFactsSlug } from "~/lib/complex-facts/issue-import";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import {
  confirmNewsletterSubscriber,
  getNewsletterSubscriber,
  prepareNewsletterSubscription,
  saveNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";

class MemoryStorage implements StorageAdapter {
  files = new Map<string, string | ArrayBuffer>();
  private versions = new Map<string, string>();
  private nextVersion = 1;
  async list(prefix: string): Promise<FileInfo[]> {
    const base = prefix.replace(/\/$/, "");
    const children = new Map<string, FileInfo>();
    for (const [key, value] of this.files) {
      if (!key.startsWith(`${base}/`)) continue;
      const [head, ...tail] = key.slice(base.length + 1).split("/");
      children.set(`${base}/${head}`, {
        name: head,
        path: `${base}/${head}`,
        size: typeof value === "string" ? value.length : value.byteLength,
        lastModified: new Date("2026-12-01T10:00:00.000Z"),
        isDirectory: tail.length > 0,
      });
    }
    return [...children.values()];
  }
  async listRecursive(prefix: string): Promise<FileInfo[]> {
    return [...this.files.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({
      name: key.split("/").pop() || key,
      path: key,
      size: typeof value === "string" ? value.length : value.byteLength,
      lastModified: new Date("2026-12-01T10:00:00.000Z"),
      isDirectory: false,
    }));
  }
  async get(key: string): Promise<ArrayBuffer | null> {
    const value = this.files.get(key);
    if (value === undefined) return null;
    return typeof value === "string" ? new TextEncoder().encode(value).buffer : value;
  }
  async getText(key: string): Promise<string | null> {
    const value = this.files.get(key);
    if (value === undefined) return null;
    return typeof value === "string" ? value : new TextDecoder().decode(value);
  }
  async put(key: string, data: ArrayBuffer | string): Promise<void> {
    this.files.set(key, data);
    this.versions.set(key, String(this.nextVersion++));
  }
  async getVersionedText(key: string) {
    return { text: await this.getText(key), version: this.versions.get(key) || null };
  }
  async putTextIfVersion(key: string, data: string, version: string | null) {
    if ((this.versions.get(key) || null) !== version) return false;
    await this.put(key, data);
    return true;
  }
  async delete(key: string): Promise<void> {
    this.files.delete(key);
    this.versions.delete(key);
  }
  async deleteDirectory(prefix: string) {
    const keys = [...this.files.keys()].filter((key) => key.startsWith(prefix));
    keys.forEach((key) => this.files.delete(key));
    return { deleted: keys.length };
  }
  async exists(key: string): Promise<boolean> {
    return this.files.has(key);
  }
  async move(from: string, to: string): Promise<void> {
    const value = this.files.get(from);
    if (value === undefined) throw new Error("Missing source.");
    this.files.set(to, value);
    this.files.delete(from);
  }
  async copy(from: string, to: string): Promise<void> {
    const value = this.files.get(from);
    if (value === undefined) throw new Error("Missing source.");
    this.files.set(to, value);
  }
  async getSignedUrl(key: string): Promise<string> {
    return `memory://${key}`;
  }
}

const PREFIX = ".victopress/newsletters/complex-facts/";
const SECRET = "test-secret-with-at-least-32-characters!!";
const contextWith = (vars: Record<string, string>) => ({ cloudflare: { env: vars } });
const request = new Request("https://photos.victoriano.me/api/v1/complex-facts/subscribe");
const vars = {
  COMPLEX_FACTS_TOKEN_SECRET: SECRET,
  PUBLIC_NEWSLETTER_URL: "https://photos.victoriano.me",
  COMPLEX_FACTS_EMAIL_ENABLED: "true",
  COMPLEX_FACTS_EMAIL_PROVIDER: "ses",
  COMPLEX_FACTS_SES_REGION: "eu-central-1",
  COMPLEX_FACTS_SES_ACCESS_KEY_ID: "AKIDEXAMPLE",
  COMPLEX_FACTS_SES_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  COMPLEX_FACTS_FROM_EMAIL: "Victoriano Izquierdo <facts@victoriano.me>",
};
const config = () => resolveComplexFactsNewsletterConfig(contextWith(vars), request);
const fakeSigner: ComplexFactsSesSigner = async (req) => ({
  url: req.url,
  method: req.method,
  headers: { ...req.headers, authorization: "AWS4-HMAC-SHA256 fake" },
  body: req.body,
});
function recordingFetch() {
  const calls: Array<{ url: string; body: Record<string, any> }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ MessageId: "fake" }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, impl };
}
const tokenFrom = (url: string) => new URL(url).searchParams.get("token") || "";
const NOW = new Date("2026-12-20T10:00:00.000Z");

async function activeReader(
  storage: MemoryStorage,
  email: string,
  extra: Partial<ComplexFactsSubscriber> = {},
) {
  const scoped = complexFactsNewsletterStorage(storage);
  const id = await newsletterSubscriberId(email);
  await prepareNewsletterSubscription({ storage: scoped, id, email, locale: "es", source: "test", now: NOW });
  const active = await confirmNewsletterSubscriber({ storage: scoped, id, now: NOW });
  if (Object.keys(extra).length) await saveNewsletterSubscriber(scoped, { ...active!, ...extra } as ComplexFactsSubscriber);
  return id;
}

function onlyFactsKeys(storage: MemoryStorage) {
  for (const key of storage.files.keys()) expect(key.startsWith(PREFIX)).toBe(true);
}

describe("signup language and open permission", () => {
  test("English signup: measurement is never taken from the signup, only chosen when confirming", async () => {
    const storage = new MemoryStorage();
    const fake = recordingFetch();
    await requestComplexFactsSubscription({
      storage, config: config(), email: "reader@example.com", source: "test",
      locale: "en", fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    });
    const id = await newsletterSubscriberId("reader@example.com");
    const scoped = complexFactsNewsletterStorage(storage);
    let record = await getNewsletterSubscriber(scoped, id) as ComplexFactsSubscriber;
    expect(record.locale).toBe("en");
    expect(record.openTracking).toBe("denied");
    const body = fake.calls[0].body;
    expect(body.Content.Simple.Subject.Data).toBe("Confirm your Complex Facts subscription");
    expect(String(body.Content.Simple.Body.Html.Data)).toContain('lang="en"');
    expect(String(body.Content.Simple.Body.Text.Data)).not.toContain("measure");
    const token = decodeURIComponent(String(body.Content.Simple.Body.Html.Data).match(/token=([^"&<]+)/)?.[1] || "");
    expect(await confirmComplexFactsTokenDetailed({ storage, config: config(), token, openTracking: true, now: NOW })).toEqual({ result: "confirmed", locale: "en" });
    record = await getNewsletterSubscriber(scoped, id) as ComplexFactsSubscriber;
    expect(record.status).toBe("active");
    expect(record.openTracking).toBe("granted");
    onlyFactsKeys(storage);
  });

  test("default is Spanish and no permission; active readers cannot be changed by a third party", async () => {
    const storage = new MemoryStorage();
    const fake = recordingFetch();
    await requestComplexFactsSubscription({
      storage, config: config(), email: "lector@example.com", source: "test",
      fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    });
    const id = await newsletterSubscriberId("lector@example.com");
    const scoped = complexFactsNewsletterStorage(storage);
    let record = await getNewsletterSubscriber(scoped, id) as ComplexFactsSubscriber;
    expect(record.locale).toBe("es");
    expect(record.openTracking).toBe("denied");
    expect(fake.calls[0].body.Content.Simple.Subject.Data).toBe("Confirma tu suscripción a Complex Facts");
    await confirmNewsletterSubscriber({ storage: scoped, id, now: NOW });

    const second = await requestComplexFactsSubscription({
      storage, config: config(), email: "lector@example.com", source: "test",
      locale: "en", fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    });
    expect(second).toEqual({ accepted: true, confirmationSent: false });
    record = await getNewsletterSubscriber(scoped, id) as ComplexFactsSubscriber;
    expect(record.locale).toBe("es");
    expect(record.openTracking).toBe("denied");
    expect(fake.calls).toHaveLength(1);
  });
});

describe("manage link", () => {
  test("sent only to active readers, with cooldown, and never valid as another token", async () => {
    const storage = new MemoryStorage();
    const cfg = config();
    const id = await activeReader(storage, "activo@example.com");
    const fake = recordingFetch();

    expect(await requestComplexFactsManageLink({
      storage, config: cfg, email: "nadie@example.com", fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    })).toEqual({ sent: false });
    expect(fake.calls).toHaveLength(0);

    expect(await requestComplexFactsManageLink({
      storage, config: cfg, email: "Activo@Example.com", fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    })).toEqual({ sent: true });
    expect(await requestComplexFactsManageLink({
      storage, config: cfg, email: "activo@example.com", fetchImpl: fake.impl, sesSigner: fakeSigner,
      now: new Date(NOW.getTime() + 60_000),
    })).toEqual({ sent: false });
    expect(fake.calls).toHaveLength(1);

    const html = String(fake.calls[0].body.Content.Simple.Body.Html.Data);
    const token = decodeURIComponent(html.match(/manage\?token=([^"&<]+)/)?.[1] || "");
    expect((await inspectComplexFactsManageToken({ storage, config: cfg, token, now: NOW }))?.id).toBe(id);
    // Expires after 24 hours.
    expect(await inspectComplexFactsManageToken({
      storage, config: cfg, token, now: new Date(NOW.getTime() + 25 * 3600_000),
    })).toBeNull();
    // A manage token is not a confirmation token.
    expect(await confirmComplexFactsToken({ storage, config: cfg, token, now: NOW })).toBe("invalid");
  });

  test("pending readers get nothing", async () => {
    const storage = new MemoryStorage();
    const scoped = complexFactsNewsletterStorage(storage);
    const id = await newsletterSubscriberId("pendiente@example.com");
    await prepareNewsletterSubscription({ storage: scoped, id, email: "pendiente@example.com", locale: "es", source: "test", now: NOW });
    const fake = recordingFetch();
    expect(await requestComplexFactsManageLink({
      storage, config: config(), email: "pendiente@example.com", fetchImpl: fake.impl, sesSigner: fakeSigner, now: NOW,
    })).toEqual({ sent: false });
    expect(fake.calls).toHaveLength(0);
  });

  test("language and permission updates; withdrawing deletes measured opens", async () => {
    const storage = new MemoryStorage();
    const cfg = config();
    const id = await activeReader(storage, "a@example.com", { openTracking: "granted" });
    await setComplexFactsOpenTracking({ storage, enabled: true, now: NOW });
    const campaign = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "es", subject: "Número 4", now: NOW });
    const pixel = await complexFactsOpenPixelUrl({ storage, config: cfg, campaignId: campaign.id, subscriberId: id, now: NOW });
    expect(pixel).not.toBeNull();
    await recordComplexFactsCampaignAccepted({ storage, campaignId: campaign.id, accepted: [{ subscriberId: id, tracked: true }], now: NOW });
    expect(await trackComplexFactsOpen({ storage, config: cfg, token: tokenFrom(pixel!), now: NOW })).toBe(true);
    expect((await complexFactsCampaignStats(storage, (await getComplexFactsCampaign(storage, campaign.id))!)).uniqueOpens).toBe(1);

    const updated = await updateComplexFactsReader({ storage, subscriberId: id, locale: "en", openTracking: "denied", now: NOW });
    expect(updated?.locale).toBe("en");
    expect(updated?.openTracking).toBe("denied");
    expect([...storage.files.keys()].some((key) => key.includes("/opens/"))).toBe(false);
    expect(await trackComplexFactsOpen({ storage, config: cfg, token: tokenFrom(pixel!), now: NOW })).toBe(false);
    expect(await complexFactsOpenPixelUrl({ storage, config: cfg, campaignId: campaign.id, subscriberId: id })).toBeNull();

    const gone = await unsubscribeComplexFactsReader({ storage, subscriberId: id, now: NOW });
    expect(gone?.status).toBe("unsubscribed");
    onlyFactsKeys(storage);
  });

  test("manage URL from the helper opens the manage page token", async () => {
    const storage = new MemoryStorage();
    const id = await activeReader(storage, "b@example.com");
    const url = await complexFactsManageUrl({ config: config(), subscriberId: id, now: NOW });
    expect(url.startsWith("https://photos.victoriano.me/complex-facts/newsletter/manage?token=")).toBe(true);
    expect((await inspectComplexFactsManageToken({ storage, config: config(), token: tokenFrom(url), now: NOW }))?.id).toBe(id);
  });
});

describe("abuse limits", () => {
  test("per-client limit, hashed keys only", async () => {
    const storage = new MemoryStorage();
    for (let index = 0; index < COMPLEX_FACTS_LIMITS.requestsPerClientPerHour; index += 1) {
      await throttleComplexFactsClient({ storage, secret: SECRET, address: "203.0.113.7", now: NOW });
    }
    await expect(throttleComplexFactsClient({ storage, secret: SECRET, address: "203.0.113.7", now: NOW }))
      .rejects.toBeInstanceOf(ComplexFactsRateLimitedError);
    await throttleComplexFactsClient({ storage, secret: SECRET, address: "203.0.113.8", now: NOW });
    await throttleComplexFactsClient({
      storage, secret: SECRET, address: "203.0.113.7", now: new Date(NOW.getTime() + 3600_000),
    });
    for (const [key, value] of storage.files) {
      expect(key).not.toContain("203.0.113");
      expect(String(value)).not.toContain("203.0.113");
    }
    onlyFactsKeys(storage);
  });

  test("global email cap", async () => {
    const storage = new MemoryStorage();
    for (let index = 0; index < COMPLEX_FACTS_LIMITS.emailsPerHour; index += 1) {
      expect(await reserveComplexFactsEmailSlot({ storage, now: NOW })).toBe(true);
    }
    expect(await reserveComplexFactsEmailSlot({ storage, now: NOW })).toBe(false);
  });

  test("forwarded client address needs the proxy secret", () => {
    const proxy = "proxy-secret-with-at-least-32-characters";
    const headers = {
      "cf-connecting-ip": "198.51.100.1",
      "x-complex-facts-client-ip": "203.0.113.9",
      "x-complex-facts-proxy-key": proxy,
    };
    const req = new Request("https://photos.victoriano.me/x", { headers });
    expect(complexFactsClientAddress(req, "")).toBe("198.51.100.1");
    expect(complexFactsClientAddress(req, "another-secret-with-at-least-32-chars!")).toBe("198.51.100.1");
    expect(complexFactsClientAddress(req, proxy)).toBe("203.0.113.9");
  });
});

describe("SES campaign contract", () => {
  test("ids are deterministic and campaigns idempotent", async () => {
    const storage = new MemoryStorage();
    const id = await complexFactsCampaignId({ issueSlug: "numero-04", locale: "en" });
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(await complexFactsCampaignId({ issueSlug: "numero-04", locale: "es" })).not.toBe(id);
    const first = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "en", subject: "Issue 4", now: NOW });
    const again = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "en", subject: "Other", now: NOW });
    expect(first.id).toBe(id);
    expect(again.subject).toBe("Issue 4");
    expect(first.openTracking).toBe(false);
    expect(storage.files.has(`${PREFIX}campaigns/${id}.json`)).toBe(true);
    await expect(complexFactsCampaignId({ issueSlug: "../x", locale: "es" })).rejects.toThrow();
  });

  test("pixel only with global switch, campaign switch and reader permission", async () => {
    const storage = new MemoryStorage();
    const cfg = config();
    const yes = await activeReader(storage, "si@example.com", { openTracking: "granted" });
    const no = await activeReader(storage, "no@example.com");
    const off = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "es", subject: "N4", label: "off", now: NOW });
    expect(await complexFactsOpenPixelUrl({ storage, config: cfg, campaignId: off.id, subscriberId: yes })).toBeNull();

    await setComplexFactsOpenTracking({ storage, enabled: true, now: NOW });
    expect((await getComplexFactsSettings(storage)).openTracking.enabled).toBe(true);
    // Campaign created while tracking was off stays untracked.
    expect(await complexFactsOpenPixelUrl({ storage, config: cfg, campaignId: off.id, subscriberId: yes })).toBeNull();

    const on = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "es", subject: "N4", now: NOW });
    const links = await complexFactsRecipientLinks({ storage, config: cfg, campaignId: on.id, subscriberId: yes });
    expect(links.openPixelUrl).toContain("/complex-facts/newsletter/open.gif?token=");
    expect(links.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(links.manageUrl).toContain("/complex-facts/newsletter/manage?token=");
    const noLinks = await complexFactsRecipientLinks({ storage, config: cfg, campaignId: on.id, subscriberId: no });
    expect(noLinks.openPixelUrl).toBeNull();

    // Accepted + tracked bookkeeping.
    await recordComplexFactsCampaignAccepted({
      storage, campaignId: on.id, now: NOW,
      accepted: [
        { subscriberId: yes, tracked: true, messageId: "fake-message-1" },
        { subscriberId: no, tracked: false },
      ],
    });
    // Pixel for a non-consenting reader forged with a valid open token does nothing.
    const forged = (await complexFactsOpenPixelUrl({ storage, config: cfg, campaignId: on.id, subscriberId: yes }))!
      .replace(/token=.*/, "token=bad");
    expect(await trackComplexFactsOpen({ storage, config: cfg, token: tokenFrom(forged), now: NOW })).toBe(false);

    const token = tokenFrom(links.openPixelUrl!);
    expect(await trackComplexFactsOpen({ storage, config: cfg, token, now: NOW })).toBe(true);
    await trackComplexFactsOpen({ storage, config: cfg, token, now: new Date(NOW.getTime() + 2 * 3600_000) });
    const finished = await finishComplexFactsCampaign({ storage, campaignId: on.id, status: "sent", failedCount: 0, now: NOW });
    expect(finished.sentAt).toBe(NOW.toISOString());
    const stats = await complexFactsCampaignStats(storage, finished);
    expect(stats).toMatchObject({ accepted: 2, tracked: 1, uniqueOpens: 1, totalOpens: 2, uniqueOpenRate: 1 });

    // Global switch off: nothing new is recorded.
    await setComplexFactsOpenTracking({ storage, enabled: false, now: NOW });
    expect(await trackComplexFactsOpen({ storage, config: cfg, token, now: new Date(NOW.getTime() + 5 * 3600_000) })).toBe(false);

    const history = await complexFactsReaderHistory({ storage, subscriberId: yes, includeOpens: true });
    expect(history).toHaveLength(1);
    expect(history[0].open?.openCount).toBe(2);
    const hidden = await complexFactsReaderHistory({ storage, subscriberId: no, includeOpens: false });
    expect(hidden[0].open).toBeNull();

    expect((await listComplexFactsCampaigns(storage)).map((c) => c.label).sort()).toEqual(["main", "off"]);
    // Campaign and open files hold ids only, never addresses.
    for (const [key, value] of storage.files) {
      if (key.includes("/campaigns/") || key.includes("/opens/")) expect(String(value)).not.toContain("@");
    }
    onlyFactsKeys(storage);
  });

  test("rejects invalid recipient ids", async () => {
    const storage = new MemoryStorage();
    const campaign = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "es", subject: "N4", now: NOW });
    await expect(recordComplexFactsCampaignAccepted({
      storage, campaignId: campaign.id, accepted: [{ subscriberId: "lector@example.com" }],
    })).rejects.toThrow();
  });
});

describe("admin helpers", () => {
  test("admin search returns complete addresses only for the selected page and filters", async () => {
    const storage = new MemoryStorage();
    for (let index = 0; index < 25; index += 1) {
      await activeReader(storage, `lector${index}@example.com`, index % 2 ? { locale: "en" } : {});
    }
    const page1 = await searchComplexFactsReaders({ storage, pageSize: 10 });
    expect(page1.total).toBe(25);
    expect(page1.pages).toBe(3);
    expect(page1.rows).toHaveLength(10);
    expect(page1.rows.every((row) => /^lector\d+@example\.com$/.test(row.email))).toBe(true);
    const page2 = await searchComplexFactsReaders({ storage, pageSize: 10, page: 2 });
    for (const row of page2.rows) expect(JSON.stringify(page1)).not.toContain(row.email);
    const english = await searchComplexFactsReaders({ storage, locale: "en", pageSize: 50 });
    expect(english.total).toBe(12);
    const one = await searchComplexFactsReaders({ storage, query: "lector7@" });
    expect(one.total).toBe(1);
    expect(one.rows[0].email).toBe("lector7@example.com");
    expect(JSON.stringify(one)).not.toContain("lector8@example.com");
    const none = await searchComplexFactsReaders({ storage, status: "unsubscribed" });
    expect(none.total).toBe(0);
  });

  test("admin distinguishes real opt-out dates, missing import dates and later reactivations", async () => {
    const storage = new MemoryStorage();
    const signup = "2024-01-03T11:00:00.000Z";
    const optOut = "2026-07-12T22:04:59.000Z";
    await importComplexFactsSubscribers({
      storage,
      subscribersCsv: "Email,Start date,Subscription source (free)\nfecha@example.com," + signup + ",substack\n",
      unsubscribedCsv: "Email,Unsubscribed at\nfecha@example.com," + optOut + "\ndesconocida@example.com,\n",
      now: NOW,
    });
    const nativeId = await activeReader(storage, "directa@example.com");
    await unsubscribeComplexFactsReader({ storage, subscriberId: nativeId, now: NOW });
    const undatedId = await activeReader(storage, "importada@example.com", {
      status: "unsubscribed", source: "complexfacts.substack.com", importedFrom: "substack",
      importedAt: NOW.toISOString(), unsubscribedAt: NOW.toISOString(),
    });
    const { rows } = await searchComplexFactsReaders({ storage, status: "unsubscribed" });
    expect(rows.find(row => row.id === nativeId)?.unsubscribedAt).toBe(NOW.toISOString());
    expect(rows.find(row => row.id === undatedId)?.unsubscribedAt).toBeNull();
    const dated = rows.find(row => row.email === "fecha@example.com")!;
    const missing = rows.find(row => row.email === "desconocida@example.com")!;
    expect(dated.createdAt).toBe(signup);
    expect(dated.unsubscribedAt).toBe(optOut);
    expect(readerDate(dated.unsubscribedAt)).toBe("2026-07-13");
    expect(readerDate("2026-12-29T23:10:00.000Z")).toBe("2026-12-30");
    expect(missing.createdAt).toBeNull();
    expect(missing.unsubscribedAt).toBeNull();
    expect(readerDate(missing.unsubscribedAt)).toBe("Sin fecha");
    expect(readerDate("invalid")).toBe("Sin fecha");
    for (const status of ["active", "pending"] as const) {
      await activeReader(storage, status + "@example.com", { status, unsubscribedAt: optOut });
      const current = await searchComplexFactsReaders({ storage, status });
      expect(current.rows[0].unsubscribedAt).toBeNull();
    }
    onlyFactsKeys(storage);
  });

  test("Substack import defaults to Spanish and a repeat import preserves an English choice", async () => {
    const storage = new MemoryStorage();
    const subscribersCsv = "Email,Start date,Subscription source (free)\nidioma@example.com,2024-01-03T11:00:00.000Z,substack\n";
    await importComplexFactsSubscribers({ storage, subscribersCsv, now: NOW });
    const { rows } = await searchComplexFactsReaders({ storage });
    expect(rows[0].locale).toBe("es");
    await updateComplexFactsReader({ storage, subscriberId: rows[0].id, locale: "en", now: NOW });
    await importComplexFactsSubscribers({ storage, subscribersCsv, now: NOW });
    const again = await searchComplexFactsReaders({ storage });
    expect(again.rows[0].locale).toBe("en");
    onlyFactsKeys(storage);
  });

  test("admin page names cannot become issue slugs", () => {
    expect(isValidComplexFactsSlug("subscribers")).toBe(false);
    expect(isValidComplexFactsSlug("campaigns")).toBe(false);
    expect(isValidComplexFactsSlug("numero-04")).toBe(true);
  });
});

describe("monthly transactional email budget (UTC calendar month)", () => {
  const monthlyKey = (month: string) =>
    `${PREFIX}${complexFactsMonthlyEmailKey(month).replace(".victopress/newsletter/", "")}`;
  async function presetMonthly(storage: MemoryStorage, month: string, count: number) {
    await storage.put(monthlyKey(month), JSON.stringify({ version: 1, month, count }));
  }
  const readMonthly = (storage: MemoryStorage, month: string) =>
    JSON.parse(String(storage.files.get(monthlyKey(month)))).count as number;

  test("1000 per month across signups and manage links, then closed until next UTC month", async () => {
    expect(COMPLEX_FACTS_LIMITS.emailsPerMonth).toBe(1000);
    const storage = new MemoryStorage();
    await presetMonthly(storage, "2026-12", 999);
    expect(await reserveComplexFactsMonthlyEmail({ storage, now: NOW })).toBe("reserved");
    expect(await reserveComplexFactsMonthlyEmail({ storage, now: NOW })).toBe("limit");
    expect(readMonthly(storage, "2026-12")).toBe(1000);
    // 2027-01-01T00:30 in Madrid is still December in UTC.
    expect(await reserveComplexFactsMonthlyEmail({ storage, now: new Date("2026-12-31T23:30:00.000Z") })).toBe("limit");
    expect(await reserveComplexFactsMonthlyEmail({ storage, now: new Date("2027-01-01T00:00:00.000Z") })).toBe("reserved");
    expect(readMonthly(storage, "2027-01")).toBe(1);
    expect(await complexFactsMonthlyEmailUsage(storage, NOW)).toEqual({ month: "2026-12", used: 1000, limit: 1000 });
    onlyFactsKeys(storage);

    // Both email paths stop, and nothing reaches SES.
    const { calls, impl } = recordingFetch();
    await expect(requestComplexFactsSubscription({
      storage, config: config(), email: "new-reader@example.test", source: "test",
      fetchImpl: impl, sesSigner: fakeSigner, now: NOW,
    })).rejects.toBeInstanceOf(ComplexFactsRateLimitedError);
    await activeReader(storage, "active-reader@example.test");
    await expect(requestComplexFactsManageLink({
      storage, config: config(), email: "active-reader@example.test",
      fetchImpl: impl, sesSigner: fakeSigner, now: NOW,
    })).rejects.toBeInstanceOf(ComplexFactsRateLimitedError);
    expect(calls).toHaveLength(0);
    expect(readMonthly(storage, "2026-12")).toBe(1000);
  });

  test("campaign helpers never touch the transactional budget", async () => {
    const storage = new MemoryStorage();
    await presetMonthly(storage, "2026-12", 1000);
    const campaign = await createComplexFactsCampaign({ storage, issueSlug: "numero-04", locale: "es", subject: "N.º 04", now: NOW });
    const reader = await activeReader(storage, "reader@example.test");
    await complexFactsRecipientLinks({ storage, config: config(), campaignId: campaign.id, subscriberId: reader });
    await recordComplexFactsCampaignAccepted({ storage, campaignId: campaign.id, accepted: [{ subscriberId: reader }], now: NOW });
    expect(readMonthly(storage, "2026-12")).toBe(1000);
  });

  test("conditional writes: concurrent requests never overshoot", async () => {
    const storage = new MemoryStorage();
    await presetMonthly(storage, "2026-12", 990);
    const results = await Promise.all(
      Array.from({ length: 30 }, () => reserveComplexFactsMonthlyEmail({ storage, now: NOW })),
    );
    const reserved = results.filter((result) => result === "reserved").length;
    expect(reserved).toBeLessThanOrEqual(10);
    expect(readMonthly(storage, "2026-12")).toBe(990 + reserved);
  });

  test("fails closed when the counter cannot be verified", async () => {
    // Store without conditional writes.
    const plain = new MemoryStorage() as MemoryStorage & Partial<StorageAdapter>;
    Object.assign(plain, { getVersionedText: undefined, putTextIfVersion: undefined });
    expect(await reserveComplexFactsMonthlyEmail({ storage: plain, now: NOW })).toBe("unverified");

    // Every counter reservation loses. Subscriber rows also use CAS, so leave
    // those writes functional to reach the budget check during a new signup.
    const contended = new MemoryStorage();
    const write = contended.putTextIfVersion.bind(contended);
    contended.putTextIfVersion = async (key, data, version) =>
      key === monthlyKey("2026-12") ? false : write(key, data, version);
    expect(await reserveComplexFactsMonthlyEmail({ storage: contended, now: NOW })).toBe("unverified");
    expect(await reserveComplexFactsEmailSlot({ storage: contended, now: NOW })).toBe(false);

    // Read error.
    const broken = new MemoryStorage();
    broken.getVersionedText = async () => { throw new Error("R2 down"); };
    expect(await reserveComplexFactsMonthlyEmail({ storage: broken, now: NOW })).toBe("unverified");

    // Write with an unknown outcome: not retried, counted as closed.
    const uncertain = new MemoryStorage();
    let writes = 0;
    uncertain.putTextIfVersion = async () => { writes += 1; throw new Error("timeout"); };
    expect(await reserveComplexFactsMonthlyEmail({ storage: uncertain, now: NOW })).toBe("unverified");
    expect(writes).toBe(1);

    // Corrupt or foreign counter.
    const corrupt = new MemoryStorage();
    await corrupt.put(monthlyKey("2026-12"), "{not json");
    expect(await reserveComplexFactsMonthlyEmail({ storage: corrupt, now: NOW })).toBe("unverified");
    await corrupt.put(monthlyKey("2026-12"), JSON.stringify({ version: 1, month: "2026-11", count: 0 }));
    expect(await reserveComplexFactsMonthlyEmail({ storage: corrupt, now: NOW })).toBe("unverified");

    // An unverifiable budget sends nothing for a new signup.
    const { calls, impl } = recordingFetch();
    await expect(requestComplexFactsSubscription({
      storage: contended, config: config(), email: "new-reader@example.test", source: "test",
      fetchImpl: impl, sesSigner: fakeSigner, now: NOW,
    })).rejects.toBeInstanceOf(ComplexFactsRateLimitedError);
    expect(calls).toHaveLength(0);
  });
});

/** Minimal R2 binding over a map, with etag conditional puts, for route tests. */
class FakeR2Bucket {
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

describe("routes stay neutral at the global limit", () => {
  test("subscribe and manage-link answer the same for listed and unlisted addresses", async () => {
    const { action: subscribe } = await import("~/routes/api.v1.complex-facts.subscribe");
    const { action: manageLink } = await import("~/routes/api.v1.complex-facts.manage-link");
    const bucket = new FakeR2Bucket();
    const context = { cloudflare: { env: { ...vars, CONTENT_BUCKET: bucket } } };
    const month = new Date().toISOString().slice(0, 7);
    const scopedKey = `${PREFIX}${complexFactsMonthlyEmailKey(month).replace(".victopress/newsletter/", "")}`;
    await bucket.put(scopedKey, JSON.stringify({ version: 1, month, count: COMPLEX_FACTS_LIMITS.emailsPerMonth }));

    const storage = new MemoryStorage();
    await activeReader(storage, "listed@example.test");
    for (const [key, value] of storage.files) {
      await bucket.put(key, typeof value === "string" ? value : new TextDecoder().decode(value));
    }

    const realFetch = globalThis.fetch;
    let network = 0;
    globalThis.fetch = (async () => { network += 1; throw new Error("no network in tests"); }) as unknown as typeof fetch;
    try {
      const call = async (
        action: (args: any) => Promise<Response>,
        path: string,
        email: string,
        client: string,
      ) => {
        const response = await action({
          context,
          request: new Request(`https://photos.victoriano.me/api/v1/complex-facts/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "cf-connecting-ip": client },
            body: JSON.stringify({ email, locale: "es" }),
          }),
          params: {},
        });
        return { status: response.status, body: await response.text() };
      };
      const listed = await call(subscribe, "subscribe", "listed@example.test", "198.51.100.1");
      const unlisted = await call(subscribe, "subscribe", "unlisted@example.test", "198.51.100.2");
      expect(unlisted.status).toBe(202);
      expect(unlisted).toEqual(listed);
      expect(unlisted.body).not.toContain("@");

      const manageListed = await call(manageLink, "manage-link", "listed@example.test", "198.51.100.3");
      const manageUnlisted = await call(manageLink, "manage-link", "unlisted-2@example.test", "198.51.100.4");
      expect(manageListed.status).toBe(202);
      expect(manageUnlisted).toEqual(manageListed);
      expect(network).toBe(0);
      expect(JSON.parse(bucket.objects.get(scopedKey)!.body).count).toBe(COMPLEX_FACTS_LIMITS.emailsPerMonth);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("confirm page: GET shows, POST confirms", () => {
  async function pendingSignup(email: string, locale: "es" | "en", now = new Date()) {
    const storage = new MemoryStorage();
    const fake = recordingFetch();
    await requestComplexFactsSubscription({
      storage, config: config(), email, source: "test", locale,
      fetchImpl: fake.impl, sesSigner: fakeSigner, now,
    });
    const html = String(fake.calls.at(-1)!.body.Content.Simple.Body.Html.Data);
    const token = decodeURIComponent(html.match(/token=([^"&<]+)/)?.[1] || "");
    return { storage, token, id: await newsletterSubscriberId(email) };
  }

  async function routeContext(storage: MemoryStorage) {
    const bucket = new FakeR2Bucket();
    for (const [key, value] of storage.files) await bucket.put(key, value);
    return { bucket, context: { cloudflare: { env: { ...vars, CONTENT_BUCKET: bucket } } } };
  }

  const snapshot = (bucket: FakeR2Bucket) => JSON.stringify([...bucket.objects.entries()]);
  const readRecord = (bucket: FakeR2Bucket, id: string) => {
    const key = [...bucket.objects.keys()].find((name) => name.endsWith(`subscribers/${id}.json`))!;
    return JSON.parse(bucket.objects.get(key)!.body) as ComplexFactsSubscriber;
  };
  const url = (token: string) => `https://photos.victoriano.me/complex-facts/newsletter/confirm?token=${encodeURIComponent(token)}`;

  for (const [locale, intro, button, done] of [
    ["es", "Vas a suscribir", "Confirmar", "Suscripción confirmada."],
    ["en", "You are about to subscribe", "Confirm", "Subscription confirmed."],
  ] as const) {
    test(`GET never mutates; POST confirms with measurement only if ticked (${locale})`, async () => {
      const { loader, action } = await import("~/routes/complex-facts.newsletter.confirm");
      const { storage, token, id } = await pendingSignup(`page-${locale}@example.test`, locale);
      const { bucket, context } = await routeContext(storage);
      const before = snapshot(bucket);

      // A link scanner opening the link twice changes nothing.
      for (let i = 0; i < 2; i += 1) {
        const page = await loader({ context, request: new Request(url(token)), params: {} } as any);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain(intro);
        expect(html).toContain(`<button type="submit">${button}</button>`);
        expect(html).toContain('<input type="checkbox" name="openTracking" value="on">');
        expect(html).not.toContain("checked");
        expect(html).not.toContain(`page-${locale}@example.test`);
        expect(html).toContain('method="post"');
      }
      expect(snapshot(bucket)).toBe(before);
      expect(readRecord(bucket, id).status).toBe("pending");

      // The owner presses Confirm without ticking the box.
      const post = (body: Record<string, string>, token_ = token) => action({
        context, params: {},
        request: new Request(url(token_), { method: "POST", body: new URLSearchParams(body) }),
      } as any);
      const confirmed = await post({});
      expect(confirmed.status).toBe(200);
      expect(await confirmed.text()).toContain(done);
      const record = readRecord(bucket, id);
      expect(record.status).toBe("active");
      expect(record.openTracking).toBe("denied");

      // Replaying the POST cannot change the choice afterwards.
      expect(await (await post({ openTracking: "on" })).text()).not.toContain(done);
      expect(readRecord(bucket, id).openTracking).toBe("denied");
    });
  }

  test("POST with the box ticked grants measurement; bad, expired or superseded tokens are rejected", async () => {
    const { action } = await import("~/routes/complex-facts.newsletter.confirm");
    const post = (context: unknown, token: string, body: Record<string, string> = {}) => action({
      context, params: {},
      request: new Request(url(token), { method: "POST", body: new URLSearchParams(body) }),
    } as any);

    const ticked = await pendingSignup("ticked@example.test", "es");
    const one = await routeContext(ticked.storage);
    expect((await post(one.context, ticked.token, { openTracking: "on" })).status).toBe(200);
    expect(readRecord(one.bucket, ticked.id).openTracking).toBe("granted");

    // Tampered token.
    const bad = await pendingSignup("bad@example.test", "es");
    const two = await routeContext(bad.storage);
    expect((await post(two.context, `${bad.token}x`)).status).toBe(400);
    expect(readRecord(two.bucket, bad.id).status).toBe("pending");

    // Expired: signed more than 72 h ago.
    const old = await pendingSignup("old@example.test", "es", new Date(Date.now() - 73 * 60 * 60 * 1000));
    const three = await routeContext(old.storage);
    expect((await post(three.context, old.token)).status).toBe(400);
    expect(readRecord(three.bucket, old.id).status).toBe("pending");

    // Superseded: a newer request for the same address makes the old link useless.
    const first = await pendingSignup("again@example.test", "es", new Date(Date.now() - 2 * 60 * 60 * 1000));
    const fake = recordingFetch();
    await requestComplexFactsSubscription({
      storage: first.storage, config: config(), email: "again@example.test", source: "test",
      fetchImpl: fake.impl, sesSigner: fakeSigner,
    });
    const four = await routeContext(first.storage);
    expect((await post(four.context, first.token)).status).toBe(400);
    expect(readRecord(four.bucket, first.id).status).toBe("pending");
  });

  test("an unsubscribed address is never reactivated by an old confirm link", async () => {
    const { loader, action } = await import("~/routes/complex-facts.newsletter.confirm");
    const { storage, token, id } = await pendingSignup("baja@example.test", "en");
    await unsubscribeComplexFactsReader({ storage, subscriberId: id });
    const { bucket, context } = await routeContext(storage);
    const before = snapshot(bucket);
    const page = await loader({ context, request: new Request(url(token)), params: {} } as any);
    expect(await page.text()).toContain("This address unsubscribed.");
    const response = await action({
      context, params: {},
      request: new Request(url(token), { method: "POST", body: new URLSearchParams({ openTracking: "on" }) }),
    } as any);
    expect(await response.text()).toContain("This address unsubscribed.");
    expect(snapshot(bucket)).toBe(before);
    expect(readRecord(bucket, id).status).toBe("unsubscribed");
  });
});
