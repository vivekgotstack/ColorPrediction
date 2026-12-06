import { sleep } from "workflow";

export async function deliveryWorkflow(slot: number) {
  "use workflow";
  await sleep(new Date(slot));
  await runDeliveryStep();
}

async function runDeliveryStep() {
  "use step";
  const { runScheduledDelivery } = await import("./delivery");
  await runScheduledDelivery();
}
