// GET /api/stickers/counts?ids=<comma-separated>
//
// Batch like counts for the feed cards and the set-page sticker
// grid, so one request covers every visible card instead of one
// per card. PUBLIC counts-only endpoint: the response is plain
// numbers, { counts: { id: count } } — no `liked` flag, no user
// data of any kind, so it is safe to serve from the edge cache
// and to any origin without credentials:
//
//   GET /api/stickers/counts?ids=riemann-rashomon,ai-agent-four-faces-03
//   → { counts: { "riemann-rashomon": 2, "ai-agent-four-faces-03": 0 } }
//
// CORS: Access-Control-Allow-Origin: * (no credentials — the
// client fetches it credentialless). Cache: public, s-maxage=60,
// stale-while-revalidate=300 — counts stay DB truth, the edge
// just holds them for a minute. Liked state lives on the
// separate signed-in-only GET /api/stickers/mine (see
// sticker-mine.js); the old combined { likes, liked } shape is
// gone, and with it the per-request session lookup.
//
// Each id is resolved via resolveStickers (set slug, sticker
// slug or cuid, same as the single-like endpoint). Unknown ids
// are SKIPPED, not an error — a card for a set the seed has not
// created yet must not fail the whole batch.
//
// Counts are ONE grouped query (prisma.like.groupBy), not one
// count per id: reads outnumber writes ~1000:1 and every counts
// read used to run a function + 2–3 DB queries per id. Ids with
// no likes resolve to 0 (groupBy only returns rows that exist).
//
// Validation: ids is required, at most 50, each matching the slug
// pattern the client uses ([a-z0-9] runs joined by hyphens, which
// also covers cuids). Anything else is 400 invalid_input.
//
// Read rate limit: 120 requests per minute per IP (generous —
// the client debounces to one call per grid settle, so a real
// reader never comes close; the limit only blunts a scrape loop).
// Tripping it answers 429 rate_limited with Retry-After: 60.
// Per-instance in-memory counters, same best-effort caveat as
// the comment/checkout limiters (see rate-limit.js).
"use strict";

const { getPrisma } = require("./prisma");
const { resolveStickers } = require("./stickers");
const { checkRateLimit } = require("./rate-limit");
const { sendJson, methodNotAllowed, dbAvailable, getQuery } = require("./http");

const MAX_IDS = 50;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COUNTS_LIMIT = 120;
const COUNTS_WINDOW_MS = 60_000;

// Same first-hop extraction as order-checkout.js clientIp:
// Vercel sits behind its edge, so remoteAddress is a proxy.
function clientIp(req) {
  const forwarded = req.headers && req.headers["x-forwarded-for"];
  return forwarded
    ? String(forwarded).split(",")[0].trim()
    : (req.socket && req.socket.remoteAddress) || "unknown";
}

/** Public CORS headers for the counts response (no credentials). */
function setPublicCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
}

function parseIds(req, res) {
  const raw = getQuery(req).get("ids") || "";
  const ids = raw
    .split(",")
    .map(function (s) { return s.trim(); })
    .filter(Boolean)
    .filter(function (id, i, arr) { return arr.indexOf(id) === i; });
  if (!ids.length || ids.length > MAX_IDS || !ids.every(function (id) { return SLUG_RE.test(id); })) {
    sendJson(res, 400, { error: "invalid_input" });
    return null;
  }
  return ids;
}

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ prisma?: any, sessionDeps?: object }} [deps] test injection only
 */
async function countsHandler(req, res, deps = {}) {
  try {
    // CORS preflight: the counts call is credentialless and
    // cross-origin-safe, so a bare 204 with the public origin is
    // the whole answer.
    if (req.method === "OPTIONS") {
      setPublicCors(res);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "86400");
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== "GET") {
      methodNotAllowed(res, ["GET"]);
      return;
    }
    if (!dbAvailable(res)) return;
    const ids = parseIds(req, res);
    if (!ids) return;
    if (!checkRateLimit("counts:" + clientIp(req), COUNTS_LIMIT, COUNTS_WINDOW_MS)) {
      setPublicCors(res);
      res.setHeader("Retry-After", "60");
      sendJson(res, 429, { error: "rate_limited" });
      return;
    }
    const prisma = deps.prisma || getPrisma();
    const resolved = await resolveStickers(prisma, ids);
    const stickerIds = Array.from(resolved.values()).map(function (s) { return s.id; });
    // ONE grouped query for the whole batch — no per-id count.
    const rows = stickerIds.length
      ? await prisma.like.groupBy({
          by: ["stickerId"],
          where: { stickerId: { in: stickerIds } },
          _count: { _all: true },
        })
      : [];
    const byStickerId = {};
    rows.forEach(function (row) {
      byStickerId[row.stickerId] = row._count._all;
    });
    const counts = {};
    resolved.forEach(function (sticker, id) {
      counts[id] = byStickerId[sticker.id] || 0;
    });
    setPublicCors(res);
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    sendJson(res, 200, { counts });
  } catch (e) {
    console.error("countsHandler error", e);
    if (!res.writableEnded) sendJson(res, 500, { error: "internal_error" });
  }
}

// Vercel entry point (via the stickers catch-all router). The
// optional third argument is test injection only (Vercel never
// passes it); see countsHandler's deps.
module.exports = async function handler(req, res, deps) {
  await countsHandler(req, res, deps);
};
