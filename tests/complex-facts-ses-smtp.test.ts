/**
 * Complex Facts over Amazon SES SMTP (port 465, implicit TLS). Everything is
 * simulated: a fake SMTP server behind an injected connector, fake
 * credentials and in-memory storage. No socket is opened and nothing reaches
 * AWS.
 */
import { describe, expect, test } from "bun:test";
import type { FileInfo, StorageAdapter } from "~/lib/content-engine";
import {
  resolveComplexFactsEmailConfig,
  sendComplexFactsTransactionalEmail,
} from "~/lib/complex-facts/email.server";
import { requestComplexFactsManageLink } from "~/lib/complex-facts/manage.server";
import {
  requestComplexFactsSubscription,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import {
  buildComplexFactsSmtpMessage,
  COMPLEX_FACTS_SMTP_HOST,
  COMPLEX_FACTS_SMTP_PORT,
  ComplexFactsSmtpError,
  sendComplexFactsSmtpEmail,
  type ComplexFactsSmtpConfig,
  type ComplexFactsSmtpConnector,
} from "~/lib/complex-facts/ses-smtp.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import {
  confirmNewsletterSubscriber,
  getNewsletterSubscriber,
  prepareNewsletterSubscription,
} from "~/lib/newsletter/subscriber-store.server";

const USERNAME = "FAKESMTPUSERNAME0000";
const PASSWORD = "fake-smtp-password-not-real+/=";
const smtpVars = {
  COMPLEX_FACTS_TOKEN_SECRET: "test-secret-with-at-least-32-characters!!",
  PUBLIC_NEWSLETTER_URL: "https://photos.victoriano.me",
  COMPLEX_FACTS_EMAIL_ENABLED: "true",
  COMPLEX_FACTS_EMAIL_PROVIDER: "ses-smtp",
  COMPLEX_FACTS_SES_REGION: "eu-central-1",
  COMPLEX_FACTS_SES_SMTP_USERNAME: USERNAME,
  COMPLEX_FACTS_SES_SMTP_PASSWORD: PASSWORD,
  COMPLEX_FACTS_SES_CONFIGURATION_SET: "complex-facts",
  COMPLEX_FACTS_FROM_EMAIL: "Victoriano Izquierdo <facts@victoriano.me>",
  COMPLEX_FACTS_REPLY_TO: "me@victoriano.me",
};
const contextWith = (vars: Record<string, string>) => ({ cloudflare: { env: vars } });
const request = new Request("https://photos.victoriano.me/api/v1/complex-facts/subscribe");
const NOW = new Date("2026-12-20T10:00:00.000Z");
const smtpConfig: ComplexFactsSmtpConfig = {
  region: "eu-central-1",
  username: USERNAME,
  password: PASSWORD,
  configurationSet: "complex-facts",
};

type Stage = "greeting" | "ehlo" | "auth" | "mail" | "rcpt" | "data" | "body";

/** A scripted SES SMTP server. `codes` overrides replies; `hang` never answers. */
function fakeSes(options: { codes?: Partial<Record<Stage, number>>; hang?: Stage; refuse?: boolean } = {}) {
  const log = {
    connections: [] as Array<{ address: { hostname: string; port: number }; options: unknown }>,
    commands: [] as string[],
    data: [] as string[],
    closed: 0,
  };
  const ok: Record<Stage, number> = { greeting: 220, ehlo: 250, auth: 235, mail: 250, rcpt: 250, data: 354, body: 250 };
  const code = (stage: Stage) => options.codes?.[stage] ?? ok[stage];
  const connector: ComplexFactsSmtpConnector = (address, connectOptions) => {
    log.connections.push({ address, options: connectOptions });
    if (options.refuse) throw new Error("connection refused");
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    const encoder = new TextEncoder();
    const reply = (stage: Stage, lines: string[]) => {
      if (options.hang === stage) return;
      const value = code(stage);
      push.enqueue(encoder.encode(lines.map((line, index) =>
        `${value}${index < lines.length - 1 ? "-" : " "}${line}\r\n`).join("")));
    };
    let buffer = "";
    let inData = false;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        buffer += new TextDecoder().decode(chunk);
        for (;;) {
          if (inData) {
            const end = buffer.indexOf("\r\n.\r\n");
            if (end < 0) return;
            log.data.push(buffer.slice(0, end));
            buffer = buffer.slice(end + 5);
            inData = false;
            reply("body", ["Ok 0107018f-fake-message-id"]);
            continue;
          }
          const end = buffer.indexOf("\r\n");
          if (end < 0) return;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          log.commands.push(line);
          if (line.startsWith("EHLO ")) reply("ehlo", ["email-smtp.amazonaws.com", "8BITMIME", "AUTH PLAIN LOGIN", "Ok"]);
          else if (line.startsWith("AUTH PLAIN ")) reply("auth", ["Authentication successful"]);
          else if (line.startsWith("MAIL FROM:")) reply("mail", ["Ok"]);
          else if (line.startsWith("RCPT TO:")) reply("rcpt", ["Ok"]);
          else if (line === "DATA") {
            reply("data", ["End data with <CR><LF>.<CR><LF>"]);
            if (code("data") === 354) inData = true;
          } else if (line === "QUIT") push.enqueue(encoder.encode("221 Bye\r\n"));
        }
      },
    });
    reply("greeting", ["email-smtp.amazonaws.com ESMTP SimpleEmailService"]);
    return {
      readable,
      writable,
      opened: Promise.resolve({}),
      close: async () => {
        log.closed += 1;
        try { push.close(); } catch { /* already closed */ }
      },
    };
  };
  return { connector, log };
}

const message = (overrides: Partial<Parameters<typeof buildComplexFactsSmtpMessage>[1]> = {}) => ({
  from: "Victoriano Izquierdo <facts@victoriano.me>",
  to: "reader@example.test",
  subject: "Confirma tu suscripción a Complex Facts",
  text: "Hola\n.línea con punto\nAdiós",
  html: "<p>Hola</p>",
  replyTo: "me@victoriano.me",
  ...overrides,
});

function decodeParts(data: string): string[] {
  return [...data.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g)]
    .map((match) => new TextDecoder().decode(Uint8Array.from(atob(match[1].replace(/\r\n/g, "")), (c) => c.charCodeAt(0))));
}

function decodeSubject(data: string): string {
  const header = /^Subject: (.+(?:\r\n .+)*)/m.exec(data)![1];
  return header.split("\r\n ").map((word) => {
    const encoded = /^=\?UTF-8\?B\?(.+)\?=$/.exec(word);
    return encoded
      ? new TextDecoder().decode(Uint8Array.from(atob(encoded[1]), (c) => c.charCodeAt(0)))
      : word;
  }).join("");
}

describe("SES SMTP protocol", () => {
  test("TLS from the start to the fixed host and port, one recipient, configuration set header", async () => {
    const { connector, log } = fakeSes();
    await sendComplexFactsSmtpEmail({ config: smtpConfig, message: message(), connector, now: NOW });

    expect(log.connections).toEqual([{
      address: { hostname: "email-smtp.eu-central-1.amazonaws.com", port: 465 },
      options: { secureTransport: "on", allowHalfOpen: false },
    }]);
    expect(COMPLEX_FACTS_SMTP_HOST).toBe("email-smtp.eu-central-1.amazonaws.com");
    expect(COMPLEX_FACTS_SMTP_PORT).toBe(465);
    expect(log.commands.map((line) => line.split(" ")[0])).toEqual(["EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT"]);
    expect(log.commands).not.toContain("STARTTLS");
    expect(log.commands[2]).toBe("MAIL FROM:<facts@victoriano.me>");
    expect(log.commands.filter((line) => line.startsWith("RCPT"))).toEqual(["RCPT TO:<reader@example.test>"]);
    const auth = atob(log.commands[1].slice("AUTH PLAIN ".length));
    expect(auth).toBe(`\0${USERNAME}\0${PASSWORD}`);

    const data = log.data[0];
    expect(data).toContain("\r\nX-SES-CONFIGURATION-SET: complex-facts\r\n");
    expect(data).toContain("From: Victoriano Izquierdo <facts@victoriano.me>\r\n");
    expect(data).toContain("To: <reader@example.test>\r\n");
    expect(data).toContain("Reply-To: me@victoriano.me\r\n");
    expect(decodeSubject(data)).toBe("Confirma tu suscripción a Complex Facts");
    expect(decodeParts(data)).toEqual(["Hola\n.línea con punto\nAdiós", "<p>Hola</p>"]);
    expect(log.closed).toBe(1);
  });

  test("dot-stuffing and no bare line feeds in DATA", () => {
    const built = buildComplexFactsSmtpMessage(smtpConfig, message({ headers: { "X-Test": ".starts with dot" } }), { now: NOW, boundary: "b" });
    expect(built.data.replace(/\r\n/g, "")).not.toContain("\n");
    expect(built.data).not.toMatch(/(^|\r\n)\.[^.]/);
  });

  test("rejects lists, display names, header injection and other senders before connecting", () => {
    for (const bad of [
      message({ to: "a@example.test, b@example.test" }),
      message({ to: "Reader <reader@example.test>" }),
      message({ to: "reader@example.test\r\nRCPT TO:<x@example.test>" }),
      message({ subject: "Hola\r\nBcc: x@example.test" }),
      message({ from: "Otro <otro@victoriano.me>" }),
      message({ replyTo: "x@example.test" }),
      message({ headers: { Bcc: "x@example.test" } }),
      message({ headers: { "X-Note": "a\r\nBcc: x@example.test" } }),
    ]) {
      expect(() => buildComplexFactsSmtpMessage(smtpConfig, bad)).toThrow(ComplexFactsSmtpError);
    }
  });

  test("errors keep only stage and code, never secrets or addresses, and are not retried", async () => {
    for (const [stage, value] of [["auth", 535], ["rcpt", 550], ["body", 554], ["greeting", 421]] as const) {
      const { connector, log } = fakeSes({ codes: { [stage]: value } });
      const error = await sendComplexFactsSmtpEmail({ config: smtpConfig, message: message(), connector }).catch((e) => e);
      expect(error).toBeInstanceOf(ComplexFactsSmtpError);
      expect(error.code).toBe(`smtp_${stage}_${value}`);
      const text = `${error.message} ${error.code} ${JSON.stringify(error)}`;
      for (const secret of [USERNAME, PASSWORD, "reader@example.test", btoa(`\0${USERNAME}\0${PASSWORD}`)]) {
        expect(text).not.toContain(secret);
      }
      expect(log.connections).toHaveLength(1);
      expect(log.closed).toBe(1);
    }
    const refused = fakeSes({ refuse: true });
    const error = await sendComplexFactsSmtpEmail({ config: smtpConfig, message: message(), connector: refused.connector }).catch((e) => e);
    expect(error.code).toBe("smtp_connect");
    expect(refused.log.connections).toHaveLength(1);
  });

  test("timeout after DATA is final: one connection, socket closed, nothing resent", async () => {
    const { connector, log } = fakeSes({ hang: "body" });
    const started = Date.now();
    const error = await sendComplexFactsSmtpEmail({ config: smtpConfig, message: message(), connector, timeoutMs: 50 }).catch((e) => e);
    expect(error.code).toBe("smtp_timeout");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(log.connections).toHaveLength(1);
    expect(log.data).toHaveLength(1);
    expect(log.closed).toBe(1);
  });

  test("fixed contract: other region, host-less config set or missing secrets stay disabled", async () => {
    const enabled = resolveComplexFactsEmailConfig(contextWith(smtpVars));
    expect(enabled.enabled).toBe(true);
    expect(enabled.provider).toBe("ses-smtp");
    expect(enabled.missing).toEqual([]);
    for (const [key, value, missing] of [
      ["COMPLEX_FACTS_SES_REGION", "eu-west-1", "COMPLEX_FACTS_SES_REGION"],
      ["COMPLEX_FACTS_SES_CONFIGURATION_SET", "", "COMPLEX_FACTS_SES_CONFIGURATION_SET"],
      ["COMPLEX_FACTS_SES_CONFIGURATION_SET", "other", "COMPLEX_FACTS_SES_CONFIGURATION_SET"],
      ["COMPLEX_FACTS_SES_SMTP_USERNAME", "", "COMPLEX_FACTS_SES_SMTP_USERNAME"],
      ["COMPLEX_FACTS_SES_SMTP_PASSWORD", "", "COMPLEX_FACTS_SES_SMTP_PASSWORD"],
      ["COMPLEX_FACTS_FROM_EMAIL", "Otro <otro@victoriano.me>", "COMPLEX_FACTS_FROM_EMAIL"],
      ["COMPLEX_FACTS_REPLY_TO", "x@example.test", "COMPLEX_FACTS_REPLY_TO"],
    ]) {
      const config = resolveComplexFactsEmailConfig(contextWith({ ...smtpVars, [key]: value }));
      expect(config.enabled).toBe(false);
      expect(config.missing).toContain(missing);
    }
    // Never enabled without the explicit switch, and the HTTPS adapter is unchanged.
    expect(resolveComplexFactsEmailConfig(contextWith({ ...smtpVars, COMPLEX_FACTS_EMAIL_ENABLED: "" })).enabled).toBe(false);
    expect(resolveComplexFactsEmailConfig(contextWith({ ...smtpVars, COMPLEX_FACTS_EMAIL_PROVIDER: "ses" })).provider).toBe("ses");

    // The transport wrapper hides the SMTP details from callers and logs.
    const { connector } = fakeSes({ codes: { auth: 535 } });
    const error = await sendComplexFactsTransactionalEmail({ config: enabled, message: message(), smtpConnector: connector }).catch((e) => e);
    expect(error.name).toBe("ComplexFactsEmailError");
    expect(error.code).toBe("smtp_auth_535");
    expect(error.message).not.toContain(USERNAME);
  });

  test("loading the adapter in Bun or SSR does not load cloudflare:sockets", async () => {
    const module = await import("~/lib/complex-facts/ses-smtp.server");
    expect(typeof module.sendComplexFactsSmtpEmail).toBe("function");
    const source = await Bun.file(new URL("../app/lib/complex-facts/ses-smtp.server.ts", import.meta.url)).text();
    expect(source).not.toMatch(/^import[^;]*cloudflare:sockets/m);
  });
});

// ---------------------------------------------------------- simulated flow

class MemoryStorage implements StorageAdapter {
  files = new Map<string, string>();
  private versions = new Map<string, string>();
  private next = 1;
  async list(prefix: string): Promise<FileInfo[]> {
    const base = prefix.replace(/\/$/, "");
    const children = new Map<string, FileInfo>();
    for (const [key, value] of this.files) {
      if (!key.startsWith(`${base}/`)) continue;
      const [head, ...tail] = key.slice(base.length + 1).split("/");
      children.set(`${base}/${head}`, {
        name: head, path: `${base}/${head}`, size: value.length,
        lastModified: NOW, isDirectory: tail.length > 0,
      });
    }
    return [...children.values()];
  }
  async listRecursive(prefix: string): Promise<FileInfo[]> {
    return [...this.files.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({
      name: key.split("/").pop() || key, path: key, size: value.length, lastModified: NOW, isDirectory: false,
    }));
  }
  async get(key: string) {
    const value = this.files.get(key);
    return value === undefined ? null : new TextEncoder().encode(value).buffer as ArrayBuffer;
  }
  async getText(key: string) { return this.files.get(key) ?? null; }
  async put(key: string, data: ArrayBuffer | string) {
    this.files.set(key, typeof data === "string" ? data : new TextDecoder().decode(data));
    this.versions.set(key, String(this.next++));
  }
  async getVersionedText(key: string) {
    return { text: await this.getText(key), version: this.versions.get(key) || null };
  }
  async putTextIfVersion(key: string, data: string, version: string | null) {
    if ((this.versions.get(key) || null) !== version) return false;
    await this.put(key, data);
    return true;
  }
  async delete(key: string) { this.files.delete(key); this.versions.delete(key); }
  async deleteDirectory(prefix: string) {
    const keys = [...this.files.keys()].filter((key) => key.startsWith(prefix));
    keys.forEach((key) => this.files.delete(key));
    return { deleted: keys.length };
  }
  async exists(key: string) { return this.files.has(key); }
  async move(from: string, to: string) { this.files.set(to, this.files.get(from)!); this.files.delete(from); }
  async copy(from: string, to: string) { this.files.set(to, this.files.get(from)!); }
  async getSignedUrl(key: string) { return `memory://${key}`; }
}

describe("simulated flow over SES SMTP, both languages", () => {
  const config = () => resolveComplexFactsNewsletterConfig(contextWith(smtpVars), request);

  for (const [locale, subject, button] of [
    ["es", "Confirma tu suscripción a Complex Facts", "Abrir confirmación"],
    ["en", "Confirm your Complex Facts subscription", "Open confirmation"],
  ] as const) {
    test(`signup confirmation in ${locale}`, async () => {
      const storage = new MemoryStorage();
      const { connector, log } = fakeSes();
      const result = await requestComplexFactsSubscription({
        storage, config: config(), email: `lector-${locale}@example.test`, source: "test",
        locale, smtpConnector: connector, now: NOW,
      });
      expect(result.confirmationSent).toBe(true);
      expect(log.connections).toHaveLength(1);
      const data = log.data[0];
      expect(decodeSubject(data)).toBe(subject);
      expect(data).toContain("X-SES-CONFIGURATION-SET: complex-facts");
      const [text, html] = decodeParts(data);
      expect(text).toContain("https://photos.victoriano.me/complex-facts/newsletter/confirm?token=");
      expect(html).toContain(button);
      expect(html).toContain(`lang="${locale}"`);
    });

    test(`manage link in ${locale}`, async () => {
      const storage = new MemoryStorage();
      const scoped = complexFactsNewsletterStorage(storage);
      const email = `activo-${locale}@example.test`;
      const id = await newsletterSubscriberId(email);
      await prepareNewsletterSubscription({ storage: scoped, id, email, locale, source: "test", now: NOW });
      await confirmNewsletterSubscriber({ storage: scoped, id, now: NOW });
      const { connector, log } = fakeSes();
      expect((await requestComplexFactsManageLink({ storage, config: config(), email, smtpConnector: connector, now: NOW })).sent).toBe(true);
      const [text, html] = decodeParts(log.data[0]);
      expect(text).toContain("https://photos.victoriano.me/complex-facts/newsletter/manage?token=");
      expect(html).toContain(`lang="${locale}"`);
      expect(log.commands.filter((line) => line.startsWith("RCPT"))).toEqual([`RCPT TO:<${email}>`]);
    });
  }

  test("a failed SMTP send marks the signup as failed and is not retried", async () => {
    const storage = new MemoryStorage();
    const { connector, log } = fakeSes({ codes: { body: 554 } });
    await expect(requestComplexFactsSubscription({
      storage, config: config(), email: "falla@example.test", source: "test",
      smtpConnector: connector, now: NOW,
    })).rejects.toThrow();
    expect(log.connections).toHaveLength(1);
    const subscriber = await getNewsletterSubscriber(
      complexFactsNewsletterStorage(storage),
      await newsletterSubscriberId("falla@example.test"),
    );
    expect(subscriber?.confirmationDeliveryFailedAt).toBeTruthy();
  });
});
