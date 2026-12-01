// Stickers router (catch-all api/stickers/[...sticker].js).
//
// One Vercel Serverless Function for the per-set engagement
// routes — the Hobby plan allows 12 functions per deployment, and
// one file per route would have pushed this project over it (see
// AGENTS.md). The implementations live in api/_lib/sticker-*.js;
// the URLs are unchanged, and the handlers still read the sticker
// id from path segment [2], exactly as before.
//
//   GET / POST /api/stickers/<id>/like
//   GET / POST /api/stickers/<id>/comments
//   GET /api/stickers/counts?ids=<comma-separated, max 50>
//   GET /api/stickers/mine?ids=<comma-separated, max 50>
"use strict";

const { sendJson } = require("../_lib/http");
const { getPathSegments } = require("../_lib/http");
const likeHandler = require("../_lib/sticker-like");
const commentsHandler = require("../_lib/sticker-comments");
const countsHandler = require("../_lib/sticker-counts");
const mineHandler = require("../_lib/sticker-mine");

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ prisma?: any, sessionDeps?: any }} [deps] test injection only
 */
async function stickerRouter(req, res, deps = {}) {
  try {
    const segments = getPathSegments(req);
    // ["api", "stickers", <id>, <route>]
    const route = segments[3] || "";
    // Batch counts live on the bare /api/stickers/counts path (no
    // fourth segment): "counts" is not a sticker id, and no set or
    // sticker slug is ever "counts". Same for "mine", the batch
    // liked-flags endpoint (see sticker-mine.js).
    if (segments[2] === "counts" && !route) {
      await countsHandler(req, res, deps);
      return;
    }
    if (segments[2] === "mine" && !route) {
      await mineHandler(req, res, deps);
      return;
    }
    if (route === "like") {
      await likeHandler(req, res, deps);
      return;
    }
    if (route === "comments") {
      await commentsHandler(req, res, deps);
      return;
    }
    sendJson(res, 404, { error: "sticker_route_not_found" });
  } catch (e) {
    console.error("stickerRouter error", e);
    if (!res.writableEnded) sendJson(res, 500, { error: "internal_error" });
  }
}

// Vercel entry point (catch-all api/stickers/[...sticker].js). The
// optional third argument is test injection only (Vercel never
// passes it).
module.exports = async function handler(req, res, deps) {
  await stickerRouter(req, res, deps);
};
