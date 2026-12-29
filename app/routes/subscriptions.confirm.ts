/**
 * Confirm page for a signup to both lists (Complex Facts + personal blog).
 *
 * GET never changes anything (link scanners and previews open email links):
 * it shows the masked address and one box per list, so the owner confirms
 * each list explicitly and can untick any of them. POST (the owner pressing
 * Confirm) activates only the ticked lists still pending for this request.
 * The open-measurement box belongs to Complex Facts, is optional and
 * unticked; only the person on this page can tick it.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { escapeHtml } from "~/lib/markdown";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import {
  ComplexFactsNewsletterUnavailableError,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { NewsletterConfigurationError } from "~/lib/newsletter/newsletter-service.server";
import {
  BLOG_EMAIL_NOTE,
  confirmCombinedToken,
  inspectCombinedConfirmToken,
  LIST_LABELS,
  SIGNUP_LISTS,
  type CombinedConfirmResult,
  type SignupList,
} from "~/lib/subscriptions/combined-signup.server";
import { subscriptionsStatusPage } from "~/lib/subscriptions/status-page.server";

const COPY = {
  es: {
    title: "Confirma tus suscripciones",
    pending: (masked: string) => `Elige qué quieres recibir en ${masked} y pulsa Confirmar.`,
    legend: "Quiero recibir",
    tracking: "Permito medir si abro los correos de Complex Facts (opcional)",
    trackingHelp: "Cada número incluirá una imagen invisible para estimar si lo has abierto. Algunos programas la descargan solos y otros la bloquean. No se miden clics. Puedes cambiar de opinión desde el enlace de gestión de cada número.",
    button: "Confirmar",
    ignore: "Si no lo pediste, cierra esta página y no pasará nada.",
    state: {
      pending: "pendiente",
      already_confirmed: "ya estabas suscrito",
      unsubscribed: "te diste de baja. Puedes volver a suscribirte desde la web",
      invalid: "este enlace ya no sirve para esta lista",
      confirmed: "suscripción confirmada",
      not_chosen: "no confirmada (la desmarcaste)",
    } satisfies Record<CombinedConfirmResult, string>,
    done: "Así quedan tus suscripciones.",
    noneChosen: "No has marcado ninguna lista, así que no se te ha suscrito a nada.",
    invalid: "El enlace no es válido o ha caducado. Pide uno nuevo desde la web.",
    unavailable: "Las suscripciones no están disponibles ahora. Inténtalo más tarde.",
  },
  en: {
    title: "Confirm your subscriptions",
    pending: (masked: string) => `Choose what you’d like to receive at ${masked} and press Confirm.`,
    legend: "I want to receive",
    tracking: "Allow Complex Facts to track email opens (optional)",
    trackingHelp: "Each issue will include an invisible image to estimate whether you opened it. Some apps load it automatically and others block it. Clicks aren’t tracked. You can change your mind using the link in any issue.",
    button: "Confirm",
    ignore: "If you did not ask for this, close this page and nothing will happen.",
    state: {
      pending: "pending",
      already_confirmed: "already subscribed",
      unsubscribed: "you unsubscribed. You can subscribe again on the website",
      invalid: "this link no longer works for this list",
      confirmed: "subscription confirmed",
      not_chosen: "not confirmed (you unticked it)",
    } satisfies Record<CombinedConfirmResult, string>,
    done: "Here’s your subscription status.",
    noneChosen: "You did not tick any list, so you have not been subscribed to anything.",
    invalid: "The link is not valid or has expired. Ask for a new one on the website.",
    unavailable: "Subscriptions are not available right now. Try again later.",
  },
} as const;

function params(request: Request) {
  const url = new URL(request.url);
  return { token: url.searchParams.get("token") || "", lists: url.searchParams.get("lists") };
}

function configs(context: unknown, request: Request) {
  return {
    storage: getStorage(context as never, request),
    blogConfig: resolveNewsletterConfig(context, request),
    factsConfig: resolveComplexFactsNewsletterConfig(context, request),
  };
}

function unavailable(): Response {
  return subscriptionsStatusPage({ title: COPY.es.title, body: COPY.es.unavailable, status: 503 });
}

export async function loader({ context, request }: LoaderFunctionArgs) {
  const { token, lists } = params(request);
  try {
    const found = await inspectCombinedConfirmToken({ ...configs(context, request), token, lists });
    const copy = COPY[found.locale];
    if (!found.valid) {
      return subscriptionsStatusPage({ title: copy.title, body: copy.invalid, status: 400, locale: found.locale });
    }
    const labels = LIST_LABELS[found.locale];
    const pending = found.lists.filter((item) => item.state === "pending");
    const others = found.lists.filter((item) => item.state !== "pending");
    const otherHtml = others.length
      ? `<ul>${others.map((item) => `<li>${escapeHtml(labels[item.list])}: ${escapeHtml(copy.state[item.state])}</li>`).join("")}</ul>`
      : "";
    if (pending.length === 0 || !found.maskedEmail) {
      return subscriptionsStatusPage({ title: copy.title, body: copy.done, formHtml: otherHtml, locale: found.locale });
    }
    const boxes = pending.map((item) =>
      `<label><input type="checkbox" name="lists" value="${item.list}" checked> ${escapeHtml(labels[item.list])}</label>`
    ).join("\n");
    const blogNote = pending.some((item) => item.list === "blog")
      ? `<small>${escapeHtml(BLOG_EMAIL_NOTE[found.locale])}</small>` : "";
    const tracking = pending.some((item) => item.list === "facts")
      ? `<fieldset><label><input type="checkbox" name="openTracking" value="on"> ${escapeHtml(copy.tracking)}</label>
<small>${escapeHtml(copy.trackingHelp)}</small></fieldset>`
      : "";
    const action = `?lists=${encodeURIComponent(lists || "")}&token=${encodeURIComponent(token)}`;
    const formHtml = `${otherHtml}<form method="post" action="${escapeHtml(action)}">
<fieldset><legend>${escapeHtml(copy.legend)}</legend>
${boxes}${blogNote}</fieldset>
${tracking}
<button type="submit">${escapeHtml(copy.button)}</button>
</form>
<p><small>${escapeHtml(copy.ignore)}</small></p>`;
    return subscriptionsStatusPage({
      title: copy.title,
      body: copy.pending(found.maskedEmail),
      formHtml,
      locale: found.locale,
    });
  } catch (error) {
    if (error instanceof ComplexFactsNewsletterUnavailableError || error instanceof NewsletterConfigurationError) {
      return unavailable();
    }
    throw error;
  }
}

export async function action({ context, request }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  const { token, lists } = params(request);
  let chosen: SignupList[] = [];
  let openTracking = false;
  try {
    const form = await request.formData();
    const values = form.getAll("lists").map(String);
    chosen = SIGNUP_LISTS.filter((list) => values.includes(list));
    openTracking = form.get("openTracking") === "on";
  } catch {
    // No body: nothing chosen, nothing confirmed.
  }
  try {
    const outcome = await confirmCombinedToken({
      ...configs(context, request),
      token,
      lists,
      chosen,
      openTracking,
    });
    const copy = COPY[outcome.locale];
    if (!outcome.valid) {
      return subscriptionsStatusPage({ title: copy.title, body: copy.invalid, status: 400, locale: outcome.locale });
    }
    const labels = LIST_LABELS[outcome.locale];
    const list = `<ul>${outcome.results.map((item) =>
      `<li>${escapeHtml(labels[item.list])}: ${escapeHtml(copy.state[item.result])}</li>`
    ).join("")}</ul>`;
    return subscriptionsStatusPage({
      title: copy.title,
      body: chosen.length === 0 ? copy.noneChosen : copy.done,
      formHtml: list,
      locale: outcome.locale,
    });
  } catch (error) {
    if (error instanceof ComplexFactsNewsletterUnavailableError || error instanceof NewsletterConfigurationError) {
      return unavailable();
    }
    throw error;
  }
}
