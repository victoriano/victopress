import type { StorageAdapter } from "~/lib/content-engine/types";
import {
  newsletterSubscriberId,
  verifyNewsletterToken,
} from "~/lib/newsletter/crypto.server";
import {
  getNewsletterSubscriber,
  listNewsletterSubscribers,
  normalizeNewsletterEmail,
  saveNewsletterSubscriber,
  unsubscribeNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import { escapeHtml } from "~/lib/markdown";
import { COMPLEX_FACTS_NAME } from "./config";
import { deleteComplexFactsReaderOpens } from "./campaigns.server";
import { sendComplexFactsTransactionalEmail } from "./email.server";
import {
  ComplexFactsNewsletterUnavailableError,
  complexFactsManageSecret,
  complexFactsManageUrl,
  type ComplexFactsNewsletterConfig,
} from "./newsletter.server";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";
import type { ComplexFactsSesSigner } from "./ses.server";
import type { ComplexFactsSmtpConnector } from "./ses-smtp.server";
import type { ComplexFactsOpenConsent, ComplexFactsSubscriber } from "./settings.server";
import {
  ComplexFactsRateLimitedError,
  reserveComplexFactsEmailSlot,
} from "./throttle.server";

const MANAGE_LINK_TTL_SECONDS = 24 * 60 * 60;
const MANAGE_LINK_COOLDOWN_MS = 10 * 60 * 1000;

const MANAGE_COPY = {
  es: {
    subject: `Gestiona tu suscripción a ${COMPLEX_FACTS_NAME}`,
    title: "Gestiona tu suscripción",
    intro: "Con este enlace puedes cambiar el idioma, el permiso de medir aperturas o darte de baja. Caduca en 24 horas.",
    button: "Gestionar suscripción",
    ignore: "Si no lo pediste, ignora este correo. No cambia nada.",
  },
  en: {
    subject: `Manage your ${COMPLEX_FACTS_NAME} subscription`,
    title: "Manage your subscription",
    intro: "Use this link to change your language, the open measurement permission or to unsubscribe. It expires in 24 hours.",
    button: "Manage subscription",
    ignore: "If you did not ask for this, ignore this email. Nothing changes.",
  },
} as const;

/**
 * Sends a manage link to an active reader. The caller always answers the
 * same neutral message, whatever happens here, so addresses cannot be
 * enumerated. Returns whether an email was sent (for tests and logs only).
 */
export async function requestComplexFactsManageLink(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  email: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  sesSigner?: ComplexFactsSesSigner;
  smtpConnector?: ComplexFactsSmtpConnector;
}): Promise<{ sent: boolean }> {
  complexFactsManageSecret(options.config);
  if (!options.config.email.enabled) {
    throw new ComplexFactsNewsletterUnavailableError(options.config.email.missing);
  }
  const email = normalizeNewsletterEmail(options.email);
  if (!email) throw new Error("invalid_email");
  const storage = complexFactsNewsletterStorage(options.storage);
  const subscriber = await getNewsletterSubscriber(
    storage,
    await newsletterSubscriberId(email),
  ) as ComplexFactsSubscriber | null;
  if (!subscriber || subscriber.status !== "active") return { sent: false };

  const now = options.now || new Date();
  const last = subscriber.manageLinkSentAt ? Date.parse(subscriber.manageLinkSentAt) : 0;
  if (Number.isFinite(last) && now.getTime() - last < MANAGE_LINK_COOLDOWN_MS) {
    return { sent: false };
  }
  if (!await reserveComplexFactsEmailSlot({ storage: options.storage, now })) {
    throw new ComplexFactsRateLimitedError();
  }
  await saveNewsletterSubscriber(storage, {
    ...subscriber,
    manageLinkSentAt: now.toISOString(),
  } as ComplexFactsSubscriber, { expected: subscriber });

  const url = await complexFactsManageUrl({
    config: options.config,
    subscriberId: subscriber.id,
    expiresInSeconds: MANAGE_LINK_TTL_SECONDS,
    now,
  });
  const copy = MANAGE_COPY[subscriber.locale];
  await sendComplexFactsTransactionalEmail({
    config: options.config.email,
    message: {
      from: options.config.email.fromEmail,
      to: subscriber.email,
      subject: copy.subject,
      text: [copy.title, "", copy.intro, url, "", copy.ignore].join("\n"),
      html: `<!doctype html><html lang="${subscriber.locale}"><body style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:32px 20px;color:#1b1b18">
<h1 style="font-size:22px">${escapeHtml(copy.title)}</h1>
<p>${escapeHtml(copy.intro)}</p>
<p style="margin:28px 0"><a href="${escapeHtml(url)}" style="background:#1b1b18;color:#fff;padding:12px 18px;text-decoration:none;border-radius:6px">${escapeHtml(copy.button)}</a></p>
<p style="color:#777;font-size:13px">${escapeHtml(copy.ignore)}</p>
</body></html>`,
      replyTo: options.config.email.replyTo,
    },
    fetchImpl: options.fetchImpl,
    sesSigner: options.sesSigner,
    smtpConnector: options.smtpConnector,
  });
  return { sent: true };
}

/** Reader behind a manage token, or null. */
export async function inspectComplexFactsManageToken(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  now?: Date;
}): Promise<ComplexFactsSubscriber | null> {
  if (!options.token || options.token.length > 1000) return null;
  const payload = await verifyNewsletterToken({
    token: options.token,
    secret: complexFactsManageSecret(options.config),
    purpose: "confirm",
    now: (options.now || new Date()).getTime(),
  });
  if (!payload) return null;
  const subscriber = await getNewsletterSubscriber(
    complexFactsNewsletterStorage(options.storage),
    payload.subscriberId,
  ) as ComplexFactsSubscriber | null;
  // A new enrollment must not reopen an old mailbox's preference link.
  if (subscriber?.lastRemovalAt &&
      (!payload.issuedAt || payload.issuedAt <= Date.parse(subscriber.lastRemovalAt))) return null;
  return subscriber;
}

/** Shared by the reader's manage page and the admin. */
export async function updateComplexFactsReader(options: {
  storage: StorageAdapter;
  subscriberId: string;
  locale?: "es" | "en";
  openTracking?: ComplexFactsOpenConsent;
  now?: Date;
}): Promise<ComplexFactsSubscriber | null> {
  const storage = complexFactsNewsletterStorage(options.storage);
  const existing = await getNewsletterSubscriber(
    storage,
    options.subscriberId,
  ) as ComplexFactsSubscriber | null;
  if (!existing) return null;
  const nowIso = (options.now || new Date()).toISOString();
  const next: ComplexFactsSubscriber = { ...existing };
  let changed = false;
  if (options.locale && options.locale !== existing.locale) {
    next.locale = options.locale;
    next.localeUpdatedAt = nowIso;
    changed = true;
  }
  const currentConsent = existing.openTracking === "granted" ? "granted" : "denied";
  if (options.openTracking && options.openTracking !== currentConsent) {
    next.openTracking = options.openTracking;
    next.openTrackingUpdatedAt = nowIso;
    changed = true;
  }
  if (!changed) return existing;
  next.updatedAt = nowIso;
  await saveNewsletterSubscriber(storage, next, { expected: existing });
  if (options.openTracking === "denied" && currentConsent === "granted") {
    // Withdrawing permission also removes what was measured for this reader.
    await deleteComplexFactsReaderOpens({
      storage: options.storage,
      subscriberId: existing.id,
    });
  }
  return next;
}

export async function unsubscribeComplexFactsReader(options: {
  storage: StorageAdapter;
  subscriberId: string;
  now?: Date;
}): Promise<ComplexFactsSubscriber | null> {
  return await unsubscribeNewsletterSubscriber({
    storage: complexFactsNewsletterStorage(options.storage),
    id: options.subscriberId,
    now: options.now,
  }) as ComplexFactsSubscriber | null;
}

/** Only for the authenticated reader list and individual reader page. */
export interface ComplexFactsReaderRow {
  id: string;
  email: string;
  name: string | null;
  status: "pending" | "active" | "unsubscribed";
  locale: "es" | "en";
  openTracking: ComplexFactsOpenConsent;
  source: string;
  createdAt: string | null;
  confirmedAt: string | null;
  unsubscribedAt: string | null;
}

export function complexFactsReaderRow(subscriber: ComplexFactsSubscriber): ComplexFactsReaderRow {
  // An opt-out imported without a date used the import time as a placeholder.
  // A suppression-only record also has no known original signup date.
  const undatedImport = subscriber.importedFrom === "substack" &&
    subscriber.unsubscribedAt === subscriber.importedAt;
  const suppressionOnly = subscriber.source === "substack-unsubscribed" && !subscriber.signupAt;
  return {
    id: subscriber.id,
    email: subscriber.email,
    name: subscriber.name || null,
    status: subscriber.status,
    locale: subscriber.locale,
    openTracking: subscriber.openTracking === "granted" ? "granted" : "denied",
    source: subscriber.subscriptionSource || subscriber.source,
    createdAt: suppressionOnly ? null : subscriber.signupAt || subscriber.createdAt,
    confirmedAt: subscriber.confirmedAt || null,
    unsubscribedAt: subscriber.status === "unsubscribed" && !undatedImport
      ? subscriber.unsubscribedAt || null
      : null,
  };
}

/** Admin only. Project just the requested page, never the full subscriber records. */
export async function searchComplexFactsReaders(options: {
  storage: StorageAdapter;
  query?: string;
  status?: string;
  locale?: string;
  openTracking?: string;
  page?: number;
  pageSize?: number;
}): Promise<{
  rows: ComplexFactsReaderRow[];
  total: number;
  page: number;
  pages: number;
}> {
  const all = await listNewsletterSubscribers(
    complexFactsNewsletterStorage(options.storage),
  ) as ComplexFactsSubscriber[];
  const query = (options.query || "").trim().toLowerCase().slice(0, 200);
  const filtered = all.filter((subscriber) =>
    (!query ||
      subscriber.email.toLowerCase().includes(query) ||
      (subscriber.name || "").toLowerCase().includes(query)) &&
    (!options.status || subscriber.status === options.status) &&
    (!options.locale || subscriber.locale === options.locale) &&
    (!options.openTracking ||
      (options.openTracking === "granted") === (subscriber.openTracking === "granted"))
  ).sort((left, right) =>
    (right.signupAt || right.createdAt).localeCompare(left.signupAt || left.createdAt)
  );
  const pageSize = Math.min(Math.max(options.pageSize || 50, 10), 200);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(Math.max(Math.floor(options.page || 1), 1), pages);
  return {
    rows: filtered.slice((page - 1) * pageSize, page * pageSize).map(complexFactsReaderRow),
    total: filtered.length,
    page,
    pages,
  };
}

export async function getComplexFactsReader(
  storage: StorageAdapter,
  id: string,
): Promise<ComplexFactsSubscriber | null> {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  return await getNewsletterSubscriber(
    complexFactsNewsletterStorage(storage),
    id,
  ) as ComplexFactsSubscriber | null;
}
