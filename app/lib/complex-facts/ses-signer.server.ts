/**
 * Default SigV4 signer for the SES adapter, built on the AWS SDK's own
 * @smithy/signature-v4 + @aws-crypto/sha256-js (pure JS, Workers compatible;
 * declared directly in package.json at the versions already locked through
 * @aws-sdk/client-s3). No hand-written signing.
 *
 * Loaded lazily so the Cloudflare email path never pulls it in.
 */
import type {
  ComplexFactsSesSigner,
  ComplexFactsSignedRequest,
} from "./ses.server";

export const smithySesSigner: ComplexFactsSesSigner = async (request, credentials) => {
  const [{ SignatureV4 }, { Sha256 }] = await Promise.all([
    import("@smithy/signature-v4"),
    import("@aws-crypto/sha256-js"),
  ]);
  const url = new URL(request.url);
  const signer = new SignatureV4({
    service: request.service,
    region: request.region,
    credentials,
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: request.method,
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    query: {},
    headers: { ...request.headers },
    body: request.body,
  });
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(signed.headers)) {
    // fetch sets Host itself.
    if (name.toLowerCase() !== "host") headers[name] = String(value);
  }
  const result: ComplexFactsSignedRequest = {
    url: request.url,
    method: request.method,
    headers,
    body: request.body,
  };
  return result;
};
