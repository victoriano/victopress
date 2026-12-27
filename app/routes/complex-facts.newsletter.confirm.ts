/**
 * Double opt-in confirmation page.
 *
 * GET never changes anything: link scanners, previews and prefetchers open
 * links in emails, so GET only shows the masked address and a Confirm button.
 * POST (the reader pressing the button) confirms a still pending request with
 * a valid, unexpired token from that same request. The open-measurement box is
 * optional and unchecked; only the person on this page can tick it.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { escapeHtml } from "~/lib/markdown";
import { complexFactsStatusPage } from "~/lib/complex-facts/status-page.server";
import {
  ComplexFactsNewsletterUnavailableError,
  confirmComplexFactsTokenDetailed,
  inspectComplexFactsConfirmToken,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";

const COPY = {
  es: {
    title: "Confirma tu suscripción",
    pending: (masked: string) => `Vas a suscribir ${masked} a Complex Facts. Pulsa Confirmar para terminar.`,
    tracking: "Permito medir si abro los correos (opcional)",
    trackingHelp: "Cada correo llevaría una imagen invisible que indica que se abrió. Es aproximado: algunos programas de correo la cargan solos y otros bloquean imágenes. No se miden clics. Puedes cambiarlo cuando quieras desde el enlace de gestión de cada número.",
    button: "Confirmar",
    ignore: "Si no lo pediste, cierra esta página y no pasará nada.",
    confirmed: "Suscripción confirmada. Recibirás los próximos números de Complex Facts.",
    already_confirmed: "Tu suscripción ya estaba confirmada.",
    unsubscribed: "Esta dirección se dio de baja. Suscríbete de nuevo desde la web si quieres volver.",
    invalid: "El enlace no es válido o ha caducado. Pide uno nuevo desde la web.",
    unavailable: "Las suscripciones no están disponibles todavía.",
  },
  en: {
    title: "Confirm your subscription",
    pending: (masked: string) => `You are about to subscribe ${masked} to Complex Facts. Press Confirm to finish.`,
    tracking: "I allow measuring whether I open the emails (optional)",
    trackingHelp: "Each email would carry an invisible image that signals it was opened. It is approximate: some mail apps load it on their own and others block images. Clicks are never measured. You can change it at any time from the manage link in every issue.",
    button: "Confirm",
    ignore: "If you did not ask for this, close this page and nothing will happen.",
    confirmed: "Subscription confirmed. You will receive the next Complex Facts issues.",
    already_confirmed: "Your subscription was already confirmed.",
    unsubscribed: "This address unsubscribed. Subscribe again from the website if you want to come back.",
    invalid: "The link is not valid or has expired. Ask for a new one on the website.",
    unavailable: "Subscriptions are not available yet.",
  },
} as const;

function tokenFrom(request: Request): string {
  return new URL(request.url).searchParams.get("token") || "";
}

function unavailable(): Response {
  return complexFactsStatusPage({ title: "Complex Facts", body: COPY.es.unavailable, status: 503 });
}

export async function loader({ context, request }: LoaderFunctionArgs) {
  const token = tokenFrom(request);
  try {
    const { state, locale, maskedEmail } = await inspectComplexFactsConfirmToken({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
    const copy = COPY[locale];
    if (state !== "pending" || !maskedEmail) {
      return complexFactsStatusPage({
        title: "Complex Facts",
        body: copy[state === "pending" ? "invalid" : state],
        status: state === "invalid" || state === "pending" ? 400 : 200,
        locale,
      });
    }
    const formHtml = `<form method="post" action="?token=${escapeHtml(encodeURIComponent(token))}">
<fieldset><label><input type="checkbox" name="openTracking" value="on"> ${escapeHtml(copy.tracking)}</label>
<small>${escapeHtml(copy.trackingHelp)}</small></fieldset>
<button type="submit">${escapeHtml(copy.button)}</button>
</form>
<p><small>${escapeHtml(copy.ignore)}</small></p>`;
    return complexFactsStatusPage({
      title: copy.title,
      body: copy.pending(maskedEmail),
      formHtml,
      locale,
    });
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return unavailable();
  }
}

export async function action({ context, request }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  const token = tokenFrom(request);
  let openTracking = false;
  try {
    const form = await request.formData();
    openTracking = form.get("openTracking") === "on";
  } catch {
    // No body: confirm without measurement.
  }
  try {
    const { result, locale } = await confirmComplexFactsTokenDetailed({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
      openTracking,
    });
    return complexFactsStatusPage({
      title: "Complex Facts",
      body: COPY[locale][result],
      status: result === "invalid" ? 400 : 200,
      locale,
    });
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return unavailable();
  }
}
