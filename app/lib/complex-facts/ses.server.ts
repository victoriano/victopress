/**
 * Optional Amazon SES (API v2) adapter for the Complex Facts double opt-in
 * confirmation. Only used when COMPLEX_FACTS_EMAIL_PROVIDER is "ses" AND
 * COMPLEX_FACTS_EMAIL_ENABLED is exactly "true". Transactional only: no
 * campaign sender lives here.
 *
 * Checked against the official SES API v2 reference on 2026-12-27:
 * - SendEmail: POST /v2/email/outbound-emails, JSON body.
 *   https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
 * - Fields: FromEmailAddress, Destination.ToAddresses, ReplyToAddresses,
 *   ConfigurationSetName, Content.Simple.{Subject, Body.Text, Body.Html}
 *   ({Data, Charset}), Content.Simple.Headers [{Name, Value}] (0-15 items,
 *   Name 1-126 printable ASCII without ":", Value up to 995, name+value <= 996).
 *   https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_Message.html
 *   https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_MessageHeader.html
 * - Response 200 { MessageId }. Errors carry their type in x-amzn-ErrorType.
 * - Endpoint for eu-central-1: email.eu-central-1.amazonaws.com
 *   https://docs.aws.amazon.com/general/latest/gr/ses.html
 * - SigV4 signing name "ses" (SES v2 service model metadata.signingName).
 *
 * Request signing is never implemented here: a signer is injected (tests use a
 * fake) and the default one wraps @smithy/signature-v4 (ses-signer.server.ts).
 *
 * Sender is pinned: From is exactly COMPLEX_FACTS_SES_FROM or the bare
 * address. Reply-To defaults to me@victoriano.me (facts@victoriano.me also
 * accepted); it is not forced to match From.
 */
import type {
  ComplexFactsEmailMessage,
} from "./email.server";

export const COMPLEX_FACTS_SES_SIGNING_SERVICE = "ses";
/** The only sender (and Reply-To) address allowed for SES. */
export const COMPLEX_FACTS_SES_ADDRESS = "facts@victoriano.me";
/** The only display-name form allowed for the sender. */
export const COMPLEX_FACTS_SES_FROM = `Victoriano Izquierdo <${COMPLEX_FACTS_SES_ADDRESS}>`;
/** Default Reply-To: the real mailbox the blog already uses. */
export const COMPLEX_FACTS_SES_REPLY_TO = "me@victoriano.me";
/** Reply-To is not forced to match From, but stays on these known mailboxes. */
const ALLOWED_REPLY_TO = new Set([COMPLEX_FACTS_SES_REPLY_TO, COMPLEX_FACTS_SES_ADDRESS]);

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const HEADER_NAME = /^[!-9;-~]{1,126}$/;
const HEADER_VALUE = /^[ -~]{1,995}$/;
const MAX_HEADERS = 15;

export interface ComplexFactsSesConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  configurationSet?: string;
}

/** A SigV4-signed request ready for fetch. Produced by a signer, never by hand. */
export interface ComplexFactsSignedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface ComplexFactsSesUnsignedRequest {
  url: string;
  method: "POST";
  region: string;
  service: typeof COMPLEX_FACTS_SES_SIGNING_SERVICE;
  headers: Record<string, string>;
  body: string;
}

export type ComplexFactsSesSigner = (
  request: ComplexFactsSesUnsignedRequest,
  credentials: { accessKeyId: string; secretAccessKey: string },
) => Promise<ComplexFactsSignedRequest>;

export class ComplexFactsSesError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
    this.name = "ComplexFactsSesError";
  }
}

export function isValidSesRegion(value: string): boolean {
  return REGION.test(value);
}

/**
 * Exactly "facts@victoriano.me" or "Victoriano Izquierdo <facts@victoriano.me>".
 * No other mailbox on the main domain, no subdomain, no other display name.
 */
export function isComplexFactsSesSender(from: string): boolean {
  const value = from.trim();
  return value === COMPLEX_FACTS_SES_ADDRESS || value === COMPLEX_FACTS_SES_FROM;
}

/** Reply-To: me@victoriano.me (default) or facts@victoriano.me, bare address. */
export function isComplexFactsSesReplyTo(replyTo: string): boolean {
  return ALLOWED_REPLY_TO.has(replyTo.trim());
}

export function sesSendEmailUrl(region: string): string {
  if (!isValidSesRegion(region)) {
    throw new ComplexFactsSesError("Invalid SES region.");
  }
  return `https://email.${region}.amazonaws.com/v2/email/outbound-emails`;
}

function sesHeaders(headers: Record<string, string> | undefined) {
  const entries = Object.entries(headers || {});
  if (entries.length > MAX_HEADERS) {
    throw new ComplexFactsSesError("Too many headers for SES.");
  }
  return entries.map(([Name, Value]) => {
    if (!HEADER_NAME.test(Name) || !HEADER_VALUE.test(Value) ||
      Name.length + Value.length > 996) {
      throw new ComplexFactsSesError(`Header not valid for SES: ${Name}`);
    }
    return { Name, Value };
  });
}

/** Build the unsigned SendEmail request (pure; safe to unit test). */
export function buildSesSendEmailRequest(
  config: ComplexFactsSesConfig,
  message: ComplexFactsEmailMessage,
): ComplexFactsSesUnsignedRequest {
  if (!isComplexFactsSesSender(message.from)) {
    throw new ComplexFactsSesError(`SES sender must be ${COMPLEX_FACTS_SES_FROM}.`);
  }
  const replyTo = message.replyTo ?? COMPLEX_FACTS_SES_REPLY_TO;
  if (!isComplexFactsSesReplyTo(replyTo)) {
    throw new ComplexFactsSesError(`SES Reply-To must be ${COMPLEX_FACTS_SES_REPLY_TO}.`);
  }
  const url = sesSendEmailUrl(config.region);
  const headers = sesHeaders(message.headers);
  const utf8 = (Data: string) => ({ Data, Charset: "UTF-8" });
  const body = {
    FromEmailAddress: message.from,
    Destination: { ToAddresses: [message.to] },
    ReplyToAddresses: [replyTo.trim()],
    ...(config.configurationSet
      ? { ConfigurationSetName: config.configurationSet }
      : {}),
    Content: {
      Simple: {
        Subject: utf8(message.subject),
        Body: { Text: utf8(message.text), Html: utf8(message.html) },
        ...(headers.length ? { Headers: headers } : {}),
      },
    },
  };
  return {
    url,
    method: "POST",
    region: config.region,
    service: COMPLEX_FACTS_SES_SIGNING_SERVICE,
    headers: {
      host: new URL(url).host,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  };
}

/** Sign with the injected signer and send. Returns the SES MessageId. */
export async function sendComplexFactsSesEmail(options: {
  config: ComplexFactsSesConfig;
  message: ComplexFactsEmailMessage;
  signer: ComplexFactsSesSigner;
  fetchImpl?: typeof fetch;
}): Promise<string | undefined> {
  const unsigned = buildSesSendEmailRequest(options.config, options.message);
  const signed = await options.signer(unsigned, {
    accessKeyId: options.config.accessKeyId,
    secretAccessKey: options.config.secretAccessKey,
  });
  if (!signed.headers.authorization && !signed.headers.Authorization) {
    throw new ComplexFactsSesError("SES request was not signed.");
  }
  const response = await (options.fetchImpl || fetch)(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body: signed.body,
  });
  if (!response.ok) {
    // Only the error type travels on; the body may echo addresses.
    const type = response.headers.get("x-amzn-errortype") || "";
    const code = type.split(":")[0] || undefined;
    throw new ComplexFactsSesError(
      `Amazon SES returned ${response.status}.`,
      code,
      response.status,
    );
  }
  try {
    const data = await response.json() as { MessageId?: unknown };
    return typeof data.MessageId === "string" ? data.MessageId : undefined;
  } catch {
    return undefined;
  }
}
