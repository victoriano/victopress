import { readNewsletterEnvironment } from "~/lib/complex-facts/env.server";
import { authenticatedReaderAddress } from "~/lib/complex-facts/throttle.server";

// The blog and Facts gateways run Siteverify themselves. Accept their result
// only from an authenticated proxy. Requests to the photos blog are checked
// on the same origin as the Turnstile credential; only the token crosses over.
export async function verifyBlogSignup(
  context: unknown,
  request: Request,
  tokens: unknown[],
  fetchImpl: typeof fetch = fetch
): Promise<200 | 403 | 503> {
  const secret = readNewsletterEnvironment(context)("COMPLEX_FACTS_PROXY_SECRET");
  if (secret.length < 32) return 503;
  if (
    request.headers.get("x-newsletter-verified") === "turnstile-v1" &&
    authenticatedReaderAddress(request, secret)
  )
    return 200;
  const token = tokens[0];
  if (tokens.length !== 1 || typeof token !== "string" || !token.trim() || token.length > 2048) return 403;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl("https://victoriano.me/api/newsletter/verification", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "x-complex-facts-proxy-key": secret },
      redirect: "error",
      body: token,
      signal: controller.signal,
    });
    if (response.status !== 200) return response.status === 403 ? 403 : 503;
    const result = (await response.json()) as { verified?: unknown };
    return result?.verified === true ? 200 : 403;
  } catch {
    return 503;
  } finally {
    clearTimeout(timeout);
  }
}
