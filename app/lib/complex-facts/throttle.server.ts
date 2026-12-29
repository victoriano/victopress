import type { StorageAdapter } from "~/lib/content-engine/types";
import { readNewsletterEnvironment } from "./env.server";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";

/**
 * Abuse limits shared by public newsletter endpoints. Counters
 * live inside the isolated list prefix (`throttle/`), one small file per
 * client key plus one global file, so they never grow per request. Client
 * keys are HMACs of the network address: no IP is stored in clear.
 *
 * Per-client limits use conditional writes on R2. The global hourly email
 * counter is best effort. The monthly email budget uses R2 conditional
 * writes (etag compare-and-swap) and fails closed when the counter cannot be
 * read or updated, so no email goes out that the budget did not record.
 */
const WINDOW_MS = 60 * 60 * 1000;
const THROTTLE_PREFIX = ".victopress/newsletter/throttle";

export const COMPLEX_FACTS_LIMITS = {
  /** Public form posts per client (subscribe + manage-link) per hour. */
  requestsPerClientPerHour: 8,
  /** Transactional emails (confirmations + manage links) per hour, all clients. */
  emailsPerHour: 120,
  /**
   * Transactional email requests (confirmations + manage links) per calendar
   * month in UTC, all clients. Campaign sends are not counted here.
   */
  emailsPerMonth: 1000,
} as const;

/** Conflicting concurrent writers retried before giving up (closed). */
const MONTHLY_CAS_ATTEMPTS = 5;

export class ComplexFactsRateLimitedError extends Error {
  constructor() {
    super("Too many requests.");
    this.name = "ComplexFactsRateLimitedError";
  }
}

interface Counter {
  version: 1;
  windowStart: number;
  count: number;
}

function parseCounter(raw: string | null): Counter | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Counter;
    return value.version === 1 && Number.isFinite(value.windowStart) &&
        Number.isInteger(value.count)
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Counts one hit; false when the bucket is already at its limit. */
async function hit(
  storage: StorageAdapter,
  name: string,
  limit: number,
  now: Date,
): Promise<boolean> {
  const scoped = complexFactsNewsletterStorage(storage);
  const key = `${THROTTLE_PREFIX}/${name}.json`;
  const time = now.getTime();
  const atomic = name.startsWith("client-") && scoped.getVersionedText && scoped.putTextIfVersion;
  // Conditional writes prevent simultaneous submissions from all taking
  // the last available slot. The local adapter may not support versions.
  for (let attempt = 0; attempt < 8; attempt++) {
    const snapshot = atomic ? await scoped.getVersionedText!(key) :
      { text: await scoped.getText(key), version: null };
    const current = parseCounter(snapshot.text);
    if (snapshot.text !== null && (!current || current.count < 0 || (atomic && !snapshot.version))) return false;
    const fresh = !current || time - current.windowStart >= WINDOW_MS;
    const counter: Counter = fresh ? { version: 1, windowStart: time, count: 0 } : current;
    if (counter.count >= limit) return false;
    counter.count += 1;
    if (!atomic) {
      await scoped.put(key, JSON.stringify(counter), "application/json");
      return true;
    }
    if (await scoped.putTextIfVersion!(key, JSON.stringify(counter), snapshot.version, "application/json")) return true;
  }
  return false;
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)),
  );
  return Array.from(signature.slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

const PROXY_HEADER = "x-complex-facts-proxy-key";
const CLIENT_HEADER = "x-complex-facts-client-ip";

function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Network address of the reader. The facts site proxies form posts
 * server-to-server, so its own address would be shared by everyone; it may
 * pass the reader's address in `x-complex-facts-client-ip` together with the
 * shared COMPLEX_FACTS_PROXY_SECRET. Without a valid proxy key the header is
 * ignored and Cloudflare's connecting address is used.
 */
export function authenticatedReaderAddress(
  request: Request,
  proxySecret: string,
): string | null {
  const proxyKey = request.headers.get(PROXY_HEADER) || "";
  const forwarded = (request.headers.get(CLIENT_HEADER) || "").trim();
  if (
    proxySecret.length >= 32 && proxyKey && forwarded &&
    forwarded.length <= 64 && /^[0-9a-fA-F:.]+$/.test(forwarded) &&
    safeEqual(proxyKey, proxySecret)
  ) {
    return forwarded;
  }
  return null;
}

export function complexFactsClientAddress(request: Request, proxySecret: string): string {
  return authenticatedReaderAddress(request, proxySecret) || request.headers.get("cf-connecting-ip") || "unknown";
}

/** Per-client limit for public posts. Throws ComplexFactsRateLimitedError. */
export async function throttleComplexFactsClient(options: {
  storage: StorageAdapter;
  secret: string;
  address: string;
  now?: Date;
}): Promise<void> {
  if (!options.secret) return;
  const name = `client-${await hmacHex(`${options.secret}:throttle`, options.address)}`;
  const allowed = await hit(
    options.storage,
    name,
    COMPLEX_FACTS_LIMITS.requestsPerClientPerHour,
    options.now || new Date(),
  );
  if (!allowed) throw new ComplexFactsRateLimitedError();
}

interface MonthlyCounter {
  version: 1;
  month: string;
  count: number;
}

/** `YYYY-MM` of the calendar month in UTC. */
export function complexFactsEmailMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function complexFactsMonthlyEmailKey(month: string): string {
  return `${THROTTLE_PREFIX}/monthly-email-${month}.json`;
}

export type ComplexFactsMonthlyReservation = "reserved" | "limit" | "unverified";

/**
 * Takes one unit of the monthly email budget with a conditional write. Only
 * a clean version conflict (another writer won) is retried; a read or write
 * error, a corrupt counter or a store without conditional writes answers
 * "unverified" and the caller must not send. A slot taken for a send whose
 * outcome is uncertain is never given back, so it is counted, not retried.
 */
export async function reserveComplexFactsMonthlyEmail(options: {
  storage: StorageAdapter;
  now?: Date;
}): Promise<ComplexFactsMonthlyReservation> {
  const scoped = complexFactsNewsletterStorage(options.storage);
  if (!scoped.getVersionedText || !scoped.putTextIfVersion) return "unverified";
  const month = complexFactsEmailMonth(options.now || new Date());
  const key = complexFactsMonthlyEmailKey(month);
  try {
    for (let attempt = 0; attempt < MONTHLY_CAS_ATTEMPTS; attempt += 1) {
      const snapshot = await scoped.getVersionedText(key);
      let count = 0;
      if (snapshot.text !== null) {
        const parsed = JSON.parse(snapshot.text) as MonthlyCounter;
        if (
          parsed?.version !== 1 || parsed.month !== month ||
          !Number.isInteger(parsed.count) || parsed.count < 0 || !snapshot.version
        ) {
          return "unverified";
        }
        count = parsed.count;
      }
      if (count >= COMPLEX_FACTS_LIMITS.emailsPerMonth) return "limit";
      const next: MonthlyCounter = { version: 1, month, count: count + 1 };
      if (
        await scoped.putTextIfVersion(
          key,
          JSON.stringify(next),
          snapshot.text === null ? null : snapshot.version,
          "application/json",
        )
      ) {
        return "reserved";
      }
    }
  } catch {
    return "unverified";
  }
  return "unverified";
}

/** Emails counted this month (for the admin); null when unreadable. */
export async function complexFactsMonthlyEmailUsage(
  storage: StorageAdapter,
  now: Date = new Date(),
): Promise<{ month: string; used: number | null; limit: number }> {
  const month = complexFactsEmailMonth(now);
  let used: number | null = 0;
  try {
    const raw = await complexFactsNewsletterStorage(storage).getText(complexFactsMonthlyEmailKey(month));
    if (raw !== null) {
      const parsed = JSON.parse(raw) as MonthlyCounter;
      used = parsed?.version === 1 && parsed.month === month && Number.isInteger(parsed.count)
        ? parsed.count
        : null;
    }
  } catch {
    used = null;
  }
  return { month, used, limit: COMPLEX_FACTS_LIMITS.emailsPerMonth };
}

/**
 * Global caps on transactional emails: hourly, then the exact monthly
 * budget. False when either is reached or the budget cannot be verified;
 * callers then send nothing and answer neutrally.
 */
export async function reserveComplexFactsEmailSlot(options: {
  storage: StorageAdapter;
  now?: Date;
}): Promise<boolean> {
  const now = options.now || new Date();
  let hourly: boolean;
  try {
    hourly = await hit(options.storage, "global-email", COMPLEX_FACTS_LIMITS.emailsPerHour, now);
  } catch {
    return false;
  }
  if (!hourly) return false;
  const monthly = await reserveComplexFactsMonthlyEmail({ storage: options.storage, now });
  if (monthly !== "reserved") {
    console.warn(`[Complex Facts] Transactional email not sent: monthly budget ${monthly}.`);
    return false;
  }
  return true;
}

/** Route helper: per-client limit using the configured proxy secret. */
export async function throttleComplexFactsRequest(options: {
  context: unknown;
  request: Request;
  storage: StorageAdapter;
  tokenSecret: string;
  now?: Date;
}): Promise<void> {
  const proxySecret = readNewsletterEnvironment(options.context)("COMPLEX_FACTS_PROXY_SECRET");
  await throttleComplexFactsClient({
    storage: options.storage,
    secret: options.tokenSecret,
    address: complexFactsClientAddress(options.request, proxySecret),
    now: options.now,
  });
}
