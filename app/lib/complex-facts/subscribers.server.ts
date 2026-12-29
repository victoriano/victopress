import type { StorageAdapter } from "~/lib/content-engine/types";
import type { Locale } from "~/lib/i18n";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import {
  importNewsletterSubscriberCsv,
  NewsletterCsvImportError,
  parseNewsletterCsvRecords,
  type NewsletterSubscriberImportResult,
} from "~/lib/newsletter/subscriber-import.server";
import {
  listNewsletterSubscribers,
  mergeNewsletterSubscriberIndex,
  newsletterSubscriberStats,
  normalizeNewsletterEmail,
  saveNewsletterSubscriber,
} from "~/lib/newsletter/subscriber-store.server";
import {
  NEWSLETTER_CONSENT_VERSION,
  type NewsletterSubscriber,
  type NewsletterSubscriberStats,
} from "~/lib/newsletter/types";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";

export interface ComplexFactsSuppressionResult {
  totalRows: number;
  uniqueEmails: number;
  duplicateRows: number;
  newlySuppressed: number;
  alreadyUnsubscribed: number;
  createdSuppressionRecords: number;
}

export interface ComplexFactsImportSummary {
  suppressions: ComplexFactsSuppressionResult | null;
  subscribers: NewsletterSubscriberImportResult | null;
  stats: NewsletterSubscriberStats;
}

/**
 * Apply a list of opt-outs (header `Email`, optional `Unsubscribed at`).
 * Every listed address ends as `unsubscribed`: existing records are switched
 * and unknown addresses get a suppression record so a later Substack import
 * cannot activate them. Unsubscribed records are never changed back.
 */
export async function importComplexFactsUnsubscribes(options: {
  storage: StorageAdapter;
  csv: string;
  locale?: Locale;
  now?: Date;
}): Promise<ComplexFactsSuppressionResult> {
  const storage = complexFactsNewsletterStorage(options.storage);
  const records = parseNewsletterCsvRecords(options.csv, ["Email"]);
  const nowIso = (options.now || new Date()).toISOString();
  const byEmail = new Map<string, string | undefined>();
  let duplicateRows = 0;

  records.forEach((record, index) => {
    const email = normalizeNewsletterEmail((record["email"] || "").trim());
    if (!email) {
      throw new NewsletterCsvImportError(
        `CSV row ${index + 2} has an invalid email address.`,
      );
    }
    const rawDate = (record["unsubscribed at"] || "").trim();
    const parsed = rawDate ? Date.parse(rawDate) : Number.NaN;
    if (rawDate && !Number.isFinite(parsed)) {
      throw new NewsletterCsvImportError(
        `CSV row ${index + 2} has an invalid Unsubscribed at.`,
      );
    }
    if (byEmail.has(email)) duplicateRows += 1;
    byEmail.set(
      email,
      Number.isFinite(parsed) ? new Date(parsed).toISOString() : byEmail.get(email),
    );
  });

  const existing = new Map(
    (await listNewsletterSubscribers(storage)).map((s) => [s.id, s]),
  );
  let newlySuppressed = 0;
  let alreadyUnsubscribed = 0;
  let createdSuppressionRecords = 0;
  const written: NewsletterSubscriber[] = [];

  for (const [email, unsubscribedAt] of byEmail) {
    const id = await newsletterSubscriberId(email);
    const current = existing.get(id);
    if (current?.status === "unsubscribed") {
      alreadyUnsubscribed += 1;
      continue;
    }
    const when = unsubscribedAt || nowIso;
    const subscriber: NewsletterSubscriber = current
      ? { ...current, status: "unsubscribed", unsubscribedAt: when, updatedAt: nowIso }
      : {
        version: 1,
        id,
        email,
        status: "unsubscribed",
        locale: options.locale || "es",
        source: "substack-unsubscribed",
        importedAt: nowIso,
        importedFrom: "substack",
        consentVersion: NEWSLETTER_CONSENT_VERSION,
        consentedAt: when,
        createdAt: when,
        updatedAt: nowIso,
        unsubscribedAt: when,
      };
    const saved = await saveNewsletterSubscriber(storage, subscriber, {
      skipIndex: true, importing: true, expected: current || null,
    });
    if (!saved) {
      alreadyUnsubscribed += 1;
      continue;
    }
    written.push(subscriber);
    existing.set(id, subscriber);
    if (current) newlySuppressed += 1;
    else createdSuppressionRecords += 1;
  }
  await mergeNewsletterSubscriberIndex(storage, written);

  return {
    totalRows: records.length,
    uniqueEmails: byEmail.size,
    duplicateRows,
    newlySuppressed,
    alreadyUnsubscribed,
    createdSuppressionRecords,
  };
}

/**
 * Import a Substack export into the Complex Facts list only. Opt-outs are
 * applied first, so an address present in both files stays unsubscribed.
 */
export async function importComplexFactsSubscribers(options: {
  storage: StorageAdapter;
  subscribersCsv?: string | null;
  unsubscribedCsv?: string | null;
  locale?: Locale;
  now?: Date;
}): Promise<ComplexFactsImportSummary> {
  const locale = options.locale || "es";
  const suppressions = options.unsubscribedCsv
    ? await importComplexFactsUnsubscribes({
      storage: options.storage,
      csv: options.unsubscribedCsv,
      locale,
      now: options.now,
    })
    : null;
  const subscribers = options.subscribersCsv
    ? await importNewsletterSubscriberCsv({
      storage: complexFactsNewsletterStorage(options.storage),
      csv: options.subscribersCsv,
      locale,
      now: options.now,
    })
    : null;
  return {
    suppressions,
    subscribers,
    stats: await complexFactsSubscriberStats(options.storage),
  };
}

export async function complexFactsSubscriberStats(
  storage: StorageAdapter,
): Promise<NewsletterSubscriberStats> {
  return newsletterSubscriberStats(
    await listNewsletterSubscribers(complexFactsNewsletterStorage(storage)),
  );
}
