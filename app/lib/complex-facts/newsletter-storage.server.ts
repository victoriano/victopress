import type { FileInfo, StorageAdapter } from "~/lib/content-engine/types";
import {
  COMPLEX_FACTS_NEWSLETTER_PREFIX,
  GENERAL_NEWSLETTER_PREFIX,
} from "./config";

/**
 * The subscriber store addresses `.victopress/newsletter/...`. This adapter
 * relocates every one of those keys to the Complex Facts list and refuses any
 * other key, so the shared store code can never read or write the general
 * blog list (or any content) through it.
 */
const scopedAdapters = new WeakMap<StorageAdapter, StorageAdapter>();

export class ComplexFactsStorageScopeError extends Error {
  constructor(key: string) {
    super(`Key outside the Complex Facts newsletter scope: ${key}`);
    this.name = "ComplexFactsStorageScopeError";
  }
}

function toScoped(key: string): string {
  const normalized = key.replace(/^\/+/, "");
  if (normalized === GENERAL_NEWSLETTER_PREFIX) {
    return COMPLEX_FACTS_NEWSLETTER_PREFIX;
  }
  if (normalized.startsWith(`${GENERAL_NEWSLETTER_PREFIX}/`)) {
    const rest = normalized.slice(GENERAL_NEWSLETTER_PREFIX.length + 1);
    if (rest.split("/").some((segment) => segment === ".." || segment === ".")) {
      throw new ComplexFactsStorageScopeError(key);
    }
    return `${COMPLEX_FACTS_NEWSLETTER_PREFIX}/${rest}`;
  }
  throw new ComplexFactsStorageScopeError(key);
}

function fromScoped(path: string): string {
  if (path === COMPLEX_FACTS_NEWSLETTER_PREFIX) return GENERAL_NEWSLETTER_PREFIX;
  if (path.startsWith(`${COMPLEX_FACTS_NEWSLETTER_PREFIX}/`)) {
    return `${GENERAL_NEWSLETTER_PREFIX}/${
      path.slice(COMPLEX_FACTS_NEWSLETTER_PREFIX.length + 1)
    }`;
  }
  return path;
}

function mapFiles(files: FileInfo[]): FileInfo[] {
  return files.map((file) => ({ ...file, path: fromScoped(file.path) }));
}

export function complexFactsNewsletterStorage(
  storage: StorageAdapter,
): StorageAdapter {
  const cached = scopedAdapters.get(storage);
  if (cached) return cached;

  const scoped: StorageAdapter = {
    list: async (prefix) => mapFiles(await storage.list(toScoped(prefix))),
    listRecursive: async (prefix) =>
      mapFiles(await storage.listRecursive(toScoped(prefix))),
    get: async (key) => storage.get(toScoped(key)),
    getText: async (key) => storage.getText(toScoped(key)),
    put: async (key, data, contentType) =>
      storage.put(toScoped(key), data, contentType),
    delete: async (key) => storage.delete(toScoped(key)),
    deleteDirectory: async (prefix) => storage.deleteDirectory(toScoped(prefix)),
    exists: async (key) => storage.exists(toScoped(key)),
    move: async (from, to) => storage.move(toScoped(from), toScoped(to)),
    copy: async (from, to) => storage.copy(toScoped(from), toScoped(to)),
    getSignedUrl: async (key, expiresIn) =>
      storage.getSignedUrl(toScoped(key), expiresIn),
    ...(storage.getVersionedText
      ? {
        getVersionedText: async (key: string) =>
          storage.getVersionedText!(toScoped(key)),
      }
      : {}),
    ...(storage.putTextIfVersion
      ? {
        putTextIfVersion: async (
          key: string,
          data: string,
          version: string | null,
          contentType?: string,
        ) => storage.putTextIfVersion!(toScoped(key), data, version, contentType),
      }
      : {}),
  };
  scopedAdapters.set(storage, scoped);
  return scoped;
}
