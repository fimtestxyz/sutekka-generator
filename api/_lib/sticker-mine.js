// GET /api/stickers/mine?ids=<comma-separated>
//
// Batch liked flags for the signed-in reader, split out of the
// public counts endpoint (see sticker-counts.js): counts are
// public numbers served from the edge cache, liked state is
// per-user and must never be cached or cross origins. The client
// calls this ONLY when signed in, with same-origin credentials,
// and merges the flags into the chips the counts call painted.
//
//   GET /api/stickers/mine?ids=riemann-rashomon,ai-agent-four-faces-03
//   → { liked: { "riemann-rashomon": true, "ai-agent-four-faces-03": false } }
//
// Signed-out callers get all-false (200, not 401 — best-effort
// session, same as the old counts handler's liked flag; a session
// lookup failure must not fail the read). Unknown ids are
// SKIPPED, not an error, mirroring counts.
//
// Like counts, this is two queries for the whole batch: one
// resolveStickers for the ids, one like.findMany for the
// caller's likes among them. The per-sticker GET
// /api/stickers/<id>/like still answers { likes, liked } for a
// single sticker and is untouched.
//
// Validation mirrors counts: ids is required, at most 50, each
// matching the slug pattern. Anything else is 400 invalid_input.
// Cache-Control is no-store — liked state is private and changes
// on every toggle.
"use strict";

const { getPrisma } = require("./prisma");
const { requireUser } = require("./require-user");
const { resolveStickers } = require("./stickers");
const { sendJson, methodNotAllowed, dbAvailable, getQuery } = require("./http");

const MAX_IDS = 50;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ prisma?: any, sessionDeps?: object }} [deps] test injection only
 */
async function mineHandler(req, res, deps = {}) {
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
    // Best-effort: a session lookup failure must not fail the
    // read — it only decides the flags (all false when signed out).
    let uid = null;
    try {
      uid = await requireUser(req, deps.sessionDeps);
    } catch (e) {
      uid = null;
    }
    const resolved = await resolveStickers(prisma, ids);
    const likedIds = new Set();
    if (uid) {
      const stickerIds = Array.from(resolved.values()).map(function (s) { return s.id; });
      if (stickerIds.length) {
        // ONE query for the caller's likes across the batch.
        const rows = await prisma.like.findMany({
          where: { userId: uid, stickerId: { in: stickerIds } },
          select: { stickerId: true },
        });
        rows.forEach(function (row) { likedIds.add(row.stickerId); });
      }
    }
    const liked = {};
    resolved.forEach(function (sticker, id) {
      liked[id] = likedIds.has(sticker.id);
    });
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, { liked });
  } catch (e) {
    console.error("mineHandler error", e);
    if (!res.writableEnded) sendJson(res, 500, { error: "internal_error" });
  }
}

// Vercel entry point (via the stickers catch-all router). The
// optional third argument is test injection only (Vercel never
// passes it); see mineHandler's deps.
module.exports = async function handler(req, res, deps) {
  await mineHandler(req, res, deps);
};
