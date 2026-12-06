import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { GameError, sql, transaction } from "./db";
import { adminAlerts, adminOwner, cancelSchedule, emit, hasPendingWithdrawal, inbox, maintenance, markRead, removeDevice, requestWithdrawal, resolveWithdrawal, saveDevice, savePreferences, saveSchedule, unread } from "./alerts";
export { GameError } from "./db";
import { colors, drawFromHash, isColor, roundProofInput } from "./game";
import type { AdminState, Color, GameState, PlayerSummary, Prediction, Result, Round, Rules, Settings, Triplet } from "./game";

type RoundRow = {
  id: number;
  opens_at: number;
  closes_at: number;
  commitment: string;
  rules: string;
  seed: string;
  result: Color | null;
};
type PlayerRow = { balance: number; refill_at: number; username: string | null; created_at: number | null };
type ConfigRow = { data: string; revision: number };
const sessionMs = 8 * 60 * 60 * 1000;
const loginWindow = 10 * 60 * 1000;
const tokenFormat = /^[a-f0-9]{64}$/;
const playerSessionSeconds = 30 * 86_400;


const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");

async function config() {
  const row = await sql("SELECT data, revision FROM config WHERE id = 1").get() as ConfigRow;
  return { settings: JSON.parse(row.data) as Settings, revision: row.revision };
}

async function latestRound() {
  return await sql("SELECT * FROM rounds ORDER BY id DESC LIMIT 1").get() as RoundRow | undefined;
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

async function settle(row: RoundRow) {
  const round = publicRound(row);
  const input = roundProofInput(round, row.seed);
  let result: Color | null = null;
  for (let attempt = 0; result === null; attempt++) {
    result = drawFromHash(hash(`draw:${input}:${attempt}`), round.rules.weights);
  }
  const payout = round.rules.payouts[colors.indexOf(result)];
  await sql(`UPDATE predictions SET reward = CASE WHEN color = ? THEN stake * ? / 10 ELSE 0 END
       WHERE round_id = ?`).run(result, payout, round.id);
  await sql(`UPDATE players SET balance = balance + (
         SELECT reward FROM predictions WHERE player_id = players.id AND round_id = ?
       ) WHERE id IN (SELECT player_id FROM predictions WHERE round_id = ? AND reward > 0)`)
    .run(round.id, round.id);
  await sql("UPDATE rounds SET result = ? WHERE id = ?").run(result, round.id);
  const now = Date.now();
  for (const entry of await sql("SELECT player_id, reward FROM predictions WHERE round_id = ?").all(round.id)) {
    await emit(`round:${round.id}:${entry.player_id}`, String(entry.player_id), "round", `Round #${round.id} settled`,
      entry.reward ? `${result} won. Your payout was ${entry.reward} CR.` : `${result} won this round.`, now);
  }
}

export async function settleExpiredRound() {
  const latest = await latestRound();
  if (latest?.result !== null || latest.closes_at > Date.now()) return;
  await transaction(async () => {
    const current = await latestRound();
    if (current?.result === null && current.closes_at <= Date.now()) await settle(current);
  });
}

async function advance(latest: RoundRow | undefined, settings: Settings, now: number): Promise<Round | null> {
  if (latest?.result === null && latest.closes_at > now) return publicRound(latest);
  if (latest?.result === null) await settle(latest);
  if (settings.paused || await maintenance(now)) return null;

  const { weights, payouts, minStake, maxStake } = settings;
  const round = {
    id: (latest?.id ?? 1000) + 1,
    opensAt: now,
    closesAt: now + settings.roundSeconds * 1000,
    rules: { weights, payouts, minStake, maxStake },
  };
  const seed = token();
  const commitment = hash(roundProofInput(round, seed));
  await sql(`INSERT INTO rounds (id, opens_at, closes_at, seed, commitment, rules)
       VALUES (?, ?, ?, ?, ?, ?)`).run(round.id, round.opensAt, round.closesAt, seed, commitment, JSON.stringify(round.rules));
  return { ...round, commitment };
}

async function lookupPlayer(id: string | undefined) {
  return id ? await sql(`SELECT p.balance, p.refill_at, a.username, a.created_at FROM players p
    LEFT JOIN player_accounts a ON a.owner = p.id WHERE p.id = ?`).get(id) as PlayerRow | undefined : undefined;
}

async function playerId(cookie: string | undefined) {
  if (!cookie || !tokenFormat.test(cookie)) return undefined;
  const key = hash(cookie);
  const session = await sql("SELECT owner FROM player_sessions WHERE id = ? AND expires > ?").get(key, Date.now());
  if (session) return String(session.owner);
  return await sql("SELECT 1 FROM player_accounts WHERE owner = ?").get(key) ? undefined : key;
}

async function state(id: string, player: PlayerRow, settings: Settings, round: Round | null, now: number): Promise<GameState> {
  const past = await sql("SELECT * FROM rounds WHERE result IS NOT NULL ORDER BY id DESC LIMIT 12").all() as RoundRow[];
  const predictions = await sql(`SELECT p.round_id AS "roundId", p.color, p.stake, p.reward, r.result
    FROM predictions p JOIN rounds r ON p.round_id = r.id WHERE p.player_id = ? ORDER BY p.round_id DESC LIMIT 12`)
    .all(id) as unknown as Prediction[];
  return {
    now, round, predictions, tableName: settings.tableName, balance: player.balance,
    account: player.username && player.created_at !== null ? { username: player.username, createdAt: player.created_at } : null,
    unread: await unread(id), maintenance: await maintenance(now),
    canRefill: player.balance < (round?.rules.minStake ?? settings.minStake) && now >= player.refill_at && !(await hasPendingWithdrawal(id)),
    history: past.map((row): Result => ({ ...publicRound(row), result: row.result!, seed: row.seed })),
  };
}

export async function readGame(cookie: string | undefined) {
  const snapshot = await transaction(async () => {
    const id = await playerId(cookie);
    const now = Date.now();
    const player = await lookupPlayer(id);
    const latest = await latestRound();
    const { settings } = await config();
    if (!id || !player) return null;
    if (latest?.result === null && latest.closes_at > now) return await state(id, player, settings, publicRound(latest), now);
    if ((settings.paused || await maintenance(now)) && latest?.result !== null) return await state(id, player, settings, null, now);
    return null;
  }, false);
  if (snapshot) return { state: snapshot, playerToken: undefined, schedule: false };

  return transaction(async () => {
    const id = await playerId(cookie);
    const now = Date.now();
    const { settings } = await config();
    const latest = await latestRound();
    const schedule = latest?.result === null && latest.closes_at <= now;
    const round = await advance(latest, settings, now);
    const player = await lookupPlayer(id);
    if (id && player) return { state: await state(id, player, settings, round, now), playerToken: undefined, schedule };
    const playerToken = token();
    const newPlayerId = hash(playerToken);
    const newPlayer = { balance: settings.startingCredits, refill_at: 0, username: null, created_at: null };
    await sql("INSERT INTO players (id, balance) VALUES (?, ?)").run(newPlayerId, newPlayer.balance);
    return { state: await state(newPlayerId, newPlayer, settings, round, now), playerToken, schedule };
  });
}

async function requirePlayer(cookie: string | undefined) {
  const id = await playerId(cookie);
  const player = await lookupPlayer(id);
  if (!id || !player) throw new GameError(401, "Reload the table to start a player session.");
  return { id, player };
}

async function reserveAccountAttempt(username: string) {
  await transaction(async () => {
    const now = Date.now();
    await sql("DELETE FROM player_auth_attempts WHERE attempted_at <= ?").run(now - loginWindow);
    const attempts = (await sql(`SELECT count(*) AS total, sum(CASE WHEN username = ? THEN 1 ELSE 0 END) AS matching FROM player_auth_attempts`).get(username))!;
    if (Number(attempts.total) >= 100 || Number(attempts.matching) >= 8) {
      throw new GameError(429, "Too many account attempts. Try again in a few minutes.");
    }
    await sql("INSERT INTO player_auth_attempts VALUES (?, ?)").run(username, now);
  });
}

function passwordDigest(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function accountSignIn(cookie: string | undefined, body: Record<string, unknown>) {
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const { password } = body;
  const register = body.action === "account.register";
  if (!/^[a-z0-9_]{3,24}$/.test(username) || typeof password !== "string" || password.length < 12 || password.length > 128) {
    throw new GameError(400, "Use 3–24 letters, digits, or underscores for your username and at least 12 characters for your password.");
  }
  if (register && (await requirePlayer(cookie)).player.username) throw new GameError(409, "Sign out before creating another account.");
  await reserveAccountAttempt(username);
  const existing = await sql("SELECT owner, salt, password_hash FROM player_accounts WHERE username = ?").get(username);
  if (register && existing) throw new GameError(409, "That username is taken.");
  const salt = existing ? String(existing.salt) : randomBytes(16).toString("hex");
  const derived = await passwordDigest(password, salt);
  if (!register && (!existing || !timingSafeEqual(derived, Buffer.from(String(existing.password_hash), "hex")))) {
    throw new GameError(401, "The username or password is incorrect.");
  }

  return transaction(async () => {
    const now = Date.now();
    let owner = String(existing?.owner ?? "");
    if (register) {
      const { id, player } = await requirePlayer(cookie);
      if (player.username) throw new GameError(409, "This browser session already has an account.");
      const created = await sql(`INSERT INTO player_accounts(owner, username, password_hash, salt, created_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(id, username, derived.toString("hex"), salt, now);
      if (!created.changes) throw new GameError(409, "That username is taken.");
      owner = id;
    }
    const accountToken = token();
    await endPlayerSession(cookie);
    await sql("DELETE FROM player_sessions WHERE expires <= ?").run(now);
    await sql("INSERT INTO player_sessions VALUES (?, ?, ?)").run(hash(accountToken), owner, now + playerSessionSeconds * 1000);
    await sql("DELETE FROM player_auth_attempts WHERE username = ?").run(username);
    return { accountToken, maxAge: playerSessionSeconds };
  });
}

export async function endPlayerSession(cookie: string | undefined) {
  if (cookie && tokenFormat.test(cookie)) await sql("DELETE FROM player_sessions WHERE id = ?").run(hash(cookie));
}

export async function predict(cookie: string | undefined, body: Record<string, unknown>) {
  const { color, stake, roundId } = body;
  if (!isColor(color) || !integer(stake, 1, 10_000) || !integer(roundId, 1, Number.MAX_SAFE_INTEGER)) {
    throw new GameError(400, "Choose a color and enter a valid stake.");
  }
  return transaction(async () => {
    const now = Date.now();
    const { id, player } = await requirePlayer(cookie);
    const existing = await sql("SELECT color, stake FROM predictions WHERE player_id = ? AND round_id = ?").get(id, roundId);
    const latest = await latestRound();
    const { settings } = await config();
    if (existing) {
      if (existing.color !== color || existing.stake !== stake) throw new GameError(409, "Your prediction for this round is already locked.");
      const round = await advance(latest, settings, now);
      return await state(id, (await lookupPlayer(id))!, settings, round, now);
    }
    if (latest?.id !== roundId || latest.result !== null || latest.closes_at <= now) {
      throw new GameError(409, "That round has closed. Choose a color for the next round.");
    }
    if (await maintenance(now)) throw new GameError(409, "Predictions are paused for maintenance.");
    const round = publicRound(latest);
    if (stake < round.rules.minStake || stake > round.rules.maxStake) throw new GameError(400, "That stake is outside the round limits.");
    if (stake > player.balance) throw new GameError(409, "You need more play credits for that stake.");
    await sql("INSERT INTO predictions (player_id, round_id, color, stake) VALUES (?, ?, ?, ?)").run(id, roundId, color, stake);
    await sql("UPDATE players SET balance = balance - ? WHERE id = ?").run(stake, id);
    await emit(`predict:${roundId}:${id}`, id, "round", "Prediction locked", `You staked ${stake} CR on ${color} in round #${roundId}.`, now, false);
    return await state(id, { ...player, balance: player.balance - stake }, settings, round, now);
  });
}

export async function refill(cookie: string | undefined) {
  return transaction(async () => {
    const now = Date.now();
    const { id } = await requirePlayer(cookie);
    const { settings } = await config();
    const round = await advance(await latestRound(), settings, now);
    const player = (await lookupPlayer(id))!;
    if (player.balance >= (round?.rules.minStake ?? settings.minStake) || now < player.refill_at || await hasPendingWithdrawal(id)) {
      throw new GameError(409, "Refills are available when your balance is below the minimum stake.");
    }
    const balance = Math.max(settings.startingCredits, round?.rules.minStake ?? settings.minStake);
    const refill_at = now + 60_000;
    await sql("UPDATE players SET balance = ?, refill_at = ? WHERE id = ?").run(balance, refill_at, id);
    await emit(`refill:${id}:${now}`, id, "wallet", "Play credits refilled", `Your available balance is ${balance} CR.`, now, false);
    return await state(id, { ...player, balance, refill_at }, settings, round, now);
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

async function requireAdmin(cookie: string | undefined) {
  const password = adminPassword();
  if (!password) throw new GameError(503, "Set ADMIN_PASSWORD in .env.local to enable the control room.");
  if (!cookie || !tokenFormat.test(cookie)) throw new GameError(401, "Enter the admin password to continue.");
  const id = adminId(cookie, password);
  if (!(await sql("SELECT 1 FROM admin_sessions WHERE id = ? AND expires > ?").get(id, Date.now()))) {
    throw new GameError(401, "Enter the admin password to continue.");
  }
  return id;
}

async function adminState(): Promise<AdminState> {
  const current = await config();
  const changes = await sql("SELECT revision, at FROM config_changes ORDER BY revision DESC LIMIT 5").all() as AdminState["changes"];
  return { ...current, changes };
}

export async function signIn(password: unknown) {
  const expected = adminPassword();
  if (!expected) throw new GameError(503, "Set ADMIN_PASSWORD in .env.local to enable the control room.");
  const result = await transaction(async () => {
    const now = Date.now();
    await sql("DELETE FROM login_failures WHERE attempted_at <= ?").run(now - loginWindow);
    const failures = (await sql("SELECT count(*) AS count FROM login_failures").get())!.count as number;
    if (failures >= 12) return new GameError(429, "Too many login attempts. Try again in a few minutes.");
    if (typeof password !== "string" || password.length > 256
      || !timingSafeEqual(Buffer.from(hash(password), "hex"), Buffer.from(hash(expected), "hex"))) {
      await sql("INSERT INTO login_failures VALUES (?)").run(now);
      return new GameError(401, "That admin password is incorrect.");
    }
    await sql("DELETE FROM login_failures").run();
    await sql("DELETE FROM admin_sessions WHERE expires <= ?").run(now);
    const adminToken = token();
    await sql("INSERT INTO admin_sessions (id, expires) VALUES (?, ?)").run(adminId(adminToken, expected), now + sessionMs);
    return { adminToken, maxAge: sessionMs / 1000, state: await adminState() };
  });
  if (result instanceof GameError) throw result;
  return result;
}

export async function readAdmin(cookie: string | undefined) {
  return transaction(async () => {
    await requireAdmin(cookie);
    return await adminState();
  }, false);
}

export async function saveAdmin(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(async () => {
    await requireAdmin(cookie);
    const settings = validateSettings(body.settings);
    const { revision, settings: previous } = await config();
    if (body.revision !== revision) throw new GameError(409, "Settings changed in another session. Reopen the control room to refresh them.");
    const next = revision + 1;
    await sql("UPDATE config SET data = ?, revision = ? WHERE id = 1").run(JSON.stringify(settings), next);
    const now = Date.now();
    await sql("INSERT INTO config_changes (revision, at) VALUES (?, ?)").run(next, now);
    if (previous.paused !== settings.paused) {
      await emit(`table:${next}`, null, "maintenance", settings.paused ? "Table pause scheduled" : "Table pause lifted",
        settings.paused ? "New rounds will pause after the current draw." : "Rounds can open outside scheduled maintenance.", now);
    }
    return await adminState();
  });
}

export async function signOut(cookie: string | undefined) {
  const password = adminPassword();
  if (password && cookie && tokenFormat.test(cookie)) {
    await sql("DELETE FROM admin_sessions WHERE id = ?").run(adminId(cookie, password));
  }
}

export async function playerAlerts(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(async () => {
    const { id } = await requirePlayer(cookie);
    switch (body.action) {
      case "alerts.read": return await inbox(id);
      case "alerts.seen": return await markRead(id, body.latest);
      case "alerts.preferences": return await savePreferences(id, body);
      case "alerts.subscribe": return await saveDevice(id, body.subscription);
      case "alerts.unsubscribe": return await removeDevice(id, body.endpoint);
      case "withdrawal.request": return await requestWithdrawal(id, body);
      default: throw new GameError(400, "Unknown notification action.");
    }
  }, body.action !== "alerts.read");
}

export async function manageAlerts(cookie: string | undefined, body: Record<string, unknown>) {
  return transaction(async () => {
    await requireAdmin(cookie);
    switch (body.action) {
      case "admin.alerts.read": return await adminAlerts();
      case "admin.alerts.schedule": await saveSchedule(body); break;
      case "admin.alerts.cancel": await cancelSchedule(body.id); break;
      case "admin.withdrawal.resolve": await resolveWithdrawal(body); break;
      case "admin.alerts.subscribe": return await saveDevice(adminOwner, body.subscription);
      case "admin.alerts.unsubscribe": return await removeDevice(adminOwner, body.endpoint);
      default: throw new GameError(400, "Unknown admin notification action.");
    }
    return await adminAlerts();
  }, body.action !== "admin.alerts.read");
}

export async function readPlayers(cookie: string | undefined, query: unknown): Promise<PlayerSummary[]> {
  return transaction(async () => {
    await requireAdmin(cookie);
    const search = typeof query === "string" ? query.trim().toLowerCase().slice(0, 24) : "";
    return await sql(`SELECT a.username, a.created_at AS "createdAt", p.balance,
      (SELECT count(*) FROM predictions WHERE player_id = a.owner) AS predictions
      FROM player_accounts a JOIN players p ON p.id = a.owner
      WHERE a.username LIKE ? ESCAPE '!' ORDER BY a.created_at DESC LIMIT 60`).all(`%${search.replace(/[!_%]/g, (char) => `!${char}`)}%`) as unknown as PlayerSummary[];
  }, false);
}
