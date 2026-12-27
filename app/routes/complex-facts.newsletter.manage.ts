import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { escapeHtml } from "~/lib/markdown";
import { maskNewsletterEmail } from "~/lib/newsletter/subscriber-store.server";
import {
  inspectComplexFactsManageToken,
  unsubscribeComplexFactsReader,
  updateComplexFactsReader,
} from "~/lib/complex-facts/manage.server";
import {
  ComplexFactsNewsletterUnavailableError,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import type { ComplexFactsSubscriber } from "~/lib/complex-facts/settings.server";
import { complexFactsStatusPage } from "~/lib/complex-facts/status-page.server";

const COPY = {
  es: {
    title: "Gestionar suscripción",
    invalid: "El enlace no es válido o ha caducado. Pide uno nuevo desde la web.",
    unsubscribed: "Esta dirección está dada de baja. Para volver, suscríbete de nuevo desde la web.",
    pending: "Esta suscripción aún no está confirmada. Revisa el correo de confirmación.",
    intro: (masked: string) => `Suscripción activa en ${masked}.`,
    language: "Idioma de los números",
    tracking: "Permito medir si abro los correos",
    trackingHelp: "Cada correo llevará una imagen invisible que indica que se abrió. Es aproximado: algunos programas de correo la cargan solos (por ejemplo, la protección de privacidad de Apple Mail) y otros bloquean imágenes. No se miden clics. Si lo retiras, borro lo medido.",
    save: "Guardar",
    unsubscribe: "Darme de baja",
    saved: "Cambios guardados.",
    done: "Hecho. Ya no recibirás Complex Facts.",
    unavailable: "Servicio no disponible.",
  },
  en: {
    title: "Manage subscription",
    invalid: "The link is not valid or has expired. Ask for a new one on the website.",
    unsubscribed: "This address is unsubscribed. To come back, subscribe again on the website.",
    pending: "This subscription is not confirmed yet. Check the confirmation email.",
    intro: (masked: string) => `Active subscription at ${masked}.`,
    language: "Issue language",
    tracking: "I allow measuring whether I open the emails",
    trackingHelp: "Each email will carry an invisible image that signals it was opened. It is approximate: some mail apps load it on their own (for example Apple Mail Privacy Protection) and others block images. Clicks are never measured. If you withdraw it, what was measured is deleted.",
    save: "Save",
    unsubscribe: "Unsubscribe",
    saved: "Changes saved.",
    done: "Done. You will no longer receive Complex Facts.",
    unavailable: "Service unavailable.",
  },
} as const;

function page(subscriber: ComplexFactsSubscriber, token: string, notice?: string): Response {
  const locale = subscriber.locale;
  const copy = COPY[locale];
  if (subscriber.status === "unsubscribed") {
    return complexFactsStatusPage({ title: copy.title, body: notice || copy.unsubscribed, locale });
  }
  if (subscriber.status === "pending") {
    return complexFactsStatusPage({ title: copy.title, body: copy.pending, locale });
  }
  const action = `?token=${escapeHtml(encodeURIComponent(token))}`;
  const checked = (value: boolean) => (value ? " checked" : "");
  const formHtml = `${notice ? `<p role="status"><strong>${escapeHtml(notice)}</strong></p>` : ""}
<form method="post" action="${action}">
<input type="hidden" name="intent" value="save">
<fieldset><legend>${copy.language}</legend>
<label><input type="radio" name="locale" value="es"${checked(locale === "es")}> Español</label>
<label><input type="radio" name="locale" value="en"${checked(locale === "en")}> English</label>
</fieldset>
<fieldset><label><input type="checkbox" name="openTracking" value="on"${checked(subscriber.openTracking === "granted")}> ${copy.tracking}</label>
<small>${copy.trackingHelp}</small></fieldset>
<button type="submit">${copy.save}</button>
</form>
<form method="post" action="${action}"><input type="hidden" name="intent" value="unsubscribe"><button type="submit" class="secondary">${copy.unsubscribe}</button></form>`;
  return complexFactsStatusPage({
    title: copy.title,
    body: copy.intro(maskNewsletterEmail(subscriber.email)),
    formHtml,
    locale,
  });
}

export async function loader({ context, request }: LoaderFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  try {
    const subscriber = await inspectComplexFactsManageToken({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
    if (!subscriber) {
      return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.invalid, status: 400 });
    }
    return page(subscriber, token);
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.unavailable, status: 503 });
  }
}

export async function action({ context, request }: ActionFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  try {
    const storage = getStorage(context, request);
    const subscriber = await inspectComplexFactsManageToken({
      storage,
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
    if (!subscriber) {
      return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.invalid, status: 400 });
    }
    if (subscriber.status !== "active") return page(subscriber, token);
    const form = await request.formData();
    if (form.get("intent") === "unsubscribe") {
      const updated = await unsubscribeComplexFactsReader({ storage, subscriberId: subscriber.id });
      return page(updated || subscriber, token, COPY[subscriber.locale].done);
    }
    const updated = await updateComplexFactsReader({
      storage,
      subscriberId: subscriber.id,
      locale: form.get("locale") === "en" ? "en" : "es",
      openTracking: form.get("openTracking") === "on" ? "granted" : "denied",
    });
    const current = updated || subscriber;
    return page(current, token, COPY[current.locale].saved);
  } catch (error) {
    if (!(error instanceof ComplexFactsNewsletterUnavailableError)) throw error;
    return complexFactsStatusPage({ title: COPY.es.title, body: COPY.es.unavailable, status: 503 });
  }
}
