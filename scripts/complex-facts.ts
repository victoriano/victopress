#!/usr/bin/env bun
/**
 * Complex Facts local tooling. Writes ONLY to a private local store outside
 * the repo (default ~/Private/complex-facts/store). It never talks to R2 and
 * never sends email. Output is counts only: no subscriber data is printed.
 *
 *   bun run scripts/complex-facts.ts issue <inbox/issues/slug> [--store DIR]
 *   bun run scripts/complex-facts.ts subscribers [--subscribers CSV] [--unsubscribed CSV] [--store DIR]
 *   bun run scripts/complex-facts.ts stats [--store DIR]
 *   bun run scripts/complex-facts.ts plan-upload [--store DIR]
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalStorageAdapter } from "../app/lib/content-engine/storage/local-adapter";
import matter from "gray-matter";
import { COMPLEX_FACTS_CONTENT_ROOT, COMPLEX_FACTS_NEWSLETTER_PREFIX } from "../app/lib/complex-facts/config";
import {
  assertSafeComplexFactsSvg,
  prepareComplexFactsIssue,
} from "../app/lib/complex-facts/issue-import";
import {
  complexFactsSubscriberStats,
  importComplexFactsSubscribers,
} from "../app/lib/complex-facts/subscribers.server";

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function expand(p: string): string {
  return path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));
}

function resolveStore(args: string[]): string {
  const store = expand(option(args, "--store") || "~/Private/complex-facts/store");
  if (store === REPO || store.startsWith(`${REPO}${path.sep}`)) {
    throw new Error("The store must live outside the repository.");
  }
  return store;
}

async function readCsv(file: string | undefined): Promise<string | null> {
  if (!file) return null;
  const full = expand(file);
  if ((await stat(full)).size > MAX_CSV_BYTES) throw new Error(`${path.basename(full)} exceeds 5 MB.`);
  return readFile(full, "utf8");
}

const EDITION_FILE = /^index(?:\.(es|en))?\.md$/;

async function importIssue(dir: string, store: string) {
  const source = expand(dir);
  const slug = path.basename(source);
  const entries = await readdir(source, { withFileTypes: true });
  const assetNames = entries
    .filter((e) => e.isFile() && !EDITION_FILE.test(e.name) && !e.name.startsWith("."))
    .map((e) => e.name);
  const sourceMarkdown = await readFile(path.join(source, "index.md"), "utf8");
  // index.md is the source edition (Spanish unless it says `locale: en`);
  // an optional index.<other>.md adds the second language.
  const sourceLocale = matter(sourceMarkdown).data.locale === "en" ? "en" as const : "es" as const;
  const otherLocale = sourceLocale === "es" ? "en" as const : "es" as const;
  const prepared = prepareComplexFactsIssue({
    slug,
    markdown: sourceMarkdown,
    assetNames,
    locale: sourceLocale,
  });
  const translationName = `index.${otherLocale}.md`;
  const translation = entries.some((e) => e.isFile() && e.name === translationName)
    ? prepareComplexFactsIssue({
      slug,
      markdown: await readFile(path.join(source, translationName), "utf8"),
      assetNames,
      locale: otherLocale,
      edition: "translation",
    })
    : null;
  const assets = [...new Set([...prepared.assets, ...(translation?.assets ?? [])])];
  const target = path.join(store, COMPLEX_FACTS_CONTENT_ROOT, slug);
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of assets) {
    const file = path.join(source, name);
    if ((await stat(file)).size > MAX_ASSET_BYTES) throw new Error(`${name} exceeds 5 MB.`);
    const bytes = await readFile(file);
    if (name.toLowerCase().endsWith(".svg")) assertSafeComplexFactsSvg(name, bytes.toString("utf8"));
    await writeFile(path.join(target, name), bytes, { mode: 0o600 });
  }
  await writeFile(path.join(target, "index.md"), prepared.markdown, { mode: 0o600 });
  if (translation) {
    await writeFile(path.join(target, translationName), translation.markdown, { mode: 0o600 });
  }
  console.log(JSON.stringify({
    slug,
    draft: true,
    locales: translation ? [sourceLocale, otherLocale] : [sourceLocale],
    assets: assets.length,
    target,
  }));
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await listFiles(full));
      else out.push(full);
    }
    return out;
  } catch {
    return [];
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const store = resolveStore(args);
  await mkdir(store, { recursive: true, mode: 0o700 });
  const storage = new LocalStorageAdapter(store);

  switch (command) {
    case "issue": {
      if (!args[0] || args[0].startsWith("--")) throw new Error("Pass the issue folder.");
      await importIssue(args[0], store);
      return;
    }
    case "subscribers": {
      const summary = await importComplexFactsSubscribers({
        storage,
        subscribersCsv: await readCsv(option(args, "--subscribers")),
        unsubscribedCsv: await readCsv(option(args, "--unsubscribed")),
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    case "stats":
      console.log(JSON.stringify(await complexFactsSubscriberStats(storage), null, 2));
      return;
    case "plan-upload": {
      const issues = await listFiles(path.join(store, COMPLEX_FACTS_CONTENT_ROOT));
      const list = await listFiles(path.join(store, COMPLEX_FACTS_NEWSLETTER_PREFIX));
      console.log(JSON.stringify({
        note: "Dry run. Uploading to R2 needs Victoriano's explicit approval.",
        issueFiles: issues.length,
        subscriberFiles: list.length,
        targets: [`${COMPLEX_FACTS_CONTENT_ROOT}/`, `${COMPLEX_FACTS_NEWSLETTER_PREFIX}/`],
      }, null, 2));
      return;
    }
    default:
      throw new Error("Commands: issue, subscribers, stats, plan-upload");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
