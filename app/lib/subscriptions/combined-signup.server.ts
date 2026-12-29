/**
 * Public signup for one or both lists: Complex Facts and the personal blog.
 *
 * - The form shows two boxes, both ticked by default; the reader may untick
 *   one (at least one must stay ticked). The choice travels as repeated
 *   `lists` values plus a `lists_form=1` marker. Without the marker the old
 *   single-list behaviour of each endpoint is kept unchanged (cached pages,
 *   old clients).
 * - One list chosen: the existing single-list flow runs unchanged.
 * - Both chosen: each list gets its own pending record (existing records are
 *   handled by the shared store exactly as before: active readers are never
 *   touched, recent pending requests keep their cooldown) and ONE email asks
 *   the mailbox owner to confirm. The confirm page names each list with its
 *   own box; only the lists the owner keeps ticked are activated.
 * - The answer never depends on whether the address already exists.
 * - Open measurement is never taken from the signup request. The pending
 *   Complex Facts record is stored with "denied", exactly as today.
 *
 * Storage, record shape and the shared store are not modified: this module
 * only calls the existing store functions.
 */
import type { StorageAdapter } from "~/lib/content-engine/types";
import type { Locale } from "~/lib/i18n";
import { escapeHtml } from "~/lib/markdown";
import {
  createNewsletterToken,
  newsletterSubscriberId,
  verifyNewsletterToken,
} from "~/lib/newsletter/crypto.server";
import type { NewsletterConfig } from "~/lib/newsletter/config.server";
import {
  NewsletterConfigurationError,
  NewsletterValidationError,
  requestNewsletterSubscription,
} from "~/lib/newsletter/newsletter-service.server";
import {
  getNewsletterSubscriber,
  markConfirmationDeliveryFailed,
  maskNewsletterEmail,
  normalizeNewsletterEmail,
  prepareNewsletterSubscription,
  saveNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import type { NewsletterSubscriber } from "~/lib/newsletter/types";
import { COMPLEX_FACTS_NAME } from "~/lib/complex-facts/config";
import { sendComplexFactsTransactionalEmail } from "~/lib/complex-facts/email.server";
import {
  ComplexFactsNewsletterUnavailableError,
  requestComplexFactsSubscription,
  type ComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import type { ComplexFactsSesSigner } from "~/lib/complex-facts/ses.server";
import type { ComplexFactsSmtpConnector } from "~/lib/complex-facts/ses-smtp.server";
import type { ComplexFactsSubscriber } from "~/lib/complex-facts/settings.server";
import {
  ComplexFactsRateLimitedError,
  reserveComplexFactsEmailSlot,
} from "~/lib/complex-facts/throttle.server";

export type SignupList = "facts" | "blog";
/** Display and processing order. */
export const SIGNUP_LISTS: readonly SignupList[] = ["facts", "blog"];
export const LISTS_FORM_MARKER = "lists_form";
export const COMBINED_CONFIRM_PATH = "/subscriptions/confirm";
const CONFIRMATION_TTL_SECONDS = 72 * 60 * 60;

export const LIST_LABELS: Record<Locale, Record<SignupList, string>> = {
  es: { facts: COMPLEX_FACTS_NAME, blog: "Blog personal de Victoriano" },
  en: { facts: COMPLEX_FACTS_NAME, blog: "Victoriano’s personal blog" },
};

export const BLOG_EMAIL_NOTE = {
  es: "Los correos del blog personal incluyen una imagen invisible para estimar las aperturas.",
  en: "Emails from the personal blog include an invisible image to estimate opens.",
} as const;

export const SIGNUP_MESSAGES = {
  es: {
    accepted: "Revisa tu correo para confirmar la suscripción.",
    invalidEmail: "Introduce un correo electrónico válido.",
    check: "No se pudo verificar la solicitud. Recarga la página e inténtalo de nuevo.",
    chooseList: "Elige al menos una lista.",
    invalidRequest: "Solicitud no válida.",
    unavailable: "No he podido iniciar la suscripción. Inténtalo de nuevo en unos minutos.",
    limited: "Demasiados intentos. Prueba de nuevo más tarde.",
    failed: "No he podido iniciar la suscripción. Inténtalo más tarde.",
  },
  en: {
    accepted: "Check your inbox to confirm your subscription.",
    invalidEmail: "Enter a valid email address.",
    check: "We couldn’t verify your request. Reload the page and try again.",
    chooseList: "Choose at least one list.",
    invalidRequest: "Invalid request.",
    unavailable: "I could not start the subscription. Please try again in a few minutes.",
    limited: "Too many attempts. Try again later.",
    failed: "I could not start the subscription. Try again later.",
  },
} as const;
export type SignupMessageKey = keyof typeof SIGNUP_MESSAGES.es;

/**
 * Reads the list choice of a form or JSON body.
 * - `undefined`: no list selector in the request (old form): keep old behaviour.
 * - `null`: an unknown list value was sent.
 * - array (possibly empty): the lists chosen, canonical order, no duplicates.
 */
export function readSignupLists(
  marker: unknown,
  values: unknown[],
): SignupList[] | null | undefined {
  const present = marker === "1" || marker === true || values.length > 0;
  if (!present) return undefined;
  if (values.length > 4) return null;
  const chosen = new Set<SignupList>();
  for (const value of values) {
    if (value !== "facts" && value !== "blog") return null;
    chosen.add(value);
  }
  return SIGNUP_LISTS.filter((list) => chosen.has(list));
}

function storageFor(storage: StorageAdapter, list: SignupList): StorageAdapter {
  return list === "facts" ? complexFactsNewsletterStorage(storage) : storage;
}

function canonicalLists(lists: SignupList[]): SignupList[] {
  return SIGNUP_LISTS.filter((list) => lists.includes(list));
}

/** `blog,facts` style parameter for the confirm link (sorted, stable). */
export function listsParam(lists: SignupList[]): string {
  return [...canonicalLists(lists)].sort().join(",");
}

export function parseListsParam(value: string | null): SignupList[] | null {
  if (!value) return null;
  const parts = value.split(",");
  if (parts.some((part) => part !== "facts" && part !== "blog")) return null;
  const lists = canonicalLists(parts as SignupList[]);
  if (lists.length === 0 || lists.length !== parts.length) return null;
  return listsParam(lists) === value ? lists : null;
}

/**
 * Signing key of a combined confirm link. It depends on the exact set of
 * lists and on each list's own token key, so the `lists` parameter cannot be
 * widened, a combined link is never accepted by the single-list confirm
 * pages (different keys) and rotating either list's key invalidates it.
 */
function combinedSecret(
  lists: SignupList[],
  blogConfig: NewsletterConfig,
  factsConfig: ComplexFactsNewsletterConfig,
): string {
  const blog = lists.includes("blog") ? blogConfig.tokenSecret : "";
  const facts = lists.includes("facts") ? factsConfig.tokenSecret : "";
  if (lists.includes("blog") && blog.length < 32) throw new NewsletterConfigurationError();
  if (lists.includes("facts") && !facts) {
    throw new ComplexFactsNewsletterUnavailableError(["NEWSLETTER_TOKEN_SECRET"]);
  }
  return `subscriptions:v1:${listsParam(lists)}:${blog}|${facts}`;
}

function requireBoth(blogConfig: NewsletterConfig, factsConfig: ComplexFactsNewsletterConfig) {
  if (!blogConfig.configured || blogConfig.tokenSecret.length < 32) {
    throw new NewsletterConfigurationError();
  }
  if (!factsConfig.tokenSecret) {
    throw new ComplexFactsNewsletterUnavailableError(["NEWSLETTER_TOKEN_SECRET"]);
  }
  if (!factsConfig.email.enabled) {
    throw new ComplexFactsNewsletterUnavailableError(factsConfig.email.missing);
  }
}

const EMAIL_COPY = {
  es: {
    subject: "Confirma tus suscripciones",
    title: "Confirma tus suscripciones",
    intro: "Has elegido recibir estas dos newsletters.",
    action: "Puedes desmarcar cualquiera antes de pulsar Confirmar. El enlace caduca en 72 horas.",
    single: (name: string) => `Confirma tu suscripción a ${name}`,
    singleIntro: "Solo falta confirmar esta suscripción.",
    singleAction: "Abre el enlace y pulsa Confirmar en las próximas 72 horas.",
    button: "Revisar mi selección",
    ignore: "Si no lo pediste, ignora este correo. Tus suscripciones no cambiarán.",
  },
  en: {
    subject: "Confirm your subscriptions",
    title: "Confirm your subscriptions",
    intro: "You chose both newsletters.",
    action: "You can uncheck either one before pressing Confirm. The link expires in 72 hours.",
    single: (name: string) => `Confirm your subscription to ${name}`,
    singleIntro: "Only this subscription needs confirmation.",
    singleAction: "Open the link and press Confirm within 72 hours.",
    button: "Review my selection",
    ignore: "If you didn’t request this, ignore this email. Your subscriptions won’t change.",
  },
} as const;

export function buildCombinedConfirmationEmail(options: {
  locale: Locale;
  lists: SignupList[];
  confirmationUrl: string;
}): { subject: string; html: string; text: string } {
  const messages = EMAIL_COPY[options.locale];
  const names = canonicalLists(options.lists).map((list) => LIST_LABELS[options.locale][list]);
  const blogNote = options.lists.includes("blog") ? BLOG_EMAIL_NOTE[options.locale] : "";
  const copy = names.length === 1 ? {
    ...messages, title: messages.single(names[0]), subject: messages.single(names[0]),
    intro: messages.singleIntro, action: messages.singleAction,
  } : messages;
  const text = [
    copy.title,
    "",
    copy.intro,
    ...names.map((name) => `- ${name}`),
    ...(blogNote ? ["", blogNote] : []),
    "",
    copy.action,
    options.confirmationUrl,
    "",
    copy.ignore,
  ].join("\n");
  const html = `<!doctype html><html lang="${options.locale}"><body style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:32px 20px;color:#1b1b18">
<h1 style="font-size:22px">${escapeHtml(copy.title)}</h1>
<p>${escapeHtml(copy.intro)}</p>
<ul>${names.map((name) => `<li>${escapeHtml(name)}</li>`).join("")}</ul>
${blogNote ? `<p style="color:#555;font-size:14px">${escapeHtml(blogNote)}</p>` : ""}
<p>${escapeHtml(copy.action)}</p>
<p style="margin:28px 0"><a href="${escapeHtml(options.confirmationUrl)}" style="background:#1b1b18;color:#fff;padding:12px 18px;text-decoration:none;border-radius:6px">${escapeHtml(copy.button)}</a></p>
<p style="color:#777;font-size:13px">${escapeHtml(copy.ignore)}</p>
</body></html>`;
  return { subject: copy.subject, html, text };
}

/**
 * Both lists. Prepares a pending record in each list that needs one and
 * sends ONE confirmation naming exactly those lists, through the Complex
 * Facts transactional adapter and inside its email budget. Lists where the
 * reader is already active (or has a confirmation sent in the last minutes)
 * are left untouched and not named.
 */
export async function requestCombinedSubscription(options: {
  storage: StorageAdapter;
  blogConfig: NewsletterConfig;
  factsConfig: ComplexFactsNewsletterConfig;
  email: string;
  locale: Locale;
  source: string;
  lists?: SignupList[];
  now?: Date;
  fetchImpl?: typeof fetch;
  sesSigner?: ComplexFactsSesSigner;
  smtpConnector?: ComplexFactsSmtpConnector;
}): Promise<{ accepted: true; confirmationSent: boolean; lists: SignupList[] }> {
  requireBoth(options.blogConfig, options.factsConfig);
  const email = normalizeNewsletterEmail(options.email);
  if (!email) throw new NewsletterValidationError("invalid_email");
  const wanted = canonicalLists(options.lists ?? ["facts", "blog"]);
  const id = await newsletterSubscriberId(email);
  // One clock for every record and the token (see tokenMatchesRequest).
  const now = options.now || new Date();
  const locale: Locale = options.locale === "en" ? "en" : "es";

  const pending: Array<{ list: SignupList; subscriber: NewsletterSubscriber }> = [];
  for (const list of wanted) {
    const store = storageFor(options.storage, list);
    const prepared = await prepareNewsletterSubscription({
      storage: store,
      id,
      email,
      locale,
      source: options.source,
      flow: "combined",
      now,
    });
    if (!prepared.shouldSendConfirmation) continue;
    let subscriber = prepared.subscriber;
    if (list === "facts") {
      const denied: ComplexFactsSubscriber = {
        ...subscriber,
        openTracking: "denied",
        openTrackingUpdatedAt: now.toISOString(),
      };
      await saveNewsletterSubscriber(store, denied, { expected: subscriber });
      subscriber = denied;
    }
    pending.push({ list, subscriber });
  }
  if (pending.length === 0) return { accepted: true, confirmationSent: false, lists: [] };

  const failAll = async () => {
    for (const item of pending) {
      await markConfirmationDeliveryFailed({
        storage: storageFor(options.storage, item.list),
        subscriber: item.subscriber,
        now,
      });
    }
  };

  if (!await reserveComplexFactsEmailSlot({ storage: options.storage, now })) {
    await failAll();
    throw new ComplexFactsRateLimitedError();
  }

  const lists = pending.map((item) => item.list);
  const token = await createNewsletterToken({
    secret: combinedSecret(lists, options.blogConfig, options.factsConfig),
    purpose: "confirm",
    subscriberId: id,
    now: now.getTime(),
    expiresInSeconds: CONFIRMATION_TTL_SECONDS,
  });
  const url = new URL(COMBINED_CONFIRM_PATH, `${options.factsConfig.baseUrl}/`);
  url.searchParams.set("lists", listsParam(lists));
  url.searchParams.set("token", token);
  const message = buildCombinedConfirmationEmail({ locale, lists, confirmationUrl: url.toString() });

  try {
    await sendComplexFactsTransactionalEmail({
      config: options.factsConfig.email,
      message: {
        from: options.factsConfig.email.fromEmail,
        to: email,
        subject: message.subject,
        html: message.html,
        text: message.text,
        replyTo: options.factsConfig.email.replyTo,
      },
      fetchImpl: options.fetchImpl,
      sesSigner: options.sesSigner,
      smtpConnector: options.smtpConnector,
    });
  } catch (error) {
    await failAll();
    throw error;
  }
  return { accepted: true, confirmationSent: true, lists };
}

export type CombinedListState = "pending" | "already_confirmed" | "unsubscribed" | "invalid";

/** Same rule as the Complex Facts confirm page: the link belongs to one request. */
function listState(subscriber: NewsletterSubscriber | null, expiresAt?: number): CombinedListState {
  if (!subscriber) return "invalid";
  if (subscriber.status === "unsubscribed") return "unsubscribed";
  if (subscriber.status === "active") return "already_confirmed";
  if (subscriber.confirmationFlow !== "combined") return "invalid";
  const sentAt = subscriber.confirmationSentAt ? Date.parse(subscriber.confirmationSentAt) : Number.NaN;
  return Number.isFinite(sentAt) && typeof expiresAt === "number" &&
      expiresAt === sentAt + CONFIRMATION_TTL_SECONDS * 1000
    ? "pending"
    : "invalid";
}

async function verifyCombined(options: {
  storage: StorageAdapter;
  blogConfig: NewsletterConfig;
  factsConfig: ComplexFactsNewsletterConfig;
  token: string;
  lists: string | null;
  now?: Date;
}) {
  const lists = parseListsParam(options.lists);
  if (!lists) return null;
  const payload = await verifyNewsletterToken({
    token: options.token,
    secret: combinedSecret(lists, options.blogConfig, options.factsConfig),
    purpose: "confirm",
    now: (options.now || new Date()).getTime(),
  });
  if (!payload) return null;
  const records = await Promise.all(lists.map(async (list) => ({
    list,
    subscriber: await getNewsletterSubscriber(storageFor(options.storage, list), payload.subscriberId),
  })));
  return { lists, payload, records };
}

/** GET: read-only. Link scanners and previews never confirm anything. */
export async function inspectCombinedConfirmToken(options: {
  storage: StorageAdapter;
  blogConfig: NewsletterConfig;
  factsConfig: ComplexFactsNewsletterConfig;
  token: string;
  lists: string | null;
  now?: Date;
}): Promise<{
  valid: boolean;
  locale: Locale;
  maskedEmail?: string;
  lists: Array<{ list: SignupList; state: CombinedListState }>;
}> {
  const found = await verifyCombined(options);
  if (!found) return { valid: false, locale: "es", lists: [] };
  const states = found.records.map(({ list, subscriber }) => ({
    list,
    state: listState(subscriber, found.payload.expiresAt),
  }));
  const first = found.records.find((item) => item.subscriber)?.subscriber;
  const anyPending = states.some((item) => item.state === "pending");
  const anyKnown = states.some((item) => item.state !== "invalid");
  return {
    valid: anyKnown,
    locale: first?.locale === "en" ? "en" : "es",
    ...(anyPending && first ? { maskedEmail: maskNewsletterEmail(first.email) } : {}),
    lists: states,
  };
}

export type CombinedConfirmResult = CombinedListState | "confirmed" | "not_chosen";

/**
 * POST from the confirm page. Activates only the lists the owner kept
 * ticked, each only while still pending for this same request (re-read right
 * before writing, so a baja or a newer request in between wins). Unticked
 * lists are left exactly as they are. Complex Facts open measurement is
 * granted only if the owner ticked that separate, unticked-by-default box.
 */
export async function confirmCombinedToken(options: {
  storage: StorageAdapter;
  blogConfig: NewsletterConfig;
  factsConfig: ComplexFactsNewsletterConfig;
  token: string;
  lists: string | null;
  chosen: SignupList[];
  openTracking?: boolean;
  now?: Date;
}): Promise<{ valid: boolean; locale: Locale; results: Array<{ list: SignupList; result: CombinedConfirmResult }> }> {
  const found = await verifyCombined(options);
  if (!found) return { valid: false, locale: "es", results: [] };
  const nowIso = (options.now || new Date()).toISOString();
  const first = found.records.find((item) => item.subscriber)?.subscriber;
  const results: Array<{ list: SignupList; result: CombinedConfirmResult }> = [];
  for (const { list } of found.records) {
    if (!options.chosen.includes(list)) {
      results.push({ list, result: "not_chosen" });
      continue;
    }
    const store = storageFor(options.storage, list);
    const current = await getNewsletterSubscriber(store, found.payload.subscriberId);
    const state = listState(current, found.payload.expiresAt);
    if (state !== "pending" || !current) {
      results.push({ list, result: state });
      continue;
    }
    const confirmed: ComplexFactsSubscriber = {
      ...current,
      status: "active",
      confirmationMethod: "reader",
      confirmedAt: nowIso,
      updatedAt: nowIso,
      ...(list === "facts"
        ? {
          openTracking: options.openTracking === true ? "granted" as const : "denied" as const,
          openTrackingUpdatedAt: nowIso,
        }
        : {}),
    };
    await saveNewsletterSubscriber(store, confirmed, { expected: current });
    results.push({ list, result: "confirmed" });
  }
  return { valid: true, locale: first?.locale === "en" ? "en" : "es", results };
}

/**
 * Route helper: runs the flow for the chosen lists and maps every outcome to
 * a status and a neutral message key. All forms share one per-client allowance,
 * including the legacy blog-only form.
 */
export async function runListsSignup(options: {
  storage: StorageAdapter;
  lists: SignupList[];
  email: string;
  locale: Locale;
  source: string;
  blogConfig: () => NewsletterConfig;
  factsConfig: () => ComplexFactsNewsletterConfig;
  throttle: (factsConfig: ComplexFactsNewsletterConfig) => Promise<void>;
  now?: Date;
  fetchImpl?: typeof fetch;
  sesSigner?: ComplexFactsSesSigner;
  smtpConnector?: ComplexFactsSmtpConnector;
}): Promise<{ status: number; key: SignupMessageKey; retryAfter?: string }> {
  const { lists } = options;
  if (lists.length === 0) return { status: 400, key: "chooseList" };

  const blogOnly = lists.length === 1 && lists[0] === "blog";
  const factsConfig = options.factsConfig();
  try {
    // If the optional Facts key is present but unusable, a blog-only
    // request still needs a stable client limit. Never skip throttling.
    const secret = factsConfig.tokenSecret || (blogOnly ? options.blogConfig().tokenSecret : "");
    if (secret.length < 32) return { status: 503, key: "unavailable" };
    await options.throttle({ ...factsConfig, tokenSecret: secret });
  } catch (error) {
    if (error instanceof ComplexFactsRateLimitedError) {
      return { status: 429, key: "limited", retryAfter: "3600" };
    }
    return { status: 503, key: "unavailable" };
  }
  if (blogOnly) {
    try {
      await requestNewsletterSubscription({
        storage: options.storage,
        config: options.blogConfig(),
        email: options.email,
        locale: options.locale,
        source: options.source,
        now: options.now,
        fetchImpl: options.fetchImpl,
      });
      return { status: 202, key: "accepted" };
    } catch (error) {
      if (error instanceof NewsletterValidationError) return { status: 400, key: "invalidEmail" };
      console.error("[Subscriptions] Blog signup failed.", error instanceof Error ? error.name : "error");
      return { status: 503, key: "unavailable" };
    }
  }

  try {
    if (lists.length === 1) {
      await requestComplexFactsSubscription({
        storage: options.storage,
        config: factsConfig,
        email: options.email,
        source: options.source,
        locale: options.locale,
        now: options.now,
        fetchImpl: options.fetchImpl,
        sesSigner: options.sesSigner,
        smtpConnector: options.smtpConnector,
      });
    } else {
      await requestCombinedSubscription({
        storage: options.storage,
        blogConfig: options.blogConfig(),
        factsConfig,
        email: options.email,
        locale: options.locale,
        source: options.source,
        lists,
        now: options.now,
        fetchImpl: options.fetchImpl,
        sesSigner: options.sesSigner,
        smtpConnector: options.smtpConnector,
      });
    }
    return { status: 202, key: "accepted" };
  } catch (error) {
    if (error instanceof ComplexFactsNewsletterUnavailableError || error instanceof NewsletterConfigurationError) {
      return { status: 503, key: "unavailable" };
    }
    // Global email cap: stay neutral so the answer never depends on the address.
    if (error instanceof ComplexFactsRateLimitedError) return { status: 202, key: "accepted" };
    if (
      error instanceof NewsletterValidationError ||
      (error instanceof Error && error.message === "invalid_email")
    ) {
      return { status: 400, key: "invalidEmail" };
    }
    console.error("[Subscriptions] Signup failed.", error instanceof Error ? error.name : "error");
    return { status: 502, key: "failed" };
  }
}
