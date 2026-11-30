// Preferences handler tests + the /api/me/profile removal (mocked Prisma + session).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import preferencesHandler from "../api/_lib/me-preferences.js";
import meRouter from "../api/me/[...me].js";
import {
  setAuthEnv,
  clearAuthEnv,
  restoreEnv,
  sessionDepsFor,
  noSessionDeps,
  mockReq,
  mockRes,
} from "./helpers.mjs";

beforeEach(() => setAuthEnv());
afterEach(() => restoreEnv());

function mockPrismaPrefs({ rows = [] } = {}) {
  const calls = { deleteMany: [], createMany: [], txSizes: [] };
  return {
    calls,
    userPreference: {
      findMany: async () => rows,
      deleteMany: (args) => {
        calls.deleteMany.push(args);
        return Promise.resolve({ count: rows.length });
      },
      createMany: (args) => {
        calls.createMany.push(args);
        return Promise.resolve({ count: args.data.length });
      },
    },
    $transaction: async (ops) => {
      calls.txSizes.push(ops.length);
      return Promise.all(ops);
    },
  };
}

// PLAN_SSO.md Phase 3: /api/me/profile was removed — profile editing
// lives on the hub /account. The router must answer 404 for it.
describe("GET /api/me/profile (removed)", () => {
  it("answers 404 me_route_not_found", async () => {
    const res = mockRes();
    await meRouter(mockReq({ url: "/api/me/profile" }), res);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(await res.json(), { error: "me_route_not_found" });
  });
});

describe("GET /api/me/preferences", () => {
  it("returns the user's weighted keywords", async () => {
    const res = mockRes();
    await preferencesHandler(mockReq({ url: "/api/me/preferences" }), res, {
      prisma: mockPrismaPrefs({
        rows: [
          { keyword: "AI", weight: 1.5 },
          { keyword: "数学", weight: 1 },
        ],
      }),
      sessionDeps: sessionDepsFor("u1"),
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(await res.json(), {
      keywords: [
        { keyword: "AI", weight: 1.5 },
        { keyword: "数学", weight: 1 },
      ],
    });
  });

  it("answers 401 when signed out", async () => {
    const res = mockRes();
    await preferencesHandler(mockReq({ url: "/api/me/preferences" }), res, {
      prisma: mockPrismaPrefs(),
      sessionDeps: noSessionDeps(),
    });
    assert.equal(res.statusCode, 401);
  });
});

describe("PUT /api/me/preferences", () => {
  it("rejects a non-array, an over-long keyword and an out-of-range weight", async () => {
    const cases = [
      { keywords: "AI" },
      { keywords: [{ keyword: "x".repeat(41) }] },
      { keywords: [{ keyword: "AI", weight: 3 }] },
    ];
    for (const body of cases) {
      const res = mockRes();
      await preferencesHandler(
        mockReq({ method: "PUT", url: "/api/me/preferences", body: JSON.stringify(body) }),
        res,
        { prisma: mockPrismaPrefs(), sessionDeps: sessionDepsFor("u1") },
      );
      assert.equal(res.statusCode, 400);
      assert.equal((await res.json()).error, "invalid_body");
    }
  });

  it("replaces the set in one transaction, deduping and defaulting weight to 1", async () => {
    const prisma = mockPrismaPrefs();
    const res = mockRes();
    await preferencesHandler(
      mockReq({
        method: "PUT",
        url: "/api/me/preferences",
        body: JSON.stringify({
          keywords: [
            { keyword: " AI " },
            { keyword: "数学", weight: 0.5 },
            { keyword: "AI", weight: 2 },
          ],
        }),
      }),
      res,
      { prisma, sessionDeps: sessionDepsFor("u1") },
    );
    assert.equal(res.statusCode, 200);
    assert.equal(prisma.calls.txSizes.length, 1);
    assert.deepEqual(prisma.calls.deleteMany, [{ where: { userId: "u1" } }]);
    assert.equal(prisma.calls.createMany.length, 1);
    assert.deepEqual(prisma.calls.createMany[0].data, [
      { userId: "u1", keyword: "AI", weight: 2 },
      { userId: "u1", keyword: "数学", weight: 0.5 },
    ]);
    assert.deepEqual(await res.json(), {
      keywords: [
        { keyword: "AI", weight: 2 },
        { keyword: "数学", weight: 0.5 },
      ],
    });
  });

  it("an empty array clears all preferences (delete only, no create)", async () => {
    const prisma = mockPrismaPrefs();
    const res = mockRes();
    await preferencesHandler(
      mockReq({ method: "PUT", url: "/api/me/preferences", body: JSON.stringify({ keywords: [] }) }),
      res,
      { prisma, sessionDeps: sessionDepsFor("u1") },
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(prisma.calls.txSizes, [1]);
    assert.equal(prisma.calls.createMany.length, 0);
    assert.deepEqual(await res.json(), { keywords: [] });
  });
});
