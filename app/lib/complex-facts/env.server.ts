/** Read a trimmed string setting from the Cloudflare context, then process.env. */
export function readNewsletterEnvironment(
  context: unknown,
): (key: string) => string {
  const env = (context as { cloudflare?: { env?: unknown } } | undefined)
    ?.cloudflare?.env;
  const record = env && typeof env === "object"
    ? env as Record<string, unknown>
    : {};
  return (key: string) => {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    const processValue = typeof process !== "undefined" ? process.env?.[key] : undefined;
    return typeof processValue === "string" ? processValue.trim() : "";
  };
}
