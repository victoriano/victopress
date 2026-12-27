/**
 * Amazon SES SMTP adapter for Complex Facts transactional email (double
 * opt-in confirmations and manage links). Used only when
 * COMPLEX_FACTS_EMAIL_PROVIDER is "ses-smtp" and COMPLEX_FACTS_EMAIL_ENABLED
 * is exactly "true". The HTTPS adapter ("ses", ses.server.ts) stays as is.
 *
 * Why SMTP: the SMTP credentials can only send mail, so the CMS never holds
 * general AWS keys.
 *
 * Fixed contract, failing closed on anything else:
 * - Host email-smtp.eu-central-1.amazonaws.com, port 465, TLS from the first
 *   byte (implicit TLS, `secureTransport: "on"`), never STARTTLS or plain.
 *   https://docs.aws.amazon.com/ses/latest/dg/smtp-connect.html
 * - AUTH PLAIN with COMPLEX_FACTS_SES_SMTP_USERNAME / _PASSWORD.
 * - X-SES-CONFIGURATION-SET: complex-facts on every message.
 *   https://docs.aws.amazon.com/ses/latest/dg/using-configuration-sets-in-email.html
 * - From pinned to facts@victoriano.me, Reply-To me@victoriano.me (or
 *   facts@), exactly one recipient.
 * - One connection per message, a hard timeout and no retries: a message
 *   whose outcome is uncertain is never sent twice.
 * - Errors carry only the SMTP stage and reply code: never credentials,
 *   addresses or the server's text (which can echo addresses).
 *
 * Sockets come from `cloudflare:sockets`, loaded lazily on the first real
 * send (smtp-socket.server.ts), so Bun, tests and Vite SSR never load it.
 * Tests inject a fake connector.
 * https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
 */
import type { ComplexFactsEmailMessage } from "./email.server";
import {
  COMPLEX_FACTS_SES_ADDRESS,
  COMPLEX_FACTS_SES_FROM,
  COMPLEX_FACTS_SES_REPLY_TO,
  isComplexFactsSesReplyTo,
  isComplexFactsSesSender,
} from "./ses.server";

export const COMPLEX_FACTS_SMTP_REGION = "eu-central-1";
export const COMPLEX_FACTS_SMTP_HOST = "email-smtp.eu-central-1.amazonaws.com";
export const COMPLEX_FACTS_SMTP_PORT = 465;
export const COMPLEX_FACTS_SMTP_CONFIGURATION_SET = "complex-facts";
/** Whole conversation budget, from connect to the reply after DATA. */
export const COMPLEX_FACTS_SMTP_TIMEOUT_MS = 15_000;
const EHLO_NAME = "photos.victoriano.me";
const MAX_REPLY_BYTES = 64 * 1024;

export interface ComplexFactsSmtpConfig {
  region: string;
  username: string;
  password: string;
  configurationSet: string;
}

/** The subset of a `cloudflare:sockets` Socket this adapter uses. */
export interface ComplexFactsSmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened?: Promise<unknown>;
  close(): Promise<void> | void;
}

export type ComplexFactsSmtpConnector = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on"; allowHalfOpen: false },
) => ComplexFactsSmtpSocket | Promise<ComplexFactsSmtpSocket>;

export type ComplexFactsSmtpStage =
  | "config"
  | "message"
  | "connect"
  | "greeting"
  | "ehlo"
  | "auth"
  | "mail"
  | "rcpt"
  | "data"
  | "body"
  | "timeout";

export class ComplexFactsSmtpError extends Error {
  constructor(readonly stage: ComplexFactsSmtpStage, readonly replyCode?: number) {
    super(`SES SMTP failed at ${stage}${replyCode ? ` (${replyCode})` : ""}.`);
    this.name = "ComplexFactsSmtpError";
  }

  /** Stable code for logs and callers: stage plus reply code. */
  get code(): string {
    return `smtp_${this.stage}${this.replyCode ? `_${this.replyCode}` : ""}`;
  }
}

/** Names of the variables that are missing or not allowed (for the admin). */
export function complexFactsSmtpConfigProblems(config: ComplexFactsSmtpConfig): string[] {
  return [
    ["COMPLEX_FACTS_SES_REGION", config.region === COMPLEX_FACTS_SMTP_REGION],
    ["COMPLEX_FACTS_SES_SMTP_USERNAME", isSafeCredential(config.username)],
    ["COMPLEX_FACTS_SES_SMTP_PASSWORD", isSafeCredential(config.password)],
    [
      "COMPLEX_FACTS_SES_CONFIGURATION_SET",
      config.configurationSet === COMPLEX_FACTS_SMTP_CONFIGURATION_SET,
    ],
  ].filter(([, ok]) => !ok).map(([name]) => name as string);
}

function isSafeCredential(value: string): boolean {
  return value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value);
}

// ---------------------------------------------------------------- message

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const HEADER_NAME = /^[!-9;-~]{1,76}$/;
const RESERVED_HEADERS = new Set([
  "from", "to", "cc", "bcc", "reply-to", "subject", "date", "message-id",
  "mime-version", "content-type", "content-transfer-encoding",
  "x-ses-configuration-set", "sender", "return-path",
]);

/** One plain recipient address: no display name, list, or line break. */
export function isSingleSmtpRecipient(value: string): boolean {
  return value.length <= 254 && ADDRESS.test(value);
}

function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function wrap76(value: string): string {
  return value.replace(/.{1,76}/g, "$&\r\n");
}

/** RFC 2047 encoded-word for non-ASCII header text, ASCII kept as is. */
function encodeHeaderText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  // Split on characters so no encoded word exceeds 75 chars.
  const words: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (utf8ToBase64(chunk + char).length > 44) {
      words.push(`=?UTF-8?B?${utf8ToBase64(chunk)}?=`);
      chunk = char;
    } else {
      chunk += char;
    }
  }
  if (chunk) words.push(`=?UTF-8?B?${utf8ToBase64(chunk)}?=`);
  return words.join("\r\n ");
}

function noLineBreaks(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Build the RFC 5322 message (CRLF lines, dot-stuffed for DATA). Pure: safe
 * to unit test. Returns the envelope and the DATA payload without the final
 * "." line.
 */
export function buildComplexFactsSmtpMessage(
  config: ComplexFactsSmtpConfig,
  message: ComplexFactsEmailMessage,
  options: { now?: Date; boundary?: string } = {},
): { mailFrom: string; rcptTo: string; data: string } {
  if (!isComplexFactsSesSender(message.from)) {
    throw new ComplexFactsSmtpError("message");
  }
  const to = message.to.trim();
  if (!isSingleSmtpRecipient(to)) throw new ComplexFactsSmtpError("message");
  const replyTo = (message.replyTo ?? COMPLEX_FACTS_SES_REPLY_TO).trim();
  if (!isComplexFactsSesReplyTo(replyTo)) throw new ComplexFactsSmtpError("message");
  if (config.configurationSet !== COMPLEX_FACTS_SMTP_CONFIGURATION_SET) {
    throw new ComplexFactsSmtpError("config");
  }
  if (![message.subject].every(noLineBreaks)) throw new ComplexFactsSmtpError("message");

  const extra: string[] = [];
  for (const [name, value] of Object.entries(message.headers || {})) {
    if (
      !HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase()) ||
      !noLineBreaks(value) || !/^[\x20-\x7e]{1,900}$/.test(value)
    ) {
      throw new ComplexFactsSmtpError("message");
    }
    extra.push(`${name}: ${value}`);
  }

  const boundary = options.boundary || `cf-${randomToken()}`;
  const date = (options.now || new Date()).toUTCString().replace("GMT", "+0000");
  const from = message.from.trim() === COMPLEX_FACTS_SES_ADDRESS
    ? COMPLEX_FACTS_SES_ADDRESS
    : COMPLEX_FACTS_SES_FROM;
  const headers = [
    `From: ${from}`,
    `To: <${to}>`,
    `Reply-To: ${replyTo}`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Date: ${date}`,
    `Message-ID: <${randomToken()}@victoriano.me>`,
    "MIME-Version: 1.0",
    `X-SES-CONFIGURATION-SET: ${config.configurationSet}`,
    ...extra,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=UTF-8`,
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(utf8ToBase64(body)).replace(/\r\n$/, ""),
  ].join("\r\n");
  const raw = [
    ...headers,
    "",
    part("text/plain", message.text),
    part("text/html", message.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  // Dot-stuffing (RFC 5321 4.5.2). Base64 bodies never start with ".", but
  // headers or a future plain part might.
  const data = raw.replace(/(^|\r\n)\./g, "$1..");
  return { mailFrom: COMPLEX_FACTS_SES_ADDRESS, rcptTo: to, data };
}

// --------------------------------------------------------------- protocol

class ReplyReader {
  private buffer = "";
  private decoder = new TextDecoder();
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** One SMTP reply (possibly multi-line). Code only; text is discarded. */
  async read(stage: ComplexFactsSmtpStage): Promise<number> {
    for (;;) {
      let end: number;
      while ((end = this.buffer.indexOf("\r\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        const match = /^(\d{3})([ -])/.exec(line) || /^(\d{3})$/.exec(line);
        if (!match) throw new ComplexFactsSmtpError(stage);
        if (match[2] !== "-") return Number(match[1]);
      }
      if (this.buffer.length > MAX_REPLY_BYTES) throw new ComplexFactsSmtpError(stage);
      const { value, done } = await this.reader.read();
      if (done) throw new ComplexFactsSmtpError(stage);
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }
}

async function defaultConnector(): Promise<ComplexFactsSmtpConnector> {
  return (await import("./smtp-socket.server")).cloudflareSmtpConnector;
}

/**
 * Send one message over SES SMTP. Resolves with nothing once SES answers 250
 * to the message; throws ComplexFactsSmtpError otherwise. Never retries.
 */
export async function sendComplexFactsSmtpEmail(options: {
  config: ComplexFactsSmtpConfig;
  message: ComplexFactsEmailMessage;
  connector?: ComplexFactsSmtpConnector;
  timeoutMs?: number;
  now?: Date;
}): Promise<void> {
  if (complexFactsSmtpConfigProblems(options.config).length) {
    throw new ComplexFactsSmtpError("config");
  }
  const built = buildComplexFactsSmtpMessage(options.config, options.message, { now: options.now });
  const connect = options.connector || await defaultConnector();

  let socket: ComplexFactsSmtpSocket | null = null;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ComplexFactsSmtpError("timeout")),
      options.timeoutMs ?? COMPLEX_FACTS_SMTP_TIMEOUT_MS,
    );
  });
  timeout.catch(() => undefined);

  const conversation = async () => {
    try {
      socket = await connect(
        { hostname: COMPLEX_FACTS_SMTP_HOST, port: COMPLEX_FACTS_SMTP_PORT },
        { secureTransport: "on", allowHalfOpen: false },
      );
      if (finished) {
        // Timed out while connecting: close the late socket, send nothing.
        await socket.close();
        throw new ComplexFactsSmtpError("timeout");
      }
      if (socket.opened) await socket.opened;
    } catch (error) {
      if (error instanceof ComplexFactsSmtpError) throw error;
      throw new ComplexFactsSmtpError("connect");
    }
    const replies = new ReplyReader(socket.readable.getReader());
    const writer = socket.writable.getWriter();
    const encoder = new TextEncoder();
    const send = (line: string) => writer.write(encoder.encode(`${line}\r\n`));
    const expect = async (stage: ComplexFactsSmtpStage, ok: number) => {
      const code = await replies.read(stage);
      if (code !== ok) throw new ComplexFactsSmtpError(stage, code);
    };

    await expect("greeting", 220);
    await send(`EHLO ${EHLO_NAME}`);
    await expect("ehlo", 250);
    await send(`AUTH PLAIN ${
      utf8ToBase64(`\0${options.config.username}\0${options.config.password}`)
    }`);
    await expect("auth", 235);
    await send(`MAIL FROM:<${built.mailFrom}>`);
    await expect("mail", 250);
    await send(`RCPT TO:<${built.rcptTo}>`);
    await expect("rcpt", 250);
    await send("DATA");
    await expect("data", 354);
    await writer.write(encoder.encode(`${built.data}\r\n.\r\n`));
    await expect("body", 250);
    // Accepted. QUIT is a courtesy; its outcome does not matter.
    await send("QUIT").catch(() => undefined);
  };

  try {
    await Promise.race([conversation(), timeout]);
  } finally {
    finished = true;
    clearTimeout(timer);
    try {
      await (socket as ComplexFactsSmtpSocket | null)?.close();
    } catch {
      // Closing is best effort.
    }
  }
}
