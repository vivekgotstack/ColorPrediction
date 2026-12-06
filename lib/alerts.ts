import { createHash } from "node:crypto";
import { GameError, sql, transaction } from "./db";
import type { AdminAlerts, AlertItem, AlertKind, AlertSchedule, InboxState, Withdrawal } from "./game";

export const adminOwner = "@admin";
const maxScheduleMs = 90 * 86_400_000;
const withdrawalFields = `id, amount, status, created_at AS "createdAt", resolved_at AS "resolvedAt"`;
const scheduleFields = `id, kind, title, body, starts_at AS "startsAt", ends_at AS "endsAt", status`;

function number(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function pushConfig() {
  const { PUSH_PUBLIC_KEY: publicKey, PUSH_PRIVATE_KEY: privateKey, PUSH_SUBJECT: subject } = process.env;
  if (publicKey && /^[\w-]{87}$/.test(publicKey) && privateKey && /^[\w-]{43}$/.test(privateKey)
    && subject && /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) return { publicKey, privateKey, subject };
  return null;
}

export async function emit(key: string, owner: string | null, kind: AlertKind, title: string, body: string, now: number, push = true) {
  const added = await sql(`INSERT INTO alerts(event_key, owner, kind, title, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING RETURNING id`).get(key, owner, kind, title, body, now);
  if (!added || !push) return;
  await sql(`INSERT INTO push_jobs(alert_id, device_id, next_at)
       SELECT ?, d.id, ? FROM push_devices d LEFT JOIN alert_profiles p ON p.owner = d.owner
       WHERE ((CAST(? AS TEXT) IS NULL AND (d.owner <> '@admin' OR ? = 'maintenance')) OR d.owner = ?)
       AND (? <> 'round' OR p.rounds = 1) AND (? <> 'newsletter' OR p.newsletters = 1)`)
    .run(added.id, now, owner, kind, owner, kind, kind);
}

async function profile(owner: string) {
  const row = await sql("SELECT seen, rounds, newsletters FROM alert_profiles WHERE owner = ?").get(owner);
  return { seen: Number(row?.seen ?? 0), rounds: row?.rounds === 1, newsletters: row?.newsletters === 1 };
}

const audience = "(owner = ? OR owner IS NULL) AND (kind <> 'newsletter' OR ? = 1)";

export async function unread(owner: string) {
  const preferences = await profile(owner);
  return Number((await sql(`SELECT count(*) AS total FROM alerts WHERE ${audience} AND id > ?`)
    .get(owner, Number(preferences.newsletters), preferences.seen))?.total ?? 0);
}

export async function inbox(owner: string): Promise<InboxState> {
  const preferences = await profile(owner);
  const alerts = await sql(`SELECT id, kind, title, body, created_at AS "createdAt" FROM alerts WHERE ${audience}
    ORDER BY id DESC LIMIT 40`).all(owner, Number(preferences.newsletters)) as unknown as AlertItem[];
  const withdrawals = await sql(`SELECT ${withdrawalFields} FROM withdrawals WHERE owner = ? ORDER BY id DESC LIMIT 12`)
    .all(owner) as unknown as Withdrawal[];
  return { ...preferences, alerts, withdrawals, pushKey: pushConfig()?.publicKey ?? null };
}

export async function savePreferences(owner: string, body: Record<string, unknown>) {
  if (typeof body.rounds !== "boolean" || typeof body.newsletters !== "boolean") throw new GameError(400, "Choose valid alert preferences.");
  await sql(`INSERT INTO alert_profiles(owner, rounds, newsletters) VALUES (?, ?, ?)
       ON CONFLICT(owner) DO UPDATE SET rounds = excluded.rounds, newsletters = excluded.newsletters`)
    .run(owner, Number(body.rounds), Number(body.newsletters));
  return await inbox(owner);
}

export async function markRead(owner: string, latest: unknown) {
  if (!number(latest, 0)) throw new GameError(400, "Choose a valid notification.");
  const preferences = await profile(owner);
  const visible = (await sql(`SELECT coalesce(max(id), 0) AS last FROM alerts WHERE ${audience} AND id <= ?`)
    .get(owner, Number(preferences.newsletters), latest))!;
  await sql(`INSERT INTO alert_profiles(owner, seen) VALUES (?, ?)
       ON CONFLICT(owner) DO UPDATE SET seen = CASE WHEN alert_profiles.seen > excluded.seen THEN alert_profiles.seen ELSE excluded.seen END`).run(owner, Number(visible.last));
  return await inbox(owner);
}

function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1800) return false;
  try {
    const url = new URL(value);
    const allowed = url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com"
      || url.hostname === "web.push.apple.com" || url.hostname.endsWith(".push.apple.com")
      || url.hostname.endsWith(".notify.windows.com");
    return allowed && url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function deviceId(endpoint: string) {
  return createHash("sha256").update(endpoint).digest("hex");
}

export function adminDeviceBinding() {
  return createHash("sha256").update(`chroma-admin-device:${process.env.ADMIN_PASSWORD ?? ""}`).digest("hex");
}

export async function saveDevice(owner: string, value: unknown) {
  if (!pushConfig()) throw new GameError(503, "Mobile delivery is unavailable on this table.");
  if (!value || typeof value !== "object") throw new GameError(400, "A browser subscription is required.");
  const { endpoint, keys } = value as Record<string, unknown>;
  if (!validEndpoint(endpoint) || !keys || typeof keys !== "object") throw new GameError(400, "Unsupported push subscription.");
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (typeof p256dh !== "string" || !/^[\w-]{87}$/.test(p256dh) || Buffer.from(p256dh, "base64url")[0] !== 4
    || typeof auth !== "string" || !/^[\w-]{22}$/.test(auth)) throw new GameError(400, "The browser subscription keys are invalid.");
  const id = deviceId(endpoint);
  const existing = await sql("SELECT owner FROM push_devices WHERE id = ?").get(id);
  // The same browser install can subscribe to different audiences using separate endpoints.
  if (existing && existing.owner !== owner) throw new GameError(409, "This installation belongs to another alert session. Turn off its existing alerts first.");
  if (!existing && Number((await sql("SELECT count(*) AS count FROM push_devices WHERE owner = ?").get(owner))?.count) >= 8) {
    throw new GameError(409, "Remove an existing device before registering another.");
  }
  await sql(`INSERT INTO push_devices(id, owner, endpoint, p256dh, auth, created_at, binding) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, binding = excluded.binding`)
    .run(id, owner, endpoint, p256dh, auth, Date.now(), owner === adminOwner ? adminDeviceBinding() : null);
  return { ok: true };
}

export async function removeDevice(owner: string, value: unknown) {
  if (!validEndpoint(value)) throw new GameError(400, "Unsupported push subscription.");
  await sql("DELETE FROM push_devices WHERE owner = ? AND id = ?").run(owner, deviceId(value));
  return { ok: true };
}

export async function hasPendingWithdrawal(owner: string) {
  return !!(await sql("SELECT 1 FROM withdrawals WHERE owner = ? AND status = 'pending'").get(owner));
}

export async function requestWithdrawal(owner: string, body: Record<string, unknown>) {
  const { amount, requestKey } = body;
  if (!number(amount, 1, 100_000) || typeof requestKey !== "string" || !/^[a-f0-9-]{36}$/.test(requestKey)) {
    throw new GameError(400, "Enter a play-credit amount from 1 to 100,000.");
  }
  const existing = await sql("SELECT amount FROM withdrawals WHERE owner = ? AND request_key = ?").get(owner, requestKey);
  if (existing) {
    if (existing.amount !== amount) throw new GameError(409, "This request was already submitted with a different amount.");
    return await inbox(owner);
  }
  if (await hasPendingWithdrawal(owner)) throw new GameError(409, "You already have a request awaiting review.");
  if (!(await sql("UPDATE players SET balance = balance - ? WHERE id = ? AND balance >= ?").run(amount, owner, amount)).changes) {
    throw new GameError(409, "Your available play-credit balance is too low.");
  }
  const now = Date.now();
  const { id } = (await sql("INSERT INTO withdrawals(owner, request_key, amount, created_at) VALUES (?, ?, ?, ?) RETURNING id")
    .get(owner, requestKey, amount, now))!;
  await emit(`withdrawal:${id}:requested`, owner, "withdrawal", "Withdrawal requested", `Demo request #${id} for ${amount} CR is awaiting review.`, now);
  await emit(`withdrawal:${id}:admin`, adminOwner, "withdrawal", "Withdrawal awaiting review", `Demo request #${id} for ${amount} CR is ready to review.`, now);
  return await inbox(owner);
}

export async function resolveWithdrawal(body: Record<string, unknown>) {
  const { id, decision } = body;
  if (!number(id, 1) || (decision !== "approved" && decision !== "declined")) throw new GameError(400, "Choose a valid withdrawal decision.");
  const entry = await sql("SELECT owner, status, amount FROM withdrawals WHERE id = ?").get(id);
  if (!entry) throw new GameError(404, "Withdrawal request not found.");
  if (entry.status === decision) return;
  if (entry.status !== "pending") throw new GameError(409, "This withdrawal was already reviewed.");
  const owner = String(entry.owner);
  const amount = Number(entry.amount);
  const now = Date.now();
  await sql("UPDATE withdrawals SET status = ?, resolved_at = ? WHERE id = ?").run(decision, now, id);
  if (decision === "declined") await sql("UPDATE players SET balance = balance + ? WHERE id = ?").run(amount, owner);
  await emit(`withdrawal:${id}:resolved`, owner, "withdrawal", `Withdrawal ${decision}`, decision === "approved"
    ? `Demo request #${id} for ${amount} CR was approved.` : `Demo request #${id} was declined and ${amount} CR returned to your balance.`, now);
}

export async function maintenance(now: number) {
  const active = await sql(`SELECT title, ends_at AS "endsAt" FROM alert_schedules WHERE kind = 'maintenance'
    AND status IN ('scheduled','active') AND starts_at <= ? AND ends_at > ? LIMIT 1`)
    .get(now, now) as { title: string; endsAt: number } | undefined;
  return active ?? null;
}

export async function saveSchedule(value: Record<string, unknown>) {
  const { kind, title, body, startsAt, durationMinutes } = value;
  const now = Date.now();
  const start = startsAt === null ? now : startsAt;
  if ((kind !== "newsletter" && kind !== "maintenance") || typeof title !== "string" || !title.trim() || title.trim().length > 65
    || typeof body !== "string" || !body.trim() || body.trim().length > 400 || !number(start, now - 30_000, now + maxScheduleMs)
    || (kind === "maintenance" && !number(durationMinutes, 1, 1440))) {
    throw new GameError(400, "Enter a title, a message, and valid schedule times.");
  }
  const endsAt = kind === "maintenance" ? start + Number(durationMinutes) * 60_000 : null;
  if (kind === "maintenance" && await sql(`SELECT 1 FROM alert_schedules WHERE kind = 'maintenance' AND status IN ('scheduled','active')
    AND starts_at < ? AND ends_at > ?`).get(endsAt, start)) throw new GameError(409, "That break overlaps an existing maintenance window.");
  await sql("INSERT INTO alert_schedules(kind, title, body, starts_at, ends_at) VALUES (?, ?, ?, ?, ?)")
    .run(kind, title.trim(), body.trim(), start, endsAt);
  await publishDue(now);
}

export async function cancelSchedule(id: unknown) {
  if (!number(id, 1)) throw new GameError(400, "Choose a valid schedule.");
  if (!(await sql("UPDATE alert_schedules SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'").run(id)).changes) {
    throw new GameError(409, "Only a scheduled message or break can be cancelled.");
  }
  const item = (await sql("SELECT kind, title, reminded FROM alert_schedules WHERE id = ?").get(id))!;
  if (item.kind === "maintenance" && item.reminded === 1) {
    await emit(`schedule:${id}:cancelled`, null, "maintenance", "Maintenance cancelled", String(item.title), Date.now());
  }
}

async function publishDue(now: number) {
  const rows = await sql(`SELECT ${scheduleFields}, reminded FROM alert_schedules WHERE
    (status = 'scheduled' AND (starts_at <= ? OR (kind = 'maintenance' AND reminded = 0 AND starts_at <= ?)))
    OR (status = 'active' AND ends_at <= ?) ORDER BY starts_at LIMIT 50`)
    .all(now, now + 300_000, now) as unknown as (AlertSchedule & { reminded: number })[];
  for (const entry of rows) {
    const key = `schedule:${entry.id}`;
    if (entry.kind === "newsletter") {
      await emit(`${key}:publish`, null, "newsletter", entry.title, entry.body, now);
      await sql("UPDATE alert_schedules SET status = 'done' WHERE id = ?").run(entry.id);
    } else if (entry.endsAt! <= now) {
      if (entry.status === "active" || entry.reminded) await emit(`${key}:end`, null, "maintenance", "Maintenance ended", entry.title, now);
      await sql("UPDATE alert_schedules SET status = 'done' WHERE id = ?").run(entry.id);
    } else if (entry.startsAt <= now) {
      await emit(`${key}:start`, null, "maintenance", entry.title, entry.body, now);
      await sql("UPDATE alert_schedules SET status = 'active' WHERE id = ?").run(entry.id);
    } else {
      await emit(`${key}:reminder`, null, "maintenance", "Maintenance starts within 5 minutes", entry.title, now);
      await sql("UPDATE alert_schedules SET reminded = 1 WHERE id = ?").run(entry.id);
    }
  }
}

export async function processSchedules() {
  transaction(async () => await publishDue(Date.now()));
}

export async function adminAlerts(): Promise<AdminAlerts> {
  const schedules = await sql(`SELECT ${scheduleFields} FROM alert_schedules
    ORDER BY status NOT IN ('scheduled','active'), starts_at DESC LIMIT 30`).all() as unknown as AlertSchedule[];
  const withdrawals = await sql(`SELECT ${withdrawalFields} FROM withdrawals
    ORDER BY status <> 'pending', id DESC LIMIT 40`).all() as unknown as Withdrawal[];
  const alerts = await sql(`SELECT id, kind, title, body, created_at AS "createdAt" FROM alerts
    WHERE owner = ? OR (owner IS NULL AND kind = 'maintenance') ORDER BY id DESC LIMIT 15`).all(adminOwner) as unknown as AlertItem[];
  const counts = await sql("SELECT status, count(*) AS total FROM push_jobs GROUP BY status").all();
  const key = pushConfig()?.publicKey ?? null;
  const total = (status: string) => Number(counts.find((row) => row.status === status)?.total ?? 0);
  return { schedules, withdrawals, alerts, pushKey: key, delivery: {
    mode: key ? (process.env.RABBITMQ_URL ? "rabbitmq" : "direct") : "inbox",
    pending: total("pending"), failed: total("failed"), sent: total("sent"),
  } };
}
