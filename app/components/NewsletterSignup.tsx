import { signupCheckCopy, signupProof } from "~/lib/newsletter-check";
import { useEffect, useRef, useState } from "react";
import { useFetcher } from "@remix-run/react";
import type { Locale } from "~/lib/i18n";
import { captureAnalyticsEvent } from "~/lib/analytics";

interface SubscribeResponse {
  ok: boolean;
  message: string;
}

const copy = {
  es: {
    eyebrow: "Newsletter",
    title: "Recibe los próximos artículos por correo",
    description:
      "Puedes elegir una newsletter o las dos.",
    email: "Tu correo electrónico",
    button: "Suscribirme",
    submitting: "Enviando…",
    privacy:
      "Recibirás un solo correo para confirmar tu selección. Puedes darte de baja cuando quieras.",
    legend: "Quiero recibir",
    facts: "Complex Facts",
    factsHelp: "Datos y gráficos explicados",
    blog: "Blog personal de Victoriano",
    blogHelp: "Los próximos artículos del blog",
    chooseList: "Elige al menos una lista.",
  },
  en: {
    eyebrow: "Newsletter",
    title: "Get new posts in your inbox",
    description:
      "Choose either newsletter or get both.",
    email: "Your email address",
    button: "Subscribe",
    submitting: "Sending…",
    privacy:
      "You’ll get one email to confirm your choices. You can unsubscribe at any time.",
    legend: "I want to receive",
    facts: "Complex Facts",
    factsHelp: "Data and charts, explained",
    blog: "Victoriano’s personal blog",
    blogHelp: "New posts from the blog",
    chooseList: "Choose at least one list.",
  },
} as const;

export function NewsletterSignup({
  locale,
  enabled,
  source,
  className = "",
}: {
  locale: Locale;
  enabled: boolean;
  source: string;
  className?: string;
}) {
  const fetcher = useFetcher<SubscribeResponse>();
  const checkRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<AbortController | null>(null);
  useEffect(() => () => pendingRef.current?.abort(), []);
  const formRef = useRef<HTMLFormElement>(null);
  const trackedSuccessRef = useRef(false);
  const messages = copy[locale];
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const submitting = checking || fetcher.state !== "idle";
  const [listError, setListError] = useState(false);

  useEffect(() => {
    if (fetcher.state !== "idle") trackedSuccessRef.current = false;
    if (fetcher.state === "idle" && fetcher.data?.ok) {
      formRef.current?.reset();
      if (!trackedSuccessRef.current) {
        trackedSuccessRef.current = true;
        captureAnalyticsEvent("newsletter_subscription_completed", {
          locale,
          source,
        });
      }
    }
  }, [fetcher.data, fetcher.state, locale, source]);

  if (!enabled) return null;

  return (
    <section
      className={`newsletter-signup border-y border-gray-200 py-12 dark:border-gray-800 ${className}`}
      aria-labelledby={`newsletter-heading-${source}`}
    >
      <div className="max-w-2xl">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-gray-400">
          {messages.eyebrow}
        </p>
        <h2
          id={`newsletter-heading-${source}`}
          className="mb-3 font-['Proxima_Nova_Title','Proxima_Nova',sans-serif] text-[26px] font-medium leading-tight text-[#121212] dark:text-white"
        >
          {messages.title}
        </h2>
        <p className="mb-6 max-w-xl text-[15px] leading-6 text-gray-600 dark:text-gray-300">
          {messages.description}
        </p>

        <fetcher.Form
          ref={formRef}
          method="post"
          action="/api/newsletter/subscribe"
          className="max-w-xl"
          data-ph-no-capture="true"
          onSubmit={async (event) => {
            event.preventDefault();
            if (submitting || pendingRef.current || !checkRef.current) return;
            const form = new FormData(event.currentTarget);
            const empty = !form.has("lists");
            setListError(empty);
            setCheckFailed(false);
            if (empty) return;
            const controller = new AbortController();
            pendingRef.current = controller;
            setChecking(true);
            try {
              const token = await signupProof(checkRef.current, locale, controller.signal);
              if (controller.signal.aborted) return;
              form.set("cf-turnstile-response", token);
              fetcher.submit(form, { method: "post", action: "/api/newsletter/subscribe" });
            } catch {
              if (!controller.signal.aborted) setCheckFailed(true);
            } finally {
              pendingRef.current = null;
              setChecking(false);
            }
          }}
        >
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="lists_form" value="1" />
          <input type="hidden" name="source" value={source} />
          <div className="absolute left-[-10000px] top-auto h-px w-px overflow-hidden" aria-hidden="true">
            <label htmlFor={`newsletter-company-${source}`}>Company</label>
            <input
              id={`newsletter-company-${source}`}
              type="text"
              name="company"
              tabIndex={-1}
              autoComplete="off"
            />
          </div>

          <fieldset className="mb-4" disabled={submitting}>
            <legend className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-200">
              {messages.legend}
            </legend>
            {(["facts", "blog"] as const).map((list) => (
              <label
                key={list}
                className="flex cursor-pointer items-start gap-2 py-1.5 text-sm text-gray-700 dark:text-gray-200"
              >
                <input
                  type="checkbox"
                  name="lists"
                  value={list}
                  defaultChecked
                  onChange={() => setListError(false)}
                  className="mt-0.5 h-4 w-4 shrink-0"
                />
                <span>
                  <span className="font-medium">{messages[list]}</span>{" "}
                  <span className="text-gray-500 dark:text-gray-400">
                    · {list === "facts" ? messages.factsHelp : messages.blogHelp}
                  </span>
                </span>
              </label>
            ))}
            {listError && (
              <p className="mt-1 text-sm text-red-700 dark:text-red-400" role="alert">
                {messages.chooseList}
              </p>
            )}
          </fieldset>

          <div className="flex flex-col gap-2 sm:flex-row sm:gap-0">
            <label className="sr-only" htmlFor={`newsletter-email-${source}`}>
              {messages.email}
            </label>
            <input
              id={`newsletter-email-${source}`}
              type="email"
              name="email"
              required
              maxLength={254}
              autoComplete="email"
              inputMode="email"
              placeholder={messages.email}
              disabled={submitting}
              className="min-w-0 flex-1 rounded border border-gray-300 bg-white px-4 py-3 text-base text-gray-900 outline-none transition focus:border-gray-900 focus:ring-1 focus:ring-gray-900 disabled:opacity-60 sm:rounded-r-none dark:border-gray-700 dark:bg-gray-950 dark:text-white dark:focus:border-white dark:focus:ring-white"
            />
            <button
              type="submit"
              disabled={submitting}
              className="rounded bg-gray-950 px-5 py-3 text-sm font-semibold text-white transition hover:bg-gray-800 disabled:cursor-wait disabled:opacity-60 sm:rounded-l-none dark:bg-white dark:text-gray-950 dark:hover:bg-gray-200"
            >
              {submitting ? messages.submitting : messages.button}
            </button>
          </div>
          <p className="mt-3 text-xs leading-5 text-gray-500 dark:text-gray-400">
            {messages.privacy}
          </p>
          <div ref={checkRef} />
          <noscript>{signupCheckCopy[locale].noScript}</noscript>
          {checking && <p role="status">{signupCheckCopy[locale].checking}</p>}
          {checkFailed && <p role="alert">{signupCheckCopy[locale].failed}</p>}
          {!listError && !checkFailed && !submitting && fetcher.data?.message && (
            <p
              className={`mt-3 text-sm ${
                fetcher.data.ok
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "text-red-700 dark:text-red-400"
              }`}
              role="status"
              aria-live="polite"
            >
              {fetcher.data.message}
            </p>
          )}
        </fetcher.Form>
      </div>
    </section>
  );
}
