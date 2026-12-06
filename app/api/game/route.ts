import { after, NextResponse, type NextRequest } from "next/server";
import { accountSignIn, endPlayerSession, GameError, manageAlerts, playerAlerts, predict, readAdmin, readGame, readPlayers, refill, saveAdmin, signIn, signOut } from "../../../lib/engine";
import { scheduleDelivery } from "../../../lib/workflow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodyLimit = 4096;
const loopback = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

function access(request: NextRequest, write: boolean) {
  const configured = process.env.APP_ORIGIN;
  const hostOrigin = `http://${request.headers.get("host")}`;
  const expected = configured ? new URL(configured).origin : hostOrigin;
  if (configured ? !expected.startsWith("https://") && !loopback.test(expected) : !loopback.test(expected)) {
    throw new GameError(503, "Configure APP_ORIGIN with the table's HTTPS origin.");
  }
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if ((site && site !== "same-origin" && site !== "none") || (origin && origin !== expected) || (write && origin !== expected)) {
    throw new GameError(403, "This request must come from the game table.");
  }
  const secure = expected.startsWith("https://");
  const prefix = secure ? "__Host-" : "";
  const playerName = `${prefix}chroma_player`;
  const accountName = `${prefix}chroma_account`;
  const adminName = `${prefix}chroma_admin`;
  const account = request.cookies.get(accountName)?.value;
  return {
    playerName, accountName, adminName, account,
    player: account ?? request.cookies.get(playerName)?.value,
    admin: request.cookies.get(adminName)?.value,
    cookie: { httpOnly: true, secure, sameSite: "strict" as const, path: "/" },
  };
}

function json(data: unknown, status = 200, schedule = false) {
  if (schedule && process.env.VERCEL) after(async () => {
    try { await scheduleDelivery(); }
    catch { console.error("Chroma could not start scheduled delivery."); }
  });
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function failure(error: unknown) {
  if (error instanceof GameError) return json({ error: error.message }, error.status);
  console.error("Game request failed", error instanceof Error ? error.message : "Unexpected error");
  return json({ error: "The table is temporarily unavailable. Try again shortly." }, 503);
}

async function payload(request: NextRequest): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new GameError(415, "Send a JSON request.");
  }
  if (Number(request.headers.get("content-length")) > bodyLimit) throw new GameError(413, "Request is too large.");
  const input = request.body?.getReader();
  if (!input) throw new GameError(400, "Request is missing.");
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (true) {
    const next = await input.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > bodyLimit) {
      void input.cancel().catch(() => undefined);
      throw new GameError(413, "Request is too large.");
    }
    text += decoder.decode(next.value, { stream: true });
  }
  try {
    const data = JSON.parse(text + decoder.decode());
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // Return the same client error for any malformed JSON.
  }
  throw new GameError(400, "Request contains invalid JSON.");
}

export async function GET(request: NextRequest) {
  try {
    const accessInfo = access(request, false);
    const { state, playerToken, schedule } = await readGame(accessInfo.player);
    const response = json(state, 200, schedule);
    if (playerToken) response.cookies.set(accessInfo.playerName, playerToken, { ...accessInfo.cookie, maxAge: 90 * 86400 });
    if (accessInfo.account && !state.account) response.cookies.set(accessInfo.accountName, "", { ...accessInfo.cookie, maxAge: 0 });
    return response;
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const accessInfo = access(request, true);
    const body = await payload(request);
    switch (body.action) {
      case "account.register":
      case "account.signIn": {
        const { accountToken, maxAge } = await accountSignIn(accessInfo.player, body);
        const response = json({ ok: true });
        response.cookies.set(accessInfo.accountName, accountToken, { ...accessInfo.cookie, maxAge });
        return response;
      }
      case "account.signOut": {
        await endPlayerSession(accessInfo.account);
        const response = json({ ok: true });
        response.cookies.set(accessInfo.accountName, "", { ...accessInfo.cookie, maxAge: 0 });
        return response;
      }
      case "predict":
        return json(await predict(accessInfo.player, body), 200, true);
      case "refill":
        return json(await refill(accessInfo.player), 200, true);
      case "alerts.read":
      case "alerts.seen":
      case "alerts.preferences":
      case "alerts.subscribe":
      case "alerts.unsubscribe":
      case "withdrawal.request":
        return json(await playerAlerts(accessInfo.player, body), 200, body.action === "withdrawal.request");
      case "admin.alerts.read":
      case "admin.alerts.schedule":
      case "admin.alerts.cancel":
      case "admin.alerts.subscribe":
      case "admin.alerts.unsubscribe":
      case "admin.withdrawal.resolve":
        return json(await manageAlerts(accessInfo.admin, body), 200,
          body.action === "admin.alerts.schedule" || body.action === "admin.alerts.cancel" || body.action === "admin.withdrawal.resolve");
      case "admin.read":
        return json(await readAdmin(accessInfo.admin));
      case "admin.players":
        return json(await readPlayers(accessInfo.admin, body.query));
      case "admin.save":
        return json(await saveAdmin(accessInfo.admin, body), 200, true);
      case "admin.signIn": {
        const { adminToken, maxAge, state } = await signIn(body.password);
        const response = json(state);
        response.cookies.set(accessInfo.adminName, adminToken, { ...accessInfo.cookie, maxAge });
        return response;
      }
      case "admin.signOut": {
        await signOut(accessInfo.admin);
        const response = json({ ok: true });
        response.cookies.set(accessInfo.adminName, "", { ...accessInfo.cookie, maxAge: 0 });
        return response;
      }
      default:
        throw new GameError(400, "Unknown table action.");
    }
  } catch (error) {
    return failure(error);
  }
}
