// Auth handler + session tests (PLAN_SSO.md Phase 1).
// Some tests inject a fake auth function via `deps` and run with
// no database and no Google client; the "real Auth core" tests run
// the real @auth/core with a dummy DATABASE_URL (no connection is
// ever made — JWT session reads never touch the database).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  isAuthConfigured,
  authHandler,
  getAuthConfig,
  sessionCookieDomain,
  dedupeSessionCookieHeader,
} from "../api/_lib/auth.js";
import { getSessionFromRequest } from "../api/_lib/session.js";

const ENV_KEYS = ["DATABASE_URL", "AUTH_SECRET", "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET", "AUTH_URL"];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

function clearAuthEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

function setAuthEnv() {
  process.env.DATABASE_URL = "postgresql://placeholder:placeholder@placeholder-host:5432/sutekka";
  process.env.AUTH_SECRET = "test-secret-not-real";
  process.env.AUTH_GOOGLE_ID = "test-google-id";
  process.env.AUTH_GOOGLE_SECRET = "test-google-secret";
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function mockReq({ method = "GET", url = "/api/auth/session", headers = {}, body = null } = {}) {
  // A bare Readable stands in for IncomingMessage (async-iterable
  // body + method/url/headers); cast to any for the extra props.
  const stream = /** @type {any} */ (
    body === null ? Readable.from([]) : Readable.from([Buffer.from(body)])
  );
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function mockRes() {
  const chunks = [];
  let resolveEnd;
  const ended = new Promise((r) => {
    resolveEnd = r;
  });
  const res = /** @type {any} */ ({
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
      resolveEnd();
    },
  });
  res.body = async () => {
    await ended;
    return Buffer.concat(chunks).toString("utf8");
  };
  return res;
}

describe("isAuthConfigured", () => {
  it("is false without env vars", () => {
    clearAuthEnv();
    assert.equal(isAuthConfigured(), false);
  });

  it("is true when all four vars are set", () => {
    setAuthEnv();
    assert.equal(isAuthConfigured(), true);
  });

  it("is false when only some vars are set", () => {
    clearAuthEnv();
    process.env.AUTH_SECRET = "x";
    assert.equal(isAuthConfigured(), false);
  });

  it("is true with only DATABASE_URL + AUTH_SECRET (no Google vars)", () => {
    // PLAN_SSO.md Phase 1: this site no longer talks to Google, so
    // the Google credentials are not required for auth to work.
    clearAuthEnv();
    process.env.DATABASE_URL = "postgresql://placeholder:placeholder@placeholder-host:5432/sutekka";
    process.env.AUTH_SECRET = "test-secret-not-real";
    assert.equal(isAuthConfigured(), true);
  });
});

describe("authHandler", () => {
  it("answers 503 auth_not_configured when auth is not configured", async () => {
    clearAuthEnv();
    const res = mockRes();
    await authHandler(mockReq(), res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(JSON.parse(await res.body()), { error: "auth_not_configured" });
  });

  it("converts the Node request to a web Request and the web Response back", async () => {
    setAuthEnv();
    let received = null;
    const fakeAuth = async (webReq) => {
      received = {
        url: webReq.url,
        method: webReq.method,
        cookie: webReq.headers.get("cookie"),
        body: webReq.method === "GET" ? null : await webReq.text(),
      };
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", "a=1; Path=/; HttpOnly");
      headers.append("set-cookie", "b=2; Path=/; HttpOnly");
      return new Response(JSON.stringify({ ok: true }), { status: 201, headers });
    };
    const req = mockReq({
      method: "POST",
      url: "/api/auth/callback/google?state=x",
      headers: { host: "example.test", cookie: "session=abc" },
      body: "code=123",
    });
    const res = mockRes();
    await authHandler(req, res, { authFn: fakeAuth, config: {} });
    assert.equal(received.url, "https://example.test/api/auth/callback/google?state=x");
    assert.equal(received.method, "POST");
    assert.equal(received.cookie, "session=abc");
    assert.equal(received.body, "code=123");
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers["content-type"], "application/json");
    assert.deepEqual(res.headers["set-cookie"], ["a=1; Path=/; HttpOnly", "b=2; Path=/; HttpOnly"]);
    assert.deepEqual(JSON.parse(await res.body()), { ok: true });
  });
});

describe("auth basePath (regression: live 400 Bad request. 2026-11-26)", () => {
  it("getAuthConfig sets basePath /api/auth", async () => {
    setAuthEnv();
    const config = /** @type {{ basePath?: string }} */ (await getAuthConfig());
    assert.equal(config.basePath, "/api/auth");
  });

  it("real Auth core answers /api/auth/session with 200, not 400", async () => {
    setAuthEnv();
    const res = mockRes();
    await authHandler(mockReq(), res);
    assert.equal(res.statusCode, 200);
    // No session cookie: Auth.js returns JSON null (not {}).
    assert.equal(JSON.parse(await res.body()), null);
  });
});

describe("hub-only verifier (PLAN_SSO.md Phase 1, D1)", () => {
  it("getAuthConfig has no providers", async () => {
    setAuthEnv();
    const config = await getAuthConfig();
    assert.deepEqual(config.providers, []);
  });

  it("session is JWT with an explicit 30-day sliding lifetime (D2/D5)", async () => {
    setAuthEnv();
    const config = await getAuthConfig();
    assert.equal(config.session.strategy, "jwt");
    assert.equal(config.session.maxAge, 30 * 24 * 60 * 60);
    assert.equal(config.session.updateAge, 24 * 60 * 60);
  });

  it("jwt callback carries uid + name + image; session callback copies them", async () => {
    setAuthEnv();
    const config = await getAuthConfig();
    const token = await config.callbacks.jwt({
      token: {},
      user: { id: "u1", name: "Test", image: "https://example.com/pic.png" },
    });
    assert.equal(token.uid, "u1");
    assert.equal(token.name, "Test");
    assert.equal(token.image, "https://example.com/pic.png");
    const session = await config.callbacks.session({
      session: { user: {} },
      token: { uid: "u1", name: "Test", image: "https://example.com/pic.png" },
    });
    assert.equal(session.user.id, "u1");
    assert.equal(session.user.name, "Test");
    assert.equal(session.user.image, "https://example.com/pic.png");
  });

  it("real Auth core does NOT redirect a POST /api/auth/signin/google to Google", async () => {
    setAuthEnv();
    // Step 1: fetch the CSRF token (sets the CSRF cookie too).
    const csrfRes = mockRes();
    await authHandler(mockReq({ url: "/api/auth/csrf", headers: { host: "example.test" } }), csrfRes);
    assert.equal(csrfRes.statusCode, 200);
    const { csrfToken } = JSON.parse(await csrfRes.body());
    assert.equal(typeof csrfToken, "string");
    const setCookie = csrfRes.headers["set-cookie"];
    const csrfCookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    // Step 2: POST the sign-in form the way the old login page did.
    // With no Google provider this site cannot mint a session: the
    // request must NOT reach accounts.google.com.
    const res = mockRes();
    await authHandler(
      mockReq({
        method: "POST",
        url: "/api/auth/signin/google?callbackUrl=%2F",
        headers: {
          host: "example.test",
          "content-type": "application/x-www-form-urlencoded",
          cookie: csrfCookie,
        },
        body: `csrfToken=${encodeURIComponent(csrfToken)}&callbackUrl=%2F`,
      }),
      res,
    );
    assert.equal(res.statusCode, 302);
    assert.doesNotMatch(res.headers.location, /accounts\.google\.com/);
    assert.match(res.headers.location, /\/api\/auth\/error\?error=Configuration/);
  });

  it("real Auth core still serves sign-out with no providers", async () => {
    setAuthEnv();
    const csrfRes = mockRes();
    await authHandler(mockReq({ url: "/api/auth/csrf", headers: { host: "example.test" } }), csrfRes);
    const { csrfToken } = JSON.parse(await csrfRes.body());
    const setCookie = csrfRes.headers["set-cookie"];
    const csrfCookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    const res = mockRes();
    await authHandler(
      mockReq({
        method: "POST",
        url: "/api/auth/signout?callbackUrl=%2F",
        headers: {
          host: "example.test",
          "content-type": "application/x-www-form-urlencoded",
          cookie: csrfCookie,
        },
        body: `csrfToken=${encodeURIComponent(csrfToken)}&callbackUrl=%2F`,
      }),
      res,
    );
    assert.equal(res.statusCode, 302);
    assert.match(res.headers.location, /example\.test\/$/);
  });
});

describe("sessionCookieDomain", () => {
  it("is .gobblemon.com for the hub and for subdomains", () => {
    process.env.AUTH_URL = "https://gobblemon.com";
    assert.equal(sessionCookieDomain(), ".gobblemon.com");
    process.env.AUTH_URL = "https://sutekka.gobblemon.com";
    assert.equal(sessionCookieDomain(), ".gobblemon.com");
  });

  it("is undefined off gobblemon.com (localhost, preview, unset, garbage)", () => {
    process.env.AUTH_URL = "http://localhost:3000";
    assert.equal(sessionCookieDomain(), undefined);
    process.env.AUTH_URL = "https://comic-generator-sso.vercel.app";
    assert.equal(sessionCookieDomain(), undefined);
    delete process.env.AUTH_URL;
    assert.equal(sessionCookieDomain(), undefined);
    process.env.AUTH_URL = "not a url";
    assert.equal(sessionCookieDomain(), undefined);
  });
});

describe("dedupeSessionCookieHeader", () => {
  const NAME = "__Secure-authjs.session-token";

  it("leaves a header without session cookies alone", () => {
    assert.deepEqual(dedupeSessionCookieHeader(undefined), {
      header: undefined,
      clearedNames: [],
    });
    assert.deepEqual(dedupeSessionCookieHeader("a=1; b=2"), {
      header: "a=1; b=2",
      clearedNames: [],
    });
    assert.deepEqual(dedupeSessionCookieHeader(`${NAME}=only`), {
      header: `${NAME}=only`,
      clearedNames: [],
    });
  });

  it("keeps the last occurrence of a duplicated session cookie", () => {
    const out = dedupeSessionCookieHeader(`${NAME}=stale; other=1; ${NAME}=valid`);
    assert.equal(out.header, `other=1; ${NAME}=valid`);
    assert.deepEqual(out.clearedNames, [NAME]);
  });

  it("dedupes chunked cookies per chunk name", () => {
    const out = dedupeSessionCookieHeader(
      `${NAME}.0=AAA; ${NAME}.0=BBB; ${NAME}.1=CCC; other=1`,
    );
    assert.equal(out.header, `${NAME}.0=BBB; ${NAME}.1=CCC; other=1`);
    assert.deepEqual(out.clearedNames, [`${NAME}.0`]);
  });

  it("dedupes the non-__Secure- name too and ignores other duplicates", () => {
    const out = dedupeSessionCookieHeader("authjs.session-token=old; authjs.session-token=new; a=1; a=2");
    assert.equal(out.header, "authjs.session-token=new; a=1; a=2");
    assert.deepEqual(out.clearedNames, ["authjs.session-token"]);
  });

  it("authHandler passes the deduped header on and clears the stale cookie", async () => {
    setAuthEnv();
    let receivedCookie = null;
    const fakeAuth = async (webReq) => {
      receivedCookie = webReq.headers.get("cookie");
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", "a=1; Path=/; HttpOnly");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    };
    const res = mockRes();
    await authHandler(
      mockReq({
        headers: {
          host: "example.test",
          cookie: `${NAME}=stale; other=1; ${NAME}=valid`,
        },
      }),
      res,
      { authFn: fakeAuth, config: {} },
    );
    assert.equal(receivedCookie, `other=1; ${NAME}=valid`);
    assert.deepEqual(res.headers["set-cookie"], [
      "a=1; Path=/; HttpOnly",
      `${NAME}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    ]);
  });
});

describe("getSessionFromRequest", () => {
  it("returns null when auth is not configured", async () => {
    clearAuthEnv();
    assert.equal(await getSessionFromRequest(mockReq()), null);
  });

  it("returns the session user from the auth session endpoint", async () => {
    setAuthEnv();
    let requestedUrl = null;
    let requestedCookie = null;
    const fakeAuth = async (webReq) => {
      requestedUrl = webReq.url;
      requestedCookie = webReq.headers.get("cookie");
      return new Response(
        JSON.stringify({ user: { id: "u1", name: "Test", email: "t@example.com" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const session = await getSessionFromRequest(
      mockReq({ headers: { host: "example.test", cookie: "session=abc" } }),
      { authFn: fakeAuth, config: {} },
    );
    assert.equal(requestedUrl, "https://example.test/api/auth/session");
    assert.equal(requestedCookie, "session=abc");
    assert.deepEqual(session, { user: { id: "u1", name: "Test", email: "t@example.com" } });
  });

  it("dedupes a duplicated session cookie before the session read", async () => {
    setAuthEnv();
    let requestedCookie = null;
    const fakeAuth = async (webReq) => {
      requestedCookie = webReq.headers.get("cookie");
      return new Response(
        JSON.stringify({ user: { id: "u1" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const name = "__Secure-authjs.session-token";
    const session = await getSessionFromRequest(
      mockReq({ headers: { host: "example.test", cookie: `${name}=stale; other=1; ${name}=valid` } }),
      { authFn: fakeAuth, config: {} },
    );
    assert.equal(requestedCookie, `other=1; ${name}=valid`);
    assert.deepEqual(session, { user: { id: "u1" } });
  });

  it("returns null when the session endpoint is not ok or has no user", async () => {
    setAuthEnv();
    const noUser = async () => new Response(JSON.stringify({}), { status: 200 });
    assert.equal(
      await getSessionFromRequest(mockReq(), { authFn: noUser, config: {} }),
      null,
    );
    const unauthorized = async () => new Response("no", { status: 401 });
    assert.equal(
      await getSessionFromRequest(mockReq(), { authFn: unauthorized, config: {} }),
      null,
    );
  });
});
