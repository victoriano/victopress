import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { normalizeLocale } from "~/lib/i18n";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import {
  confirmNewsletterToken,
  inspectNewsletterConfirmation,
  NewsletterConfigurationError,
} from "~/lib/newsletter/newsletter-service.server";
import { subscriptionsStatusPage } from "~/lib/subscriptions/status-page.server";

// Email security scanners routinely open links. A GET, HEAD or prefetch
// must never confirm a reader. Only the explicit button POST may activate.
export async function loader(args: LoaderFunctionArgs) {
  return respond(args, false);
}

export async function action(args: ActionFunctionArgs) {
  const { request } = args;
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (
    (site && site !== "same-origin" && site !== "none") ||
    (origin && origin !== "null" && origin !== new URL(request.url).origin)
  ) {
    return new Response(null, { status: 403 });
  }
  const form = await request.formData().catch(() => null);
  if (form?.get("intent") !== "confirm") return new Response(null, { status: 400 });
  return respond(args, true);
}

async function respond({ request, context }: LoaderFunctionArgs | ActionFunctionArgs, commit: boolean) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";
  let locale = normalizeLocale(url.searchParams.get("lang")) || "es";
  let state: "confirmed" | "pending" | "already_confirmed" | "unsubscribed" | "invalid" | "unavailable";
  try {
    const options = {
      storage: getStorage(context, request),
      config: resolveNewsletterConfig(context, request),
      token,
    };
    const result = await (commit
      ? confirmNewsletterToken(options)
      : inspectNewsletterConfirmation(options));
    locale = result.subscriber?.locale || locale;
    state = result.result;
  } catch (error) {
    if (!(error instanceof NewsletterConfigurationError)) throw error;
    state = "unavailable";
  }
  const spanish = locale === "es";
  const content = {
    pending: {
      title: spanish ? "Confirma tu suscripción al blog" : "Confirm your blog subscription",
      description: spanish
        ? "Pulsa el botón para recibir los próximos artículos. Si no lo pediste, cierra esta página."
        : "Press the button to receive new posts. If you didn’t request this, close this page.",
    },
    confirmed: {
      title: spanish ? "Suscripción confirmada" : "Subscription confirmed",
      description: spanish
        ? "Ya recibirás por correo los próximos artículos."
        : "You will now receive future posts by email.",
    },
    already_confirmed: {
      title: spanish ? "Ya estabas suscrito" : "You are already subscribed",
      description: spanish ? "No tienes que hacer nada más." : "There is nothing else you need to do.",
    },
    unsubscribed: {
      title: spanish ? "Esta suscripción está dada de baja" : "This subscription is inactive",
      description: spanish
        ? "Puedes volver a suscribirte desde el pie del blog."
        : "You can subscribe again from the blog footer.",
    },
    invalid: {
      title: spanish ? "El enlace no es válido" : "This link is not valid",
      description: spanish
        ? "Puede haber caducado. Solicita un nuevo correo desde el pie del blog."
        : "It may have expired. Request a new email from the blog footer.",
    },
    unavailable: {
      title: spanish ? "Newsletter no disponible" : "Newsletter unavailable",
      description: spanish
        ? "Inténtalo de nuevo dentro de unos minutos."
        : "Please try again in a few minutes.",
    },
  } as const;
  const selected = content[state];
  const button = spanish ? "Confirmar suscripción" : "Confirm subscription";
  return subscriptionsStatusPage({
    locale,
    title: selected.title,
    body: selected.description,
    status: state === "invalid" ? 400 : state === "unavailable" ? 503 : 200,
    formHtml:
      state === "pending"
        ? `<form method="post"><button type="submit" name="intent" value="confirm">${button}</button></form>`
        : undefined,
  });
}
