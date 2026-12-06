import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GameError, sql, transaction } from "./db";
import { adminAlerts, adminOwner, cancelSchedule, emit, hasPendingWithdrawal, inbox, maintenance, markRead, removeDevice, requestWithdrawal, resolveWithdrawal, saveDevice, savePreferences, saveSchedule, unread } from "./alerts";
export { GameError } from "./db";
import { colors, drawFromHash, isColor, roundProofInput } from "./game";
import type { AdminState, Color, GameState, Prediction, Result, Round, Rules, Settings, Triplet } from "./game";

type RoundRow = {
  id: number;
  opens_at: number;
  closes_at: number;
  commitment: string;
  rules: string;
  seed: string;
  result: Color | null;
};
type PlayerRow = { balance: number; refill_at: number };
type ConfigRow = { data: string; revision: number };
const sessionMs = 8 * 60 * 60 * 1000;
const loginWindow = 10 * 60 * 1000;
const tokenFormat = /^[a-f0-9]{64}$/;


const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");

function config() {
  const row = sql("SELECT data, revision FROM config WHERE id = 1").get() as ConfigRow;
  return { settings: JSON.parse(row.data) as Settings, revision: row.revision };
}

function latestRound() {
  return sql("SELECT * FROM rounds ORDER BY id DESC LIMIT 1").get() as RoundRow | undefined;
}

function publicRound(row: RoundRow): Round {
  return {
    id: row.id,
    opensAt: row.opens_at,
    closesAt: row.closes_at,
    commitment: row.commitment,
    rules: JSON.parse(row.rules) as Rules,
  };
}

function settle(row: RoundRow) {
  const round = publicRound(row);
  const input = roundProofInput(round, row.seed);
  let result: Color | null = null;
  for (let attempt = 0; result === null; attempt++) {
    result = drawFromHash(hash(`draw:${input}:${attempt}`), round.rules.weights);
  }
  const payout = round.rules.payouts[colors.indexOf(result)];
  sql(`UPDATE predictions SET reward = CASE WHEN color = ? THEN stake * ? / 10 ELSE 0 END
       WHERE round_id = ?`).run(result, payout, round.id);
  sql(`UPDATE players SET balance = balance + (
         SELECT reward FROM predictions WHERE player_id = players.id AND round_id = ?
       ) WHERE id IN (SELECT player_id FROM predictions WHERE round_id = ? AND reward > 0)`)
    .run(round.id, round.id);
  sql("UPDATE rounds SET result = ? WHERE id = ?").run(result, round.id);
  const now = Date.now();
  for (const entry of sql("SELECT player_id, reward FROM predictions WHERE round_id = ?").all(round.id)) {
    emit(`round:${round.id}:${entry.player_id}`, String(entry.player_id), "round", `Round #${round.id} settled`,
      entry.reward ? `${result} won. Your payout was ${entry.reward} CR.` : `${result} won this round.`, now);
  }
}

export function settleExpiredRound() {
  const latest = latestRound();
  if (latest?.result !== null || latest.closes_at > Date.now()) return;
  transaction(() => {
    const current = latestRound();
    if (current?.result === null && current.closes_at <= Date.now()) settle(current);
  });
}

function advance(latest: RoundRow | undefined, settings: Settings, now: number): Round | null {
  if (latest?.result === null && latest.closes_at > now) return publicRound(latest);
  if (latest?.result === null) settle(latest);
  if (settings.paused || maintenance(now)) return null;

  const { weights, payouts, minStake, maxStake } = settings;
  const round = {
    id: (latest?.id ?? 1000) + 1,
    opensAt: now,
    closesAt: now + settings.roundSeconds * 1000,
    rules: { weights, payouts, minStake, maxStake },
  };
  const seed = token();
  const commitment = hash(roundProofInput(round, seed));
  sql(`INSERT INTO rounds (id, opens_at, closes_at, seed, commitment, rules)
       VALUES (?, ?, ?, ?, ?, ?)`).run(round.id, round.opensAt, round.closesAt, seed, commitment, JSON.stringify(round.rules));
  return { ...round, commitment };
}

function lookupPlayer(id: string | undefined) {
  return id ? sql("SELECT balance, refill_at FROM players WHERE id = ?").get(id) as PlayerRow | undefined : undefined;
}

function state(id: string, player: PlayerRow, settings: Settings, round: Round | null, now: number): GameState {
  const past = sql("SELECT * FROM rounds WHERE result IS NOT NULL ORDER BY id DESC LIMIT 12").all() as RoundRow[];
  const predictions = sql(`SELECT p.round_id AS roundId, p.color, p.stake, p.reward, r.result
    FROM predictions p JOIN rounds r ON p.round_id = r.id WHERE p.player_id = ? ORDER BY p.round_id DESC LIMIT 12`)
    .all(id) as unknown as Prediction[];
  return {
    now, round, predictions, tableName: settings.tableName, balance: player.balance,
    unread: unread(id), maintenance: maintenance(now),
    canRefill: player.balance < (round?.rules.minStake ?? settings.minStake) && now >= player.refill_at && !hasPendingWithdrawal(id),
    history: past.map((row): Result => ({ ...publicRound(row), result: row.result!, seed: row.seed })),
  };
}

export function readGame(cookie: string | undefined) {
  const id = cookie && tokenFormat.test(cookie) ? hash(cookie) : undefined;
  const snapshot = transaction(() => {
    const now = Date.now();
    const player = lookupPlayer(id);
    const latest = latestRound();
    const { settings } = config();
    if (!id || !player) return null;
    if (latest?.result === null && latest.closes_at > now) return state(id, player, settings, publicRound(latest), now);
    if ((settings.paused || maintenance(now)) && latest?.result !== null) return state(id, player, settings, null, now);
    return null;
  }, false);
  if (snapshot) return { state: snapshot, playerToken: undefined };

  return transaction(() => {
    const now = Date.now();
    const { settings } = config();
    const round = advance(latestRound(), settings, now);
    const player = lookupPlayer(id);
    if (id && player) return { state: state(id, player, settings, round, now), playerToken: undefined };
    const playerToken = token();
    const playerId = hash(playerToken);
    const newPlayer = { balance: settings.startingCredits, refill_at: 0 };
    sql("INSERT INTO players (id, balance) VALUES (?, ?)").run(playerId, newPlayer.balance);
    return { state: state(playerId, newPlayer, settings, round, now), playerToken };
  });
}

function requirePlayer(cookie: string | undefined) {
  const id = cookie && tokenFormat.test(cookie) ? hash(cookie) : undefined;
  const player = lookupPlayer(id);
  if (!id || !player) throw new GameError(401, "Reload the table to start a player session.");
  return { id, player };
}

export function predict(cookie: string | undefined, body: Record<string, unknown>) {
  const { color, stake, roundId } = body;
  if (!isColor(color) || !integer(stake, 1, 10_000) || !integer(roundId, 1, Number.MAX_SAFE_INTEGER)) {
    throw new GameError(400, "Choose a color and enter a valid stake.");
  }
  return transaction(() => {
    const now = Date.now();
    const { id, player } = requirePlayer(cookie);
    const existing = sql("SELECT color, stake FROM predictions WHERE player_id = ? AND round_id = ?").get(id, roundId);
    const latest = latestRound();
    const { settings } = config();
    if (existing) {
      if (existing.color !== color || existing.stake !== stake) throw new GameError(409, "Your prediction for this round is already locked.");
      const round = advance(latest, settings, now);
      return state(id, lookupPlayer(id)!, settings, round, now);
    }
    if (latest?.id !== roundId || latest.result !== null || latest.closes_at <= now) {
      throw new GameError(409, "That round has closed. Choose a color for the next round.");
    }
    if (maintenance(now)) throw new GameError(409, "Predictions are paused for maintenance.");
    const round = publicRound(latest);
    if (stake < round.rules.minStake || stake > round.rules.maxStake) throw new GameError(400, "That stake is outside the round limits.");
    if (stake > player.balance) throw new GameError(409, "You need more play credits for that stake.");
    sql("INSERT INTO predictions (player_id, round_id, color, stake) VALUES (?, ?, ?, ?)").run(id, roundId, color, stake);
    sql("UPDATE players SET balance = balance - ? WHERE id = ?").run(stake, id);
    emit(`predict:${roundId}:${id}`, id, "round", "Prediction locked", `You staked ${stake} CR on ${color} in round #${roundId}.`, now, false);
    return state(id, { ...player, balance: player.balance - stake }, settings, round, now);
  });
}

export function refill(cookie: string | undefined) {
  return transaction(() => {
    const now = Date.now();
    const { id } = requirePlayer(cookie);
    const { settings } = config();
    const round = advance(latestRound(), settings, now);
    const player = lookupPlayer(id)!;
    if (player.balance >= (round?.rules.minStake ?? settings.minStake) || now < player.refill_at || hasPendingWithdrawal(id)) {
      throw new GameError(409, "Refills are available when your balance is below the minimum stake.");
    }
    const balance = Math.max(settings.startingCredits, round?.rules.minStake ?? settings.minStake);
    const refill_at = now + 60_000;
    sql("UPDATE players SET balance = ?, refill_at = ? WHERE id = ?").run(balance, refill_at, id);
    emit(`refill:${id}:${now}`, id, "wallet", "Play credits refilled", `Your available balance is ${balance} CR.`, now, false);
    return state(id, { balance, refill_at }, settings, round, now);
  });
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function triplet(value: unknown, min: number, max: number): value is Triplet {
  return Array.isArray(value) && value.length === 3 && value.every((entry) => integer(entry, min, max));
}

function validateSettings(value: unknown): Settings {
  if (!value || typeof value !== "object") throw new GameError(400, "Enter valid table settings.");
  const { tableName, roundSeconds, startingCredits, minStake, maxStake, weights, payouts, paused } = value as Record<string, unknown>;
  if (typeof tableName !== "string" || tableName.trim().length < 1 || tableName.trim().length > 36 || /[\u0000-\u001f\u007f]/.test(tableName)
    || !integer(roundSeconds, 10, 180) || !integer(minStake, 1, 10_000) || !integer(maxStake, minStake, 10_000)
    || !integer(startingCredits, minStake, 100_000) || !triplet(weights, 1, 98) || weights.reduce((a, b) => a + b, 0) !== 100
    || !triplet(payouts, 10, 250) || typeof paused !== "boolean") {
    throw new GameError(400, "Check the table settings and make sure all three odds add up to 100%.");
  }
  return { tableName: tableName.trim(), roundSeconds, startingCredits, minStake, maxStake, weights, payouts, paused };
}

function adminPassword() {
  const value = process.env.ADMIN_PASSWORD;
  return value && value.length >= 24 && value.length <= 256 ? value : undefined;
}

function adminId(cookie: string, password: string) {
  return createHmac("sha256", password).update(`chroma-admin:${cookie}`).digest("hex");
}

function requireAdmin(cookie: string | undefined) {
  const password = adminPassword();
  if (!password) throw new GameError(503, "Set ADMIN_PASSWORD in .env.local to enable the control room.");
  if (!cookie || !tokenFormat.test(cookie)) throw new GameError(401, "Enter the admin password to continue.");
  const id = adminId(cookie, password);
  if (!sql("SELECT 1 FROM admin_sessions WHERE id = ? AND expires > ?").get(id, Date.now())) {
    throw new GameError(401, "Enter the admin password to continue.");
  }
  return id;
}

function adminState(): AdminState {
  const changes = sql("SELECT revision, at FROM config_changes ORDER BY revision DESC LIMIT 5").all() as AdminState["changes"];
  return { ...config(), changes };
}

export function signIn(password: unknown) {
  const expected = adminPassword();
  if (!expected) throw new GameError(503, "Set ADMIN_PASSWORD in .env.local to enable the control room.");
  const result = transaction(() => {
    const now = Date.now();
    sql("DELETE FROM login_failures WHERE attempted_at <= ?").run(now - loginWindow);
    const failures = sql("SELECT count(*) AS count FROM login_failures").get()!.count as number;
    if (failures >= 12) return new GameError(429, "Too many login attempts. Try again in a few minutes.");
    if (typeof password !== "string" || password.length > 256
      || !timingSafeEqual(Buffer.from(hash(password), "hex"), Buffer.from(hash(expected), "hex"))) {
      sql("INSERT INTO login_failures VALUES (?)").run(now);
      return new GameError(401, "That admin password is incorrect.");
    }
    sql("DELETE FROM login_failures").run();
    sql("DELETE FROM admin_sessions WHERE expires <= ?").run(now);
    const adminToken = token();
    sql("INSERT INTO admin_sessions (id, expires) VALUES (?, ?)").run(adminId(adminToken, expected), now + sessionMs);
    return { adminToken, maxAge: sessionMs / 1000, state: adminState() };
  });
  if (result instanceof GameError) throw result;
  return result;
}

export function readAdmin(cookie: string | undefined) {
  return transaction(() => {
    requireAdmin(cookie);
    return adminState();
  }, false);
}

export function saveAdmin(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(() => {
    requireAdmin(cookie);
    const settings = validateSettings(body.settings);
    const { revision, settings: previous } = config();
    if (body.revision !== revision) throw new GameError(409, "Settings changed in another session. Reopen the control room to refresh them.");
    const next = revision + 1;
    sql("UPDATE config SET data = ?, revision = ? WHERE id = 1").run(JSON.stringify(settings), next);
    const now = Date.now();
    sql("INSERT INTO config_changes (revision, at) VALUES (?, ?)").run(next, now);
    if (previous.paused !== settings.paused) {
      emit(`table:${next}`, null, "maintenance", settings.paused ? "Table pause scheduled" : "Table pause lifted",
        settings.paused ? "New rounds will pause after the current draw." : "Rounds can open outside scheduled maintenance.", now);
    }
    return adminState();
  });
}

export function signOut(cookie: string | undefined) {
  const password = adminPassword();
  if (password && cookie && tokenFormat.test(cookie)) {
    sql("DELETE FROM admin_sessions WHERE id = ?").run(adminId(cookie, password));
  }
}

export function playerAlerts(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(() => {
    const { id } = requirePlayer(cookie);
    switch (body.action) {
      case "alerts.read": return inbox(id);
      case "alerts.seen": return markRead(id, body.latest);
      case "alerts.preferences": return savePreferences(id, body);
      case "alerts.subscribe": return saveDevice(id, body.subscription);
      case "alerts.unsubscribe": return removeDevice(id, body.endpoint);
      case "withdrawal.request": return requestWithdrawal(id, body);
      default: throw new GameError(400, "Unknown notification action.");
    }
  }, body.action !== "alerts.read");
}

export function manageAlerts(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(() => {
    requireAdmin(cookie);
    switch (body.action) {
      case "admin.alerts.read": return adminAlerts();
      case "admin.alerts.schedule": saveSchedule(body); break;
      case "admin.alerts.cancel": cancelSchedule(body.id); break;
      case "admin.withdrawal.resolve": resolveWithdrawal(body); break;
      case "admin.alerts.subscribe": return saveDevice(adminOwner, body.subscription);
      case "admin.alerts.unsubscribe": return removeDevice(adminOwner, body.endpoint);
      default: throw new GameError(400, "Unknown admin notification action.");
    }
    return adminAlerts();
  }, body.action !== "admin.alerts.read");
}
