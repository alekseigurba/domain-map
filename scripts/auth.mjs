// Sign-in: Entra ID, or a development bypass that has to be switched on
// deliberately. It happens on the server and lands in a signed cookie, so the
// browser never handles a token. Zero dependencies, like the rest of the
// server: the OpenID Connect code flow is two requests and one signature
// check, and node:crypto does all of it.
//
// Who may sign in is not decided here. The Entra enterprise application
// requires assignment, so Entra refuses a token to anyone who is not assigned
// to it, and the app accepts any token Entra issues for it — so access is
// managed by who is assigned to the application in Entra, not by anything here.
// Nor is what they may do once in: `user` hands the session to the server,
// which looks the person up by the door they came in by — `source` and
// `subject`, Entra's object id — and scripts/roles.mjs says what their row
// lets them do. `onSignIn` tells the server the moment someone signs in, so
// the person exists before their first request; `isKnown` asks it, on every
// request after that, whether they still do. The cookie says who somebody is,
// and only the server can say that they have been taken off the list since.

import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { posix } from 'node:path';

import { CONTRIBUTOR, isRole } from './roles.mjs';
import { isHttps, originOf } from './security.mjs';

const SESSION_COOKIE = 'domainmap.auth';
/** The state, nonce and PKCE verifier of a sign-in on its way through Entra. */
const SIGNIN_COOKIE = 'domainmap.signin';
const SIGNIN_SECONDS = 10 * 60;
export const CALLBACK_PATH = '/signin-oidc';
const CLOCK_SKEW_SECONDS = 5 * 60;
const SCOPE = 'openid profile email';

/** What has to load before anyone has signed in: the sign-in page and what it is drawn with. */
const PUBLIC_FILES = new Set([
  '/login.html', '/js/login.js', '/js/theme-first.js', '/css/fonts.css', '/css/tokens.css', '/css/login.css',
  '/css/brand.css', '/favicon.svg',
]);
const PUBLIC_PREFIXES = ['/fonts/'];
/** The sign-in page wears the map's branding, and branding is stored. Read-only. */
const PUBLIC_OBJECTS = new Set(['/api/files/data/settings.json']);
const PUBLIC_OBJECT_PREFIXES = ['/api/files/data/brand/'];

// --- configuration -----------------------------------------------------------

const isOff = (value) => /^(0|false|no|off)$/i.test(value?.trim() ?? '');
const isOn = (value) => /^(1|true|yes|on)$/i.test(value?.trim() ?? '');

/** The settings, read from the environment, and what the log should say about them. */
export function readConfig(env) {
  const warnings = [];
  const config = {
    // Only an explicit "false" opens the door: a typo keeps it shut.
    enabled: !isOff(env.AUTH_ENABLED),
    bypass: isOn(env.AUTH_DEV_BYPASS),
    instance: (env.AUTH_INSTANCE?.trim() || 'https://login.microsoftonline.com').replace(/\/+$/, ''),
    tenantId: env.AUTH_TENANT_ID?.trim() ?? '',
    clientId: env.AUTH_CLIENT_ID?.trim() ?? '',
    clientSecret: env.AUTH_CLIENT_SECRET ?? '',
    sessionHours: Number(env.AUTH_SESSION_HOURS ?? 8),
    sessionSecret: env.AUTH_SESSION_SECRET ?? '',
  };

  // A bypass anywhere but a developer's machine is a back door, so it is
  // refused unless the process says it is one, whatever else is set.
  if (config.bypass && env.NODE_ENV !== 'development') {
    config.bypass = false;
    warnings.push('AUTH_DEV_BYPASS is ignored: the bypass only works with NODE_ENV=development.');
  }

  const entra = { AUTH_TENANT_ID: config.tenantId, AUTH_CLIENT_ID: config.clientId, AUTH_CLIENT_SECRET: config.clientSecret };
  const missing = Object.keys(entra).filter((name) => !entra[name]);
  config.microsoft = missing.length === 0;
  if (missing.length > 0 && missing.length < 3) {
    warnings.push(`Microsoft sign-in is off: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set.`);
  }
  config.authority = `${config.instance}/${config.tenantId}/v2.0`;

  if (!(config.sessionHours > 0)) {
    warnings.push(`AUTH_SESSION_HOURS must be a positive number; using 8.`);
    config.sessionHours = 8;
  }

  if (!config.sessionSecret) {
    config.sessionSecret = randomBytes(32).toString('base64url');
    if (config.enabled && config.microsoft) {
      warnings.push('AUTH_SESSION_SECRET is not set: everyone has to sign in again whenever the server restarts.');
    }
  }

  if (!config.enabled) {
    warnings.push('Sign-in is OFF (AUTH_ENABLED=false): anyone who can reach this server can change the map.');
  } else if (config.bypass) {
    warnings.push('The development sign-in bypass is ON: anyone who can reach this server can change the map.');
  } else if (!config.microsoft) {
    warnings.push('No sign-in method is configured, so nobody can open the map. '
      + 'Set AUTH_TENANT_ID, AUTH_CLIENT_ID, AUTH_CLIENT_SECRET and AUTH_SESSION_SECRET '
      + 'for Microsoft sign-in, or AUTH_ENABLED=false to let everyone in.');
  }

  return { ...config, warnings };
}

// --- cookies -----------------------------------------------------------------

/** `payload` as a cookie value only this server could have written. */
export function seal(secret, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** The payload of a sealed value, or null if it was tampered with or has expired. */
export function unseal(secret, value) {
  const [body, mac, ...rest] = (value ?? '').split('.');
  if (!body || !mac || rest.length > 0) return null;

  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' && payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function readCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) cookies[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return cookies;
}

function setCookie(request, response, name, value, maxAgeSeconds) {
  const cookie = [
    `${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`,
    ...(isHttps(request) ? ['Secure'] : []),
  ].join('; ');
  const already = response.getHeader('Set-Cookie') ?? [];
  response.setHeader('Set-Cookie', [...[already].flat(), cookie]);
}

// --- small pieces ------------------------------------------------------------

/** Only ever come back to this app, never to somewhere a link says. */
export function safeReturnUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/';
  // Read it the way a browser would: `//host` and a backslash variant of it
  // both leave the app, and only a URL that stays on this origin comes back.
  const base = 'http://domain-map.invalid';
  try {
    const url = new URL(value, base);
    // `/.//host` is this origin until the dot is taken out of it.
    return url.origin === base && !url.pathname.startsWith('//') ? `${url.pathname}${url.search}${url.hash}` : '/';
  } catch {
    return '/';
  }
}

/** Whether `path` (already decoded and normalized) loads without a session. */
export function isPublic(method, path) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (PUBLIC_FILES.has(path) || PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  return PUBLIC_OBJECTS.has(path) || PUBLIC_OBJECT_PREFIXES.some((prefix) => path.startsWith(prefix));
}

const random = () => randomBytes(32).toString('base64url');

/** The bypass form is a name and a role: nothing that needs more than this. */
const MAX_FORM_BYTES = 4096;

/** A JSON body, or nothing: the bypass works with or without one. */
function readJson(request) {
  return new Promise((resolve) => {
    let text = '';
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > MAX_FORM_BYTES) request.destroy();
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(text || 'null') ?? {});
      } catch {
        resolve({});
      }
    });
    request.on('error', () => resolve({}));
  });
}

/** "Alice van Example" as a login's subject: the same person each time the name is typed. */
const slugOf = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'developer';

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function redirect(response, location) {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  response.end();
}

/** Back to the sign-in page with a reason it knows how to word. No free text: a link could carry any. */
function toLogin(response, error, code) {
  const query = new URLSearchParams({ error, ...(code && { code }) });
  redirect(response, `/login.html?${query}`);
}

// --- Entra ID ----------------------------------------------------------------

/**
 * The email in a token, when it can be believed. The sign-in name is in a
 * domain the tenant has proved is its own. `email` is whatever a profile says —
 * any address at all, an administrator's included — unless Entra adds that the
 * domain's owner has been verified.
 */
export const believableEmail = (claims) =>
  ([true, 'true', 1, '1'].includes(claims.xms_edov) && typeof claims.email === 'string' ? claims.email : null);

/** The OpenID Connect side: where to send people, and how to trust what comes back. */
function createEntra(config) {
  let metadata = null;
  let keys = new Map();
  let keysFetchedAt = 0;

  async function getJson(url, init) {
    const response = await fetch(url, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error_description ?? body.error ?? `${url} answered ${response.status}.`);
    }
    return body;
  }

  async function discover() {
    metadata ??= await getJson(`${config.authority}/.well-known/openid-configuration`);
    return metadata;
  }

  /** Entra rolls its keys, so an unknown key id fetches them again -- at most once a minute. */
  async function signingKey(kid) {
    if (!keys.has(kid) && Date.now() - keysFetchedAt > 60_000) {
      const { jwks_uri: jwksUri } = await discover();
      const { keys: published = [] } = await getJson(jwksUri);
      keys = new Map(published
        .filter((key) => key.kty === 'RSA' && key.kid)
        .map((key) => [key.kid, createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' })]));
      keysFetchedAt = Date.now();
    }
    return keys.get(kid);
  }

  async function authorizeUrl({ redirectUri, state, nonce, verifier, prompt }) {
    const { authorization_endpoint: endpoint } = await discover();
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: redirectUri,
      scope: SCOPE,
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(prompt && { prompt }),
    });
    return url.href;
  }

  /** The ID token is checked in full even though it came straight from Entra over TLS. */
  async function verifyIdToken(token, { issuer, nonce }) {
    const [head, body, signature] = token.split('.');
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256') throw new Error(`The ID token is signed with ${header.alg}, not RS256.`);

    const key = await signingKey(header.kid);
    const signed = key && verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature ?? '', 'base64url'));
    if (!signed) throw new Error('The ID token signature does not check out.');

    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const now = Date.now() / 1000;
    if (claims.iss !== issuer) throw new Error(`The ID token is from ${claims.iss}, not ${issuer}.`);
    if (claims.aud !== config.clientId) throw new Error('The ID token is for another application.');
    if (!(claims.exp > now - CLOCK_SKEW_SECONDS)) throw new Error('The ID token has expired.');
    if (claims.nbf > now + CLOCK_SKEW_SECONDS) throw new Error('The ID token is not valid yet.');
    if (claims.nonce !== nonce) throw new Error('The ID token belongs to another sign-in.');
    return claims;
  }

  /** Trade the code for an ID token, and answer with what it says about the person. */
  async function redeem({ code, redirectUri, verifier, nonce }) {
    const { token_endpoint: endpoint, issuer } = await discover();
    const tokens = await getJson(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        scope: SCOPE,
      }),
    });
    if (!tokens.id_token) throw new Error('Entra ID answered without an ID token.');
    return verifyIdToken(tokens.id_token, { issuer, nonce });
  }

  return { authorizeUrl, redeem };
}

// --- the gate ----------------------------------------------------------------

/**
 * `handle` answers the sign-in routes, and turns away anything else that needs
 * a session and has none. It returns true when it has answered the request, and
 * false when the request should carry on to the files or the API.
 */
export function createAuth(env = process.env, { onSignIn, isKnown } = {}) {
  const config = readConfig(env);
  const entra = config.microsoft ? createEntra(config) : null;
  const sessionMs = config.sessionHours * 3_600_000;

  /**
   * Someone is in: tell the server, then seal the session. A server that
   * cannot record the sign-in lets nobody in: signing in is the only way onto
   * the list, so a session for somebody who is not on it would open nothing.
   */
  async function startSession(request, response, user, extra = {}) {
    await onSignIn?.(user, extra);
    const now = Date.now();
    const value = seal(config.sessionSecret, { ...user, iat: now, exp: now + sessionMs });
    setCookie(request, response, SESSION_COOKIE, value, Math.floor(sessionMs / 1000));
  }

  async function startMicrosoft(request, response, url) {
    if (!entra) return toLogin(response, 'unconfigured');

    const pending = {
      state: random(),
      nonce: random(),
      verifier: random(),
      returnUrl: safeReturnUrl(url.searchParams.get('returnUrl')),
      exp: Date.now() + SIGNIN_SECONDS * 1000,
    };
    try {
      const location = await entra.authorizeUrl({
        ...pending,
        redirectUri: `${originOf(request)}${CALLBACK_PATH}`,
        // After signing out, let the next person pick their own account.
        prompt: url.searchParams.get('prompt') === 'select_account' ? 'select_account' : undefined,
      });
      setCookie(request, response, SIGNIN_COOKIE, seal(config.sessionSecret, pending), SIGNIN_SECONDS);
      redirect(response, location);
    } catch (error) {
      console.error(`Could not start Microsoft sign-in: ${error.message}`);
      toLogin(response, 'unreachable');
    }
  }

  async function finishMicrosoft(request, response, url) {
    const pending = unseal(config.sessionSecret, readCookies(request.headers.cookie)[SIGNIN_COOKIE]);
    setCookie(request, response, SIGNIN_COOKIE, '', 0);

    const refused = url.searchParams.get('error');
    if (refused) {
      const description = url.searchParams.get('error_description') ?? '';
      console.error(`Entra ID refused a sign-in: ${refused} ${description}`);
      return toLogin(response, 'refused', description.match(/AADSTS\d+/)?.[0]);
    }
    if (!entra) return toLogin(response, 'unconfigured');
    if (!pending?.state || pending.state !== url.searchParams.get('state')) return toLogin(response, 'expired');

    try {
      const claims = await entra.redeem({
        code: url.searchParams.get('code') ?? '',
        redirectUri: `${originOf(request)}${CALLBACK_PATH}`,
        verifier: pending.verifier,
        nonce: pending.nonce,
      });
      // Without the object id there is nothing about them that stays the same.
      if (!claims.oid) throw new Error('The ID token names nobody: it has no object id.');
      await startSession(request, response, {
        // The object id is the one thing about a person Entra never changes;
        // a name or an address can, and the person stays the same row.
        source: 'entra',
        subject: claims.oid,
        name: claims.name ?? claims.preferred_username ?? 'Signed in',
        username: claims.preferred_username ?? null,
        // Only one that can be believed: a person added by address is met by
        // it, once, so it must not be an address anyone could have typed.
        email: believableEmail(claims),
        method: 'microsoft',
      });
      redirect(response, safeReturnUrl(pending.returnUrl));
    } catch (error) {
      console.error(`Microsoft sign-in failed: ${error.message}`);
      toLogin(response, 'failed', error.message.match(/AADSTS\d+/)?.[0]);
    }
  }

  /** Whoever the request's session belongs to, or null: nobody signed in, or sign-in off. */
  const user = (request) => {
    if (!config.enabled) return null;
    const who = unseal(config.sessionSecret, readCookies(request.headers.cookie)[SESSION_COOKIE]);
    // A session sealed before sessions named the door someone came in by has
    // no person to belong to. Entra signs them straight back in, once.
    return who && !who.subject ? null : who;
  };

  /** The same, having asked whether they are still on the list. */
  async function knownUser(request) {
    const who = user(request);
    return who && (!isKnown || await isKnown(who)) ? who : null;
  }

  async function handle(request, response, url) {
    const path = posix.normalize(decodeURIComponent(url.pathname)).replaceAll('\\', '/');
    const route = `${request.method} ${path}`;

    if (route === 'GET /auth/me') {
      const who = await knownUser(request);
      sendJson(response, 200, {
        required: config.enabled,
        authenticated: !config.enabled || Boolean(who),
        name: who?.name ?? null,
        username: who?.username ?? null,
        method: who?.method ?? null,
        options: { microsoft: config.microsoft, bypass: config.bypass },
      });
      return true;
    }
    if (route === 'GET /auth/login/microsoft') {
      await startMicrosoft(request, response, url);
      return true;
    }
    if (route === `GET ${CALLBACK_PATH}`) {
      await finishMicrosoft(request, response, url);
      return true;
    }
    if (route === 'POST /auth/login/dev') {
      if (!config.bypass) {
        sendJson(response, 400, { error: 'The development bypass is switched off on this server.' });
        return true;
      }
      // A name makes a person, so a developer can be several in turn and try
      // what each may do; the role asked for is theirs from this sign-in on.
      const form = await readJson(request);
      const name = typeof form.name === 'string' && form.name.trim() ? form.name.trim().slice(0, 200) : 'Developer (bypass)';
      const role = isRole(form.role) ? form.role : CONTRIBUTOR;
      await startSession(request, response,
        { source: 'dev', subject: slugOf(name), name, username: null, method: 'bypass' }, { role });
      sendJson(response, 200, { returnUrl: safeReturnUrl(url.searchParams.get('returnUrl')) });
      return true;
    }
    if (route === 'POST /auth/logout') {
      // Only this app's session ends. Signing out of Entra as well would sign
      // the person out of every Microsoft app in the browser.
      setCookie(request, response, SESSION_COOKIE, '', 0);
      sendJson(response, 200, { returnUrl: '/login.html?signedOut=1' });
      return true;
    }

    if (!config.enabled || isPublic(request.method, path)) return false;

    // Using a session does not extend it: however busy someone is, they go back
    // through Entra within AUTH_SESSION_HOURS, and that is where removed access
    // takes effect. Entra usually signs them straight back in.
    if (await knownUser(request)) return false;

    if (path === '/api' || path.startsWith('/api/')) {
      sendJson(response, 401, { error: 'Sign in to use this map.' });
    } else {
      redirect(response, `/login.html?returnUrl=${encodeURIComponent(url.pathname + url.search)}`);
    }
    return true;
  }

  return { warnings: config.warnings, handle, user, required: config.enabled };
}
