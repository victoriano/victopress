/**
 * The only module that imports `cloudflare:sockets`. It is loaded lazily by
 * ses-smtp.server.ts on a real send, so Bun, tests and Vite SSR never load
 * it. In Pages Functions the import is provided by the Workers runtime.
 */
import { connect } from "cloudflare:sockets";
import type { ComplexFactsSmtpConnector } from "./ses-smtp.server";

export const cloudflareSmtpConnector: ComplexFactsSmtpConnector = (address, options) =>
  connect(address, options);
