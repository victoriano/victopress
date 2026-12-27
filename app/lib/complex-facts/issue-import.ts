import matter from "gray-matter";
import { COMPLEX_FACTS_CONTENT_ROOT } from "./config";

export class ComplexFactsIssueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComplexFactsIssueError";
  }
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:svg|png|jpe?g|webp|gif|avif)$/i;
const UNSAFE_SVG = [
  /<script\b/i,
  /<foreignObject\b/i,
  /\son[a-z]+\s*=/i,
  /javascript:/i,
  /<!ENTITY/i,
  /(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i,
  /@import/i,
];

/** Reject SVG charts that could run code or load external resources. */
export function assertSafeComplexFactsSvg(name: string, svg: string): void {
  if (!/<svg\b/i.test(svg)) {
    throw new ComplexFactsIssueError(`${name} is not an SVG document.`);
  }
  const hit = UNSAFE_SVG.find((pattern) => pattern.test(svg));
  if (hit) {
    throw new ComplexFactsIssueError(`${name} contains unsafe SVG content (${hit.source}).`);
  }
}

export function assertComplexFactsAssetName(name: string): void {
  if (!ASSET.test(name)) {
    throw new ComplexFactsIssueError(`Unsupported asset name: ${name}`);
  }
}

const RESERVED_SLUGS = new Set(["subscribers", "campaigns"]);

export function isValidComplexFactsSlug(slug: string): boolean {
  // "subscribers" and "campaigns" are admin pages under /admin/complex-facts/.
  return SLUG.test(slug) && slug.length <= 120 && !RESERVED_SLUGS.has(slug);
}

/**
 * Normalise an issue's Markdown for storage: slug equals the folder, it is
 * stored as a draft unless the caller keeps an existing published state
 * (publishing is a separate approved step), and relative chart references
 * point at the VictoPress image API.
 *
 * `edition: "translation"` prepares an optional `index.<locale>.md` beside
 * the source `index.md`; its date may be omitted (the source date applies).
 */
export function prepareComplexFactsIssue(options: {
  slug: string;
  markdown: string;
  assetNames: readonly string[];
  locale?: "es" | "en";
  draft?: boolean;
  edition?: "source" | "translation";
}): { markdown: string; title: string; assets: string[] } {
  const { slug } = options;
  const edition = options.edition ?? "source";
  if (!isValidComplexFactsSlug(slug)) {
    throw new ComplexFactsIssueError(`Invalid slug: ${slug}`);
  }
  options.assetNames.forEach(assertComplexFactsAssetName);
  const parsed = matter(options.markdown);
  const data = { ...parsed.data } as Record<string, unknown>;
  const title = typeof data.title === "string" ? data.title.trim() : "";
  if (!title) throw new ComplexFactsIssueError("Frontmatter needs a title.");
  const hasDate = Boolean(data.date) && !Number.isNaN(Date.parse(String(data.date)));
  if (edition === "source" && !hasDate) {
    throw new ComplexFactsIssueError("Frontmatter needs a valid date.");
  }
  if (data.date && !hasDate) {
    throw new ComplexFactsIssueError("Frontmatter date is not valid.");
  }
  data.slug = slug;
  data.locale = options.locale ?? "es";
  if (edition === "source") data.draft = options.draft ?? true;
  else delete data.draft;

  const available = new Set(options.assetNames);
  const used = new Set<string>();
  const rewrite = (ref: string) => {
    const clean = ref.replace(/^\.\//, "");
    if (/^(?:[a-z]+:|\/|#)/i.test(clean)) return ref;
    if (!available.has(clean)) {
      throw new ComplexFactsIssueError(`Missing asset referenced in Markdown: ${clean}`);
    }
    used.add(clean);
    return `/api/images/${COMPLEX_FACTS_CONTENT_ROOT}/${slug}/${encodeURIComponent(clean)}`;
  };

  if (typeof data.cover === "string" && data.cover) data.cover = rewrite(data.cover);
  const body = parsed.content.replace(
    /(!\[[^\]]*\]\()\s*([^)\s]+)((?:\s+"[^"]*")?\s*\))/g,
    (_all, open: string, ref: string, close: string) => `${open}${rewrite(ref)}${close}`,
  );
  if (/<script\b/i.test(body)) {
    throw new ComplexFactsIssueError("Markdown must not contain <script>.");
  }
  return { markdown: matter.stringify(body, data), title, assets: [...used] };
}
