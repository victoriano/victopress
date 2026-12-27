/**
 * Amazon SES adapter for Complex Facts confirmations. Everything is simulated:
 * fake credentials, fake signer or offline SigV4, fake fetch. No email is sent
 * and no AWS, DNS or R2 resource is touched.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { FileInfo, StorageAdapter } from "~/lib/content-engine";
import {
  ComplexFactsEmailError,
  resolveComplexFactsEmailConfig,
  sendComplexFactsTransactionalEmail,
} from "~/lib/complex-facts/email.server";
import {
  ComplexFactsNewsletterUnavailableError,
  complexFactsUnsubscribeUrl,
  confirmComplexFactsToken,
  isComplexFactsSubscriptionOpen,
  requestComplexFactsSubscription,
  resolveComplexFactsNewsletterConfig,
  unsubscribeComplexFactsToken,
} from "~/lib/complex-facts/newsletter.server";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import {
  buildSesSendEmailRequest,
  ComplexFactsSesError,
  isComplexFactsSesSender,
  sendComplexFactsSesEmail,
  type ComplexFactsSesSigner,
} from "~/lib/complex-facts/ses.server";
import { smithySesSigner } from "~/lib/complex-facts/ses-signer.server";
import {
  createNewsletterToken,
  newsletterSubscriberId,
  verifyNewsletterToken,
} from "~/lib/newsletter/crypto.server";
import {
  confirmNewsletterSubscriber,
  getNewsletterSubscriber,
  prepareNewsletterSubscription,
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

const SECRET = "test-secret-with-at-least-32-characters!!";
// Obviously fake values in the AWS documentation format. Never real.
const FAKE_KEY_ID = "AKIDEXAMPLE";
const FAKE_SECRET = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
const contextWith = (vars: Record<string, string>) => ({ cloudflare: { env: vars } });
const request = new Request("https://photos.victoriano.me/api/v1/complex-facts/subscribe");

const sesVars = {
  NEWSLETTER_TOKEN_SECRET: SECRET,
  PUBLIC_NEWSLETTER_URL: "https://photos.victoriano.me",
  COMPLEX_FACTS_EMAIL_ENABLED: "true",
  COMPLEX_FACTS_EMAIL_PROVIDER: "ses",
  COMPLEX_FACTS_SES_REGION: "eu-central-1",
  COMPLEX_FACTS_SES_ACCESS_KEY_ID: FAKE_KEY_ID,
  COMPLEX_FACTS_SES_SECRET_ACCESS_KEY: FAKE_SECRET,
  COMPLEX_FACTS_FROM_EMAIL: "Victoriano Izquierdo <facts@victoriano.me>",
};

const fakeSigner: ComplexFactsSesSigner = async (req) => ({
  url: req.url,
  method: req.method,
  headers: { ...req.headers, authorization: "AWS4-HMAC-SHA256 fake" },
  body: req.body,
});

function recordingFetch(response: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return response();
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const refuseFetch = (() => {
  throw new Error("must not fetch");
}) as unknown as typeof fetch;

const touchedEnv: string[] = [];
afterEach(() => {
  for (const key of touchedEnv.splice(0)) delete process.env[key];
});

describe("Complex Facts SES configuration", () => {
  test("stays closed unless explicitly enabled", () => {
    const { COMPLEX_FACTS_EMAIL_ENABLED: _off, ...rest } = sesVars;
    const config = resolveComplexFactsEmailConfig(contextWith(rest));
    expect(config.provider).toBe("ses");
    expect(config.enabled).toBe(false);
    expect(config.missing).toContain("COMPLEX_FACTS_EMAIL_ENABLED");
    const cfg = resolveComplexFactsNewsletterConfig(contextWith(rest), request);
    expect(isComplexFactsSubscriptionOpen(cfg)).toBe(false);
  });

  test("lists missing SES settings by name and stays closed", () => {
    const config = resolveComplexFactsEmailConfig(contextWith({
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_EMAIL_PROVIDER: "ses",
    }));
    expect(config.enabled).toBe(false);
    expect(config.missing).toEqual([
      "COMPLEX_FACTS_SES_REGION",
      "COMPLEX_FACTS_SES_ACCESS_KEY_ID",
      "COMPLEX_FACTS_SES_SECRET_ACCESS_KEY",
      "COMPLEX_FACTS_FROM_EMAIL",
    ]);
  });

  test("ignores generic AWS_* credentials (only COMPLEX_FACTS_SES_*)", () => {
    for (const [key, value] of Object.entries({
      AWS_ACCESS_KEY_ID: FAKE_KEY_ID,
      AWS_SECRET_ACCESS_KEY: FAKE_SECRET,
      AWS_REGION: "eu-central-1",
    })) {
      process.env[key] = value;
      touchedEnv.push(key);
    }
    const config = resolveComplexFactsEmailConfig(contextWith({
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_EMAIL_PROVIDER: "ses",
      COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me",
    }));
    expect(config.enabled).toBe(false);
    expect(config.ses?.accessKeyId).toBe("");
  });

  test("only facts@victoriano.me is accepted as sender", () => {
    for (const from of [
      "news@otro-producto.example",
      "hola@victoriano.me",
      "me@victoriano.me",
      "hola@facts.victoriano.me",
      "Complex Facts <facts@victoriano.me>",
      "Victoriano Izquierdo <hola@victoriano.me>",
      "facts@victoriano.me.evil.example",
    ]) {
      const config = resolveComplexFactsEmailConfig(contextWith({ ...sesVars, COMPLEX_FACTS_FROM_EMAIL: from }));
      expect(config.enabled).toBe(false);
      expect(config.missing).toEqual(["COMPLEX_FACTS_FROM_EMAIL"]);
      expect(isComplexFactsSesSender(from)).toBe(false);
    }
    expect(isComplexFactsSesSender("facts@victoriano.me")).toBe(true);
    expect(isComplexFactsSesSender("Victoriano Izquierdo <facts@victoriano.me>")).toBe(true);
    const bare = resolveComplexFactsEmailConfig(contextWith({ ...sesVars, COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me" }));
    expect(bare.enabled).toBe(true);
  });

  test("Reply-To defaults to me@victoriano.me and need not match From", () => {
    const byDefault = resolveComplexFactsEmailConfig(contextWith(sesVars));
    expect(byDefault.replyTo).toBe("me@victoriano.me");
    expect(byDefault.enabled).toBe(true);
    for (const ok of ["me@victoriano.me", "facts@victoriano.me"]) {
      const config = resolveComplexFactsEmailConfig(contextWith({ ...sesVars, COMPLEX_FACTS_REPLY_TO: ok }));
      expect(config.enabled).toBe(true);
    }
    for (const bad of ["otro@example.com", "hola@victoriano.me", "Victoriano <me@victoriano.me>"]) {
      const config = resolveComplexFactsEmailConfig(contextWith({ ...sesVars, COMPLEX_FACTS_REPLY_TO: bad }));
      expect(config.enabled).toBe(false);
      expect(config.missing).toEqual(["COMPLEX_FACTS_REPLY_TO"]);
    }
  });

  test("rejects a malformed region", () => {
    const config = resolveComplexFactsEmailConfig(contextWith({
      ...sesVars,
      COMPLEX_FACTS_SES_REGION: "eu-central-1.evil.example/",
    }));
    expect(config.enabled).toBe(false);
    expect(config.missing).toEqual(["COMPLEX_FACTS_SES_REGION"]);
  });

  test("unknown provider stays closed; Cloudflare remains the default", () => {
    const unknown = resolveComplexFactsEmailConfig(contextWith({
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_EMAIL_PROVIDER: "smtp",
      COMPLEX_FACTS_CF_ACCOUNT_ID: "acc",
      COMPLEX_FACTS_CF_EMAIL_TOKEN: "tok",
      COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me",
    }));
    expect(unknown.enabled).toBe(false);
    expect(unknown.missing).toContain("COMPLEX_FACTS_EMAIL_PROVIDER");
    const cloudflare = resolveComplexFactsEmailConfig(contextWith({
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_CF_ACCOUNT_ID: "acc",
      COMPLEX_FACTS_CF_EMAIL_TOKEN: "tok",
      COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me",
    }));
    expect(cloudflare.provider).toBe("cloudflare");
    expect(cloudflare.enabled).toBe(true);
  });
});

describe("Complex Facts SES request", () => {
  const ses = { region: "eu-central-1", accessKeyId: FAKE_KEY_ID, secretAccessKey: FAKE_SECRET };
  const message = {
    from: "Victoriano Izquierdo <facts@victoriano.me>",
    to: "lector@example.com",
    subject: "Confirma tu suscripción",
    html: "<p>Hola</p>",
    text: "Hola",
    replyTo: "me@victoriano.me",
  };

  test("matches the SES v2 SendEmail shape", () => {
    const req = buildSesSendEmailRequest({ ...ses, configurationSet: "complex-facts" }, {
      ...message,
      headers: { "List-Id": "Complex Facts <complex-facts.victoriano.me>" },
    });
    expect(req.url).toBe("https://email.eu-central-1.amazonaws.com/v2/email/outbound-emails");
    expect(req.method).toBe("POST");
    expect(req.service).toBe("ses");
    expect(req.region).toBe("eu-central-1");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(req.body)).toEqual({
      FromEmailAddress: message.from,
      Destination: { ToAddresses: ["lector@example.com"] },
      ReplyToAddresses: ["me@victoriano.me"],
      ConfigurationSetName: "complex-facts",
      Content: {
        Simple: {
          Subject: { Data: "Confirma tu suscripción", Charset: "UTF-8" },
          Body: {
            Text: { Data: "Hola", Charset: "UTF-8" },
            Html: { Data: "<p>Hola</p>", Charset: "UTF-8" },
          },
          Headers: [{ Name: "List-Id", Value: "Complex Facts <complex-facts.victoriano.me>" }],
        },
      },
    });
  });

  test("the request builder enforces sender and Reply-To too", () => {
    expect(() => buildSesSendEmailRequest(ses, { ...message, from: "hola@facts.victoriano.me" }))
      .toThrow(ComplexFactsSesError);
    expect(() => buildSesSendEmailRequest(ses, { ...message, replyTo: "otro@example.com" }))
      .toThrow(ComplexFactsSesError);
    const { replyTo: _r, ...noReply } = message;
    expect(JSON.parse(buildSesSendEmailRequest(ses, noReply).body).ReplyToAddresses)
      .toEqual(["me@victoriano.me"]);
  });

  test("validates headers against the SES limits", () => {
    expect(() => buildSesSendEmailRequest(ses, { ...message, headers: { "X-Bad:Name": "v" } }))
      .toThrow(ComplexFactsSesError);
    expect(() => buildSesSendEmailRequest(ses, { ...message, headers: { "X-Long": "a".repeat(996) } }))
      .toThrow(ComplexFactsSesError);
    const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`X-H${i}`, "v"]));
    expect(() => buildSesSendEmailRequest(ses, { ...message, headers: many }))
      .toThrow(ComplexFactsSesError);
  });

  test("the shared header allow-list still applies on the SES path", async () => {
    const config = resolveComplexFactsEmailConfig(contextWith(sesVars));
    await expect(sendComplexFactsTransactionalEmail({
      config,
      message: { ...message, headers: { Bcc: "x@example.com" } },
      sesSigner: fakeSigner,
      fetchImpl: refuseFetch,
    })).rejects.toBeInstanceOf(ComplexFactsEmailError);
  });

  test("refuses to send an unsigned request", async () => {
    const unsigned: ComplexFactsSesSigner = async (req) => ({ ...req, headers: { ...req.headers } });
    await expect(sendComplexFactsSesEmail({
      config: ses, message, signer: unsigned, fetchImpl: refuseFetch,
    })).rejects.toBeInstanceOf(ComplexFactsSesError);
  });

  test("the default signer is the AWS SDK SigV4 (offline, fake keys)", async () => {
    const req = buildSesSendEmailRequest(ses, message);
    const signed = await smithySesSigner(req, {
      accessKeyId: FAKE_KEY_ID,
      secretAccessKey: FAKE_SECRET,
    });
    const auth = signed.headers.authorization || signed.headers.Authorization;
    expect(auth).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-central-1\/ses\/aws4_request, SignedHeaders=[^,]*host[^,]*, Signature=[0-9a-f]{64}$/,
    );
    expect(signed.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
    expect(signed.body).toBe(req.body);
    expect(Object.keys(signed.headers).map((h) => h.toLowerCase())).not.toContain("host");
  });
});

describe("Complex Facts double opt-in through SES", () => {
  test("disabled SES stores nothing and never calls AWS", async () => {
    const storage = new MemoryStorage();
    const { COMPLEX_FACTS_EMAIL_ENABLED: _off, ...rest } = sesVars;
    const cfg = resolveComplexFactsNewsletterConfig(contextWith(rest), request);
    await expect(requestComplexFactsSubscription({
      storage, config: cfg, email: "nuevo@example.com", source: "test",
      fetchImpl: refuseFetch, sesSigner: fakeSigner,
    })).rejects.toBeInstanceOf(ComplexFactsNewsletterUnavailableError);
    expect(storage.files.size).toBe(0);
  });

  test("confirmation, confirm link and one-click unsubscribe work", async () => {
    const storage = new MemoryStorage();
    const cfg = resolveComplexFactsNewsletterConfig(contextWith(sesVars), request);
    expect(isComplexFactsSubscriptionOpen(cfg)).toBe(true);
    const fake = recordingFetch(() => new Response(JSON.stringify({ MessageId: "fake-id" }), { status: 200 }));

    const result = await requestComplexFactsSubscription({
      storage, config: cfg, email: "Nuevo@Example.com", source: "test",
      fetchImpl: fake.impl, sesSigner: fakeSigner,
    });
    expect(result).toEqual({ accepted: true, confirmationSent: true });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url).toBe("https://email.eu-central-1.amazonaws.com/v2/email/outbound-emails");
    const body = JSON.parse(String(fake.calls[0].init.body));
    expect(body.Destination.ToAddresses).toEqual(["nuevo@example.com"]);
    expect(body.FromEmailAddress).toBe("Victoriano Izquierdo <facts@victoriano.me>");
    expect(body.ReplyToAddresses).toEqual(["me@victoriano.me"]);
    const html = String(body.Content.Simple.Body.Html.Data);
    const token = decodeURIComponent(html.match(/token=([^"&<]+)/)?.[1] || "");
    expect(await confirmComplexFactsToken({ storage, config: cfg, token })).toBe("confirmed");

    const id = await newsletterSubscriberId("nuevo@example.com");
    const unsubscribeUrl = await complexFactsUnsubscribeUrl({ config: cfg, subscriberId: id });
    const unsubscribed = await unsubscribeComplexFactsToken({
      storage, config: cfg, token: new URL(unsubscribeUrl).searchParams.get("token") || "",
    });
    expect(unsubscribed?.status).toBe("unsubscribed");
  });

  test("an SES rejection is reported and the record is not activated", async () => {
    const storage = new MemoryStorage();
    const cfg = resolveComplexFactsNewsletterConfig(contextWith(sesVars), request);
    const fake = recordingFetch(() => new Response(JSON.stringify({ message: "Email address is not verified." }), {
      status: 400,
      headers: { "x-amzn-ErrorType": "MessageRejected:http://internal.amazon.com/coral/" },
    }));
    const error = await requestComplexFactsSubscription({
      storage, config: cfg, email: "nuevo@example.com", source: "test",
      fetchImpl: fake.impl, sesSigner: fakeSigner,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ComplexFactsEmailError);
    expect(error.code).toBe("MessageRejected");
    expect(String(error.message)).not.toContain("nuevo@example.com");
    const id = await newsletterSubscriberId("nuevo@example.com");
    const stored = await getNewsletterSubscriber(complexFactsNewsletterStorage(storage), id);
    expect(stored?.status).not.toBe("active");
  });
});

describe("Complex Facts own token key (COMPLEX_FACTS_TOKEN_SECRET)", () => {
  const FACTS_SECRET = "facts-only-secret-with-more-than-32-chars";
  const tokenOf = (url: string) => new URL(url).searchParams.get("token") || "";

  test("unset: exact previous fallback (prefix + NEWSLETTER_TOKEN_SECRET)", () => {
    const cfg = resolveComplexFactsNewsletterConfig(contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET }), request);
    expect(cfg.tokenSecret).toBe(`complex-facts:${SECRET}`);
    expect(cfg.tokenSecretName).toBe("NEWSLETTER_TOKEN_SECRET");
  });

  test("set: own key wins and keeps the complex-facts: prefix", () => {
    const cfg = resolveComplexFactsNewsletterConfig(
      contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET, COMPLEX_FACTS_TOKEN_SECRET: FACTS_SECRET }),
      request,
    );
    expect(cfg.tokenSecret).toBe(`complex-facts:${FACTS_SECRET}`);
    expect(cfg.tokenSecretName).toBe("COMPLEX_FACTS_TOKEN_SECRET");
  });

  test("set but too short: fails closed, no fallback to the general key", async () => {
    const storage = new MemoryStorage();
    const cfg = resolveComplexFactsNewsletterConfig(
      contextWith({ ...sesVars, COMPLEX_FACTS_TOKEN_SECRET: "short" }),
      request,
    );
    expect(cfg.tokenSecret).toBe("");
    expect(isComplexFactsSubscriptionOpen(cfg)).toBe(false);
    const error = await requestComplexFactsSubscription({
      storage, config: cfg, email: "nuevo@example.com", source: "test",
      fetchImpl: refuseFetch, sesSigner: fakeSigner,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ComplexFactsNewsletterUnavailableError);
    expect(error.missing).toEqual(["COMPLEX_FACTS_TOKEN_SECRET"]);
    await expect(complexFactsUnsubscribeUrl({
      config: cfg, subscriberId: await newsletterSubscriberId("a@example.com"),
    })).rejects.toBeInstanceOf(ComplexFactsNewsletterUnavailableError);
    expect(storage.files.size).toBe(0);
  });

  test("a new-key unsubscribe token works only in Facts; the general list stays intact", async () => {
    const storage = new MemoryStorage();
    const email = "lector@example.com";
    const id = await newsletterSubscriberId(email);

    // Same person active in the general list (unscoped storage).
    await prepareNewsletterSubscription({ storage, id, email, locale: "es", source: "test" });
    await confirmNewsletterSubscriber({ storage, id });
    // And active in Complex Facts.
    const facts = complexFactsNewsletterStorage(storage);
    await prepareNewsletterSubscription({ storage: facts, id, email, locale: "es", source: "test" });
    await confirmNewsletterSubscriber({ storage: facts, id });

    const generalKeys = () => new Map(
      [...storage.files.entries()].filter(([key]) => !key.includes("complex-facts")),
    );
    const generalBefore = generalKeys();
    expect(generalBefore.size).toBeGreaterThan(0);

    const ownCfg = resolveComplexFactsNewsletterConfig(
      contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET, COMPLEX_FACTS_TOKEN_SECRET: FACTS_SECRET }),
      request,
    );
    const fallbackCfg = resolveComplexFactsNewsletterConfig(
      contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET }),
      request,
    );
    const url = await complexFactsUnsubscribeUrl({ config: ownCfg, subscriberId: id });
    // Same route and token format as before.
    expect(new URL(url).pathname).toBe("/complex-facts/newsletter/unsubscribe");
    const token = tokenOf(url);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // Not valid for the general list key, nor for Facts on the old fallback key.
    expect(await verifyNewsletterToken({ token, secret: SECRET, purpose: "unsubscribe" })).toBeNull();
    expect(await unsubscribeComplexFactsToken({ storage, config: fallbackCfg, token })).toBeNull();
    // A general-list token is not valid in Facts with the new key either.
    const generalToken = await createNewsletterToken({ secret: SECRET, purpose: "unsubscribe", subscriberId: id });
    expect(await unsubscribeComplexFactsToken({ storage, config: ownCfg, token: generalToken })).toBeNull();
    expect((await getNewsletterSubscriber(facts, id))?.status).toBe("active");

    // Accepted in Facts with the new key.
    const result = await unsubscribeComplexFactsToken({ storage, config: ownCfg, token });
    expect(result?.status).toBe("unsubscribed");
    expect((await getNewsletterSubscriber(facts, id))?.status).toBe("unsubscribed");

    // General list untouched, byte for byte.
    expect((await getNewsletterSubscriber(storage, id))?.status).toBe("active");
    expect(generalKeys()).toEqual(generalBefore);
  });
});
