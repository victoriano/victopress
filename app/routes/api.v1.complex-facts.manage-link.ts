import type { ActionFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { requestComplexFactsManageLink } from "~/lib/complex-facts/manage.server";
import {
  ComplexFactsNewsletterUnavailableError,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import {
  ComplexFactsRateLimitedError,
  throttleComplexFactsRequest,
} from "~/lib/complex-facts/throttle.server";

const headers = {
  "Cache-Control": "no-store, max-age=0",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

const MESSAGES = {
  es: {
    neutral: "Si esa dirección está suscrita, recibirás un enlace para gestionar tu suscripción.",
    invalidEmail: "Introduce un correo electrónico válido.",
    unavailable: "La gestión de suscripciones abrirá pronto.",
    limited: "Demasiados intentos. Prueba de nuevo más tarde.",
  },
  en: {
    neutral: "If that address is subscribed, you will receive a link to manage your subscription.",
    invalidEmail: "Enter a valid email address.",
    unavailable: "Subscription management will open soon.",
    limited: "Too many attempts. Try again later.",
  },
} as const;

function reply(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, ...extra } });
}

export function loader() {
  return reply(405, { ok: false }, { Allow: "POST" });
}

/**
 * Request a manage link by email. Always the same neutral answer (sent, not
 * subscribed, cooldown or delivery problem), so addresses cannot be probed.
 */
export async function action({ context, request }: ActionFunctionArgs) {
  if (request.method !== "POST") return loader();
  let email = "";
  let honeypot = "";
  let locale: "es" | "en" = "es";
  try {
    const body = (request.headers.get("Content-Type") || "").includes("application/json")
      ? await request.json() as Record<string, unknown>
      : Object.fromEntries(await request.formData());
    email = typeof body.email === "string" ? body.email.slice(0, 320) : "";
    honeypot = typeof body.website === "string" ? body.website : "";
    locale = body.locale === "en" ? "en" : "es";
  } catch {
    return reply(400, { ok: false, message: MESSAGES.es.invalidEmail });
  }
  const copy = MESSAGES[locale];
  if (honeypot) return reply(202, { ok: true, message: copy.neutral });

  const storage = getStorage(context, request);
  const config = resolveComplexFactsNewsletterConfig(context, request);
  try {
    await throttleComplexFactsRequest({ context, request, storage, tokenSecret: config.tokenSecret });
  } catch (error) {
    if (!(error instanceof ComplexFactsRateLimitedError)) throw error;
    return reply(429, { ok: false, message: copy.limited }, { "Retry-After": "3600" });
  }
  try {
    await requestComplexFactsManageLink({ storage, config, email });
  } catch (error) {
    if (error instanceof ComplexFactsNewsletterUnavailableError) {
      return reply(503, { ok: false, message: copy.unavailable });
    }
    if (error instanceof Error && error.message === "invalid_email") {
      return reply(400, { ok: false, message: copy.invalidEmail });
    }
    // Delivery problems stay neutral on purpose.
    console.error("[Complex Facts] Manage link failed.", error instanceof Error ? error.name : "error");
  }
  return reply(202, { ok: true, message: copy.neutral });
}
