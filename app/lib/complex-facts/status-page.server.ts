import { escapeHtml } from "~/lib/markdown";

/** Minimal, script-free status page for confirm/unsubscribe links. */
export function complexFactsStatusPage(options: {
  title: string;
  body: string;
  formHtml?: string;
  status?: number;
  locale?: "es" | "en";
}): Response {
  const locale = options.locale === "en" ? "en" : "es";
  const home = locale === "en" ? "https://facts.victoriano.me/en/" : "https://facts.victoriano.me";
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${escapeHtml(options.title)} · Complex Facts</title>
<style>body{font-family:Georgia,serif;max-width:560px;margin:12vh auto;padding:0 20px;color:#1b1b18;background:#f5f4f0;line-height:1.55}
button{font:inherit;margin:4px 0;padding:10px 16px;border:1px solid #1b1b18;background:#1b1b18;color:#fff;border-radius:6px;cursor:pointer}
a{color:inherit}fieldset{border:1px solid #ccc;border-radius:6px;margin:16px 0;padding:12px}label{display:block;margin:6px 0}.secondary{background:transparent;color:#1b1b18}small{color:#666}</style></head>
<body><p><a href="${home}">Complex Facts</a></p><h1>${escapeHtml(options.title)}</h1>
<p>${escapeHtml(options.body)}</p>${options.formHtml || ""}</body></html>`;
  return new Response(html, {
    status: options.status || 200,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      "Content-Type": "text/html; charset=utf-8",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
