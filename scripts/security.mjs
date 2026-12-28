// What every answer carries, and what every request is held to, whoever sent
// it: the headers that tell a browser what a page of this app may do, and the
// check that a change was asked for by a page of this app.

/**
 * What a page may load, and from where: this server and nobody else. There is
 * no inline script in the app, so a script that finds its way into a title or
 * a file has nowhere to run. A shape's own drawing sets style attributes,
 * which can colour a thing and not do one. A picture may come from anywhere
 * over TLS, since a deployment's logo is often on its brand's own address.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** For a file somebody put in the store: a picture, and never a page. */
export const STORED_FILE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

const HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

/** TLS usually ends at the platform's ingress, which says so in a header. */
export function isHttps(request) {
  return Boolean(request.socket.encrypted)
    || request.headers['x-forwarded-proto']?.split(',')[0].trim() === 'https';
}

/** The address this app was reached at, as the request has it. */
export function originOf(request) {
  const host = (request.headers['x-forwarded-host'] ?? request.headers.host ?? '').split(',')[0].trim();
  return `${isHttps(request) ? 'https' : 'http'}://${host}`;
}

/** Put the headers on a response, before anything has been said. */
export function secure(request, response) {
  for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
  if (isHttps(request)) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

/**
 * Whether a change was asked for from somewhere else: another site's page,
 * with the cookie of whoever was looking at it. A browser says where a request
 * came from and a page cannot change what it says; something that is not a
 * browser says nothing, and has no cookie it did not come by itself.
 */
export function isCrossSite(request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return false;
  const site = request.headers['sec-fetch-site'];
  if (site) return site !== 'same-origin' && site !== 'none';
  const from = request.headers.origin;
  return from !== undefined && from !== originOf(request);
}
