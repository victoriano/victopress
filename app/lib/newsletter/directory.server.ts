import type { StorageAdapter } from "~/lib/content-engine";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import { complexFactsReaderRow } from "~/lib/complex-facts/manage.server";
import type { ComplexFactsSubscriber } from "~/lib/complex-facts/settings.server";
import { getNewsletterOpen, listNewsletterCampaigns, listNewsletterSubscribers, newsletterSubscriberStats, subscriberRevision, type RemovalTarget } from "./subscriber-store.server";
import type { NewsletterSubscriber } from "./types";

import { confirmationLabel, confirmationMethod, methods } from "./confirmation";
import { confirmationDetails } from "./manual-confirmation.server";

export const DIRECTORY_PAGE_SIZE = 50;
export type Publication = "facts" | "blog";
type Joined = { email: string; facts?: ComplexFactsSubscriber; blog?: NewsletterSubscriber };

function pick<T extends string>(value: string | null, valid: readonly T[]): T | "" {
  return value && (valid as readonly string[]).includes(value) ? value as T : "";
}

export function directoryFilters(params: URLSearchParams) {
  return {
    q: (params.get("q") || "").trim().slice(0, 254),
    list: pick(params.get("list"), ["facts", "blog", "both"] as const),
    status: pick(params.get("status"), ["active", "pending", "unsubscribed"] as const),
    locale: pick(params.get("locale"), ["es", "en"] as const),
    method: pick(params.get("method"), Object.keys(methods) as (keyof typeof methods)[]),
    tracking: pick(params.get("tracking"), ["granted", "denied"] as const),
    page: Number.parseInt(params.get("page") || "1", 10) || 1,
  };
}

type Filters = ReturnType<typeof directoryFilters>;
const isActive = (row?: NewsletterSubscriber) => row?.status === "active";
const both = (row: Joined) => isActive(row.facts) && isActive(row.blog);
const signup = (s?: NewsletterSubscriber) => s?.signupAt || s?.createdAt || "";
function latest(row: Joined) {
  const blog = signup(row.blog);
  const facts = signup(row.facts);
  return facts > blog ? facts : blog;
}

// Status, language and permission must apply to the SAME subscription.
// The blog does not store a Facts permission. Missing is not a denial on the blog.
function matches(row: Joined, filters: Filters, q: string): boolean {
  if (q && !row.email.includes(q) &&
      !row.facts?.name?.toLowerCase().includes(q) && !row.blog?.name?.toLowerCase().includes(q)) return false;
  if (filters.list === "both" && !both(row)) return false;
  const accepts = (list: Publication, s?: NewsletterSubscriber) => Boolean(s &&
    (!filters.method || confirmationMethod(s, list) === filters.method) &&
    (!filters.status || s.status === filters.status) &&
    (!filters.locale || s.locale === filters.locale));
  const cf = filters.list !== "blog" && accepts("facts", row.facts) &&
    (!filters.tracking || (row.facts?.openTracking === "granted") === (filters.tracking === "granted"));
  return cf || (filters.list !== "facts" && !filters.tracking && accepts("blog", row.blog));
}

async function project(row: NewsletterSubscriber, list: Publication) {
  const fact = complexFactsReaderRow(row);
  return {
    confirmation: confirmationLabel(row, list),
    list, id: row.id, revision: await subscriberRevision(row),
    status: row.status, locale: row.locale, source: fact.source,
    createdAt: fact.createdAt, unsubscribedAt: fact.unsubscribedAt,
    openTracking: list === "facts" ? fact.openTracking : null,
  };
}

async function contact(row: Joined) {
  const memberships = [];
  if (row.facts) memberships.push(await project(row.facts, "facts"));
  if (row.blog) memberships.push(await project(row.blog, "blog"));
  return {
    id: memberships[0].id,
    email: row.email,
    name: row.blog?.name || row.facts?.name || null,
    memberships,
  };
}

export type DirectoryContact = Awaited<ReturnType<typeof contact>>;

export async function subscriberDirectory(storage: StorageAdapter, filters: Filters) {
  const [facts, blog] = await Promise.all([
    listNewsletterSubscribers(complexFactsNewsletterStorage(storage)),
    listNewsletterSubscribers(storage),
  ]);
  const joined = new Map<string, Joined>();
  for (const [list, records] of [["facts", facts], ["blog", blog]] as const) {
    for (const record of records) {
      // Preserve dots, tags, different domains and all distinct addresses.
      const email = record.email.trim().toLowerCase();
      const entry: Joined = joined.get(email) || { email };
      entry[list] = record;
      joined.set(email, entry);
    }
  }
  const all = [...joined.values()];
  const stats = {
    total: all.length,
    active: all.filter((row) => isActive(row.facts) || isActive(row.blog)).length,
    both: all.filter(both).length,
    facts: newsletterSubscriberStats(facts),
    blog: newsletterSubscriberStats(blog),
  };
  const q = filters.q.toLowerCase();
  const filtered = all.filter((row) => matches(row, filters, q))
    .sort((a, b) => latest(b).localeCompare(latest(a)) || a.email.localeCompare(b.email));
  const pages = Math.max(1, Math.ceil(filtered.length / DIRECTORY_PAGE_SIZE));
  const page = Math.max(1, Math.min(pages, filters.page));
  const rows = await Promise.all(filtered.slice(
    (page - 1) * DIRECTORY_PAGE_SIZE, page * DIRECTORY_PAGE_SIZE,
  ).map(contact));
  return { stats, result: { rows, total: filtered.length, page, pages } };
}

// Only the one detail page needs opens. The directory never loads campaign history.
export async function blogSubscriberDetails(storage: StorageAdapter, record: NewsletterSubscriber) {
  const campaigns = (await listNewsletterCampaigns(storage)).filter((campaign) =>
    (!record.lastRemovalAt || campaign.createdAt > record.lastRemovalAt) &&
    campaign.recipientIds.includes(record.id));
  const opens = await Promise.all(campaigns.map((c) => getNewsletterOpen(storage, c.id, record.id)));
  const interactions = record.interactions;
  const last = [
    ...opens.map((open) => open?.lastOpenedAt), interactions?.lastEmailOpenedAt, interactions?.lastClickedAt,
  ].filter((v): v is string => Boolean(v)).sort().at(-1) || null;
  return {
    ...await project(record, "blog"),
    ...await confirmationDetails(record),
    name: record.name || "", email: record.email,
    confirmedAt: record.confirmedAt || null,
    opens: opens.reduce((n, o) => n + (o?.openCount || 0), 0),
    importedOpens: interactions?.emailsOpenedTotal || 0,
    clicks: interactions?.linksClicked || 0, views: interactions?.postViews || 0, last,
  };
}

/** Membership revisions are bound to each selected list, not to an email in a URL.
 * Never expand a target to another membership just because it exists now. */
export function removalSelection(form: FormData, storage: StorageAdapter): RemovalTarget[] | null {
  const scope = form.get("scope");
  if (form.get("intent") !== "remove" || form.get("confirmed") !== "remove" ||
      !["facts", "blog", "both"].includes(String(scope)) ||
      ["scope", "intent", "confirmed"].some((key) => form.getAll(key).length !== 1)) return null;
  const ids = new Set<string>();
  const targets: RemovalTarget[] = [];
  for (const list of ["facts", "blog"] as const) {
    const values = form.getAll(list);
    if ((scope === "both" || scope === list) !== Boolean(values.length)) return null;
    const seen = new Set<string>();
    const store = list === "facts" ? complexFactsNewsletterStorage(storage) : storage;
    for (const value of values) {
      if (typeof value !== "string" || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value)) return null;
      const [id, revision] = value.split(".");
      if (seen.has(id)) return null;
      seen.add(id);
      ids.add(id);
      if (ids.size > DIRECTORY_PAGE_SIZE) return null;
      targets.push({ storage: store, id, revision });
    }
  }
  return targets.length ? targets : null;
}
