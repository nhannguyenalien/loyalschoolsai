import { LoyaltyConflictError, LoyaltyValidationError } from "./errors.js";

export function assertCampaignOpen(campaign, at = new Date()) {
  if (!campaign || campaign.status !== "active") throw new LoyaltyConflictError("Campaign is not active.");
  const time = at.getTime();
  if (campaign.starts_at && new Date(campaign.starts_at).getTime() > time) throw new LoyaltyConflictError("Campaign has not started.");
  if (campaign.ends_at && new Date(campaign.ends_at).getTime() < time) throw new LoyaltyConflictError("Campaign has ended.");
}

export function secureRandom() {
  const value = new Uint32Array(1);
  globalThis.crypto.getRandomValues(value);
  return value[0] / 0x100000000;
}

export function pickWeightedPrize(prizes, random = secureRandom) {
  const eligible = prizes.filter(prize => prize.status === "active" && Number(prize.weight) > 0);
  const total = eligible.reduce((sum, prize) => sum + Number(prize.weight), 0);
  if (!Number.isFinite(total) || total <= 0) throw new LoyaltyConflictError("Campaign has no available prize.");
  const value = Number(random());
  if (!Number.isFinite(value) || value < 0 || value >= 1) throw new LoyaltyValidationError("Random source must return a value from 0 up to 1.");
  let cursor = value * total;
  for (const prize of eligible) {
    cursor -= Number(prize.weight);
    if (cursor < 0) return prize;
  }
  return eligible[eligible.length - 1];
}

/** Số điểm của một giải / kết quả loại "points". Trả 0 nếu là loại khác hoặc chưa cấu hình số điểm. */
export function prizePoints({ prize_type: type, prize_value_json: valueJson } = {}) {
  if (type !== "points") return 0;
  try {
    const points = Number(JSON.parse(valueJson || "{}")?.points);
    return Number.isSafeInteger(points) && points > 0 ? points : 0;
  } catch { return 0; }
}

export const SPIN_GAMES = new Set(["wheel", "cards", "dice", "slot"]);

/** Cách trình bày lượt chơi. Kết quả luôn do máy chủ quyết định, game chỉ khác về hiệu ứng. */
export function normalizeGame(value) {
  const game = String(value || "wheel").trim().toLowerCase();
  if (!SPIN_GAMES.has(game)) throw new LoyaltyValidationError("game must be wheel, cards, dice or slot.");
  return game;
}
