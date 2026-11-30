// Giải "points" của vòng quay chung: bắt buộc có số điểm và được cộng đúng một lần. Không cần DB.
import test from "node:test";
import assert from "node:assert/strict";
import { prizePoints } from "../src/domain/loyalty/rewardWorld.js";
import { createManagedPrize, updateManagedPrize } from "../src/workflows/loyalty/manageRewardWorld.js";
import { claimReward, spinRewardWorld } from "../src/workflows/loyalty/rewardWorld.js";

function fakeRepository(prize) {
  const results = new Map(), claims = new Map(), ledger = new Map();
  return {
    results, claims, ledger, failGrant: false,
    findSpinResultByIdempotency: async (_t, key) => [...results.values()].find((r) => r.idempotency_key === key) && { ...[...results.values()].find((r) => r.idempotency_key === key) },
    getRewardCampaign: async () => ({ id: "c1", status: "active" }),
    findStoreCampaignJoin: async () => ({}),
    findAvailableSpinEntitlement: async () => ({ id: `e${results.size + 1}` }),
    listAvailableCampaignPrizes: async () => [prize],
    async createSpinResult(record) { const result = { id: `r${results.size + 1}`, ...record }; results.set(result.id, result); return { result: { ...result }, replayed: false }; },
    getSpinResultForTenant: async (_t, id) => results.get(id) && { ...results.get(id) },
    async grantBonusPoints({ key, points }) { if (this.failGrant) throw new Error("db down"); if (!ledger.has(key)) ledger.set(key, points); },
    getBalance: async () => [...ledger.values()].reduce((a, b) => a + b, 0),
    findClaimByResult: async (id) => claims.get(id) || null,
    async createRewardClaim(record) { claims.set(record.result_id, record); return { claim: record, replayed: false }; },
    async markSpinClaimed(id) { results.get(id).status = "claimed"; },
  };
}
const prize = (type, value) => ({ id: "p1", name: "Prize", prize_type: type, weight: 1, status: "active", value_json: JSON.stringify(value) });
const spin = (repository, key = "k1") => spinRewardWorld({ repository, tenant: "t", input: { campaign_id: "c1", customer_ref: "0901", idempotency_key: key }, random: () => 0 });

test("prizePoints chỉ nhận số nguyên dương của giải points", () => {
  assert.equal(prizePoints({ prize_type: "points", prize_value_json: '{"points":50}' }), 50);
  for (const json of ["{}", '{"points":0}', '{"points":-1}', '{"points":1.5}', "bad", "null"]) assert.equal(prizePoints({ prize_type: "points", prize_value_json: json }), 0);
  assert.equal(prizePoints({ prize_type: "voucher", prize_value_json: '{"points":50}' }), 0);
});

test("trúng giải điểm: cộng ngay, đánh dấu đã nhận, gửi lại không cộng trùng", async () => {
  const repo = fakeRepository(prize("points", { points: 50 }));
  const first = await spin(repo);
  assert.equal(first.points_awarded, 50); assert.equal(first.balance, 50); assert.equal(first.result.status, "won");
  assert.equal(repo.results.get("r1").status, "claimed"); assert.equal(repo.claims.size, 1);
  const again = await spin(repo);
  assert.equal(again.replayed, true); assert.equal(again.balance, 50);
  await claimReward({ repository: repo, tenant: "t", resultId: "r1" });
  assert.equal(await repo.getBalance(), 50);
});

test("cộng điểm lỗi giữa chừng: chưa đánh dấu đã nhận, làm lại được", async () => {
  const repo = fakeRepository(prize("points", { points: 20 }));
  repo.failGrant = true;
  await assert.rejects(spin(repo), /db down/);
  assert.equal(repo.claims.size, 0); assert.equal(repo.results.get("r1").status, "won");
  repo.failGrant = false;
  await claimReward({ repository: repo, tenant: "t", resultId: "r1" }); // nút "Cộng điểm" ở quầy
  assert.equal(await repo.getBalance(), 20); assert.equal(repo.results.get("r1").status, "claimed");
});

test("giải không phải điểm vẫn chờ nhân viên giao", async () => {
  const repo = fakeRepository(prize("voucher", {}));
  const r = await spin(repo);
  assert.equal(r.points_awarded, undefined); assert.equal(repo.claims.size, 0); assert.equal(repo.ledger.size, 0);
});

test("admin: giải điểm bắt buộc có số điểm", async () => {
  let saved;
  const repo = (current) => ({ getRewardCampaign: async () => ({}), createCampaignPrize: async (r) => (saved = r), getCampaignPrize: async () => current, updateCampaignPrize: async (_i, patch) => (saved = patch) });
  const input = { name: "P", prize_type: "points", weight: 1 };
  await assert.rejects(createManagedPrize({ repository: repo(), campaignId: "c1", input }), /value\.points/);
  await createManagedPrize({ repository: repo(), campaignId: "c1", input: { ...input, value: { points: "30" } } });
  assert.equal(saved.value_json, '{"points":30}');
  const legacy = prize("points", {});
  await updateManagedPrize({ repository: repo(legacy), prizeId: "p1", input: { status: "paused" } });
  assert.deepEqual(saved, { status: "paused" });
  await assert.rejects(updateManagedPrize({ repository: repo(legacy), prizeId: "p1", input: { status: "active" } }), /value\.points/);
  await assert.rejects(updateManagedPrize({ repository: repo(prize("voucher", {})), prizeId: "p1", input: { prize_type: "points" } }), /value\.points/);
  await assert.rejects(updateManagedPrize({ repository: repo(legacy), prizeId: "p1", input: { value: { points: 0 } } }), /value\.points/);
});
