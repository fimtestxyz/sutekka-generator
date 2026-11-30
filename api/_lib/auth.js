// Auth.js v5 core for the serverless API (PLAN_AUTH_DB.md §5, §17;
// PLAN_SSO.md Phase 1).
//
// No Next.js: @auth/core is framework-agnostic, so it runs inside a
// plain Vercel Node function. @auth/core and @auth/prisma-adapter
// are ESM-only — they are loaded with dynamic import() and cached
// (see loadAuthCore).
//
// Since PLAN_SSO.md Phase 1 this site is a VERIFIER, not an
// identity provider: it holds NO Google provider and mints no
// sessions. Sign-in happens on the hub (gobblemon.com), which sets
// one session cookie for Domain=.gobblemon.com; this site only
// verifies the hub's JWT with the shared AUTH_SECRET. The handler
// still serves /api/auth/session (read) and /api/auth/signout
// (clear the domain cookie) — both work with no providers.
//
// Sessions are JWTs carrying the database user id as the `uid`
// claim plus `name` and `image` (aligned with the hub, so the site
// can render the signed-in user from the token alone). The adapter
// still stores the User / Account rows so sign-ins link to a
// persistent user. Email account linking is NOT allowed on the hub
// (allowDangerousEmailAccountLinking: false); this site has no
// provider to link with at all.
//
// Until the database and the shared secret are configured, auth is
// not configured: the handler answers 503 auth_not_configured and
// the session helper returns null.
"use strict";

const { getPrisma, isConfigured: isDbConfigured } = require("./prisma");

/** @type {{ Auth: Function, PrismaAdapter: Function } | null} */
let coreCache = null;
/** @type {object | null} */
let configCache = null;

/**
 * True when everything auth needs is configured: the database plus
 * the shared Auth.js secret. No Google credentials: this site no
 * longer talks to Google (PLAN_SSO.md Phase 1 — the hub is the
 * only site that runs the OAuth flow).
 */
function isAuthConfigured() {
  return isDbConfigured() && Boolean(process.env.AUTH_SECRET);
}

/** Load the ESM-only Auth.js packages once and cache them. */
async function loadAuthCore() {
  if (coreCache) return coreCache;
  const [{ Auth }, { PrismaAdapter }] = await Promise.all([
    import("@auth/core"),
    import("@auth/prisma-adapter"),
  ]);
  coreCache = { Auth, PrismaAdapter };
  return coreCache;
}

/**
 * The cookie domain for the shared session. Production (AUTH_URL on a
 * gobblemon.com host) shares one cookie across the hub and every
 * subdomain; anywhere else the cookie stays host-only.
 */
function sessionCookieDomain() {
  try {
    const host = new URL(process.env.AUTH_URL || "").hostname;
    if (host === "gobblemon.com" || host.endsWith(".gobblemon.com")) {
      return ".gobblemon.com";
    }
  } catch (e) {
    /* AUTH_URL unset or unparsable — host-only cookie. */
  }
  return undefined;
}

// Auth.js session cookie names (the __Secure- prefix applies on
// HTTPS). Chunked cookies append .0, .1, ... to the same name.
const SESSION_COOKIE_NAMES = [
  "__Secure-authjs.session-token",
  "authjs.session-token",
];

/**
 * Drop all but the LAST occurrence of each Auth.js session-cookie
 * name (and its .N chunks) from a Cookie header.
 *
 * Why: the pre-SSO host-only cookie (signed with sutekka's old
 * secret) and the shared domain cookie (signed with the shared
 * secret) carry the SAME name, so a browser that holds both sends
 * the name twice. Auth.js's cookie parser keeps the FIRST
 * occurrence — and browsers send the earliest-created cookie first
 * — so the stale host-only cookie would always win and the user
 * would look signed out even with a valid domain cookie.
 * Browsers send cookies earliest-created first (RFC 6265 §5.4),
 * so the last occurrence is the newest: the shared domain cookie
 * set by the hub after the SSO cutover.
 *
 * Returns the cleaned header plus the names that had a duplicate —
 * their stale host-only cookie should be cleared from the browser
 * (see legacyClearCookie).
 *
 * @param {string | undefined} cookieHeader
 * @returns {{ header: string | undefined, clearedNames: string[] }}
 */
function dedupeSessionCookieHeader(cookieHeader) {
  if (!cookieHeader) return { header: cookieHeader, clearedNames: [] };
  const isSessionCookie = (name) =>
    SESSION_COOKIE_NAMES.some(
      (base) => name === base || name.startsWith(base + "."),
    );
  const pairs = cookieHeader.split(";");
  const counts = new Map();
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    const name = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    if (isSessionCookie(name)) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const clearedNames = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .map(([name]) => name);
  if (clearedNames.length === 0) {
    return { header: cookieHeader, clearedNames: [] };
  }
  const seen = new Set();
  const kept = [];
  for (let i = pairs.length - 1; i >= 0; i--) {
    const pair = pairs[i];
    const eq = pair.indexOf("=");
    const name = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    if (clearedNames.includes(name)) {
      if (seen.has(name)) continue;
      seen.add(name);
    }
    kept.unshift(pair.trim());
  }
  // Rejoin canonically ("; " between pairs); cookie values never
  // contain spaces, so trimming pairs is safe.
  return { header: kept.join("; "), clearedNames };
}

/**
 * A Set-Cookie that deletes a stale HOST-ONLY session cookie: same
 * name, empty value, expired date — and deliberately NO Domain
 * attribute, so it targets the host-only cookie only. The shared
 * domain cookie (same name, Domain=.gobblemon.com) is a different
 * cookie and is untouched.
 *
 * @param {string} name
 * @returns {string}
 */
function legacyClearCookie(name) {
  return (
    `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ` +
    "Max-Age=0; HttpOnly; Secure; SameSite=Lax"
  );
}

/** Build (once) the Auth.js config object. */
async function getAuthConfig() {
  if (configCache) return configCache;
  const { PrismaAdapter } = await loadAuthCore();
  const domain = sessionCookieDomain();
  configCache = {
    trustHost: true,
    // @auth/core defaults basePath to "/auth" (the Next.js route sets
    // it to "/api/auth" automatically). This is a plain Vercel
    // function at /api/auth/*, so without this the action cannot be
    // parsed from the path (UnknownAction) and every auth route
    // answers 400 "Bad request." — seen live 2026-11-26.
    basePath: "/api/auth",
    secret: process.env.AUTH_SECRET,
    adapter: PrismaAdapter(getPrisma()),
    // No providers (PLAN_SSO.md Phase 1, D1 hub-only): this site
    // must not be able to mint a session. Sign-in happens on the
    // hub; /api/auth/signin/* no longer reaches Google.
    providers: [],
    session: {
      strategy: "jwt",
      // Explicit 30-day sliding lifetime (PLAN_SSO.md D2/D5):
      // Auth.js defaults are the same values, written out so the
      // lifetime is a decision, not an accident.
      maxAge: 30 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
    },
    // Share one session cookie across the hub and all subdomains
    // (production only — see sessionCookieDomain). Without this the
    // cookie is host-only and a sign-in on gobblemon.com is
    // invisible to this site.
    cookies: domain
      ? { sessionToken: { options: { domain } } }
      : undefined,
    callbacks: {
      async jwt({ token, user }) {
        if (user) {
          token.uid = user.id;
          token.name = user.name;
          token.image = user.image;
        }
        return token;
      },
      async session({ session, token }) {
        if (token && typeof token.uid === "string") {
          session.user.id = token.uid;
        }
        if (token && typeof token.name === "string") {
          session.user.name = token.name;
        }
        if (token && typeof token.image === "string") {
          session.user.image = token.image;
        }
        return session;
      },
    },
  };
  return configCache;
}

/** Base URL (https://host) for a request arriving via Vercel. */
function getRequestBaseUrl(req) {
  const host =
    req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${proto}://${host}`;
}

/**
 * Convert a Vercel Node request into a web Request for Auth.js.
 * The body is buffered first — auth payloads are small form posts
 * and JSON, so streaming is not needed.
 *
 * @param {import("http").IncomingMessage} req
 * @returns {Promise<Request>}
 */
async function toWebRequest(req) {
  const url = getRequestBaseUrl(req) + (req.url || "/");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v);
    } else {
      headers.set(name, value);
    }
  }
  const method = (req.method || "GET").toUpperCase();
  /** @type {Buffer | undefined} */
  let body;
  if (method !== "GET" && method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks);
  }
  // Note: undici's RequestInit typing does not accept a Node Buffer
  // as BodyInit here, although it works at runtime; the cast keeps
  // the (buffered, small) auth body working without a stream wrapper.
  return new Request(url, /** @type {any} */ ({ method, headers, body }));
}

/**
 * Copy a web Response (from Auth.js) onto a Vercel Node response,
 * preserving status, headers and every Set-Cookie value.
 * `extraClearNames` appends an expired host-only cookie for each
 * name (see legacyClearCookie) — used when the request carried a
 * duplicate session cookie.
 *
 * @param {Response} webRes
 * @param {import("http").ServerResponse} res
 * @param {string[]} [extraClearNames]
 */
async function sendWebResponse(webRes, res, extraClearNames = []) {
  res.statusCode = webRes.status;
  const setCookie = webRes.headers.getSetCookie();
  webRes.headers.forEach((value, name) => {
    if (name.toLowerCase() === "set-cookie") return;
    res.setHeader(name, value);
  });
  for (const name of extraClearNames) {
    setCookie.push(legacyClearCookie(name));
  }
  if (setCookie.length > 0) res.setHeader("Set-Cookie", setCookie);
  res.end(Buffer.from(await webRes.arrayBuffer()));
}

/**
 * The Auth.js handler for every /api/auth/* route.
 *
 * `deps` is test injection only: { authFn, config } replaces the
 * real Auth.js core / config so the request/response adapter can be
 * exercised without a database or a Google client.
 *
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ authFn?: Function, config?: object }} [deps]
 */
async function authHandler(req, res, deps = {}) {
  if (!isAuthConfigured()) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "auth_not_configured" }));
    return;
  }
  const authFn = deps.authFn || (await loadAuthCore()).Auth;
  const config = deps.config || (await getAuthConfig());
  // Normalize duplicate session cookies (legacy host-only cookie +
  // shared domain cookie) before Auth.js parses the header, and
  // clear the stale host-only cookie from the browser on the way
  // out — see dedupeSessionCookieHeader.
  let clearedNames = [];
  if (req.headers && typeof req.headers.cookie === "string") {
    const deduped = dedupeSessionCookieHeader(req.headers.cookie);
    if (deduped.header !== req.headers.cookie) {
      req.headers.cookie = deduped.header;
      clearedNames = deduped.clearedNames;
    }
  }
  const webReq = await toWebRequest(req);
  const webRes = await authFn(webReq, config);
  await sendWebResponse(webRes, res, clearedNames);
}

module.exports = {
  isAuthConfigured,
  loadAuthCore,
  getAuthConfig,
  getRequestBaseUrl,
  toWebRequest,
  sendWebResponse,
  authHandler,
  dedupeSessionCookieHeader,
  sessionCookieDomain,
};
