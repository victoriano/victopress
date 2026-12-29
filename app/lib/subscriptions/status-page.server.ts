import { escapeHtml } from "~/lib/markdown";

/**
 * Minimal, script-free page for the two-list confirm link. Neutral branding:
 * it serves both Complex Facts and the personal blog.
 */
export function subscriptionsStatusPage(options: {
  title: string;
  body: string;
  formHtml?: string;
  status?: number;
  locale?: "es" | "en";
}): Response {
  const locale = options.locale === "en" ? "en" : "es";
  const facts = locale === "en" ? "https://facts.victoriano.me/en/" : "https://facts.victoriano.me";
  const blog = locale === "en" ? "https://victoriano.me/blog" : "https://victoriano.me/es/blog";
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${escapeHtml(options.title)} · Victoriano Izquierdo</title>
<style>body{font-family:Georgia,serif;max-width:560px;margin:12vh auto;padding:0 20px;color:#1b1b18;background:#f5f4f0;line-height:1.55}
button{font:inherit;margin:4px 0;padding:10px 16px;border:1px solid #1b1b18;background:#1b1b18;color:#fff;border-radius:6px;cursor:pointer}
a{color:inherit}fieldset{border:1px solid #ccc;border-radius:6px;margin:16px 0;padding:12px;min-width:0}label{display:flex;align-items:flex-start;gap:8px;padding:6px 0;cursor:pointer}input{flex:none;width:17px;height:17px;margin:4px 0 0;accent-color:#1b1b18}small{display:block;color:#545452}p,h1{overflow-wrap:anywhere}@media(max-width:600px){body{margin:24px auto}h1{font-size:26px}}</style></head>
<body><p><a href="${facts}">Complex Facts</a> · <a href="${blog}">Blog</a></p><h1>${escapeHtml(options.title)}</h1>
<p>${escapeHtml(options.body)}</p>${options.formHtml || ""}</body></html>`;
  return new Response(html, {
    status: options.status || 200,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
