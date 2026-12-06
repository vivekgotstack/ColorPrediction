"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bell, BellOff, CalendarClock, Clock3, Coins, Megaphone, RotateCw } from "lucide-react";
import type { AdminAlerts, AlertItem, InboxState, Withdrawal } from "../lib/game";

type Call = <T>(body: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;
const format = new Intl.NumberFormat("en-US");
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function errorText(error: unknown) {
  return error instanceof Error && error.message !== "Failed to fetch" ? error.message : "Connection interrupted. Try again shortly.";
}

function browserKey(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "="), (char) => char.charCodeAt(0));
}

async function activeRegistration(scope: string) {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope });
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) throw new Error("The browser could not start mobile alerts.");
  await new Promise<void>((resolve, reject) => {
    function check() {
      if (worker?.state === "activated" || worker?.state === "redundant") {
        clearTimeout(timeout);
        worker.removeEventListener("statechange", check);
        if (worker.state === "activated") resolve();
        else reject(new Error("The browser could not start mobile alerts."));
      }
    }
    const timeout = setTimeout(() => {
      worker.removeEventListener("statechange", check);
      reject(new Error("The browser took too long to start mobile alerts."));
    }, 10_000);
    worker.addEventListener("statechange", check);
    check();
  });
  return registration;
}

function MobileAlerts({ call, pushKey, admin = false }: { call: Call; pushKey: string | null; admin?: boolean }) {
  const scope = admin ? "/admin-notifications/" : "/";
  const prefix = admin ? "admin.alerts" : "alerts";
  const [subscription, setSubscription] = useState<PushSubscription | null>(null);
  const [supported, setSupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!window.isSecureContext || !("Notification" in window) || !("PushManager" in window) || !("serviceWorker" in navigator)) return;
    setSupported(true);
    let active = true;
    void navigator.serviceWorker.getRegistration(scope).then(async (registration) => {
      if (!registration || new URL(registration.scope).pathname !== scope) return;
      const current = await registration.pushManager.getSubscription();
      if (active) setSubscription(current);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [scope]);

  async function toggle() {
    setBusy(true);
    setNotice("");
    let created: PushSubscription | null = null;
    try {
      if (subscription) {
        await call({ action: `${prefix}.unsubscribe`, endpoint: subscription.endpoint });
        await subscription.unsubscribe();
        setSubscription(null);
        setNotice("Mobile alerts turned off on this device.");
      } else if (pushKey) {
        const permission = await Notification.requestPermission();
        if (permission !== "granted") throw new Error("Allow notifications in your browser or device settings to continue.");
        const registration = await activeRegistration(scope);
        const existing = await registration.pushManager.getSubscription();
        created = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: browserKey(pushKey) });
        await call({ action: `${prefix}.subscribe`, subscription: created.toJSON() });
        setSubscription(created);
        setNotice("Mobile alerts enabled on this device.");
      }
    } catch (error) {
      if (created) await created.unsubscribe().catch(() => undefined);
      setNotice(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <div className="alert-block mobile-alerts">
    <div><strong>Mobile alerts</strong><p>{!pushKey ? "In-app alerts are available. Mobile delivery is not configured." : !supported
      ? "On iPhone or iPad, add Chroma to your Home Screen and open it there." : "Send alerts to this device when Chroma is closed."}</p></div>
    {(subscription || pushKey && supported) && <button type="button" className="secondary alert-button" onClick={() => void toggle()} disabled={busy}>
      {subscription ? <BellOff size={15} /> : <Bell size={15} />}{subscription ? "Turn off" : "Enable"}</button>}
    {notice && <p className="alert-notice" role="status">{notice}</p>}
  </div>;
}

function AlertFeed({ items, seen = 0 }: { items: AlertItem[]; seen?: number }) {
  return items.length ? <ul className="alert-feed">{items.map((item) => <li key={item.id} className={item.id > seen ? "unread" : ""}>
    <div className="alert-feed-icon">{item.kind === "maintenance" ? <CalendarClock size={17} /> : item.kind === "newsletter" ? <Megaphone size={17} />
      : item.kind === "round" ? <Clock3 size={17} /> : <Coins size={17} />}</div>
    <div><strong>{item.title}</strong><p>{item.body}</p><time dateTime={new Date(item.createdAt).toISOString()}>{date.format(item.createdAt)}</time></div>
  </li>)}</ul> : <p className="alert-empty">You’re all caught up.</p>;
}

function WithdrawalList({ entries, decide }: { entries: Withdrawal[]; decide?: (entry: Withdrawal, decision: "approved" | "declined") => void }) {
  if (!entries.length) return <p className="alert-empty">No withdrawal requests.</p>;
  return <ul className="request-list">{entries.map((entry) => <li key={entry.id}>
    <div><strong>#{entry.id} · {format.format(entry.amount)} CR</strong><p>{date.format(entry.createdAt)}</p></div>
    {decide && entry.status === "pending"
      ? <div className="action-pair"><button type="button" className="secondary" onClick={() => decide(entry, "approved")}>Approve</button>
        <button type="button" className="secondary" onClick={() => decide(entry, "declined")}>Decline</button></div>
      : <span className={`request-status ${entry.status}`}>{entry.status}</span>}
  </li>)}</ul>;
}

export function Inbox({ call, unread, onChange, balance, initialTab }: {
  call: Call; unread: number; onChange: () => void; balance: number; initialTab: "inbox" | "wallet";
}) {
  const [data, setData] = useState<InboxState | null>(null);
  const [tab, setTab] = useState(initialTab);
  const [amount, setAmount] = useState("");
  const key = useRef("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void call<InboxState>({ action: "alerts.read" }, abort.signal).then(setData).catch((error: unknown) => {
      if (!abort.signal.aborted) setNotice({ text: errorText(error), error: true });
    });
    return () => abort.abort();
  }, [call, unread]);

  async function update(body: Record<string, unknown>, success?: string) {
    setBusy(true);
    setNotice(null);
    try {
      setData(await call<InboxState>(body));
      if (success) setNotice({ text: success });
      onChange();
      return true;
    } catch (error) {
      setNotice({ text: errorText(error), error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(event: FormEvent) {
    event.preventDefault();
    key.current ||= crypto.randomUUID();
    if (await update({ action: "withdrawal.request", amount: Number(amount), requestKey: key.current }, "Demo withdrawal submitted.")) {
      setAmount("");
      key.current = "";
    }
  }

  return <div className="alert-stack">
    <div className="segmented alert-tabs" aria-label="Wallet and notifications">
      <button type="button" aria-pressed={tab === "inbox"} onClick={() => setTab("inbox")}>Inbox{unread > 0 ? ` (${unread})` : ""}</button>
      <button type="button" aria-pressed={tab === "wallet"} onClick={() => setTab("wallet")}>Demo withdrawals</button>
    </div>
    {notice && <p className={`form-notice${notice.error ? " error" : ""}`} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
    {data ? tab === "inbox" ? <>
      <MobileAlerts call={call} pushKey={data.pushKey} />
      <div className="alert-preferences">
        <label><input type="checkbox" checked={data.rounds} disabled={busy} onChange={(event) => void update({ action: "alerts.preferences", newsletters: data.newsletters, rounds: event.target.checked })} /> Round result push alerts</label>
        <label><input type="checkbox" checked={data.newsletters} disabled={busy} onChange={(event) => void update({ action: "alerts.preferences", rounds: data.rounds, newsletters: event.target.checked })} /> Subscribe to the Chroma newsletter</label>
      </div>
      {data.alerts[0] && data.alerts[0].id > data.seen && <button type="button" className="secondary mark-read" disabled={busy} onClick={() => void update({ action: "alerts.seen", latest: data.alerts[0].id })}>Mark all as read</button>}
      <AlertFeed items={data.alerts} seen={data.seen} />
    </> : <>
      <div className="alert-block"><div><strong>{format.format(balance)} CR available</strong><p>Demo withdrawals use play credits. A pending request reserves those credits for admin review.</p></div></div>
      {!data.withdrawals.some((entry) => entry.status === "pending") && <form className="admin-form" onSubmit={(event) => void withdraw(event)}>
        <label>Play credits<input type="number" required min={1} max={Math.max(1, Math.min(balance, 100_000))} step={1} value={amount} onChange={(event) => { setAmount(event.target.value); key.current = ""; }} /></label>
        <button type="submit" className="primary" disabled={busy || balance < 1}>Request demo withdrawal</button>
      </form>}
      <WithdrawalList entries={data.withdrawals} />
    </> : !notice && <p className="alert-empty" role="status">Loading…</p>}
  </div>;
}

export function AdminAlertTools({ call, onChange, signOut }: { call: Call; onChange: () => void; signOut: () => void }) {
  const [data, setData] = useState<AdminAlerts | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [kind, setKind] = useState<"newsletter" | "maintenance">("maintenance");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [start, setStart] = useState("");
  const [minutes, setMinutes] = useState(15);

  useEffect(() => {
    const abort = new AbortController();
    void call<AdminAlerts>({ action: "admin.alerts.read" }, abort.signal).then(setData).catch((error: unknown) => {
      if (!abort.signal.aborted) setMessage({ text: errorText(error), error: true });
    });
    return () => abort.abort();
  }, [call]);

  async function send(payload: Record<string, unknown>, success?: string) {
    setBusy(true);
    setMessage(null);
    try {
      setData(await call<AdminAlerts>(payload));
      if (success) setMessage({ text: success });
      onChange();
      return true;
    } catch (error) {
      setMessage({ text: errorText(error), error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function schedule(event: FormEvent) {
    event.preventDefault();
    const startsAt = start ? new Date(start).getTime() : null;
    if (await send({ action: "admin.alerts.schedule", kind, title, body, startsAt, durationMinutes: minutes }, "Schedule saved.")) {
      setTitle(""); setBody(""); setStart("");
    }
  }

  return <div className="alert-stack" aria-busy={busy}>
    <div className="admin-delivery"><div><strong>Delivery</strong><p>{data ? `${data.delivery.mode === "rabbitmq" ? "RabbitMQ" : data.delivery.mode === "direct" ? "Direct Web Push" : "In-app inbox"} · ${data.delivery.pending} pending · ${data.delivery.sent} sent · ${data.delivery.failed} failed` : "Loading…"}</p></div>
      <button type="button" className="secondary alert-button" aria-label="Refresh admin alerts" disabled={busy} onClick={() => void send({ action: "admin.alerts.read" })}><RotateCw size={15} /></button></div>
    {data && <MobileAlerts admin call={call} pushKey={data.pushKey} />}
    {message && <p className={`form-notice${message.error ? " error" : ""}`} role={message.error ? "alert" : "status"}>{message.text}</p>}
    <form className="admin-form" onSubmit={(event) => void schedule(event)}>
      <h3>Schedule an alert</h3>
      <label>Alert type<select value={kind} onChange={(event) => setKind(event.target.value === "maintenance" ? "maintenance" : "newsletter")}><option value="maintenance">Maintenance break</option><option value="newsletter">Newsletter</option></select></label>
      <label>Title<input maxLength={65} required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Message<textarea maxLength={400} rows={2} required value={body} onChange={(event) => setBody(event.target.value)} /></label>
      <div className="admin-grid"><label>Start time (blank for now)<input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} /></label>
        {kind === "maintenance" && <label>Duration (minutes)<input type="number" required min={1} max={1440} value={Number.isNaN(minutes) ? "" : minutes} onChange={(event) => setMinutes(event.target.valueAsNumber)} /></label>}</div>
      <button className="primary" type="submit" disabled={busy}>{start ? "Schedule" : kind === "newsletter" ? "Publish newsletter" : "Start maintenance"}</button>
    </form>
    {data && <>
      <div className="alert-section"><h3>Scheduled and recent alerts</h3>
        {data.schedules.length ? <ul className="request-list">{data.schedules.map((entry) => <li key={entry.id}>
          <div><strong>{entry.title}</strong><p>{date.format(entry.startsAt)} · {entry.status}</p></div>
          {entry.status === "scheduled" && <button type="button" className="secondary" disabled={busy} onClick={() => void send({ action: "admin.alerts.cancel", id: entry.id }, "Alert cancelled.")}>Cancel</button>}
        </li>)}</ul> : <p className="alert-empty">No schedules yet.</p>}</div>
      <fieldset className="alert-section" disabled={busy}><legend>Demo withdrawal review</legend><WithdrawalList entries={data.withdrawals} decide={(entry, decision) =>
        void send({ action: "admin.withdrawal.resolve", id: entry.id, decision }, `Request #${entry.id} ${decision}.`)} /></fieldset>
      {data.alerts.length > 0 && <details><summary>Recent admin alerts</summary><AlertFeed items={data.alerts} seen={Number.MAX_SAFE_INTEGER} /></details>}
    </>}
    <button className="secondary mark-read" type="button" disabled={busy} onClick={signOut}>Sign out</button>
  </div>;
}
