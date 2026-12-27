/**
 * Clean-up applied to every Complex Facts issue before it leaves the API.
 *
 * - Private Notion links (app.notion.com, notion.so, notion.com) are internal
 *   workspace pages: bookmark-only paragraphs are dropped and inline links
 *   keep only their text. Public notion.site pages are left alone.
 * - Image references relative to the CMS (`/api/images/...`, `blog/...`,
 *   `complex-facts/...`) become absolute on the media origin, because the
 *   newsletter is read on facts.victoriano.me and in email clients.
 */

const PRIVATE_NOTION_HOST = /^(?:[a-z0-9-]+\.)*(?:notion\.so|notion\.com)$/i;

export function isPrivateNotionUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value.replace(/&amp;/g, "&"));
    return (url.protocol === "https:" || url.protocol === "http:") &&
      PRIVATE_NOTION_HOST.test(url.hostname);
  } catch {
    return false;
  }
}

function mediaOrigin(publicMediaUrl: string): string {
  try {
    return new URL(publicMediaUrl).origin;
  } catch {
    return "https://photos.victoriano.me";
  }
}

/** Make a CMS-relative image path absolute on the media origin. */
export function absoluteComplexFactsMediaUrl(value: string, publicMediaUrl: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed)) return value;
  const origin = mediaOrigin(publicMediaUrl);
  if (trimmed.startsWith("/api/images/")) return `${origin}${trimmed}`;
  const path = trimmed.replace(/^\.?\/+/, "");
  if (/^(?:blog|complex-facts)\//.test(path)) {
    return `${origin}/api/images/${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  return value;
}

const HTML_LINK = /<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;

export function sanitizeComplexFactsHtml(html: string, publicMediaUrl: string): string {
  let out = html
    // Paragraphs that hold nothing but a private Notion link (Notion bookmarks).
    .replace(/<p\b[^>]*>\s*(<a\b[^>]*>[\s\S]*?<\/a>)\s*<\/p>\s*/gi, (whole, link: string) => {
      const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(link)?.[2];
      return isPrivateNotionUrl(href) ? "" : whole;
    })
    // Inline private Notion links keep their text only.
    .replace(HTML_LINK, (whole, _quote: string, href: string, inner: string) =>
      isPrivateNotionUrl(href) ? inner : whole);
  out = out.replace(
    /(\s(?:src|href|poster)\s*=\s*)(["'])(\/api\/images\/[^"']*|(?:blog|complex-facts)\/[^"']*\.(?:avif|gif|jpe?g|png|svg|webp)(?:\?[^"']*)?)\2/gi,
    (_whole, attr: string, quote: string, url: string) =>
      `${attr}${quote}${absoluteComplexFactsMediaUrl(url, publicMediaUrl)}${quote}`,
  );
  return out;
}

const MD_LINK = /(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g;

export function sanitizeComplexFactsMarkdown(markdown: string, publicMediaUrl: string): string {
  return markdown
    .split("\n")
    .filter((line) => {
      const only = /^\s*\[[^\]]*\]\(\s*<?([^)\s>]+)>?\s*\)\s*$/.exec(line);
      return !(only && isPrivateNotionUrl(only[1]));
    })
    .join("\n")
    .replace(MD_LINK, (whole, bang: string, text: string, url: string, title = "") => {
      if (!bang && isPrivateNotionUrl(url)) return text;
      if (bang) return `![${text}](${absoluteComplexFactsMediaUrl(url, publicMediaUrl)}${title})`;
      return whole;
    });
}
