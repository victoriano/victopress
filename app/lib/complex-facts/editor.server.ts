/**
 * Admin editing of Complex Facts issues under `complex-facts/<slug>/`.
 *
 * - `index.md` is the source edition (Spanish by default).
 * - An optional `index.en.md` (or `index.es.md` when the source is English)
 *   holds the second language.
 * - New issues are always drafts. Saving an existing issue keeps its current
 *   state. Only the separate, confirmed visibility action can publish.
 * - The Substack archive lives in the general blog tree and is read-only here.
 */

import matter from "gray-matter";
import { scanBlog, scanBlogPost } from "~/lib/content-engine/blog-scanner";
import type { StorageAdapter } from "~/lib/content-engine/types";
import { COMPLEX_FACTS_ARCHIVE, COMPLEX_FACTS_CONTENT_ROOT } from "./config";
import {
  assertComplexFactsAssetName,
  assertSafeComplexFactsSvg,
  ComplexFactsIssueError,
  isValidComplexFactsSlug,
  prepareComplexFactsIssue,
} from "./issue-import";

export type ComplexFactsEditorLocale = "es" | "en";

export interface ComplexFactsIssueListItem {
  slug: string;
  title: string;
  date: string | null;
  draft: boolean;
  locales: ComplexFactsEditorLocale[];
  archive: boolean;
}

export interface ComplexFactsEditionSource {
  title: string;
  description: string;
  content: string;
}

export interface ComplexFactsIssueSource {
  slug: string;
  date: string;
  draft: boolean;
  sourceLocale: ComplexFactsEditorLocale;
  editions: Partial<Record<ComplexFactsEditorLocale, ComplexFactsEditionSource>>;
  assets: string[];
  revision: string;
}

export interface SaveComplexFactsIssueInput {
  slug: string;
  date: string;
  /** True when the admin is creating a new issue (must not already exist). */
  create: boolean;
  editions: Partial<Record<ComplexFactsEditorLocale, ComplexFactsEditionSource>>;
}

export const MAX_COMPLEX_FACTS_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_MARKDOWN_CHARS = 400_000;
const ARCHIVE_SLUGS = new Set(COMPLEX_FACTS_ARCHIVE.map((entry) => entry.slug));
const ASSET_TYPES: Record<string, string> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

function folder(slug: string): string {
  return `${COMPLEX_FACTS_CONTENT_ROOT}/${slug}`;
}

function otherLocale(locale: ComplexFactsEditorLocale): ComplexFactsEditorLocale {
  return locale === "es" ? "en" : "es";
}

function assertEditableSlug(slug: string): void {
  if (!isValidComplexFactsSlug(slug)) {
    throw new ComplexFactsIssueError(
      "El slug solo admite minúsculas, números y guiones (máximo 120 caracteres).",
    );
  }
  if (ARCHIVE_SLUGS.has(slug)) {
    throw new ComplexFactsIssueError("Ese slug pertenece al archivo de Substack.");
  }
}

function dateString(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return typeof value === "string" ? value.trim() : "";
}

export async function listComplexFactsIssues(
  storage: StorageAdapter,
): Promise<ComplexFactsIssueListItem[]> {
  const [posts, archivePosts] = await Promise.all([
    scanBlog(storage, COMPLEX_FACTS_CONTENT_ROOT),
    Promise.all(COMPLEX_FACTS_ARCHIVE.map((entry) =>
      scanBlogPost(storage, entry.blogSlug).catch(() => null))),
  ]);
  const issues = posts.map((post) => ({
    slug: post.slug,
    title: post.title,
    date: post.date ? new Date(post.date).toISOString() : null,
    draft: Boolean(post.draft),
    locales: Object.keys(post.translations ?? { es: true })
      .filter((locale): locale is ComplexFactsEditorLocale => locale === "es" || locale === "en"),
    archive: false,
  }));
  const archive = COMPLEX_FACTS_ARCHIVE.map((entry, index) => ({
    slug: entry.slug,
    title: archivePosts[index]?.translations?.es?.title || archivePosts[index]?.title || entry.slug,
    date: archivePosts[index]?.date
      ? new Date(archivePosts[index]!.date!).toISOString()
      : entry.blogSlug.split("/").slice(0, 3).join("-"),
    draft: false,
    locales: ["es", "en"] as ComplexFactsEditorLocale[],
    archive: true,
  }));
  return [...issues, ...archive].sort((a, b) =>
    (Date.parse(b.date ?? "") || 0) - (Date.parse(a.date ?? "") || 0));
}

export async function loadComplexFactsIssueSource(
  storage: StorageAdapter,
  slug: string,
): Promise<ComplexFactsIssueSource | null> {
  if (!isValidComplexFactsSlug(slug) || ARCHIVE_SLUGS.has(slug)) return null;
  const base = folder(slug);
  const sourceText = await storage.getText(`${base}/index.md`);
  if (!sourceText) return null;
  const source = matter(sourceText);
  const sourceLocale: ComplexFactsEditorLocale = source.data.locale === "en" ? "en" : "es";
  const second = otherLocale(sourceLocale);
  const [secondText, items] = await Promise.all([
    storage.getText(`${base}/index.${second}.md`),
    storage.list(base),
  ]);
  const edition = (parsed: matter.GrayMatterFile<string>): ComplexFactsEditionSource => ({
    title: typeof parsed.data.title === "string" ? parsed.data.title : "",
    description: typeof parsed.data.description === "string" ? parsed.data.description : "",
    content: parsed.content.replace(/^\n+/, ""),
  });
  const editions: ComplexFactsIssueSource["editions"] = { [sourceLocale]: edition(source) };
  if (secondText) editions[second] = edition(matter(secondText));
  const revisionData = JSON.stringify([sourceText, secondText, items.filter(f => !f.isDirectory)
    .map(f => [f.name, f.size, f.lastModified?.toISOString()]).sort()]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revisionData));
  const revision = Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
  return {
    slug,
    revision,
    date: dateString(source.data.date),
    draft: Boolean(source.data.draft),
    sourceLocale,
    editions,
    assets: items
      .filter((item) => !item.isDirectory && /\.(?:svg|png|jpe?g|webp|gif|avif)$/i.test(item.name))
      .map((item) => item.name)
      .sort(),
  };
}

function editionMarkdown(
  existing: string | null,
  edition: ComplexFactsEditionSource,
  date: string | null,
): string {
  // Keep fields the editor does not show (tags, cover, categories...).
  const data = existing ? { ...matter(existing).data } as Record<string, unknown> : {};
  data.title = edition.title.trim();
  if (edition.description.trim()) data.description = edition.description.trim();
  else delete data.description;
  if (date) data.date = date;
  return matter.stringify(`\n${edition.content.trim()}\n`, data);
}

function hasContent(edition: ComplexFactsEditionSource | undefined): edition is ComplexFactsEditionSource {
  return Boolean(edition && (edition.title.trim() || edition.content.trim()));
}

/**
 * Validate and write an issue. Returns the files written. Never changes the
 * published state of an existing issue and never publishes a new one.
 */
export async function saveComplexFactsIssue(
  storage: StorageAdapter,
  input: SaveComplexFactsIssueInput,
): Promise<{ slug: string; draft: boolean; written: string[] }> {
  const slug = input.slug.trim();
  assertEditableSlug(slug);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || Number.isNaN(Date.parse(input.date))) {
    throw new ComplexFactsIssueError("La fecha debe tener el formato AAAA-MM-DD.");
  }
  const base = folder(slug);
  const sourceText = await storage.getText(`${base}/index.md`);
  if (input.create && sourceText) {
    throw new ComplexFactsIssueError("Ya existe un número con ese slug.");
  }
  if (!input.create && !sourceText) {
    throw new ComplexFactsIssueError("Ese número no existe.");
  }
  const sourceLocale: ComplexFactsEditorLocale = sourceText && matter(sourceText).data.locale === "en"
    ? "en"
    : "es";
  const second = otherLocale(sourceLocale);
  const draft = sourceText ? Boolean(matter(sourceText).data.draft) : true;
  const main = input.editions[sourceLocale];
  if (!main || !main.title.trim()) {
    throw new ComplexFactsIssueError(
      `La edición ${sourceLocale.toUpperCase()} necesita título.`,
    );
  }
  for (const edition of Object.values(input.editions)) {
    if (edition && edition.content.length > MAX_MARKDOWN_CHARS) {
      throw new ComplexFactsIssueError("El texto es demasiado largo.");
    }
  }

  const items = await storage.list(base).catch(() => []);
  const assetNames = items
    .filter((item) => !item.isDirectory && /\.(?:svg|png|jpe?g|webp|gif|avif)$/i.test(item.name))
    .map((item) => item.name);

  const written: string[] = [];
  const prepared = prepareComplexFactsIssue({
    slug,
    markdown: editionMarkdown(sourceText, main, input.date),
    assetNames,
    locale: sourceLocale,
    draft,
  });
  const secondEdition = input.editions[second];
  const secondPath = `${base}/index.${second}.md`;
  const secondPrepared = hasContent(secondEdition)
    ? (() => {
      if (!secondEdition.title.trim()) {
        throw new ComplexFactsIssueError(
          `La edición ${second.toUpperCase()} necesita título o quedarse vacía.`,
        );
      }
      return secondEdition;
    })()
    : null;
  // Prepare (and validate) everything before the first write.
  const secondMarkdown = secondPrepared
    ? prepareComplexFactsIssue({
      slug,
      markdown: editionMarkdown(await storage.getText(secondPath), secondPrepared, null),
      assetNames,
      locale: second,
      edition: "translation",
    }).markdown
    : null;

  await storage.put(`${base}/index.md`, prepared.markdown, "text/markdown; charset=utf-8");
  written.push(`${base}/index.md`);
  if (secondMarkdown) {
    await storage.put(secondPath, secondMarkdown, "text/markdown; charset=utf-8");
    written.push(secondPath);
  }
  return { slug, draft, written };
}

/** Store a chart or image next to an existing issue. */
export async function uploadComplexFactsAsset(
  storage: StorageAdapter,
  slug: string,
  file: { name: string; bytes: ArrayBuffer },
): Promise<string> {
  assertEditableSlug(slug);
  const base = folder(slug);
  if (!await storage.getText(`${base}/index.md`)) {
    throw new ComplexFactsIssueError("Guarda el número antes de subir imágenes.");
  }
  const name = file.name.trim();
  assertComplexFactsAssetName(name);
  if (file.bytes.byteLength === 0 || file.bytes.byteLength > MAX_COMPLEX_FACTS_ASSET_BYTES) {
    throw new ComplexFactsIssueError("La imagen debe ocupar entre 1 byte y 5 MB.");
  }
  const extension = name.split(".").pop()!.toLowerCase();
  if (extension === "svg") {
    assertSafeComplexFactsSvg(name, new TextDecoder().decode(file.bytes));
  }
  const key = `${base}/${name}`;
  await storage.put(key, file.bytes, ASSET_TYPES[extension]);
  return key;
}


/** Publish only the revision reviewed in the admin. There is deliberately no
 * mailing side effect. Even when the article becomes public, no campaign runs. */
export async function changeComplexFactsVisibility(
  storage: StorageAdapter,
  slug: string,
  intent: "publish" | "withdraw",
  reviewedRevision: string,
): Promise<void> {
  assertEditableSlug(slug);
  const base = folder(slug);
  const key = base + "/index.md";
  const versioned = storage.getVersionedText && storage.putTextIfVersion;
  const before = versioned
    ? await storage.getVersionedText!(key)
    : { text: await storage.getText(key), version: null };
  const issue = await loadComplexFactsIssueSource(storage, slug);
  const conflict = "El número ha cambiado. Recarga la vista previa y revísala.";
  if (!before.text || !issue || issue.revision !== reviewedRevision || issue.draft !== (intent === "publish")) {
    throw new ComplexFactsIssueError(conflict);
  }
  if (intent === "publish") {
    const prefix = "/api/images/complex-facts/" + slug + "/";
    for (const edition of Object.values(issue.editions)) {
      if (!edition.title.trim() || !edition.content.trim()) {
        throw new ComplexFactsIssueError("Cada versión necesita un título y un texto.");
      }
      for (const match of edition.content.matchAll(/!\[[^\]]*\]\(\s*([^\s)]+)/g)) {
        const ref = match[1];
        if (!ref.startsWith("/api/images/complex-facts/")) continue;
        if (!ref.startsWith(prefix) || !issue.assets.includes(ref.slice(prefix.length).split("?")[0])) {
          throw new ComplexFactsIssueError("Revisa las imágenes. Falta un archivo del número.");
        }
      }
    }
  }
  const parsed = matter(before.text);
  const next = matter.stringify(parsed.content, { ...parsed.data, draft: intent === "withdraw" });
  const mime = "text/markdown; charset=utf-8";
  if (versioned) {
    if (!await storage.putTextIfVersion!(key, next, before.version, mime)) throw new ComplexFactsIssueError(conflict);
  } else {
    if (await storage.getText(key) !== before.text) throw new ComplexFactsIssueError(conflict);
    await storage.put(key, next, mime);
  }
}
