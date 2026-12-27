import { scanBlog, scanBlogPost } from "~/lib/content-engine/blog-scanner";
import type { BlogPost, StorageAdapter } from "~/lib/content-engine/types";
import {
  buildHeadlessBlogIndex,
  buildHeadlessBlogPost,
  sortPublishedPosts,
  resolveHeadlessBlogConfig,
  type HeadlessBlogConfig,
  type HeadlessBlogIndexResponse,
  type HeadlessBlogPostResponse,
  type HeadlessBlogSummary,
} from "~/lib/headless-blog";
import {
  COMPLEX_FACTS_ARCHIVE,
  COMPLEX_FACTS_CONTENT_ROOT,
  COMPLEX_FACTS_NAME,
  COMPLEX_FACTS_PUBLIC_URL,
  isComplexFactsContentPath,
} from "./config";
import {
  absoluteComplexFactsMediaUrl,
  isPrivateNotionUrl,
  sanitizeComplexFactsHtml,
  sanitizeComplexFactsMarkdown,
} from "./sanitize";

/**
 * Spanish is the default edition (served at the root of the publication);
 * an issue may add an English version (`index.en.md`, or `index.md` with
 * `locale: en` plus `index.es.md`), served under /en/.
 */
export type ComplexFactsLocale = "es" | "en";
export const COMPLEX_FACTS_DEFAULT_LOCALE: ComplexFactsLocale = "es";

/** `?locale=en` selects English; anything else falls back to Spanish. */
export function parseComplexFactsLocale(value: string | null | undefined): ComplexFactsLocale {
  return value === "en" ? "en" : COMPLEX_FACTS_DEFAULT_LOCALE;
}

function readEnv(context: unknown): Record<string, unknown> {
  const env = (context as { cloudflare?: { env?: unknown } } | undefined)
    ?.cloudflare?.env;
  return env && typeof env === "object" ? env as Record<string, unknown> : {};
}

function publicOrigin(context: unknown): string {
  const raw = readEnv(context).COMPLEX_FACTS_PUBLIC_URL;
  try {
    const url = new URL(typeof raw === "string" && raw.trim()
      ? raw.trim()
      : COMPLEX_FACTS_PUBLIC_URL);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
    return url.origin;
  } catch {
    return COMPLEX_FACTS_PUBLIC_URL;
  }
}

export function resolveComplexFactsConfig(
  context: unknown,
  request: Request,
): HeadlessBlogConfig {
  return {
    ...resolveHeadlessBlogConfig(context, request),
    siteName: COMPLEX_FACTS_NAME,
    publicBlogUrl: publicOrigin(context),
  };
}

function encodeSlug(slug: string): string {
  return slug.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

/** Spanish issues live at the origin root; English ones under /en/. */
export function complexFactsIssueUrl(
  origin: string,
  slug: string,
  locale: ComplexFactsLocale,
): string {
  return `${origin}${locale === "en" ? "/en" : ""}/${encodeSlug(slug)}`;
}

function rewriteUrls<T extends HeadlessBlogSummary | null>(
  summary: T,
  config: HeadlessBlogConfig,
): T {
  if (!summary) return summary;
  const resolved = (summary.resolvedLocale === "en" ? "en" : "es") as ComplexFactsLocale;
  const available = new Set(summary.availableLocales);
  const urlFor = (locale: ComplexFactsLocale) =>
    complexFactsIssueUrl(config.publicBlogUrl, summary.slug, available.has(locale) ? locale : resolved);
  return {
    ...summary,
    coverUrl: summary.coverUrl
      ? absoluteComplexFactsMediaUrl(summary.coverUrl, config.publicMediaUrl)
      : summary.coverUrl,
    canonicalUrl: urlFor(resolved),
    alternateUrls: { es: urlFor("es"), en: urlFor("en") },
  };
}

export async function loadComplexFactsPosts(
  storage: StorageAdapter,
): Promise<BlogPost[]> {
  const [issues, archive] = await Promise.all([
    scanBlog(storage, COMPLEX_FACTS_CONTENT_ROOT),
    Promise.all(COMPLEX_FACTS_ARCHIVE.map(async (entry) => {
      const post = await scanBlogPost(storage, entry.blogSlug);
      return post ? { ...post, slug: entry.slug } : null;
    })),
  ]);
  const taken = new Set(issues.map((post) => post.slug));
  return [
    ...issues,
    ...archive.filter((post): post is BlogPost => Boolean(post) && !taken.has(post!.slug)),
  ];
}

// A chart used as the cover may have a separate edition in each language.
function localizedCovers(posts: readonly BlogPost[], locale: ComplexFactsLocale) {
  return posts.map((post) => {
    const cover = post.translations?.[locale]?.cover;
    return cover && cover.startsWith(`/api/images/complex-facts/${post.slug}/`)
      ? { ...post, cover } : post;
  });
}

export function buildComplexFactsIndex(
  posts: readonly BlogPost[],
  config: HeadlessBlogConfig,
  locale: ComplexFactsLocale = COMPLEX_FACTS_DEFAULT_LOCALE,
): HeadlessBlogIndexResponse {
  const index = buildHeadlessBlogIndex(localizedCovers(posts, locale), config, locale);
  return {
    ...index,
    site: {
      name: config.siteName,
      blogUrl: locale === "en" ? `${config.publicBlogUrl}/en/` : config.publicBlogUrl,
    },
    posts: index.posts.map((post) => rewriteUrls(post, config)),
  };
}

/**
 * Build one issue. Drafts resolve only when `includeDraft` is set, which the
 * route allows exclusively for an authenticated admin preview.
 */
export function buildComplexFactsPost(
  posts: readonly BlogPost[],
  slug: string,
  config: HeadlessBlogConfig,
  options: { includeDraft?: boolean; locale?: ComplexFactsLocale } = {},
): (HeadlessBlogPostResponse & { issueNumber: number }) | null {
  const candidates = options.includeDraft
    ? posts.map((post) => post.slug === slug ? { ...post, draft: false } : post)
    : posts;
  const payload = buildHeadlessBlogPost(
    localizedCovers(candidates, options.locale ?? COMPLEX_FACTS_DEFAULT_LOCALE),
    slug,
    config,
    options.locale ?? COMPLEX_FACTS_DEFAULT_LOCALE,
  );
  if (!payload) return null;
  const media = config.publicMediaUrl;
  const post = { ...payload.post, ...rewriteUrls(payload.post, config) };
  const ordered = sortPublishedPosts(candidates);
  return {
    ...payload,
    issueNumber: ordered.length - ordered.findIndex(item => item.slug === slug),
    post: {
      ...post,
      sourceUrl: isPrivateNotionUrl(post.sourceUrl) ? null : post.sourceUrl,
      contentHtml: sanitizeComplexFactsHtml(post.contentHtml, media),
      contentMarkdown: sanitizeComplexFactsMarkdown(post.contentMarkdown, media),
      images: post.images.map((image) => absoluteComplexFactsMediaUrl(image, media)),
    },
    navigation: {
      newer: rewriteUrls(payload.navigation.newer, config),
      older: rewriteUrls(payload.navigation.older, config),
    },
  };
}

/**
 * Images of an issue are public only once that issue is published, so a
 * draft's charts cannot leak through a guessed /api/images URL.
 */
export async function isPublishedComplexFactsAsset(
  storage: StorageAdapter,
  path: string,
): Promise<boolean> {
  const normalized = path.replace(/^\/+/, "");
  if (!isComplexFactsContentPath(normalized)) return true;
  const parts = normalized.split("/");
  if (parts.length < 3) return false;
  const slug = parts.slice(1, -1).join("/");
  const post = await scanBlogPost(storage, slug, COMPLEX_FACTS_CONTENT_ROOT);
  return Boolean(post && !post.draft);
}
