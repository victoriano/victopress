import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getIssueStorage } from "~/lib/complex-facts/asset-storage.server";
import {
  headlessCorsPreflight,
  headlessError,
  headlessJsonResponse,
  normalizeRequestedSlug,
} from "~/lib/headless-blog";
import {
  buildComplexFactsPost,
  loadComplexFactsPosts,
  parseComplexFactsLocale,
  resolveComplexFactsConfig,
} from "~/lib/complex-facts/content.server";
import {
  isComplexFactsSubscriptionOpen,
  resolveComplexFactsNewsletterConfig,
} from "~/lib/complex-facts/newsletter.server";
import { getComplexFactsSettings } from "~/lib/complex-facts/settings.server";
import { requireAdminUser } from "~/utils/admin-auth";

async function isAdmin(request: Request, context: unknown): Promise<boolean> {
  try {
    return Boolean(await requireAdminUser(request, context as never));
  } catch {
    return false;
  }
}

/**
 * One published issue. `?preview=1` also resolves a draft, but only for an
 * authenticated admin, and the response is never cached.
 */
export async function loader({ context, params, request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") return headlessCorsPreflight();

  const slug = normalizeRequestedSlug(params["*"]);
  if (!slug) {
    return headlessJsonResponse(
      request,
      headlessError("BAD_SLUG", "The requested slug is invalid."),
      { status: 400, cacheControl: "public, max-age=60", conditional: false },
    );
  }

  const params_ = new URL(request.url).searchParams;
  const locale = parseComplexFactsLocale(params_.get("locale"));
  const wantsPreview = params_.get("preview") === "1";
  const preview = wantsPreview && await isAdmin(request, context);

  try {
    const storage = getIssueStorage(context, request);
    const payload = buildComplexFactsPost(
      await loadComplexFactsPosts(storage),
      slug,
      resolveComplexFactsConfig(context, request),
      { includeDraft: preview, locale },
    );
    if (!payload) {
      return headlessJsonResponse(
        request,
        headlessError("NOT_FOUND", "The requested issue does not exist."),
        { status: 404, cacheControl: "public, max-age=60", conditional: false },
      );
    }
    const body = {
      ...payload,
      newsletter: {
        open: isComplexFactsSubscriptionOpen(resolveComplexFactsNewsletterConfig(context, request)),
        openTracking: (await getComplexFactsSettings(storage)).openTracking.enabled,
      },
    };
    const response = await headlessJsonResponse(request, body, {
      locale,
      ...(wantsPreview ? { cacheControl: "private, no-store", conditional: false } : {}),
    });
    if (wantsPreview) response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  } catch (error) {
    console.error(`[Complex Facts] Failed to load "${slug}".`, error);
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
