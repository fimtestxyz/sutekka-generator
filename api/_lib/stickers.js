// Shared sticker lookup for the social endpoints (likes, comments,
// bookmarks). The [id] route param is a set SLUG (e.g.
// "riemann-rashomon") or a Sticker cuid — the site links and the
// seed use slugs, but cuids are accepted too.
"use strict";

/**
 * @param {import("@prisma/client").PrismaClient} prisma
 * @param {string} id slug or cuid
 * @returns {Promise<{ id: string, slug: string } | null>}
 */
async function findSticker(prisma, id) {
  return prisma.sticker.findFirst({ where: { OR: [{ slug: id }, { id }] } });
}

/**
 * Batch version of findSticker: one query resolves every id in
 * `ids` (set slug, sticker slug or cuid). Returns a Map from the
 * requested id to its sticker row; ids with no row are absent
 * (callers skip them, they are never an error). When one id
 * matches two rows (a slug that is also another row's cuid —
 * not seen in practice) the slug match wins, mirroring
 * findSticker's OR order.
 *
 * @param {import("@prisma/client").PrismaClient} prisma
 * @param {string[]} ids slugs or cuids
 * @returns {Promise<Map<string, { id: string, slug: string }>>}
 */
async function resolveStickers(prisma, ids) {
  const rows = await prisma.sticker.findMany({
    where: { OR: [{ slug: { in: ids } }, { id: { in: ids } }] },
  });
  const bySlug = new Map();
  const byId = new Map();
  rows.forEach(function (row) {
    if (!bySlug.has(row.slug)) bySlug.set(row.slug, row);
    if (!byId.has(row.id)) byId.set(row.id, row);
  });
  const out = new Map();
  ids.forEach(function (id) {
    const row = bySlug.get(id) || byId.get(id);
    if (row) out.set(id, row);
  });
  return out;
}

module.exports = { findSticker, resolveStickers };
