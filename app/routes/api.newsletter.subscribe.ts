import { json } from "@remix-run/cloudflare";
import type {
  ActionFunctionArgs,
  HeadersFunction,
} from "@remix-run/cloudflare";
import { normalizeLocale } from "~/lib/i18n";
import { getStorage } from "~/lib/content-engine";
import { resolveNewsletterConfig } from "~/lib/newsletter/config.server";
import { verifyBlogSignup } from "~/lib/subscriptions/signup-verification.server";
import { resolveComplexFactsNewsletterConfig } from "~/lib/complex-facts/newsletter.server";
import { throttleComplexFactsRequest } from "~/lib/complex-facts/throttle.server";
import {
  LISTS_FORM_MARKER,
  readSignupLists,
  runListsSignup,
  SIGNUP_MESSAGES,
} from "~/lib/subscriptions/combined-signup.server";

const responseHeaders = {
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
};

export const headers: HeadersFunction = () => responseHeaders;

export function loader() {
  return json(
    { ok: false, message: "Method not allowed." },
    {
      status: 405,
      headers: {
        ...responseHeaders,
        Allow: "POST",
      },
    },
  );
}

export async function action({ request, context }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return json(
      { ok: false, message: "Method not allowed." },
      { status: 405, headers: responseHeaders },
    );
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(contentLength) && contentLength > 16_384) {
    return json(
      { ok: false, message: "Request too large." },
      { status: 413, headers: responseHeaders },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return json(
      { ok: false, message: "Invalid request." },
      { status: 400, headers: responseHeaders },
    );
  }

  const locale = normalizeLocale(formData.get("locale")) || "es";
  if (["company", "website"].some(name => formData.getAll(name).some(value => String(value).trim()))) {
    return json(
      { ok: true, message: SIGNUP_MESSAGES[locale].accepted },
      { status: 202, headers: responseHeaders },
    );
  }

  // Old blog-only forms must pass exactly the same checks as the two-list form.
  const lists = readSignupLists(
    formData.get(LISTS_FORM_MARKER),
    formData.getAll("lists"),
  );
  if (lists === null) {
    return json(
      { ok: false, message: SIGNUP_MESSAGES[locale].invalidRequest },
      { status: 400, headers: responseHeaders },
    );
  }
  if (lists?.length === 0) {
    return json({ ok: false, message: SIGNUP_MESSAGES[locale].chooseList }, { status: 400, headers: responseHeaders });
  }
  const status = await verifyBlogSignup(context, request, formData.getAll("cf-turnstile-response"));
  if (status !== 200) {
    return json({ ok: false, message: SIGNUP_MESSAGES[locale].check }, { status, headers: responseHeaders });
  }
  const storage = getStorage(context, request);
  const outcome = await runListsSignup({
    storage,
    lists: lists ?? ["blog"],
    email: String(formData.get("email") || ""),
    locale,
    source: String(formData.get("source") || "blog-footer").slice(0, 100),
    blogConfig: () => resolveNewsletterConfig(context, request),
    factsConfig: () => resolveComplexFactsNewsletterConfig(context, request),
    throttle: (factsConfig) =>
      throttleComplexFactsRequest({
        context,
        request,
        storage,
        tokenSecret: factsConfig.tokenSecret,
      }),
  });
  return json(
    { ok: outcome.status === 202, message: SIGNUP_MESSAGES[locale][outcome.key] },
    {
      status: outcome.status,
      headers: outcome.retryAfter
        ? { ...responseHeaders, "Retry-After": outcome.retryAfter }
        : responseHeaders,
    },
  );
}
