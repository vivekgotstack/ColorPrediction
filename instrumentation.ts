export async function register() {
  if (!process.env.VERCEL && process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startDelivery } = await import("./lib/delivery");
    startDelivery();
  }
}
