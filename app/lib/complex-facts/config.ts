/**
 * Complex Facts is a separate publication with its own content root, public
 * origin and subscriber list. Nothing in this namespace is read by the
 * general blog, its feeds, sitemaps, search or newsletter.
 */
export const COMPLEX_FACTS_ID = "complex-facts" as const;
export const COMPLEX_FACTS_NAME = "Complex Facts";
export const COMPLEX_FACTS_CONTENT_ROOT = "complex-facts";
export const COMPLEX_FACTS_PUBLIC_URL = "https://facts.victoriano.me";

/** Storage prefix used by the general newsletter (unchanged). */
export const GENERAL_NEWSLETTER_PREFIX = ".victopress/newsletter";
/** Storage prefix of the separate Complex Facts subscriber list. */
export const COMPLEX_FACTS_NEWSLETTER_PREFIX =
  ".victopress/newsletters/complex-facts";

export function isComplexFactsContentPath(path: string): boolean {
  const normalized = path.replace(/^\/+/, "");
  return normalized === COMPLEX_FACTS_CONTENT_ROOT ||
    normalized.startsWith(`${COMPLEX_FACTS_CONTENT_ROOT}/`);
}

/**
 * Original Substack issues (complexfacts.substack.com) that already live in
 * the general blog tree. They stay where they are: Complex Facts reads them
 * as its archive under a short slug. They are hidden from the general blog
 * (lists, post pages, API, sitemap, tags, general newsletter) by default.
 * COMPLEX_FACTS_ARCHIVE_SEPARATED=false is the emergency opt-out.
 */
export const COMPLEX_FACTS_ARCHIVE: ReadonlyArray<{ blogSlug: string; slug: string }> = [
  "2020/11/1/why-women-earn-less-why-houses-are-so-expensive-now-but-werent-for-our-parents-and-more",
  "2020/11/15/how-big-is-the-political-polarization-in-the-us-how-predictable-are-voters",
  "2023/10/7/predicting-the-future-of-a-countrys-economy-by-the-complexity-of-the-products-and-software-it-can-produce",
].map((blogSlug) => ({ blogSlug, slug: blogSlug.split("/").pop() as string }));

const ARCHIVE_BLOG_SLUGS = new Set(COMPLEX_FACTS_ARCHIVE.map((entry) => entry.blogSlug));

export function isComplexFactsArchiveBlogSlug(slug: string): boolean {
  return ARCHIVE_BLOG_SLUGS.has(slug.replace(/^\/+|\/+$/g, ""));
}

/** True unless COMPLEX_FACTS_ARCHIVE_SEPARATED=false (default: separated). */
export function isComplexFactsArchiveSeparated(context: unknown): boolean {
  const env = (context as { cloudflare?: { env?: Record<string, unknown> } } | undefined)
    ?.cloudflare?.env;
  const value = env?.COMPLEX_FACTS_ARCHIVE_SEPARATED ??
    (typeof process !== "undefined" ? process.env?.COMPLEX_FACTS_ARCHIVE_SEPARATED : undefined);
  return String(value ?? "").trim().toLowerCase() !== "false";
}

/** Drop archive posts from a general-blog list when separation is on. */
export function withoutComplexFactsArchive<T extends { slug: string }>(
  posts: readonly T[],
  context: unknown,
): T[] {
  if (!isComplexFactsArchiveSeparated(context)) return [...posts];
  return posts.filter((post) => !isComplexFactsArchiveBlogSlug(post.slug));
}
