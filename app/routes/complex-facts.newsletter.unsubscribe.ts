import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { escapeHtml } from "~/lib/markdown";
import { maskNewsletterEmail } from "~/lib/newsletter/subscriber-store.server";
import { complexFactsStatusPage } from "~/lib/complex-facts/status-page.server";
import {
  ComplexFactsNewsletterUnavailableError,
  inspectComplexFactsUnsubscribeToken,
  resolveComplexFactsNewsletterConfig,
  unsubscribeComplexFactsToken,
} from "~/lib/complex-facts/newsletter.server";

const COPY = {
  es: {
    title: "Darse de baja",
    invalid: "El enlace no es válido.",
    already: "Esta dirección ya está dada de baja de Complex Facts.",
    question: (masked: string) => `¿Dejar de recibir Complex Facts en ${masked}?`,
    button: "Darme de baja",
    done: "Hecho. Ya no recibirás Complex Facts.",
    unavailable: "Servicio no disponible.",
  },
  en: {
    title: "Unsubscribe",
    invalid: "The link is not valid.",
    already: "This address is already unsubscribed from Complex Facts.",
    question: (masked: string) => `Stop receiving Complex Facts at ${masked}?`,
    button: "Unsubscribe",
    done: "Done. You will no longer receive Complex Facts.",
    unavailable: "Service unavailable.",
  },
} as const;

/**
 * GET only shows a confirmation form, so link scanners cannot unsubscribe
 * anyone. POST (the form, or an RFC 8058 one-click request from the mail
 * client with body List-Unsubscribe=One-Click) records the opt-out.
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  try {
    const subscriber = await inspectComplexFactsUnsubscribeToken({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
    if (!subscriber) {
      return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.invalid, status: 400 });
    }
    const locale = subscriber.locale;
    const copy = COPY[locale];
    if (subscriber.status === "unsubscribed") {
      return complexFactsStatusPage({ title: copy.title, body: copy.already, locale });
    }
    return complexFactsStatusPage({
      title: copy.title,
      body: copy.question(maskNewsletterEmail(subscriber.email)),
      formHtml: `<form method="post" action="?token=${escapeHtml(encodeURIComponent(token))}"><button type="submit">${copy.button}</button></form>`,
      locale,
    });
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.unavailable, status: 503 });
  }
}

export async function action({ context, request }: ActionFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  try {
    const subscriber = await unsubscribeComplexFactsToken({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
    if (!subscriber) {
      return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.invalid, status: 400 });
    }
    const copy = COPY[subscriber.locale];
    return complexFactsStatusPage({ title: copy.title, body: copy.done, locale: subscriber.locale });
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.unavailable, status: 503 });
  }
}
