/**
 * R2 Image Server
 * 
 * Serves images from R2 storage when using cloud storage adapter.
 * Falls back to local filesystem if R2 is not available.
 * 
 * Features:
 * - ETag-based caching for efficient revalidation
 * - Immutable cache headers for long-term browser caching
 * - Content-Type detection based on the image's actual bytes
 */

import type { LoaderFunctionArgs } from "@remix-run/cloudflare";
import { isImageFile, getStorage } from "~/lib/content-engine";
import { detectImageContentType } from "~/lib/image-content-type";
import { resolveImageAsset } from "~/lib/image-delivery.server";
import { getIssueStorage } from "~/lib/complex-facts/asset-storage.server";
import { isComplexFactsContentPath } from "~/lib/complex-facts/config";
import { isPublishedComplexFactsAsset } from "~/lib/complex-facts/content.server";
import { requireAdminUser } from "~/utils/admin-auth";

// Complex Facts charts may be SVG. Treat them as untrusted documents: no
// scripts, no external loads, sandboxed if opened directly.
const COMPLEX_FACTS_ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

async function complexFactsAssetAccess(
  storage: ReturnType<typeof getStorage>,
  path: string,
  request: Request,
  context: unknown,
): Promise<"published" | "preview" | "denied"> {
  if (await isPublishedComplexFactsAsset(storage, path)) return "published";
  try {
    return (await requireAdminUser(request, context as never)) ? "preview" : "denied";
  } catch {
    return "denied";
  }
}

type RuntimeCacheContext = {
  cloudflare?: {
    caches?: { default?: Cache };
    ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
  };
};

function getRuntimeCache(context: unknown): Cache | undefined {
  const contextCache = (context as RuntimeCacheContext).cloudflare?.caches?.default;
  if (contextCache) return contextCache;

  if (typeof caches !== "undefined") {
    return (caches as unknown as { default?: Cache }).default;
  }

  return undefined;
}

function scheduleCacheWrite(context: unknown, cacheWrite: Promise<unknown>): void {
  const runtimeContext = context as RuntimeCacheContext;
  const waitUntil = runtimeContext.cloudflare?.ctx?.waitUntil;

  if (typeof waitUntil === "function") {
    waitUntil.call(runtimeContext.cloudflare?.ctx, cacheWrite);
    return;
  }

  // Vite development does not always expose an ExecutionContext. Cache
  // failures must never turn a valid image response into a 5xx.
  void cacheWrite.catch(() => undefined);
}

/**
 * Generate a simple hash for ETag
 * Uses file path + size + detected MIME type as a quick fingerprint
 */
function generateETag(path: string, size: number, contentType: string): string {
  // Simple hash based on path and size
  const hash = `${path}-${size}-${contentType}`.split("").reduce((acc, char) => {
    return ((acc << 5) - acc + char.charCodeAt(0)) | 0;
  }, 0);
  return `"${Math.abs(hash).toString(16)}"`;
}

export async function loader({ params, context, request }: LoaderFunctionArgs) {
  const imagePath = params["*"];
  
  if (!imagePath) {
    return new Response("Not Found", { status: 404 });
  }

  // Decode the path (segments might be URL-encoded)
  const decodedPath = imagePath.split("/").map(segment => decodeURIComponent(segment)).join("/");

  // Get the filename for extension check
  const filename = decodedPath.split("/").pop() || decodedPath;
  
  // Security: only serve image files
  if (!isImageFile(filename)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (isComplexFactsContentPath(decodedPath)) {
    return serveComplexFactsAsset(decodedPath, request, context);
  }

  try {
    const runtimeCache = getRuntimeCache(context);
    const cacheKey = new Request(request.url, { method: "GET" });

    if (runtimeCache) {
      try {
        const cached = await runtimeCache.match(cacheKey);
        if (cached) {
          const cachedEtag = cached.headers.get("ETag");
          if (cachedEtag && request.headers.get("If-None-Match") === cachedEtag) {
            return new Response(null, {
              status: 304,
              headers: {
                "ETag": cachedEtag,
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-VictoPress-Image-Cache": "HIT",
              },
            });
          }

          const headers = new Headers(cached.headers);
          headers.set("X-VictoPress-Image-Cache", "HIT");
          return new Response(cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers,
          });
        }
      } catch {
        // R2/local storage remains the source of truth when Cache API is absent.
      }
    }

    const storage = getStorage(context, request);
    
    const sourceExtensionHint = new URL(request.url).searchParams.get("source");
    const asset = await resolveImageAsset(storage, decodedPath, sourceExtensionHint);

    if (!asset) {
      return new Response("Not Found", { status: 404 });
    }

    const { buffer, path: resolvedPath, usedOriginalFallback } = asset;
    const resolvedFilename = resolvedPath.split("/").pop() || resolvedPath;
    const contentType = detectImageContentType(buffer, resolvedFilename);
    const cacheControl = usedOriginalFallback
      ? "private, no-store, max-age=0"
      : "public, max-age=31536000, immutable";

    // Include the detected MIME type so an old extension-derived ETag cannot
    // keep stale response metadata after a hard refresh or revalidation.
    const etag = generateETag(resolvedPath, buffer.byteLength, contentType);
    
    // Check for conditional request (If-None-Match)
    const ifNoneMatch = request.headers.get("If-None-Match");
    if (ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          "ETag": etag,
          "Content-Type": contentType,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
          "Vary": "Accept-Encoding",
          ...(usedOriginalFallback
            ? { "X-VictoPress-Image-Fallback": "original" }
            : {}),
        },
      });
    }

    const response = new Response(buffer, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "Cloudflare-CDN-Cache-Control": cacheControl,
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
        "Vary": "Accept-Encoding",
        "X-VictoPress-Image-Cache": "MISS",
        ...(usedOriginalFallback
          ? { "X-VictoPress-Image-Fallback": "original" }
          : {}),
      },
    });

    // Never pin a full-size fallback under a variant URL. Once optimization
    // creates the WebP, the next request should be able to discover it.
    if (runtimeCache && !usedOriginalFallback) {
      scheduleCacheWrite(
        context,
        runtimeCache.put(cacheKey, response.clone()).catch(() => undefined),
      );
    }

    return response;
  } catch (error) {
    console.error("Failed to serve image:", decodedPath, error);
    return new Response("Not Found", { status: 404 });
  }
}

/**
 * Complex Facts assets are only public once their issue is published. They
 * skip the immutable edge cache so unpublishing takes effect within minutes.
 */
async function serveComplexFactsAsset(
  path: string,
  request: Request,
  context: unknown,
): Promise<Response> {
  try {
    const storage = getIssueStorage(context as never, request);
    const access = await complexFactsAssetAccess(storage, path, request, context);
    if (access === "denied") return new Response("Not Found", { status: 404 });
    const asset = await resolveImageAsset(storage, path, null);
    if (!asset) return new Response("Not Found", { status: 404 });
    const filename = asset.path.split("/").pop() || asset.path;
    const cacheControl = access === "published"
      ? "public, max-age=300"
      : "private, no-store, max-age=0";
    return new Response(asset.buffer, {
      headers: {
        "Content-Type": detectImageContentType(asset.buffer, filename),
        "Cache-Control": cacheControl,
        "Cloudflare-CDN-Cache-Control": cacheControl,
        "Content-Security-Policy": COMPLEX_FACTS_ASSET_CSP,
        "X-Content-Type-Options": "nosniff",
        ...(access === "preview" ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      },
    });
  } catch (error) {
    console.error("Failed to serve Complex Facts asset:", path, error);
    return new Response("Not Found", { status: 404 });
  }
}
