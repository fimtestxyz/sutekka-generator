// GET /api/stickers/counts?ids=<comma-separated>
//
// Batch like counts for the feed cards and the set-page sticker
// grid, so one request covers every visible card instead of one
// per card. Public GET — no auth required for counts.
//
//   GET /api/stickers/counts?ids=riemann-rashomon,ai-agent-four-faces-03
//   → { counts: { "riemann-rashomon": { likes, liked },
//                 "ai-agent-four-faces-03": { likes, liked } } }
//
// Each id is resolved via findSticker (set slug, sticker slug or
// cuid, same as the single-like endpoint). Unknown ids are
// SKIPPED, not an error — a card for a set the seed has not
// created yet must not fail the whole batch. `liked` is whether
// the calling user likes the sticker (best-effort via
// requireUser; signed-out callers get liked: false).
//
// Validation: ids is required, at most 50, each matching the slug
// pattern the client uses ([a-z0-9] runs joined by hyphens, which
// also covers cuids). Anything else is 400 invalid_input.
"use strict";

const { getPrisma } = require("./prisma");
const { requireUser } = require("./require-user");
const { findSticker } = require("./stickers");
const { sendJson, methodNotAllowed, dbAvailable, getQuery } = require("./http");

const MAX_IDS = 50;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ prisma?: any, sessionDeps?: object }} [deps] test injection only
 */
async function countsHandler(req, res, deps = {}) {
  try {
    if (req.method !== "GET") {
      methodNotAllowed(res, ["GET"]);
      return;
    }
    if (!dbAvailable(res)) return;
    const raw = getQuery(req).get("ids") || "";
    const ids = raw
      .split(",")
      .map(function (s) { return s.trim(); })
      .filter(Boolean)
      .filter(function (id, i, arr) { return arr.indexOf(id) === i; });
    if (!ids.length || ids.length > MAX_IDS || !ids.every(function (id) { return SLUG_RE.test(id); })) {
      sendJson(res, 400, { error: "invalid_input" });
      return;
    }
    const prisma = deps.prisma || getPrisma();
    // Best-effort: a session lookup failure must not fail a public
    // counts read — it only decides the `liked` flag.
    let uid = null;
    try {
      uid = await requireUser(req, deps.sessionDeps);
    } catch (e) {
      uid = null;
    }
    const entries = await Promise.all(
      ids.map(async function (id) {
        const sticker = await findSticker(prisma, id);
        if (!sticker) return null; // unknown id: skipped, not an error
        const likes = await prisma.like.count({ where: { stickerId: sticker.id } });
        let liked = false;
        if (uid) {
          liked = Boolean(
            await prisma.like.findUnique({
              where: { userId_stickerId: { userId: uid, stickerId: sticker.id } },
            }),
          );
        }
        return [id, { likes, liked }];
      }),
    );
    const counts = {};
    entries.forEach(function (entry) {
      if (entry) counts[entry[0]] = entry[1];
    });
    res.setHeader("Cache-Control", "no-store");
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
