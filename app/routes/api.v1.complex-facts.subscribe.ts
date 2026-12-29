import { verifyBlogSignup } from "~/lib/subscriptions/signup-verification.server";
import type { ActionFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import {
  ComplexFactsNewsletterUnavailableError,
  requestComplexFactsSubscription,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import {
  ComplexFactsRateLimitedError,
  throttleComplexFactsRequest,
} from "~/lib/complex-facts/throttle.server";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import {
  LISTS_FORM_MARKER,
  readSignupLists,
  runListsSignup,
  SIGNUP_MESSAGES,
  type SignupList,
} from "~/lib/subscriptions/combined-signup.server";

const headers = {
  "Cache-Control": "no-store, max-age=0",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

const MESSAGES = {
  es: {
    accepted: "Revisa tu correo para confirmar la suscripción.",
    invalidRequest: "Solicitud no válida.",
    invalidEmail: "Introduce un correo electrónico válido.",
    unavailable: "Las suscripciones a Complex Facts abrirán pronto.",
    limited: "Demasiados intentos. Prueba de nuevo más tarde.",
    failed: "No he podido iniciar la suscripción. Inténtalo más tarde.",
  },
  en: {
    accepted: "Check your inbox to confirm your subscription.",
    invalidRequest: "Invalid request.",
    invalidEmail: "Enter a valid email address.",
    unavailable: "Complex Facts subscriptions will open soon.",
    limited: "Too many attempts. Try again later.",
    failed: "I could not start the subscription. Try again later.",
  },
} as const;

function reply(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, ...extra } });
}

export function loader() {
  return new Response(JSON.stringify({ ok: false }), {
    status: 405,
    headers: { ...headers, Allow: "POST" },
  });
}

/**
 * Double opt-in signup for the separate Complex Facts list. The answer is
 * the same whether the address is new, pending or already active. Any
 * `openTracking` field is ignored: only the mailbox owner chooses open
 * measurement, on the confirm page.
 */
export async function action({ context, request }: ActionFunctionArgs) {
  if (request.method !== "POST") return loader();

  if (Number(request.headers.get("content-length")) > 16_384) return reply(413, { ok: false, message: MESSAGES.es.invalidRequest });
  let email = "";
  let honeypot = "";
  let source = "facts.victoriano.me";
  let locale: "es" | "en" = "es";
  // undefined = old Facts-only client (unchanged); array = two-box form.
  let lists: SignupList[] | null | undefined;
  try {
    let body: Record<string, unknown>;
    let listValues: unknown[] = [];
    if ((request.headers.get("Content-Type") || "").includes("application/json")) {
      body = await request.json() as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_body");
      if (body.lists !== undefined) {
        listValues = Array.isArray(body.lists) ? body.lists : [body.lists];
      }
    } else {
      const form = await request.formData();
      listValues = form.getAll("lists");
      body = Object.fromEntries(form);
    }
    lists = readSignupLists(body[LISTS_FORM_MARKER], listValues);
    email = typeof body.email === "string" ? body.email.slice(0, 320) : "";
    honeypot = String(body.website || body.company || "");
    if (typeof body.source === "string" && body.source) source = body.source.slice(0, 100);
    locale = body.locale === "en" ? "en" : "es";
  } catch {
    return reply(400, { ok: false, message: MESSAGES.es.invalidRequest });
  }
  const copy = MESSAGES[locale];
  if (honeypot) return reply(202, { ok: true, message: copy.accepted });
  if (lists === null) return reply(400, { ok: false, message: copy.invalidRequest });

  if (lists !== undefined) {
    if (lists.includes("blog")) {
      // Only a verified proxy may add the blog through the Facts API.
      const status = await verifyBlogSignup(context, request, []);
      if (status !== 200) return reply(status, { ok: false, message: SIGNUP_MESSAGES[locale].check });
    }
    const storage = getStorage(context, request);
    const outcome = await runListsSignup({
      storage,
      lists,
      email,
      locale,
      source,
      blogConfig: () => resolveNewsletterConfig(context, request),
      factsConfig: () => resolveComplexFactsNewsletterConfig(context, request),
      throttle: (factsConfig) =>
        throttleComplexFactsRequest({ context, request, storage, tokenSecret: factsConfig.tokenSecret }),
    });
    return reply(
      outcome.status,
      { ok: outcome.status === 202, message: SIGNUP_MESSAGES[locale][outcome.key] },
      outcome.retryAfter ? { "Retry-After": outcome.retryAfter } : {},
    );
  }

  const storage = getStorage(context, request);
  const config = resolveComplexFactsNewsletterConfig(context, request);
  try {
    await throttleComplexFactsRequest({ context, request, storage, tokenSecret: config.tokenSecret });
  } catch (error) {
    if (!(error instanceof ComplexFactsRateLimitedError)) throw error;
    return reply(429, { ok: false, message: copy.limited }, { "Retry-After": "3600" });
  }
  try {
    await requestComplexFactsSubscription({
      storage,
      config,
      email,
      source,
      locale,
    });
    return reply(202, { ok: true, message: copy.accepted });
  } catch (error) {
    if (error instanceof ComplexFactsNewsletterUnavailableError) {
      return reply(503, { ok: false, message: copy.unavailable });
    }
    if (error instanceof ComplexFactsRateLimitedError) {
      // Global email cap: stay neutral so the answer never depends on the address.
      return reply(202, { ok: true, message: copy.accepted });
    }
    if (error instanceof Error && error.message === "invalid_email") {
      return reply(400, { ok: false, message: copy.invalidEmail });
    }
    console.error("[Complex Facts] Subscription failed.", error instanceof Error ? error.name : "error");
    return reply(502, { ok: false, message: copy.failed });
  }
}
