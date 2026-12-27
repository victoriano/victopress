/**
 * Cloudflare Email Service (Email Sending, beta) via its REST API.
 *
 * Checked against developers.cloudflare.com on 2026-12-26:
 * - The `send_email` Workers binding is not available to Pages Functions, so
 *   a Pages project must call
 *   POST /client/v4/accounts/{account_id}/email/sending/send.
 * - The service is for transactional email only; its FAQ says marketing email
 *   is not supported. A double opt-in confirmation (sent because the visitor
 *   asked for it) is transactional. Newsletter issues are NOT sent through
 *   this module: there is deliberately no campaign sender here.
 * - Sending to arbitrary recipients requires the Workers Paid plan and an
 *   onboarded sending domain on Cloudflare DNS.
 * - Allowed list headers include List-Unsubscribe (https/mailto URIs only)
 *   and List-Unsubscribe-Post: List-Unsubscribe=One-Click.
 *
 * Disabled unless COMPLEX_FACTS_EMAIL_ENABLED is exactly "true".
 * COMPLEX_FACTS_EMAIL_PROVIDER picks the adapter: "cloudflare" (default),
 * "ses" (Amazon SES v2 over HTTPS, see ses.server.ts) or "ses-smtp" (SES SMTP
 * with send-only credentials, see ses-smtp.server.ts). Any other value keeps
 * it disabled. SES reads only COMPLEX_FACTS_SES_* settings, never AWS_* ones.
 */
import { readNewsletterEnvironment } from "./env.server";
import {
  COMPLEX_FACTS_SES_REPLY_TO,
  isComplexFactsSesReplyTo,
  isComplexFactsSesSender,
  isValidSesRegion,
  sendComplexFactsSesEmail,
  type ComplexFactsSesConfig,
  type ComplexFactsSesSigner,
} from "./ses.server";
import {
  complexFactsSmtpConfigProblems,
  ComplexFactsSmtpError,
  sendComplexFactsSmtpEmail,
  type ComplexFactsSmtpConfig,
  type ComplexFactsSmtpConnector,
} from "./ses-smtp.server";

export interface ComplexFactsEmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
}

export type ComplexFactsEmailProvider = "cloudflare" | "ses" | "ses-smtp";

export interface ComplexFactsEmailConfig {
  enabled: boolean;
  provider: ComplexFactsEmailProvider;
  /** Present only when provider is "ses". */
  ses?: ComplexFactsSesConfig;
  /** Present only when provider is "ses-smtp". */
  sesSmtp?: ComplexFactsSmtpConfig;
  missing: string[];
  accountId: string;
  apiToken: string;
  fromEmail: string;
  replyTo?: string;
}

export class ComplexFactsEmailError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "ComplexFactsEmailError";
  }
}

const ALLOWED_HEADER = /^(?:List-(?:Unsubscribe|Unsubscribe-Post|Id|Archive|Help|Owner|Post|Subscribe)|Precedence|Auto-Submitted|Content-Language|X-[A-Za-z0-9-]+)$/;

export function resolveComplexFactsEmailConfig(
  context: unknown,
): ComplexFactsEmailConfig {
  const env = readNewsletterEnvironment(context);
  const enabled = env("COMPLEX_FACTS_EMAIL_ENABLED") === "true";
  const providerSetting = env("COMPLEX_FACTS_EMAIL_PROVIDER").toLowerCase() || "cloudflare";
  const fromEmail = env("COMPLEX_FACTS_FROM_EMAIL");
  const replyTo = env("COMPLEX_FACTS_REPLY_TO") || undefined;

  if (providerSetting === "ses-smtp") {
    const sesSmtp: ComplexFactsSmtpConfig = {
      region: env("COMPLEX_FACTS_SES_REGION"),
      username: env("COMPLEX_FACTS_SES_SMTP_USERNAME"),
      password: env("COMPLEX_FACTS_SES_SMTP_PASSWORD"),
      configurationSet: env("COMPLEX_FACTS_SES_CONFIGURATION_SET"),
    };
    const smtpReplyTo = replyTo || COMPLEX_FACTS_SES_REPLY_TO;
    const missing = [
      ...complexFactsSmtpConfigProblems(sesSmtp),
      ...(fromEmail && isComplexFactsSesSender(fromEmail) ? [] : ["COMPLEX_FACTS_FROM_EMAIL"]),
      ...(isComplexFactsSesReplyTo(smtpReplyTo) ? [] : ["COMPLEX_FACTS_REPLY_TO"]),
    ];
    return {
      enabled: enabled && missing.length === 0,
      provider: "ses-smtp",
      sesSmtp,
      missing: enabled ? missing : ["COMPLEX_FACTS_EMAIL_ENABLED", ...missing],
      accountId: "",
      apiToken: "",
      fromEmail,
      replyTo: smtpReplyTo,
    };
  }

  if (providerSetting === "ses") {
    const region = env("COMPLEX_FACTS_SES_REGION");
    const accessKeyId = env("COMPLEX_FACTS_SES_ACCESS_KEY_ID");
    const secretAccessKey = env("COMPLEX_FACTS_SES_SECRET_ACCESS_KEY");
    const configurationSet = env("COMPLEX_FACTS_SES_CONFIGURATION_SET") || undefined;
    const sesReplyTo = replyTo || COMPLEX_FACTS_SES_REPLY_TO;
    const missing = [
      ["COMPLEX_FACTS_SES_REGION", isValidSesRegion(region)],
      ["COMPLEX_FACTS_SES_ACCESS_KEY_ID", Boolean(accessKeyId)],
      ["COMPLEX_FACTS_SES_SECRET_ACCESS_KEY", Boolean(secretAccessKey)],
      ["COMPLEX_FACTS_FROM_EMAIL", Boolean(fromEmail) && isComplexFactsSesSender(fromEmail)],
      ["COMPLEX_FACTS_REPLY_TO", isComplexFactsSesReplyTo(sesReplyTo)],
    ].filter(([, ok]) => !ok).map(([key]) => key as string);
    return {
      enabled: enabled && missing.length === 0,
      provider: "ses",
      ses: { region, accessKeyId, secretAccessKey, configurationSet },
      missing: enabled ? missing : ["COMPLEX_FACTS_EMAIL_ENABLED", ...missing],
      accountId: "",
      apiToken: "",
      fromEmail,
      replyTo: sesReplyTo,
    };
  }

  const accountId = env("COMPLEX_FACTS_CF_ACCOUNT_ID");
  const apiToken = env("COMPLEX_FACTS_CF_EMAIL_TOKEN");
  const missing = [
    ...(providerSetting === "cloudflare" ? [] : [["COMPLEX_FACTS_EMAIL_PROVIDER", ""]]),
    ["COMPLEX_FACTS_CF_ACCOUNT_ID", accountId],
    ["COMPLEX_FACTS_CF_EMAIL_TOKEN", apiToken],
    ["COMPLEX_FACTS_FROM_EMAIL", fromEmail],
  ].filter(([, value]) => !value).map(([key]) => key);
  return {
    enabled: enabled && missing.length === 0,
    provider: "cloudflare",
    missing: enabled ? missing : ["COMPLEX_FACTS_EMAIL_ENABLED", ...missing],
    accountId,
    apiToken,
    fromEmail,
    replyTo,
  };
}

export function buildCloudflareEmailRequest(
  config: ComplexFactsEmailConfig,
  message: ComplexFactsEmailMessage,
): { url: string; init: RequestInit } {
  for (const name of Object.keys(message.headers || {})) {
    if (!ALLOWED_HEADER.test(name)) {
      throw new ComplexFactsEmailError(`Header not allowed: ${name}`);
    }
  }
  const unsubscribe = message.headers?.["List-Unsubscribe"];
  if (
    message.headers?.["List-Unsubscribe-Post"] &&
    (message.headers["List-Unsubscribe-Post"] !== "List-Unsubscribe=One-Click" ||
      !unsubscribe || !/<https:\/\/[^>]+>/.test(unsubscribe))
  ) {
    throw new ComplexFactsEmailError("One-click unsubscribe needs an https URI.");
  }
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${
      encodeURIComponent(config.accountId)
    }/email/sending/send`,
    init: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: message.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        ...(message.headers ? { headers: message.headers } : {}),
      }),
    },
  };
}

/** Send one transactional message. Never called by tests without a fake fetch. */
export async function sendComplexFactsTransactionalEmail(options: {
  config: ComplexFactsEmailConfig;
  message: ComplexFactsEmailMessage;
  fetchImpl?: typeof fetch;
  /** SES only. Defaults to the @smithy/signature-v4 signer. */
  sesSigner?: ComplexFactsSesSigner;
  /** SES SMTP only. Defaults to `cloudflare:sockets`, loaded lazily. */
  smtpConnector?: ComplexFactsSmtpConnector;
}): Promise<void> {
  if (!options.config.enabled) {
    throw new ComplexFactsEmailError("Complex Facts email is disabled.");
  }
  if (options.config.provider === "ses-smtp") {
    if (!options.config.sesSmtp) {
      throw new ComplexFactsEmailError("Complex Facts email is disabled.");
    }
    for (const name of Object.keys(options.message.headers || {})) {
      if (!ALLOWED_HEADER.test(name)) {
        throw new ComplexFactsEmailError(`Header not allowed: ${name}`);
      }
    }
    try {
      await sendComplexFactsSmtpEmail({
        config: options.config.sesSmtp,
        message: options.message,
        connector: options.smtpConnector,
      });
    } catch (error) {
      // Only the stage and reply code travel on: never credentials or addresses.
      throw new ComplexFactsEmailError(
        "Amazon SES SMTP failed.",
        error instanceof ComplexFactsSmtpError ? error.code : "smtp_error",
      );
    }
    return;
  }
  if (options.config.provider === "ses") {
    if (!options.config.ses) {
      throw new ComplexFactsEmailError("Complex Facts email is disabled.");
    }
    for (const name of Object.keys(options.message.headers || {})) {
      if (!ALLOWED_HEADER.test(name)) {
        throw new ComplexFactsEmailError(`Header not allowed: ${name}`);
      }
    }
    const signer = options.sesSigner ||
      (await import("./ses-signer.server")).smithySesSigner;
    try {
      await sendComplexFactsSesEmail({
        config: options.config.ses,
        message: options.message,
        signer,
        fetchImpl: options.fetchImpl,
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new ComplexFactsEmailError(
        error instanceof Error ? error.message : "Amazon SES failed.",
        code,
      );
    }
    return;
  }
  const { url, init } = buildCloudflareEmailRequest(options.config, options.message);
  const response = await (options.fetchImpl || fetch)(url, init);
  if (!response.ok) {
    let code: string | undefined;
    try {
      const body = await response.json() as { errors?: Array<{ code?: unknown }> };
      code = body.errors?.[0]?.code !== undefined
        ? String(body.errors[0].code)
        : undefined;
    } catch {
      code = undefined;
    }
    throw new ComplexFactsEmailError(
      `Cloudflare Email Service returned ${response.status}.`,
      code,
    );
  }
}

/** Headers for RFC 8058 one-click unsubscribe, for any future issue email. */
export function complexFactsListHeaders(unsubscribeUrl: string): Record<string, string> {
  const url = new URL(unsubscribeUrl);
  if (url.protocol !== "https:") {
    throw new ComplexFactsEmailError("Unsubscribe URL must use https.");
  }
  return {
    "List-Unsubscribe": `<${url.toString()}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    "List-Id": "Complex Facts <complex-facts.victoriano.me>",
  };
}
