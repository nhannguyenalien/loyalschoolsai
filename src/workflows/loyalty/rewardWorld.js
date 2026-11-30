import { requireNonEmpty } from "../../domain/loyalty/points.js";
import { assertCampaignOpen, normalizeGame, pickWeightedPrize, prizePoints, secureRandom } from "../../domain/loyalty/rewardWorld.js";
import { LoyaltyConflictError, LoyaltyNotFoundError, LoyaltyValidationError } from "../../domain/loyalty/errors.js";

const sameCurrency = (campaign, currency) => (campaign.currency || "VND") === currency;

export async function listRewardWorld({ repository, tenant, now = () => new Date() }) {
  const campaigns = await repository.listRewardCampaigns();
  const joins = await repository.listStoreCampaignJoins(tenant);
  const joined = new Set(joins.map(item => item.campaign_id));
  const currency = (await repository.getActiveProgram?.(tenant))?.currency;
  const visible = [];
  for (const campaign of campaigns) {
    // Other-currency campaigns can't be joined; ones already joined stay visible so earned spins remain usable.
    if (currency && !sameCurrency(campaign, currency) && !joined.has(campaign.id)) continue;
    try { assertCampaignOpen(campaign, now()); }
    catch { continue; }
    visible.push({ ...campaign, joined: joined.has(campaign.id), prizes: await repository.listCampaignPrizes(campaign.id) });
  }
  return { campaigns: visible };
}

export async function joinRewardCampaign({ repository, tenant, campaignId, now = () => new Date() }) {
  const id = requireNonEmpty(campaignId, "campaign_id", 200);
  const campaign = await repository.getRewardCampaign(id);
  if (!campaign) throw new LoyaltyNotFoundError("Campaign was not found.");
  assertCampaignOpen(campaign, now());
  const currency = (await repository.getActiveProgram?.(tenant))?.currency;
  if (currency && !sameCurrency(campaign, currency)) throw new LoyaltyConflictError(`This campaign is for ${campaign.currency || "VND"} stores.`);
  return repository.joinRewardCampaign(tenant, id, now().toISOString());
}

/**
 * Giải "points" được trả ngay: cộng điểm và đánh dấu đã nhận, nhân viên không phải giao tay.
 * Idempotent nên quay lại cùng idempotency_key sẽ hoàn tất nếu lần trước đứt giữa chừng.
 */
async function settleSpin({ repository, tenant, outcome, now }) {
  const points = prizePoints(outcome.result);
  if (!points) return outcome;
  await claimReward({ repository, tenant, resultId: outcome.result.id, input: { claim_note: "Points added automatically." }, now });
  return { ...outcome, points_awarded: points, balance: await repository.getBalance(tenant, outcome.result.customer_ref) };
}

export async function spinRewardWorld({ repository, tenant, input, now = () => new Date(), random = secureRandom }) {
  const campaignId = requireNonEmpty(input.campaign_id, "campaign_id", 200);
  const customerRef = requireNonEmpty(input.customer_ref, "customer_ref", 200);
  const idempotencyKey = requireNonEmpty(input.idempotency_key, "idempotency_key", 200);
  const game = normalizeGame(input.game);
  const replay = await repository.findSpinResultByIdempotency(tenant, idempotencyKey);
  if (replay) return settleSpin({ repository, tenant, outcome: { result: replay, replayed: true }, now });
  const campaign = await repository.getRewardCampaign(campaignId);
  if (!campaign) throw new LoyaltyNotFoundError("Campaign was not found.");
  assertCampaignOpen(campaign, now());
  if (!await repository.findStoreCampaignJoin(tenant, campaignId)) throw new LoyaltyConflictError("Store has not joined this campaign.");
  const entitlement = await repository.findAvailableSpinEntitlement(tenant, campaignId, customerRef);
  if (!entitlement) throw new LoyaltyConflictError("Customer has no available spin.");
  const prizes = await repository.listAvailableCampaignPrizes(campaignId);
  const prize = pickWeightedPrize(prizes, random);
  const prizeSlotKey = Number(prize.max_wins) > 0
    ? `prize:${prize.id}:${prize.next_win_number}`
    : `entitlement:${entitlement.id}`;
  const outcome = await repository.createSpinResult({
    tenant, campaign_id: campaignId, customer_ref: customerRef, entitlement_id: entitlement.id,
    prize_id: prize.id, prize_name: prize.name, prize_type: prize.prize_type,
    prize_value_json: prize.value_json || "{}", prize_slot_key: prizeSlotKey, idempotency_key: idempotencyKey,
    status: prize.prize_type === "none" ? "no_win" : "won", game, spun_at: now().toISOString(),
  });
  return settleSpin({ repository, tenant, outcome, now });
}

export async function listCustomerRewards({ repository, tenant, customerRef }) {
  return { rewards: await repository.listCustomerWins(tenant, requireNonEmpty(customerRef, "customer_ref", 200)) };
}

export async function claimReward({ repository, tenant, resultId, input = {}, fulfillmentService, now = () => new Date() }) {
  const id = requireNonEmpty(resultId, "result_id", 200);
  const result = await repository.getSpinResultForTenant(tenant, id);
  if (!result) throw new LoyaltyNotFoundError("Winning result was not found.");
  if (result.status === "no_win") throw new LoyaltyConflictError("This spin has no prize to claim.");
  if (!["won", "claimed"].includes(result.status)) throw new LoyaltyConflictError("This prize cannot be claimed.");
  const note = String(input.claim_note || "").trim();
  if (note.length > 500) throw new LoyaltyValidationError("claim_note must not exceed 500 characters.");
  // Cộng điểm trước khi ghi "đã nhận": có phiếu nhận nghĩa là điểm đã vào sổ cái.
  const points = prizePoints(result);
  if (points) await repository.grantBonusPoints({ tenant, customerRef: result.customer_ref, points, key: `spin-prize:${id}`, note: result.prize_name, now: now() });
  const existing = await repository.findClaimByResult(id);
  if (existing) {
    if (points && result.status === "won") await repository.markSpinClaimed(id);
    if (fulfillmentService) return fulfillmentService({ repository, tenant, claim: existing, result, input, now });
    return { claim: existing, replayed: true };
  }
  const created = await repository.createRewardClaim({
    tenant, campaign_id: result.campaign_id, result_id: id, customer_ref: result.customer_ref,
    prize_id: result.prize_id, prize_name: result.prize_name, prize_type: result.prize_type,
    prize_value_json: result.prize_value_json || "{}", claim_note: note, claimed_at: now().toISOString(),
  });
  await repository.markSpinClaimed(id);
  if (fulfillmentService) return fulfillmentService({ repository, tenant, claim: created.claim, result, input, now });
  return created;
}
