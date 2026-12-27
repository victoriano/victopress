import type { StorageAdapter } from "~/lib/content-engine/types";
import type { NewsletterSubscriber } from "~/lib/newsletter/types";
import { complexFactsNewsletterStorage } from "./newsletter-storage.server";

/** Stored at `.victopress/newsletters/complex-facts/settings.json`. */
const SETTINGS_KEY = ".victopress/newsletter/settings.json";

export interface ComplexFactsSettings {
  version: 1;
  openTracking: {
    /** Global switch. Off by default; no pixel is issued or recorded while off. */
    enabled: boolean;
    updatedAt?: string;
  };
}

export type ComplexFactsOpenConsent = "granted" | "denied";

/**
 * Complex Facts reader record: the shared subscriber shape plus Facts-only
 * fields. The shared store keeps unknown fields untouched.
 */
export type ComplexFactsSubscriber = NewsletterSubscriber & {
  /** Specific, separate permission to measure opens. Absent = not granted. */
  openTracking?: ComplexFactsOpenConsent;
  openTrackingUpdatedAt?: string;
  manageLinkSentAt?: string;
  localeUpdatedAt?: string;
};

export const DEFAULT_COMPLEX_FACTS_SETTINGS: ComplexFactsSettings = {
  version: 1,
  openTracking: { enabled: false },
};

export async function getComplexFactsSettings(
  storage: StorageAdapter,
): Promise<ComplexFactsSettings> {
  try {
    const raw = await complexFactsNewsletterStorage(storage).getText(SETTINGS_KEY);
    if (!raw) return DEFAULT_COMPLEX_FACTS_SETTINGS;
    const value = JSON.parse(raw) as Partial<ComplexFactsSettings>;
    if (value.version !== 1 || typeof value.openTracking?.enabled !== "boolean") {
      return DEFAULT_COMPLEX_FACTS_SETTINGS;
    }
    return {
      version: 1,
      openTracking: {
        enabled: value.openTracking.enabled,
        ...(typeof value.openTracking.updatedAt === "string"
          ? { updatedAt: value.openTracking.updatedAt }
          : {}),
      },
    };
  } catch {
    return DEFAULT_COMPLEX_FACTS_SETTINGS;
  }
}

export async function setComplexFactsOpenTracking(options: {
  storage: StorageAdapter;
  enabled: boolean;
  now?: Date;
}): Promise<ComplexFactsSettings> {
  const settings: ComplexFactsSettings = {
    version: 1,
    openTracking: {
      enabled: options.enabled,
      updatedAt: (options.now || new Date()).toISOString(),
    },
  };
  await complexFactsNewsletterStorage(options.storage).put(
    SETTINGS_KEY,
    JSON.stringify(settings, null, 2),
    "application/json",
  );
  return settings;
}

export function hasOpenTrackingConsent(subscriber: NewsletterSubscriber | null): boolean {
  return (subscriber as ComplexFactsSubscriber | null)?.openTracking === "granted";
}
