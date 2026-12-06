import { sleep } from "workflow";
import { start } from "workflow/api";
import { processSchedules, pushConfig } from "./alerts";
import { sql } from "./db";
import { deliverPendingPush } from "./delivery";
import { settleExpiredRound } from "./engine";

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
    await start(deliveryWorkflow, [slot]);
  } catch (error) {
    await sql("DELETE FROM delivery_wakeups WHERE slot = ?").run(slot);
    throw error;
  }
  await sql("DELETE FROM delivery_wakeups WHERE slot < ?").run(now - 86_400_000);
}

export async function deliveryWorkflow(slot: number) {
  "use workflow";
  await sleep(new Date(slot));
  await runDeliveryStep();
}

async function runDeliveryStep() {
  "use step";
  await processSchedules();
  await settleExpiredRound();
  await deliverPendingPush();
  await scheduleDelivery();
}
