import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getIssueStorage } from "~/lib/complex-facts/asset-storage.server";
import {
  headlessCorsPreflight,
  headlessError,
  headlessJsonResponse,
} from "~/lib/headless-blog";
import {
  buildComplexFactsIndex,
  loadComplexFactsPosts,
  parseComplexFactsLocale,
  resolveComplexFactsConfig,
} from "~/lib/complex-facts/content.server";
import {
  isComplexFactsSubscriptionOpen,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { getComplexFactsSettings } from "~/lib/complex-facts/settings.server";

/**
 * Public, read-only list of published Complex Facts issues.
 * `?locale=es` (default) or `?locale=en`; `newsletter.open` tells the public
 * site whether to show the signup form.
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") return headlessCorsPreflight();
  const locale = parseComplexFactsLocale(new URL(request.url).searchParams.get("locale"));
  try {
    const storage = getIssueStorage(context, request);
    const index = buildComplexFactsIndex(
      await loadComplexFactsPosts(storage),
      resolveComplexFactsConfig(context, request),
      locale,
    );
    const payload = {
      ...index,
      newsletter: {
        open: isComplexFactsSubscriptionOpen(
          resolveComplexFactsNewsletterConfig(context, request),
        ),
        // The signup form shows the open-measurement checkbox only when on.
        openTracking: (await getComplexFactsSettings(storage)).openTracking.enabled,
      },
    };
    return headlessJsonResponse(request, payload, { locale });
  } catch (error) {
    console.error("[Complex Facts] Failed to build the public index.", error);
    return headlessJsonResponse(
      request,
      headlessError("INTERNAL_ERROR", "Complex Facts is temporarily unavailable."),
      { status: 500, cacheControl: "no-store", conditional: false },
    );
  }
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") return headlessCorsPreflight();
  const response = await headlessJsonResponse(
    request,
    headlessError("METHOD_NOT_ALLOWED", "Only GET, HEAD and OPTIONS are supported."),
    { status: 405, cacheControl: "no-store", conditional: false },
  );
  response.headers.set("Allow", "GET, HEAD, OPTIONS");
  return response;
}
