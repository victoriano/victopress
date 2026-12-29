import type { StorageAdapter } from "~/lib/content-engine/types";
import {
  createNewsletterToken,
  sha256Hex,
  verifyNewsletterToken,
} from "~/lib/newsletter/crypto.server";
import {
  getNewsletterOpen,
  getNewsletterSubscriber,
  listNewsletterOpens,
  recordNewsletterOpen,
} from "~/lib/newsletter/subscriber-store.server";
import type { NewsletterOpenRecord } from "~/lib/newsletter/types";
import { complexFactsListHeaders } from "./email.server";
import {
  complexFactsManageUrl,
  complexFactsUnsubscribeUrl,
  type ComplexFactsNewsletterConfig,
} from "./newsletter.server";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";
import { getComplexFactsSettings, hasOpenTrackingConsent } from "./settings.server";

/**
 * Contract for the manual, local SES send process. One record per issue
 * send (issue + locale + optional label) at
 * `.victopress/newsletters/complex-facts/campaigns/<campaignId>.json`.
 * Opens reuse the shared open record at `opens/<campaignId>/<subscriberId>.json`
 * inside the same isolated prefix. Records hold ids (sha256), never emails.
 */
const CAMPAIGN_PREFIX = ".victopress/newsletter/campaigns";
const HEX64 = /^[a-f0-9]{64}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LABEL = /^[a-z0-9-]{1,40}$/;
const OPEN_TOKEN_TTL_SECONDS = 180 * 24 * 60 * 60;
const MAX_ACCEPTED_PER_CALL = 1000;

export type ComplexFactsLocale = "es" | "en";

export interface ComplexFactsAcceptedRecipient {
  subscriberId: string;
  /** When SES accepted the message (SendEmail 200). */
  acceptedAt: string;
  /** SES MessageId, optional. */
  messageId?: string;
  /** True when the email for this reader carried an open pixel. */
  tracked: boolean;
}

export interface ComplexFactsCampaign {
  version: 1;
  id: string;
  issueSlug: string;
  locale: ComplexFactsLocale;
  label: string;
  subject: string;
  provider: "ses";
  status: "sending" | "sent" | "failed";
  /** Global open-tracking switch at creation time. */
  openTracking: boolean;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
  /** Recipients SES refused (count only). */
  failedCount?: number;
  accepted: ComplexFactsAcceptedRecipient[];
}

export class ComplexFactsCampaignError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComplexFactsCampaignError";
  }
}

function campaignKey(id: string): string {
  if (!HEX64.test(id)) throw new ComplexFactsCampaignError("Invalid campaign id.");
  return `${CAMPAIGN_PREFIX}/${id}.json`;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseCampaign(raw: string | null): ComplexFactsCampaign | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as ComplexFactsCampaign;
    if (
      value.version !== 1 || !HEX64.test(value.id) ||
      typeof value.issueSlug !== "string" || !SLUG.test(value.issueSlug) ||
      !["es", "en"].includes(value.locale) ||
      typeof value.subject !== "string" || value.provider !== "ses" ||
      !["sending", "sent", "failed"].includes(value.status) ||
      typeof value.openTracking !== "boolean" ||
      !isDate(value.createdAt) || !isDate(value.updatedAt) ||
      !Array.isArray(value.accepted) ||
      !value.accepted.every((entry) =>
        HEX64.test(entry.subscriberId) && isDate(entry.acceptedAt) &&
        typeof entry.tracked === "boolean"
      )
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** Deterministic id: sha256(`complex-facts:campaign:<slug>:<locale>:<label>`). */
export async function complexFactsCampaignId(options: {
  issueSlug: string;
  locale: ComplexFactsLocale;
  label?: string;
}): Promise<string> {
  const label = options.label || "main";
  if (!SLUG.test(options.issueSlug) || !LABEL.test(label)) {
    throw new ComplexFactsCampaignError("Invalid issue slug or label.");
  }
  return sha256Hex(`complex-facts:campaign:${options.issueSlug}:${options.locale}:${label}`);
}

export async function getComplexFactsCampaign(
  storage: StorageAdapter,
  id: string,
): Promise<ComplexFactsCampaign | null> {
  if (!HEX64.test(id)) return null;
  return parseCampaign(
    await complexFactsNewsletterStorage(storage).getText(campaignKey(id)),
  );
}

async function saveCampaign(storage: StorageAdapter, campaign: ComplexFactsCampaign) {
  await complexFactsNewsletterStorage(storage).put(
    campaignKey(campaign.id),
    JSON.stringify(campaign, null, 2),
    "application/json",
  );
}

export async function listComplexFactsCampaigns(
  storage: StorageAdapter,
): Promise<ComplexFactsCampaign[]> {
  const scoped = complexFactsNewsletterStorage(storage);
  const files = (await scoped.listRecursive(CAMPAIGN_PREFIX))
    .filter((file) => !file.isDirectory && file.name.endsWith(".json"));
  const records = await Promise.all(
    files.map(async (file) => parseCampaign(await scoped.getText(file.path))),
  );
  return records
    .filter((record): record is ComplexFactsCampaign => Boolean(record))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** Step 1: create (or return) the campaign before sending. Idempotent. */
export async function createComplexFactsCampaign(options: {
  storage: StorageAdapter;
  issueSlug: string;
  locale: ComplexFactsLocale;
  subject: string;
  label?: string;
  now?: Date;
}): Promise<ComplexFactsCampaign> {
  const id = await complexFactsCampaignId(options);
  const existing = await getComplexFactsCampaign(options.storage, id);
  if (existing) return existing;
  const subject = options.subject.trim();
  if (!subject || subject.length > 300) {
    throw new ComplexFactsCampaignError("Invalid subject.");
  }
  const settings = await getComplexFactsSettings(options.storage);
  const nowIso = (options.now || new Date()).toISOString();
  const campaign: ComplexFactsCampaign = {
    version: 1,
    id,
    issueSlug: options.issueSlug,
    locale: options.locale,
    label: options.label || "main",
    subject,
    provider: "ses",
    status: "sending",
    openTracking: settings.openTracking.enabled,
    createdAt: nowIso,
    updatedAt: nowIso,
    accepted: [],
  };
  await saveCampaign(options.storage, campaign);
  return campaign;
}

/**
 * Step 2: per recipient, the links to put in that email. `openPixelUrl` is
 * null unless open tracking is on globally and for this campaign, the reader
 * is active and gave the specific open-tracking permission. Mark the reader
 * as `tracked` in step 3 only when the pixel was actually included.
 */
export async function complexFactsRecipientLinks(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  campaignId: string;
  subscriberId: string;
}): Promise<{
  unsubscribeUrl: string;
  manageUrl: string;
  openPixelUrl: string | null;
  headers: Record<string, string>;
}> {
  const unsubscribeUrl = await complexFactsUnsubscribeUrl(options);
  return {
    unsubscribeUrl,
    manageUrl: await complexFactsManageUrl(options),
    openPixelUrl: await complexFactsOpenPixelUrl(options),
    headers: complexFactsListHeaders(unsubscribeUrl),
  };
}

export async function complexFactsOpenPixelUrl(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  campaignId: string;
  subscriberId: string;
  now?: Date;
}): Promise<string | null> {
  if (!options.config.tokenSecret || !HEX64.test(options.subscriberId)) return null;
  const [settings, campaign, subscriber] = await Promise.all([
    getComplexFactsSettings(options.storage),
    getComplexFactsCampaign(options.storage, options.campaignId),
    getNewsletterSubscriber(
      complexFactsNewsletterStorage(options.storage),
      options.subscriberId,
    ),
  ]);
  if (
    !settings.openTracking.enabled || !campaign?.openTracking ||
    subscriber?.status !== "active" || !hasOpenTrackingConsent(subscriber)
  ) {
    return null;
  }
  const token = await createNewsletterToken({
    secret: options.config.tokenSecret,
    purpose: "open",
    subscriberId: options.subscriberId,
    campaignId: options.campaignId,
    now: (options.now || new Date()).getTime(),
    expiresInSeconds: OPEN_TOKEN_TTL_SECONDS,
  });
  const url = new URL("/complex-facts/newsletter/open.gif", `${options.config.baseUrl}/`);
  url.searchParams.set("token", token);
  return url.toString();
}

/** Step 3: record readers SES accepted (batched, idempotent per reader). */
export async function recordComplexFactsCampaignAccepted(options: {
  storage: StorageAdapter;
  campaignId: string;
  accepted: Array<{
    subscriberId: string;
    acceptedAt?: string;
    messageId?: string;
    tracked?: boolean;
  }>;
  now?: Date;
}): Promise<ComplexFactsCampaign> {
  const campaign = await getComplexFactsCampaign(options.storage, options.campaignId);
  if (!campaign) throw new ComplexFactsCampaignError("Unknown campaign.");
  if (options.accepted.length > MAX_ACCEPTED_PER_CALL) {
    throw new ComplexFactsCampaignError("Too many recipients in one call.");
  }
  const nowIso = (options.now || new Date()).toISOString();
  const byId = new Map(campaign.accepted.map((entry) => [entry.subscriberId, entry]));
  for (const entry of options.accepted) {
    if (!HEX64.test(entry.subscriberId)) {
      throw new ComplexFactsCampaignError("Invalid subscriber id.");
    }
    if (entry.messageId !== undefined &&
      (typeof entry.messageId !== "string" || entry.messageId.length > 200)) {
      throw new ComplexFactsCampaignError("Invalid message id.");
    }
    byId.set(entry.subscriberId, {
      subscriberId: entry.subscriberId,
      acceptedAt: entry.acceptedAt && isDate(entry.acceptedAt) ? entry.acceptedAt : nowIso,
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      tracked: campaign.openTracking && entry.tracked === true,
    });
  }
  const updated: ComplexFactsCampaign = {
    ...campaign,
    accepted: [...byId.values()],
    updatedAt: nowIso,
  };
  await saveCampaign(options.storage, updated);
  return updated;
}

/** Step 4: close the campaign. */
export async function finishComplexFactsCampaign(options: {
  storage: StorageAdapter;
  campaignId: string;
  status: "sent" | "failed";
  failedCount?: number;
  now?: Date;
}): Promise<ComplexFactsCampaign> {
  const campaign = await getComplexFactsCampaign(options.storage, options.campaignId);
  if (!campaign) throw new ComplexFactsCampaignError("Unknown campaign.");
  const nowIso = (options.now || new Date()).toISOString();
  const updated: ComplexFactsCampaign = {
    ...campaign,
    status: options.status,
    updatedAt: nowIso,
    ...(options.status === "sent" ? { sentAt: campaign.sentAt || nowIso } : {}),
    ...(Number.isInteger(options.failedCount) && options.failedCount! >= 0
      ? { failedCount: options.failedCount }
      : {}),
  };
  await saveCampaign(options.storage, updated);
  return updated;
}

/**
 * Pixel request. Records an open only when every condition still holds at
 * open time: valid token, tracking on, campaign tracked for this reader,
 * reader active and still consenting. Never throws on bad input.
 */
export async function trackComplexFactsOpen(options: {
  storage: StorageAdapter;
  config: ComplexFactsNewsletterConfig;
  token: string;
  now?: Date;
}): Promise<boolean> {
  if (!options.config.tokenSecret || !options.token || options.token.length > 1000) {
    return false;
  }
  const payload = await verifyNewsletterToken({
    token: options.token,
    secret: options.config.tokenSecret,
    purpose: "open",
    now: (options.now || new Date()).getTime(),
  });
  if (!payload?.campaignId) return false;
  const [settings, campaign, subscriber] = await Promise.all([
    getComplexFactsSettings(options.storage),
    getComplexFactsCampaign(options.storage, payload.campaignId),
    getNewsletterSubscriber(
      complexFactsNewsletterStorage(options.storage),
      payload.subscriberId,
    ),
  ]);
  const recipient = campaign?.accepted.find((entry) =>
    entry.subscriberId === payload.subscriberId
  );
  if (
    !settings.openTracking.enabled || !campaign?.openTracking || !recipient?.tracked ||
    subscriber?.status !== "active" || !hasOpenTrackingConsent(subscriber) ||
    (subscriber.lastRemovalAt && recipient.acceptedAt <= subscriber.lastRemovalAt)
  ) {
    return false;
  }
  await recordNewsletterOpen({
    storage: complexFactsNewsletterStorage(options.storage),
    campaignId: campaign.id,
    subscriberId: subscriber.id,
    now: options.now,
  });
  return true;
}

export interface ComplexFactsCampaignStats {
  accepted: number;
  tracked: number;
  uniqueOpens: number;
  totalOpens: number;
  /** uniqueOpens / tracked, 0..1, null when nobody was tracked. */
  uniqueOpenRate: number | null;
  firstAcceptedAt: string | null;
  lastAcceptedAt: string | null;
  firstOpenAt: string | null;
  lastOpenAt: string | null;
}

export async function complexFactsCampaignStats(
  storage: StorageAdapter,
  campaign: ComplexFactsCampaign,
): Promise<ComplexFactsCampaignStats> {
  const tracked = new Set(
    campaign.accepted.filter((entry) => entry.tracked).map((entry) => entry.subscriberId),
  );
  const opens = (await listNewsletterOpens(
    complexFactsNewsletterStorage(storage),
    campaign.id,
  )).filter((open) => tracked.has(open.subscriberId));
  const accepted = campaign.accepted.map((entry) => entry.acceptedAt).sort();
  const firsts = opens.map((open) => open.firstOpenedAt).sort();
  const lasts = opens.map((open) => open.lastOpenedAt).sort();
  return {
    accepted: campaign.accepted.length,
    tracked: tracked.size,
    uniqueOpens: opens.length,
    totalOpens: opens.reduce((sum, open) => sum + open.openCount, 0),
    uniqueOpenRate: tracked.size ? opens.length / tracked.size : null,
    firstAcceptedAt: accepted[0] || null,
    lastAcceptedAt: accepted[accepted.length - 1] || null,
    firstOpenAt: firsts[0] || null,
    lastOpenAt: lasts[lasts.length - 1] || null,
  };
}

export interface ComplexFactsReaderHistoryEntry {
  campaignId: string;
  issueSlug: string;
  locale: ComplexFactsLocale;
  subject: string;
  acceptedAt: string;
  tracked: boolean;
  /** Only filled when the reader currently consents to open tracking. */
  open: Pick<NewsletterOpenRecord, "firstOpenedAt" | "lastOpenedAt" | "openCount"> | null;
}

export async function complexFactsReaderHistory(options: {
  storage: StorageAdapter;
  subscriberId: string;
  includeOpens: boolean;
}): Promise<ComplexFactsReaderHistoryEntry[]> {
  const scoped = complexFactsNewsletterStorage(options.storage);
  const campaigns = await listComplexFactsCampaigns(options.storage);
  const entries: ComplexFactsReaderHistoryEntry[] = [];
  for (const campaign of campaigns) {
    const recipient = campaign.accepted.find((entry) =>
      entry.subscriberId === options.subscriberId
    );
    if (!recipient) continue;
    const open = options.includeOpens && recipient.tracked
      ? await getNewsletterOpen(scoped, campaign.id, options.subscriberId)
      : null;
    entries.push({
      campaignId: campaign.id,
      issueSlug: campaign.issueSlug,
      locale: campaign.locale,
      subject: campaign.subject,
      acceptedAt: recipient.acceptedAt,
      tracked: recipient.tracked,
      open: open
        ? {
          firstOpenedAt: open.firstOpenedAt,
          lastOpenedAt: open.lastOpenedAt,
          openCount: open.openCount,
        }
        : null,
    });
  }
  return entries;
}

/** Deletes a reader's open records (used when they withdraw permission). */
export async function deleteComplexFactsReaderOpens(options: {
  storage: StorageAdapter;
  subscriberId: string;
}): Promise<number> {
  if (!HEX64.test(options.subscriberId)) return 0;
  const scoped = complexFactsNewsletterStorage(options.storage);
  let removed = 0;
  for (const campaign of await listComplexFactsCampaigns(options.storage)) {
    const key = `.victopress/newsletter/opens/${campaign.id}/${options.subscriberId}.json`;
    if (await scoped.exists(key)) {
      await scoped.delete(key);
      removed += 1;
    }
  }
  return removed;
}
