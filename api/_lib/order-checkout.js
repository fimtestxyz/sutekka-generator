// POST /api/orders/checkout — create one Stripe Checkout Session for
// a whole cart (CART.md).
//
// Payment Links cannot take a cart — one link is one item — so the
// cart checks out through a server-side Checkout Session built from
// the cart's Stripe Price IDs (resolved from
// data/payment-links.json, the same source the Buy buttons use).
//
// Needs STRIPE_SECRET_KEY on Vercel — a restricted key with only
// "Checkout Sessions: write". Without it the endpoint answers 503
// checkout_not_configured and the cart page says so plainly; the
// cart and drafts keep working. The secret is never logged.
//
// The session carries metadata.cart_count + cart_0…cart_N-1 (item
// ids) + cart_type_0… (types) + cart_qty_0… (quantities) +
// shop_type "cart", which the webhook reads to record one Order row
// per cart line, amount = unit price x quantity.
//
// Hub visibility (Gobblemon admin, Round 1, ADMIN.md §5.4): before
// the Stripe call, every resolved line is checked against the
// public GET https://gobblemon.com/api/visibility — a set hidden
// after the buyer added it is rejected with 400 hidden_item. The
// client purges hidden lines first, but the client is not a gate.
// If the visibility endpoint itself cannot be read, the checkout
// proceeds (fail open — ADMIN.md §5.5; availability wins, and the
// window is a brief outage only).
"use strict";

const {
  sendJson,
  methodNotAllowed,
  dbAvailable,
  readJsonBody,
} = require("./http");
const { checkRateLimit } = require("./rate-limit");
const { cartCheckoutSchema, parseBody } = require("./schemas");
const { fetchLinksData } = require("./admin-orders");

const MAX_ITEMS = 50;

const VISIBILITY_URL = "https://gobblemon.com/api/visibility";

/**
 * Fetch the ids the hub admin currently hides for Sutekka.
 * Returns a Set of ids, or null when the endpoint cannot be read
 * (non-OK status, bad shape, network error) — the caller fails
 * OPEN on null and allows the checkout.
 *
 * @param {{ visibilityFetchFn?: Function }} [deps] test injection only
 * @returns {Promise<Set<string> | null>}
 */
async function fetchHiddenIds(deps = {}) {
  const doFetch = deps.visibilityFetchFn || fetch;
  try {
    const res = await doFetch(VISIBILITY_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    const hidden = new Set();
    for (const row of data) {
      if (row && row.property === "sutekka" && row.hidden) {
        hidden.add(String(row.id));
      }
    }
    return hidden;
  } catch (e) {
    return null;
  }
}

/**
 * Whether one resolved cart line is hub-hidden. A set by its slug;
 * the pack only when "complete-pack-30" itself is hidden (same
 * own-flag rule as the client — a hidden set's stickers stay
 * buyable via the pack until the pack is hidden); a single sticker
 * when its parent set is hidden (via the payment-links entry's
 * set_slug).
 */
function isHiddenItem(item, hiddenIds, linksData) {
  if (item.type === "set") return hiddenIds.has(item.itemId);
  if (item.type === "pack") return hiddenIds.has("complete-pack-30");
  if (item.type === "single") {
    const entry =
      linksData && linksData.singles ? linksData.singles[item.itemId] : null;
    return !!(entry && entry.set_slug && hiddenIds.has(entry.set_slug));
  }
  return false;
}

function clientIp(req) {
  const forwarded = req.headers && req.headers["x-forwarded-for"];
  return forwarded
    ? String(forwarded).split(",")[0].trim()
    : (req.socket && req.socket.remoteAddress) || "unknown";
}

function siteBase() {
  return (process.env.AUTH_URL || "https://sutekka.gobblemon.com").replace(
    /\/$/,
    "",
  );
}

/**
 * Resolve one cart item against the links data. Returns the entry
 * (with price_id + amount) or null when the id/type does not match
 * the catalogue.
 *
 * @param {string} itemId single sticker id, set slug, or "complete-pack-30"
 * @param {string} type "single" | "set" | "pack"
 * @param {any} linksData parsed payment-links.json
 * @returns {any | null}
 */
function resolveCartEntry(itemId, type, linksData) {
  if (!linksData || typeof linksData !== "object") return null;
  if (type === "single") {
    return linksData.singles ? linksData.singles[itemId] || null : null;
  }
  if (type === "set") {
    return linksData.sets ? linksData.sets[itemId] || null : null;
  }
  if (type === "pack") {
    return itemId === "complete-pack-30" ? linksData.pack || null : null;
  }
  return null;
}

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {{ stripeSecret?: string, fetchFn?: Function, stripeFetchFn?: Function, visibilityFetchFn?: Function }} [deps] test injection only
 */
async function checkoutHandler(req, res, deps = {}) {
  try {
    if (req.method !== "POST") {
      methodNotAllowed(res, ["POST"]);
      return;
    }
    if (!dbAvailable(res)) return;
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    const parsed = parseBody(cartCheckoutSchema, body);
    if (!parsed.ok) {
      sendJson(res, 400, { error: "invalid_body", details: parsed.details });
      return;
    }
    if (!checkRateLimit(`cart-checkout:${clientIp(req)}`, 10, 60_000)) {
      sendJson(res, 429, { error: "too_many_attempts" });
      return;
    }
    // Dedup by item id, keeping the first line seen (with its
    // quantity) — the cart holds one line per item.
    const seen = new Map();
    for (const item of parsed.data.items) {
      if (!seen.has(item.itemId)) seen.set(item.itemId, item);
    }
    if (seen.size > MAX_ITEMS) {
      sendJson(res, 400, {
        error: "invalid_body",
        details: ["too many items"],
      });
      return;
    }
    const secret =
      deps.stripeSecret !== undefined
        ? deps.stripeSecret
        : process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      sendJson(res, 503, { error: "checkout_not_configured" });
      return;
    }
    const linksData = await fetchLinksData({ fetchFn: deps.fetchFn });
    const resolved = [];
    for (const item of seen.values()) {
      const entry = resolveCartEntry(item.itemId, item.type, linksData);
      if (!entry || !entry.price_id) {
        sendJson(res, 400, { error: "unknown_item", details: [item.itemId] });
        return;
      }
      resolved.push({
        itemId: item.itemId,
        type: item.type,
        quantity: item.quantity,
        priceId: entry.price_id,
      });
    }
    // Hub visibility (Round 1): reject any line the admin has
    // hidden since it was added. Fail open when the endpoint
    // cannot be read (fetchHiddenIds returns null) — see the file
    // header. Shape mirrors unknown_item above: 400 + details.
    const hiddenIds = await fetchHiddenIds(deps);
    if (hiddenIds) {
      for (const item of resolved) {
        if (isHiddenItem(item, hiddenIds, linksData)) {
          sendJson(res, 400, { error: "hidden_item", details: [item.itemId] });
          return;
        }
      }
    }
    const params = new URLSearchParams();
    params.set("mode", "payment");
    params.set(
      "success_url",
      siteBase() + "/#/download?session_id={CHECKOUT_SESSION_ID}",
    );
    params.set("cancel_url", siteBase() + "/#/cart");
    params.set("automatic_tax[enabled]", "true");
    resolved.forEach((item, i) => {
      params.set(`line_items[${i}][price]`, item.priceId);
      params.set(`line_items[${i}][quantity]`, String(item.quantity));
    });
    params.set("metadata[cart_count]", String(resolved.length));
    params.set("metadata[shop_type]", "cart");
    resolved.forEach((item, i) => {
      params.set(`metadata[cart_${i}]`, item.itemId);
      params.set(`metadata[cart_type_${i}]`, item.type);
      params.set(`metadata[cart_qty_${i}]`, String(item.quantity));
    });
    const stripeFetch = deps.stripeFetchFn || fetch;
    let stripeRes;
    try {
      stripeRes = await stripeFetch(
        "https://api.stripe.com/v1/checkout/sessions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${secret}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
          signal: AbortSignal.timeout(15000),
        },
      );
    } catch (e) {
      console.error("cart checkout: Stripe request failed", e);
      sendJson(res, 502, { error: "stripe_error" });
      return;
    }
    if (!stripeRes.ok) {
      console.error("cart checkout: Stripe answered", stripeRes.status);
      sendJson(res, 502, { error: "stripe_error" });
      return;
    }
    const session = await stripeRes.json();
    if (!session || !session.url || !session.id) {
      console.error("cart checkout: Stripe session missing url/id");
      sendJson(res, 502, { error: "stripe_error" });
      return;
    }
    sendJson(res, 200, { url: session.url, sessionId: session.id });
  } catch (e) {
    console.error("ordersCheckoutHandler error", e);
    if (!res.writableEnded) sendJson(res, 500, { error: "internal_error" });
  }
}

// Vercel entry point (via the orders catch-all router). The optional
// third argument is test injection only (Vercel never passes it).
module.exports = async function handler(req, res, deps) {
  await checkoutHandler(req, res, deps);
};
