import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { sendNotification } from "web-push";
import { adminDeviceBinding, adminOwner, processSchedules, pushConfig } from "./alerts";
import { sql, transaction } from "./db";
import { settleExpiredRound } from "./engine";

const leaseMs = 45_000;
const queueLeaseMs = 120_000;
const jobBatch = 16;
type PushKeys = NonNullable<ReturnType<typeof pushConfig>>;
type Job = {
  id: number; deviceId: string; owner: string; binding: string | null; endpoint: string; p256dh: string; auth: string;
  alertId: number; kind: string; createdAt: number; rounds: number | null; newsletters: number | null; attempts: number;
};
type Broker = { connection: ChannelModel; channel: ConfirmChannel; queue: string };

let broker: Broker | null = null;

async function claim(id: number, now: number) {
  return transaction(async () => {
    const claimed = await sql(`UPDATE push_jobs SET leased_until = ? WHERE id = ? AND status = 'pending' AND next_at <= ?
      AND coalesce(leased_until, 0) <= ?`).run(now + leaseMs, id, now, now);
    if (!claimed.changes) return null;
    return await sql(`SELECT j.id, j.attempts, d.id AS "deviceId", d.owner, d.binding, d.endpoint, d.p256dh, d.auth,
      a.id AS "alertId", a.kind, a.created_at AS "createdAt", p.rounds, p.newsletters
      FROM push_jobs j JOIN alerts a ON j.alert_id = a.id JOIN push_devices d ON j.device_id = d.id
      LEFT JOIN alert_profiles p ON p.owner = d.owner WHERE j.id = ?`).get(id) as Job | undefined;
  });
}

async function finish(job: Job, now: number, status: "sent" | "failed" | "skipped" | "pending") {
  const attempts = job.attempts + 1;
  await sql(`UPDATE push_jobs SET status = ?, attempts = ?, next_at = ?, leased_until = NULL, queued_at = NULL
    WHERE id = ? AND leased_until = ?`).run(status, attempts, Date.now() + 15_000 * 4 ** (attempts - 1), job.id, now + leaseMs);
}

async function deliver(id: number, keys: PushKeys) {
  const now = Date.now();
  const job = await claim(id, now);
  if (!job) return;
  if ((job.kind === "round" && job.rounds !== 1) || (job.kind === "newsletter" && job.newsletters !== 1)
    || now - job.createdAt > 86_400_000) {
    await finish(job, now, "skipped");
    return;
  }
  if (job.owner === adminOwner && job.binding !== adminDeviceBinding()) {
    await sql("DELETE FROM push_devices WHERE id = ?").run(job.deviceId);
    return;
  }
  try {
    const content = JSON.stringify({ id: job.alertId, kind: job.kind, admin: job.owner === adminOwner });
    await sendNotification({ endpoint: job.endpoint, keys: { p256dh: job.p256dh, auth: job.auth } }, content,
      { vapidDetails: keys, TTL: job.kind === "round" ? 300 : 3600, timeout: 12_000 });
    await finish(job, now, "sent");
  } catch (error) {
    const status = (error as { statusCode?: number } | undefined)?.statusCode;
    if (status === 404 || status === 410) {
      await sql("DELETE FROM push_devices WHERE id = ?").run(job.deviceId);
    } else {
      const retryable = !status || status === 429 || status >= 500;
      await finish(job, now, retryable && job.attempts < 4 ? "pending" : "failed");
    }
  }
}

async function due(useQueue: boolean) {
  const now = Date.now();
  const rows = await sql(`SELECT id FROM push_jobs WHERE status = 'pending' AND next_at <= ?
    AND coalesce(leased_until, 0) <= ? AND coalesce(queued_at, 0) <= ?
    ORDER BY next_at, id LIMIT ?`).all(now, now, useQueue ? now - queueLeaseMs : now, jobBatch);
  return rows.map((row) => Number(row.id));
}

async function handleMessage(channel: ConfirmChannel, message: ConsumeMessage, keys: PushKeys) {
  try {
    const value = message.content.toString("utf8");
    const id = Number(value);
    if (/^\d{1,15}$/.test(value) && Number.isSafeInteger(id) && id > 0) await deliver(id, keys);
  } catch {
    // Pending rows are picked up again after the delivery lease expires.
    console.error("Chroma notification delivery failed before it could be recorded.");
  } finally {
    if (broker?.channel === channel) channel.ack(message);
  }
}

async function openBroker(url: string, keys: PushKeys) {
  if (broker) return broker;
  const address = new URL(url);
  if (address.protocol !== "amqp:" && address.protocol !== "amqps:") throw new Error("Invalid RabbitMQ protocol");
  if (!address.searchParams.has("heartbeat")) address.searchParams.set("heartbeat", "15");
  const queue = process.env.ALERT_QUEUE || "chroma.alerts";
  const connection = await amqp.connect(address.toString(), { timeout: 5000 });
  const reset = () => { if (broker?.connection === connection) broker = null; };
  connection.on("error", reset);
  connection.on("close", reset);
  try {
    const channel = await connection.createConfirmChannel();
    channel.on("error", reset);
    channel.on("close", () => {
      reset();
      void connection.close().catch(() => undefined);
    });
    await channel.assertQueue(queue, { durable: true, arguments: { "x-queue-type": "quorum" } });
    await channel.prefetch(4);
    const opened = { connection, channel, queue };
    broker = opened;
    await channel.consume(queue, (message) => {
      if (message) void handleMessage(channel, message, keys).catch(reset);
      else void connection.close().catch(() => undefined);
    }, { noAck: false });
    return opened;
  } catch (error) {
    reset();
    await connection.close().catch(() => undefined);
    throw error;
  }
}

async function publish(ids: number[], url: string, keys: PushKeys) {
  const { channel, connection, queue } = await openBroker(url, keys);
  try {
    for (const id of ids) channel.sendToQueue(queue, Buffer.from(String(id)), { persistent: true, messageId: String(id) });
    await channel.waitForConfirms();
    const now = Date.now();
    for (const id of ids) await sql("UPDATE push_jobs SET queued_at = ? WHERE id = ? AND status = 'pending' AND next_at <= ?").run(now, id, now);
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
}

export async function deliverPendingPush() {
  const keys = pushConfig();
  if (!keys || process.env.RABBITMQ_URL) return;
  const ids = (await due(false)).slice(0, 4);
  await Promise.all(ids.map((id) => deliver(id, keys)));
}

export function startDelivery() {
  const host = globalThis as typeof globalThis & { chromaDelivery?: boolean };
  if (host.chromaDelivery) return;
  host.chromaDelivery = true;
  let running = false;
  let retryBrokerAt = 0;

  async function tick() {
    if (running) return;
    running = true;
    try {
      await processSchedules();
      await settleExpiredRound();
    } catch {
      console.error("Chroma could not process notification schedules; processing will retry.");
    }
    try {
      const keys = pushConfig();
      if (!keys) return;
      const url = process.env.RABBITMQ_URL;
      if (url) {
        if (Date.now() < retryBrokerAt) return;
        try { await publish(await due(true), url, keys); }
        catch {
          retryBrokerAt = Date.now() + 15_000;
          console.error("Chroma could not connect to or publish through RabbitMQ; queued notifications will retry.");
        }
      } else {
        await deliverPendingPush();
      }
    } catch {
      console.error("Chroma could not process pending deliveries; processing will retry.");
    } finally {
      running = false;
    }
  }

  setInterval(() => void tick(), 1500).unref();
  void tick();
}

export async function scheduleDelivery() {
  const push = !!pushConfig() && !process.env.RABBITMQ_URL;
  const next = await sql(`SELECT min(due_at) AS due_at FROM (
    SELECT closes_at AS due_at FROM rounds r WHERE r.result IS NULL
      AND EXISTS (SELECT 1 FROM predictions WHERE round_id = r.id)
    UNION ALL
    SELECT CASE WHEN status = 'active' THEN ends_at
      WHEN kind = 'maintenance' AND reminded = 0 THEN starts_at - 300000
      ELSE starts_at END FROM alert_schedules WHERE status IN ('scheduled', 'active')
    UNION ALL
    SELECT CASE WHEN leased_until > next_at THEN leased_until ELSE next_at END
      FROM push_jobs WHERE status = 'pending' AND ? = 1
  ) AS pending`).get(Number(push));
  if (next?.due_at == null) return;
  const now = Date.now();
  const slot = Math.ceil(Math.max(now + 1000, Number(next.due_at)) / 1000) * 1000;
  const reserved = await sql(`INSERT INTO delivery_wakeups (slot, created_at) VALUES (?, ?)
    ON CONFLICT (slot) DO NOTHING RETURNING slot`).get(slot, now);
  if (!reserved) return;

  try {
    const [{ start }, { deliveryWorkflow }] = await Promise.all([import("workflow/api"), import("./workflow")]);
    await start(deliveryWorkflow, [slot]);
  } catch (error) {
    await sql("DELETE FROM delivery_wakeups WHERE slot = ?").run(slot);
    throw error;
  }
  await sql("DELETE FROM delivery_wakeups WHERE slot < ?").run(now - 86_400_000);
}

export async function runScheduledDelivery() {
  await processSchedules();
  await settleExpiredRound();
  await deliverPendingPush();
  await scheduleDelivery();
}
