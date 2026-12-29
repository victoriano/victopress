// Loaded only on a real submit. No subscriber information is given to the widget.
type Widget = {
  render: (node: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
const SCRIPT_ID = "cloudflare-turnstile-script";
const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

function widgetApi(): Widget | undefined {
  return (window as unknown as { turnstile?: Widget }).turnstile;
}

async function currentSiteKey(signal: AbortSignal): Promise<string> {
  const local = document.querySelector<HTMLMetaElement>('meta[name="turnstile-site-key"]');
  if (local?.content.trim()) return local.content.trim();
  const response = await fetch("https://victoriano.me/api/newsletter/verification", {
    signal,
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  const body = (await response.json()) as { siteKey?: string };
  if (!response.ok || !body.siteKey) throw new Error("Verification unavailable");
  return body.siteKey;
}

export async function signupProof(node: HTMLElement, locale: string, signal: AbortSignal) {
  const keyRequest = new AbortController();
  const cancel = () => keyRequest.abort();
  const keyTimeout = setTimeout(cancel, 8000);
  signal.addEventListener("abort", cancel, { once: true });
  let sitekey: string;
  try {
    sitekey = await currentSiteKey(keyRequest.signal);
  } finally {
    clearTimeout(keyTimeout);
    signal.removeEventListener("abort", cancel);
  }
  if (signal.aborted || !node.isConnected) throw new Error("Cancelled");

  return new Promise<string>((resolve, reject) => {
    const existing = document.getElementById(SCRIPT_ID);
    const script = existing || document.createElement("script");
    let id: string | undefined;
    let done = false;
    const finish = (token?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      script.removeEventListener("load", start);
      script.removeEventListener("error", failure);
      signal.removeEventListener("abort", failure);
      if (id) widgetApi()?.remove(id);
      if (token) resolve(token);
      else reject(new Error("Verification failed"));
    };
    const failure = () => {
      if (!widgetApi() && !existing) script.remove();
      finish();
    };
    const start = () => {
      try {
        const widget = widgetApi();
        if (!widget || !node.isConnected) return failure();
        id = widget.render(node, {
          sitekey,
          action: "newsletter_signup",
          appearance: "interaction-only",
          language: locale,
          size: "flexible",
          theme: "auto",
          retry: "never",
          "response-field": false,
          callback: (token: string) => queueMicrotask(() => finish(token)),
          "error-callback": failure,
          "expired-callback": failure,
          "timeout-callback": failure,
        });
      } catch {
        failure();
      }
    };
    const timeout = setTimeout(failure, 120_000);
    signal.addEventListener("abort", failure, { once: true });
    if (widgetApi()) return start();
    script.addEventListener("load", start, { once: true });
    script.addEventListener("error", failure, { once: true });
    if (!existing && script instanceof HTMLScriptElement) {
      script.id = SCRIPT_ID;
      script.src = SCRIPT_URL;
      script.async = true;
      document.head.appendChild(script);
    }
  });
}

export const signupCheckCopy = {
  es: {
    checking: "Verificando la solicitud…",
    failed: "No se pudo verificar la solicitud. Recarga la página e inténtalo de nuevo.",
    noScript: "Activa JavaScript para verificar la solicitud.",
  },
  en: {
    checking: "Verifying your request…",
    failed: "We couldn’t verify your request. Reload the page and try again.",
    noScript: "Enable JavaScript to verify your request.",
  },
};
