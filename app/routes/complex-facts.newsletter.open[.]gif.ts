import type { LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getStorage } from "~/lib/content-engine";
import { trackComplexFactsOpen } from "~/lib/complex-facts/campaigns.server";
import { resolveComplexFactsNewsletterConfig } from "~/lib/complex-facts/newsletter.server";

const GIF = Uint8Array.from(
  atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
  (char) => char.charCodeAt(0),
);

/**
 * Open pixel for Complex Facts issues. Records only for readers who gave
 * the specific permission while tracking is on (see trackComplexFactsOpen).
 * Always answers the same transparent GIF.
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  try {
    await trackComplexFactsOpen({
      storage: getStorage(context, request),
      config: resolveComplexFactsNewsletterConfig(context, request),
      token,
    });
  } catch {
    // A pixel must never fail visibly.
  }
  return new Response(GIF, {
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
      "Content-Type": "image/gif",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
