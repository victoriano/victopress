import type { StorageAdapter } from "~/lib/content-engine/types";
import {
  createNewsletterToken,
  newsletterSubscriberId,
  verifyNewsletterToken,
} from "~/lib/newsletter/crypto.server";
import {
  getNewsletterSubscriber,
  markConfirmationDeliveryFailed,
  maskNewsletterEmail,
  normalizeNewsletterEmail,
  prepareNewsletterSubscription,
  saveNewsletterSubscriber,
  unsubscribeNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import type { NewsletterSubscriber } from "~/lib/newsletter/types";
import { escapeHtml } from "~/lib/markdown";
import { COMPLEX_FACTS_ID, COMPLEX_FACTS_NAME } from "./config";
import {
  resolveComplexFactsEmailConfig,
  sendComplexFactsTransactionalEmail,
  type ComplexFactsEmailConfig,
} from "./email.server";
import { readNewsletterEnvironment } from "./env.server";
import type { ComplexFactsSesSigner } from "./ses.server";
import type { ComplexFactsSmtpConnector } from "./ses-smtp.server";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";
import type { ComplexFactsSubscriber } from "./settings.server";
import {
  ComplexFactsRateLimitedError,
  reserveComplexFactsEmailSlot,
} from "./throttle.server";

const CONFIRMATION_TTL_SECONDS = 72 * 60 * 60;
/** Links in issue emails (manage page). */
export const COMPLEX_FACTS_MANAGE_TTL_SECONDS = 90 * 24 * 60 * 60;

export interface ComplexFactsNewsletterConfig {
  /** Signing key, separate from the general list's tokens. Empty = closed. */
  tokenSecret: string;
  /** Which setting the key came from (for "missing" reports; never the value). */
  tokenSecretName?: "COMPLEX_FACTS_TOKEN_SECRET" | "NEWSLETTER_TOKEN_SECRET";
  /** Public origin hosting /complex-facts/newsletter/* links. */
  baseUrl: string;
  email: ComplexFactsEmailConfig;
}

export class ComplexFactsNewsletterUnavailableError extends Error {
  constructor(readonly missing: string[]) {
    super("Complex Facts subscriptions are not available yet.");
    this.name = "ComplexFactsNewsletterUnavailableError";
  }
}

export function resolveComplexFactsNewsletterConfig(
  context: unknown,
  request: Request,
): ComplexFactsNewsletterConfig {
  const env = readNewsletterEnvironment(context);
  // Optional key used only by Complex Facts. When it is set it always wins,
  // and if it is too short the list fails closed (no fallback). When it is
  // not set, the general NEWSLETTER_TOKEN_SECRET is used as before.
  const ownSecret = env("COMPLEX_FACTS_TOKEN_SECRET");
  const tokenSecretName = ownSecret
    ? "COMPLEX_FACTS_TOKEN_SECRET" as const
    : "NEWSLETTER_TOKEN_SECRET" as const;
  const secret = ownSecret || env("NEWSLETTER_TOKEN_SECRET");
  let baseUrl = new URL(request.url).origin;
  try {
    const configured = env("PUBLIC_NEWSLETTER_URL");
    if (configured) baseUrl = new URL(configured).origin;
  } catch {
    // Keep the request origin.
  }
  return {
    // A distinct key prefix means a general-list token can never act on this
    // list and vice versa, even for the same email address.
    // The complex-facts: prefix is kept with either key.
    tokenSecret: secret.length >= 32 ? `${COMPLEX_FACTS_ID}:${secret}` : "",
    tokenSecretName,
    baseUrl,
    email: resolveComplexFactsEmailConfig(context),
  };
}

/**
 * True only when a subscription can really be completed (tokens + email
 * adapter configured). Public pages use it to hide the signup form instead of
 * showing one that would fail.
 */
export function isComplexFactsSubscriptionOpen(config: ComplexFactsNewsletterConfig): boolean {
  return Boolean(config.tokenSecret) && config.email.enabled;
}

function requireTokens(config: ComplexFactsNewsletterConfig): void {
  if (!config.tokenSecret) {
    throw new ComplexFactsNewsletterUnavailableError([
      config.tokenSecretName || "NEWSLETTER_TOKEN_SECRET",
    ]);
  }
}

function link(config: ComplexFactsNewsletterConfig, path: string, token: string) {
  const url = new URL(path, `${config.baseUrl}/`);
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Manage-link tokens reuse the shared token format with a derived key, so
 * they can never be accepted as confirm or unsubscribe tokens (and vice
 * versa) and the shared crypto code stays unchanged.
 */
export function complexFactsManageSecret(config: ComplexFactsNewsletterConfig): string {
  requireTokens(config);
  return `${config.tokenSecret}:manage`;
}

export async function complexFactsManageUrl(options: {
  config: ComplexFactsNewsletterConfig;
  subscriberId: string;
  expiresInSeconds?: number;
  now?: Date;
}): Promise<string> {
  const token = await createNewsletterToken({
    secret: complexFactsManageSecret(options.config),
    purpose: "confirm",
    includeIssuedAt: true,
    subscriberId: options.subscriberId,
    now: (options.now || new Date()).getTime(),
    expiresInSeconds: options.expiresInSeconds ?? COMPLEX_FACTS_MANAGE_TTL_SECONDS,
  });
  return link(options.config, "/complex-facts/newsletter/manage", token);
}

export async function complexFactsUnsubscribeUrl(options: {
  config: ComplexFactsNewsletterConfig;
  subscriberId: string;
}): Promise<string> {
  requireTokens(options.config);
  const token = await createNewsletterToken({
    secret: options.config.tokenSecret,
    purpose: "unsubscribe",
    subscriberId: options.subscriberId,
  });
  return link(options.config, "/complex-facts/newsletter/unsubscribe", token);
}

/**
 * Double opt-in. Stores a pending record in the Complex Facts list and sends
 * the transactional confirmation through the configured adapter (Cloudflare
 * Email Service by default, or Amazon SES). Refuses to run (and stores
 * nothing) while email is disabled.
 */
export async function requestComplexFactsSubscription(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  email: string;
  source: string;
  /** Preferred language of the issues. Ignored for active readers. */
  locale?: "es" | "en";
  now?: Date;
  fetchImpl?: typeof fetch;
  sesSigner?: ComplexFactsSesSigner;
  smtpConnector?: ComplexFactsSmtpConnector;
}): Promise<{ accepted: true; confirmationSent: boolean }> {
  requireTokens(options.config);
  if (!options.config.email.enabled) {
    throw new ComplexFactsNewsletterUnavailableError(options.config.email.missing);
  }
  const email = normalizeNewsletterEmail(options.email);
  if (!email) throw new Error("invalid_email");

  const storage = complexFactsNewsletterStorage(options.storage);
  const id = await newsletterSubscriberId(email);
  // One clock for the record and the token: the token expiry must be exactly
  // confirmationSentAt + 72 h to be accepted (see tokenMatchesRequest).
  const now = options.now || new Date();
  const prepared = await prepareNewsletterSubscription({
    storage,
    id,
    email,
    locale: options.locale === "en" ? "en" : "es",
    source: options.source,
    now,
  });
  if (!prepared.shouldSendConfirmation) {
    return { accepted: true, confirmationSent: false };
  }

  const locale = prepared.subscriber.locale;
  // Open measurement is never taken from the signup request (anyone can type
  // an address there). Only the mailbox owner chooses it, on the confirm page.
  const pending: ComplexFactsSubscriber = {
    ...prepared.subscriber,
    openTracking: "denied",
    openTrackingUpdatedAt: now.toISOString(),
  };
  await saveNewsletterSubscriber(storage, pending, { expected: prepared.subscriber });
  if (!await reserveComplexFactsEmailSlot({ storage: options.storage, now })) {
    await markConfirmationDeliveryFailed({ storage, subscriber: pending, now });
    throw new ComplexFactsRateLimitedError();
  }

  const token = await createNewsletterToken({
    secret: options.config.tokenSecret,
    purpose: "confirm",
    subscriberId: id,
    now: now.getTime(),
    expiresInSeconds: CONFIRMATION_TTL_SECONDS,
  });
  const confirmationUrl = link(
    options.config,
    "/complex-facts/newsletter/confirm",
    token,
  );
  const copy = CONFIRM_COPY[locale];
  const subject = copy.subject;
  const text = [
    copy.title,
    "",
    copy.intro,
    confirmationUrl,
    "",
    copy.ignore,
  ].join("\n");
  const html = `<!doctype html><html lang="${locale}"><body style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:32px 20px;color:#1b1b18">
<h1 style="font-size:22px">${escapeHtml(copy.title)}</h1>
<p>${escapeHtml(copy.intro)}</p>
<p style="margin:28px 0"><a href="${escapeHtml(confirmationUrl)}" style="background:#1b1b18;color:#fff;padding:12px 18px;text-decoration:none;border-radius:6px">${escapeHtml(copy.button)}</a></p>
<p style="color:#777;font-size:13px">${escapeHtml(copy.ignore)}</p>
</body></html>`;

  try {
    await sendComplexFactsTransactionalEmail({
      config: options.config.email,
      message: {
        from: options.config.email.fromEmail,
        to: email,
        subject,
        html,
        text,
        replyTo: options.config.email.replyTo,
      },
      fetchImpl: options.fetchImpl,
      sesSigner: options.sesSigner,
      smtpConnector: options.smtpConnector,
    });
  } catch (error) {
    await markConfirmationDeliveryFailed({
      storage,
      subscriber: prepared.subscriber,
      now,
    });
    throw error;
  }
  return { accepted: true, confirmationSent: true };
}

const CONFIRM_COPY = {
  es: {
    subject: `Confirma tu suscripción a ${COMPLEX_FACTS_NAME}`,
    title: "Confirma tu suscripción",
    intro: `Abre este enlace y pulsa Confirmar para recibir ${COMPLEX_FACTS_NAME} por correo. Caduca en 72 horas.`,
    button: "Abrir confirmación",
    ignore: "Si no lo pediste, ignora este correo.",
  },
  en: {
    subject: `Confirm your ${COMPLEX_FACTS_NAME} subscription`,
    title: "Confirm your subscription",
    intro: `Open this link and press Confirm to receive ${COMPLEX_FACTS_NAME} by email. It expires in 72 hours.`,
    button: "Open confirmation",
    ignore: "If you did not ask for this, ignore this email.",
  },
} as const;

async function subscriberFromToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  purpose: "confirm" | "unsubscribe";
  now?: Date;
}): Promise<NewsletterSubscriber | null> {
  return (await verifiedSubscriber(options))?.subscriber ?? null;
}

async function verifiedSubscriber(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  purpose: "confirm" | "unsubscribe";
  now?: Date;
}): Promise<{ subscriber: NewsletterSubscriber; expiresAt?: number } | null> {
  requireTokens(options.config);
  const payload = await verifyNewsletterToken({
    token: options.token,
    secret: options.config.tokenSecret,
    purpose: options.purpose,
    now: (options.now || new Date()).getTime(),
  });
  if (!payload) return null;
  const subscriber = await getNewsletterSubscriber(
    complexFactsNewsletterStorage(options.storage),
    payload.subscriberId,
  );
  return subscriber ? { subscriber, expiresAt: payload.expiresAt } : null;
}

export type ComplexFactsConfirmResult =
  | "confirmed"
  | "already_confirmed"
  | "unsubscribed"
  | "invalid";

/** What the confirm page can show for a token, without changing anything. */
export type ComplexFactsConfirmState =
  | "pending"
  | "already_confirmed"
  | "unsubscribed"
  | "invalid";

/**
 * A confirm token belongs to one signup request: it is valid only while the
 * record is still pending for that same request (the token expiry is
 * confirmationSentAt + 72 h). A newer request, a failed delivery, a baja or a
 * confirmation all make older links useless.
 */
function tokenMatchesRequest(subscriber: NewsletterSubscriber, expiresAt?: number): boolean {
  const sentAt = subscriber.confirmationSentAt
    ? Date.parse(subscriber.confirmationSentAt)
    : Number.NaN;
  return (
    Number.isFinite(sentAt) &&
    typeof expiresAt === "number" &&
    expiresAt === sentAt + CONFIRMATION_TTL_SECONDS * 1000
  );
}

function confirmState(
  found: { subscriber: NewsletterSubscriber; expiresAt?: number } | null,
): ComplexFactsConfirmState {
  if (!found) return "invalid";
  const { subscriber, expiresAt } = found;
  if (subscriber.status === "unsubscribed") return "unsubscribed";
  if (subscriber.status === "active") return "already_confirmed";
  if (subscriber.confirmationFlow === "combined") return "invalid";
  return tokenMatchesRequest(subscriber, expiresAt) ? "pending" : "invalid";
}

/**
 * Read-only check for GET: link scanners and previews that open the link
 * never confirm an address or grant measurement.
 */
export async function inspectComplexFactsConfirmToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  now?: Date;
}): Promise<{ state: ComplexFactsConfirmState; locale: "es" | "en"; maskedEmail?: string }> {
  const found = await verifiedSubscriber({ ...options, purpose: "confirm" });
  const state = confirmState(found);
  if (!found || state === "invalid") return { state: "invalid", locale: found?.subscriber.locale ?? "es" };
  return {
    state,
    locale: found.subscriber.locale,
    ...(state === "pending" ? { maskedEmail: maskNewsletterEmail(found.subscriber.email) } : {}),
  };
}

export async function confirmComplexFactsToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  openTracking?: boolean;
  now?: Date;
}): Promise<ComplexFactsConfirmResult> {
  return (await confirmComplexFactsTokenDetailed(options)).result;
}

/**
 * POST from the confirm page. Confirms only a pending request whose token is
 * valid, unexpired and from that same request. `openTracking` is the owner's
 * choice on that page (unchecked by default); anything else is "denied".
 * A baja is never reactivated.
 */
export async function confirmComplexFactsTokenDetailed(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  openTracking?: boolean;
  now?: Date;
}): Promise<{ result: ComplexFactsConfirmResult; locale: "es" | "en" }> {
  const found = await verifiedSubscriber({ ...options, purpose: "confirm" });
  const state = confirmState(found);
  if (!found || state === "invalid") return { result: "invalid", locale: found?.subscriber.locale ?? "es" };
  const locale = found.subscriber.locale;
  if (state !== "pending") return { result: state, locale };

  const storage = complexFactsNewsletterStorage(options.storage);
  // Re-read right before writing so a baja or a newer request in between wins.
  const current = await getNewsletterSubscriber(storage, found.subscriber.id);
  if (!current || confirmState({ subscriber: current, expiresAt: found.expiresAt }) !== "pending") {
    const late = confirmState(current ? { subscriber: current, expiresAt: found.expiresAt } : null);
    return { result: late === "pending" ? "invalid" : late, locale };
  }
  const nowIso = (options.now || new Date()).toISOString();
  const confirmed: ComplexFactsSubscriber = {
    ...current,
    status: "active",
    confirmationMethod: "reader",
    confirmedAt: nowIso,
    updatedAt: nowIso,
    openTracking: options.openTracking === true ? "granted" : "denied",
    openTrackingUpdatedAt: nowIso,
  };
  await saveNewsletterSubscriber(storage, confirmed, { expected: current });
  return { result: "confirmed", locale };
}

export async function inspectComplexFactsUnsubscribeToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  now?: Date;
}): Promise<NewsletterSubscriber | null> {
  return subscriberFromToken({ ...options, purpose: "unsubscribe" });
}

export async function unsubscribeComplexFactsToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  now?: Date;
}): Promise<NewsletterSubscriber | null> {
  const subscriber = await inspectComplexFactsUnsubscribeToken(options);
  if (!subscriber) return null;
  return unsubscribeNewsletterSubscriber({
    storage: complexFactsNewsletterStorage(options.storage),
    id: subscriber.id,
    now: options.now,
  });
}
