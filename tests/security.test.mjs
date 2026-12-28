// The ways in that must stay shut. Each was open in 2.9.0, and is tried here
// the way it was then: with a stand-in for Entra that signs what it is told to.
//   docker compose up -d postgres
//   node tests/security.test.mjs

import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { believableEmail, safeReturnUrl } from '../scripts/auth.mjs';
import { isCrossSite } from '../scripts/security.mjs';
import { createDomainMapServer } from '../scripts/server.mjs';
import { throwawayDatabase } from './support/database.mjs';

let failures = 0;
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok  ${label}`);
  else { failures++; console.log(`FAIL  ${label} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); }
};
const listening = (server) => new Promise((resolve) => { server.listen(0, () => resolve(server.address().port)); });

// --- a stand-in for Entra ID, which signs whatever claims it is given ---

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const grants = new Map();
const entra = createServer(async (request, response) => {
  const base = `http://localhost:${entra.address().port}/${TENANT}`;
  const json = (body) => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
  if (request.url.endsWith('/openid-configuration')) {
    return json({ issuer: `${base}/v2.0`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/keys` });
  }
  if (request.url.endsWith('/keys')) return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
  let form = '';
  for await (const chunk of request) form += chunk;
  const { claims, nonce } = grants.get(new URLSearchParams(form).get('code'));
  const now = Math.floor(Date.now() / 1000);
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ iss: `${base}/v2.0`, aud: CLIENT, tid: TENANT, nbf: now, exp: now + 600, nonce, ...claims })}`;
  return json({ id_token: `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}` });
});
const entraPort = await listening(entra);

const database = await throwawayDatabase('security');
const storage = await mkdtemp(join(tmpdir(), 'domain-map-security-'));
const server = createDomainMapServer({
  databaseUrl: database.url, storageDir: storage, log: () => {}, warn: () => {},
  env: {
    AUTH_INSTANCE: `http://localhost:${entraPort}`, AUTH_TENANT_ID: TENANT, AUTH_CLIENT_ID: CLIENT, AUTH_CLIENT_SECRET: 's',
    AUTH_SESSION_SECRET: createHash('sha256').update('security').digest('hex'), OWNER_EMAILS: 'olivia@contoso.example', AUTH_DIRECTORY: 'false',
  },
});
const origin = `http://localhost:${await listening(server)}`;

const cookiesFrom = (response) => response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).filter((pair) => !pair.endsWith('=')).join('; ');

/** Sign in as whoever `claims` says, all the way through, and answer with the cookie: empty when nobody was let in. */
async function signIn(claims) {
  const start = await fetch(`${origin}/auth/login/microsoft`, { redirect: 'manual' });
  const to = new URL(start.headers.get('location')).searchParams;
  const code = randomUUID();
  grants.set(code, { claims, nonce: to.get('nonce') });
  const back = await fetch(`${origin}/signin-oidc?${new URLSearchParams({ code, state: to.get('state') })}`, {
    redirect: 'manual', headers: { cookie: cookiesFrom(start) },
  });
  return cookiesFrom(back);
}

async function ask(cookie, method, path, body, headers = {}) {
  const response = await fetch(`${origin}${path}`, {
    method, redirect: 'manual', headers: { ...(cookie && { cookie }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, headers: response.headers, text, body: parsed };
}
const me = async (cookie) => (await ask(cookie, 'GET', '/api/me')).body;

try {
  // --- who somebody is ---
  const olivia = await signIn({ oid: 'oid-olivia', name: 'Olivia Owner', preferred_username: 'olivia@contoso.example' });
  check('somebody named by address comes in as themselves', (await me(olivia)).role === 'administrator');
  const mallory = await signIn({ oid: 'oid-mallory', name: 'Mallory', preferred_username: 'mallory@contoso.example', email: 'olivia@contoso.example' });
  check('an email in a token that is an administrator\'s makes nobody the administrator', (await me(mallory)).role === 'contributor', await me(mallory));
  const later = await signIn({ oid: 'oid-later', name: 'Later', preferred_username: 'olivia@contoso.example' });
  check('nor does a sign-in name, once its owner has come in: it may have been given to somebody new', (await me(later)).role === 'contributor', await me(later));
  check('and the administrator is still who they were', (await me(olivia)).name === 'Olivia Owner');
  await ask(olivia, 'POST', '/api/people', { email: 'new@contoso.example', role: 'administrator' });
  const spoof = await signIn({ oid: 'oid-spoof', name: 'Spoof', preferred_username: 'spoof@contoso.example', email: 'new@contoso.example' });
  check('an unverified email does not meet somebody waiting to come in for the first time', (await me(spoof)).role === 'contributor');
  const vouched = await signIn({ oid: 'oid-new', name: 'New', preferred_username: 'n.ew@contoso.example', email: 'new@contoso.example', xms_edov: true });
  check('one Entra vouches for does', (await me(vouched)).role === 'administrator', await me(vouched));
  check('a token with no object id lets nobody in', await signIn({ name: 'Nobody', preferred_username: 'x@contoso.example' }) === '');

  // --- taken off the list ---
  const { people } = (await ask(olivia, 'GET', '/api/people')).body;
  await ask(olivia, 'DELETE', `/api/people/${people.find((one) => one.name === 'Mallory').id}`);
  check('somebody taken off the list is out, on the API and on the page',
    (await ask(mallory, 'GET', '/api/me')).status === 401 && (await ask(mallory, 'GET', '/')).status === 302);
  check('and the page they sign in on does not send them round in circles', (await ask(mallory, 'GET', '/auth/me')).body.authenticated === false);
  check('nor are they back on it for having tried', !(await ask(olivia, 'GET', '/api/people')).body.people.some((one) => one.name === 'Mallory'));

  // --- what can be stored ---
  const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const put = (who, key, body) => ask(who, 'PUT', `/api/files/${key}`, body);
  check('a page cannot be put in the store', (await put(spoof, 'data/icons/x.html', '<script>1</script>')).status === 403);
  check('nor under a picture\'s name', (await put(spoof, 'data/icons/x.png', '<script>1</script>')).status === 400);
  for (const bad of ['<svg><script>1</script></svg>', '<svg onload="1"></svg>', '<svg/onload=1>', '<!DOCTYPE svg [<!ENTITY a "b">]><svg></svg>']) {
    check(`nor a drawing that does something: ${bad.slice(0, 32)}`, (await put(spoof, 'data/icons/x.svg', bad)).status === 400);
  }
  check('a contributor cannot write the branding on the sign-in page', (await put(spoof, 'data/settings.json', '{}')).status === 403
    && (await put(spoof, 'data/brand/logo.svg', PICTURE)).status === 403);
  for (const key of ['data/icons/../settings.json', 'data/icons/%2e%2e%2fsettings.json', 'data/icons/..%5csettings.json', 'data/versions/v1.json', 'elsewhere.svg']) {
    check(`nor anywhere by another way round: ${key}`, [400, 403].includes((await put(spoof, key, '{}')).status));
  }
  check('the administrator still can', (await put(olivia, 'data/settings.json', '{"title":"Map"}')).status === 200);
  check('and a contributor still stores an icon and a slide\'s picture', (await put(spoof, 'data/icons/ok.svg', PICTURE)).status === 200
    && (await put(spoof, 'data/pictures/ok.svg', PICTURE)).status === 200);
  const icon = await ask(spoof, 'GET', '/api/files/data/icons/ok.svg');
  check('which comes back as a picture that can run nothing', icon.headers.get('content-type') === 'image/svg+xml'
    && icon.headers.get('content-security-policy').includes('sandbox') && icon.headers.get('x-content-type-options') === 'nosniff');

  // --- where a change comes from ---
  const make = (headers) => ask(olivia, 'POST', '/api/groups', { name: `g${randomUUID()}` }, headers);
  check('another site cannot change anything with somebody\'s cookie',
    (await make({ 'sec-fetch-site': 'cross-site' })).status === 403 && (await make({ 'sec-fetch-site': 'same-site' })).status === 403
    && (await make({ origin: 'https://evil.example' })).status === 403);
  check('this one can, and so can something that is not a browser', (await make({ 'sec-fetch-site': 'same-origin' })).status === 201
    && (await make({ origin })).status === 201 && (await make({})).status === 201);
  check('reading is never a change', !isCrossSite({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }));

  // --- what every answer carries ---
  for (const path of ['/login.html', '/', '/api/me', '/nowhere', '/health']) {
    const { headers } = await ask(olivia, 'GET', path);
    check(`${path} says what it may do`, headers.get('x-content-type-options') === 'nosniff' && headers.get('x-frame-options') === 'DENY'
      && headers.get('content-security-policy').includes("script-src 'self'"));
  }
} finally {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  entra.close();
  entra.closeAllConnections();
  await rm(storage, { recursive: true, force: true });
  await database.drop();
}

check('an email counts only once Entra has verified its domain', believableEmail({ email: 'x@y.z' }) === null
  && believableEmail({ email: 'x@y.z', xms_edov: true }) === 'x@y.z');
check('a return address does not leave by way of a dot', safeReturnUrl('/.//evil.example') === '/');

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
