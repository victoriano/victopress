import type { FileInfo, StorageAdapter } from "~/lib/content-engine/types";
import { getStorage } from "~/lib/content-engine/storage";
import { isComplexFactsContentPath } from "./config";

/**
 * Historical Pages deployments share the R2 bucket and their generic image
 * route predates private issues. Store charts with a non-image suffix so only
 * the publication-aware handler can resolve them. Markdown, the original
 * archive and the separate subscriber store retain their physical paths.
 */
const EXTENSION = /\.(?:png|jpe?g|svg|gif|webp|avif)$/i;
const SUFFIX = ".cfasset";

export function storedChartPath(path: string): string {
  return isComplexFactsContentPath(path) && EXTENSION.test(path) ? path + SUFFIX : path;
}

function view(files: FileInfo[]): FileInfo[] {
  return files.map((item) => {
    if (item.isDirectory || !isComplexFactsContentPath(item.path) || !item.name.endsWith(SUFFIX)) return item;
    return { ...item, name: item.name.slice(0, -SUFFIX.length), path: item.path.slice(0, -SUFFIX.length) };
  });
}

export function issueStorage(base: StorageAdapter): StorageAdapter {
  const key = storedChartPath;
  return {
    list: async prefix => view(await base.list(prefix)),
    listRecursive: async prefix => view(await base.listRecursive(prefix)),
    get: path => base.get(key(path)),
    getText: path => base.getText(key(path)),
    put: (path, data, mime) => base.put(key(path), data, mime),
    exists: path => base.exists(key(path)),
    delete: path => base.delete(key(path)),
    deleteDirectory: prefix => base.deleteDirectory(prefix),
    move: (from, to) => base.move(key(from), key(to)),
    copy: (from, to) => base.copy(key(from), key(to)),
    getSignedUrl: (path, expiresIn) => base.getSignedUrl(key(path), expiresIn),
    ...(base.getVersionedText && { getVersionedText: base.getVersionedText.bind(base) }),
    ...(base.putTextIfVersion && { putTextIfVersion: base.putTextIfVersion.bind(base) }),
  };
}

export function getIssueStorage(...args: Parameters<typeof getStorage>): StorageAdapter {
  const storage = getStorage(...args);
  const env = args[0].cloudflare?.env;
  return env?.CONTENT_BUCKET || env?.STORAGE_ADAPTER === "r2" ? issueStorage(storage) : storage;
}
