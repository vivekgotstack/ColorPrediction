"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowRight, Bell, CalendarClock, Check, ChevronRight, CircleHelp, Clock3, Coins, Crosshair, History, LockKeyhole, RotateCw, ShieldCheck, UserRound, X } from "lucide-react";
import { colors, drawFromHash, presets, roundProofInput } from "../lib/game";
import type { AdminState, Color, GameState, PlayerSummary, Prediction, Result, Round, Settings } from "../lib/game";
import { AdminAlertTools, Inbox } from "./alerts";

const credits = new Intl.NumberFormat("en-US");
const timeFormat = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
const apiPath = "/api/game";

class RequestError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function api<T>(body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(apiPath, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  } : { cache: "no-store", signal });
  const data = await response.json();
  if (!response.ok) throw new RequestError(response.status, data.error || "The table could not respond.");
  return data as T;
}

function message(error: unknown) {
  return error instanceof RequestError ? error.message : "Connection interrupted. Try again shortly.";
}

function ColorMark({ color }: { color: Color }) {
  return <span aria-hidden="true" className={`color-mark ${color}`} />;
}

function ResultLabel({ color }: { color: Color }) {
  return <span className={`result-label ${color}`}><ColorMark color={color} />{color}</span>;
}

function Sigil() {
  return <span className="sigil" aria-hidden="true"><i /><i /><i /></span>;
}

function Modal({ title, children, onDismiss }: { title: string; children: ReactNode; onDismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  function dismiss() {
    dialog.current?.close();
    onDismiss();
  }
  return <dialog ref={dialog} onCancel={(event) => { event.preventDefault(); dismiss(); }} onClick={(event) => {
    if (event.target === event.currentTarget) dismiss();
  }} aria-labelledby="dialog-title">
    <div className="dialog-inner">
      <div className="dialog-heading"><h2 id="dialog-title">{title}</h2><button type="button" className="icon-button" aria-label="Close dialog" onClick={dismiss}><X size={19} /></button></div>
      {children}
    </div>
  </dialog>;
}

function RoundCard({ round, remaining, history, ready, onProof }: {
  round: Round | null; remaining: number; history: Result[]; ready: boolean; onProof: (result: Result) => void;
}) {
  const seconds = Math.ceil(remaining / 1000);
  const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  const progress = round ? Math.min(100, 100 * remaining / (round.closesAt - round.opensAt)) : 0;
  const status = !ready ? "Connecting" : !round ? "Paused" : remaining > 0 ? "Live" : "Drawing";
  return <section className="panel round-card" aria-labelledby="round-title">
    <div className="panel-heading">
      <div className="heading-icon"><Clock3 size={18} /></div>
      <div><h2 id="round-title">Live round</h2><p>{round ? `Round #${round.id}` : ready ? "Table on hold" : "Connecting to the table"}</p></div>
      <span className={`status-badge ${status === "Live" ? "active" : ""}`}><i />{status}</span>
    </div>
    <div className="round-stage">
      <div className="countdown">
        <span className="micro">{status === "Drawing" ? "Awaiting result" : "Round closes in"}</span>
        <div className={`clock ${round && seconds <= 5 ? "closing" : ""}`} aria-label={`${seconds} seconds remaining`}>{round ? clock : "–:––"}</div>
        <div className="timer-track" aria-hidden="true"><div style={{ width: `${progress}%` }} /></div>
        <span className="round-note"><LockKeyhole size={12} />{round ? "Draw committed" : "Waiting for a round"}</span>
      </div>
    </div>
    <div className="recent-strip">
      <span>Recent draws</span>
      {history.length ? <div className="recent-draws">{history.slice(0, 8).map((result) =>
        <button type="button" key={result.id} className={`draw-dot ${result.result}`} onClick={() => onProof(result)} aria-label={`Round ${result.id}, ${result.result}, view proof`} title={`#${result.id} · ${result.result}`}><ColorMark color={result.result} /></button>)}</div>
        : <span className="waiting-draw">Waiting for the first result</span>}
    </div>
  </section>;
}

function BetCard({ game, remaining, busy, offline, submit, refill }: {
  game: GameState | null; remaining: number; busy: boolean; offline: boolean;
  submit: (color: Color, stake: number, roundId: number) => void; refill: () => void;
}) {
  const round = game?.round ?? null;
  const [pick, setPick] = useState<Color | null>(null);
  const [amount, setAmount] = useState(String(round?.rules.minStake ?? 10));
  const bet = game?.predictions.find((prediction) => prediction.roundId === round?.id);
  const selected = bet?.color ?? pick;
  const available = !!round && remaining > 0 && !offline && !bet && !game?.maintenance;
  const stake = Number(amount);
  const min = round?.rules.minStake ?? 10;
  const max = round?.rules.maxStake ?? 250;
  const balance = game?.balance ?? 0;
  const valid = amount !== "" && Number.isSafeInteger(stake) && stake >= min && stake <= max && stake <= balance;
  const quick = [...new Set([min, 25, 50, 100].filter((value) => value >= min && value <= max))];
  const potential = selected && round && valid ? Math.floor(stake * round.rules.payouts[colors.indexOf(selected)] / 10) : null;
  return <section className="panel bet-card" aria-labelledby="prediction-title">
    <div className="panel-heading">
      <div className="heading-icon violet-icon"><Crosshair size={19} /></div>
      <div><h2 id="prediction-title">Place a prediction</h2><p>Pick a color and set your stake.</p></div>
    </div>
    <form className="bet-form" onSubmit={(event) => {
      event.preventDefault();
      if (round && selected && valid && available) submit(selected, stake, round.id);
    }}>
      <fieldset disabled={!available || busy}>
        <legend>Choose a color</legend>
        <div className="color-grid">
          {colors.map((color, index) => <label key={color} className={`color-option ${color}${selected === color ? " selected" : ""}`}>
            <input type="radio" name="color" value={color} checked={selected === color} onChange={() => setPick(color)} />
            <ColorMark color={color} /><strong>{color}</strong>
            <small>{round ? `${(round.rules.payouts[index] / 10).toFixed(1).replace(/\.0$/, "")}× · ${round.rules.weights[index]}%` : "—"}</small>
          </label>)}
        </div>
      </fieldset>
      <fieldset disabled={!available || busy}>
        <legend><label htmlFor="stake">Stake</label></legend>
        <div className="stake-row">
          <div className="stake-input"><Coins size={15} aria-hidden="true" /><input id="stake" type="number" inputMode="numeric" min={min} max={max} step="1" value={bet ? String(bet.stake) : amount} onChange={(event) => setAmount(event.target.value)} /><span>CR</span></div>
          <div className="chips" aria-label="Quick stakes">{quick.map((value) => <button key={value} type="button" onClick={() => setAmount(String(value))} aria-pressed={value === stake}>{credits.format(value)}</button>)}</div>
        </div>
      </fieldset>
      <div className="bet-summary"><span>{min}–{credits.format(max)} CR per round</span><span>Payout <b>{potential === null ? "—" : `${credits.format(potential)} CR`}</b></span></div>
      {game?.canRefill && !bet
        ? <button className="primary" type="button" disabled={busy || offline} onClick={refill}><RotateCw size={16} />Refill play credits</button>
        : <button className="primary" type="submit" disabled={!selected || !valid || !available || busy}>
          {bet ? <><Check size={17} />Prediction locked</> : <>{busy ? "Submitting…" : game?.maintenance ? "Paused for maintenance" : "Place prediction"}<ArrowRight size={17} /></>}
        </button>}
    </form>
  </section>;
}

function HistoryCard({ history, predictions, onProof, onAdmin }: {
  history: Result[]; predictions: Prediction[]; onProof: (result: Result) => void; onAdmin: () => void;
}) {
  const [tab, setTab] = useState<"results" | "predictions">("results");
  return <section className="panel history-card" aria-labelledby="history-title">
    <div className="history-heading">
      <div className="panel-heading"><div className="heading-icon"><History size={19} /></div><div><h2 id="history-title">Round history</h2><p>Results and your predictions</p></div></div>
      <div className="segmented" aria-label="History view">
        <button type="button" aria-pressed={tab === "results"} onClick={() => setTab("results")}>Results</button>
        <button type="button" aria-pressed={tab === "predictions"} onClick={() => setTab("predictions")}>My predictions</button>
      </div>
    </div>
    <div className="history-content">
      {tab === "results" ? <>
        <table><thead><tr><th scope="col">Round</th><th scope="col">Result</th><th scope="col">Closed</th><th scope="col">Draw proof</th></tr></thead>
          <tbody>{history.map((entry) => <tr key={entry.id}>
            <td>#{entry.id}</td><td><ResultLabel color={entry.result} /></td><td>{timeFormat.format(entry.closesAt)}</td>
            <td><button type="button" className="proof-link" onClick={() => onProof(entry)}><ShieldCheck size={15} />Verify<ChevronRight size={13} /></button></td>
          </tr>)}</tbody></table>
        {!history.length && <p className="empty">Completed rounds will appear here.</p>}
      </> : <>
        <table><thead><tr><th scope="col">Round</th><th scope="col">Your pick</th><th scope="col">Stake</th><th scope="col">Payout</th></tr></thead>
          <tbody>{predictions.map((entry) => <tr key={entry.roundId}>
            <td>#{entry.roundId}</td><td><ResultLabel color={entry.color} /></td><td>{credits.format(entry.stake)} CR</td>
            <td className={entry.reward ? "positive" : ""}>{entry.reward === null ? "Pending" : `${credits.format(entry.reward)} CR`}</td>
          </tr>)}</tbody></table>
        {!predictions.length && <p className="empty">Your locked predictions will appear here.</p>}
      </>}
    </div>
    <div className="chassis"><button type="button" className="screw" onClick={onAdmin} aria-label="Frame screw"><span /></button></div>
  </section>;
}

async function sha256(value: string) {
  const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function Proof({ result, publishedCommitment }: { result: Result; publishedCommitment?: string }) {
  const [verification, setVerification] = useState("");
  const [working, setWorking] = useState(false);
  async function verify() {
    setWorking(true);
    try {
      const input = roundProofInput(result, result.seed);
      const commitment = await sha256(input);
      let color: Color | null = null;
      for (let attempt = 0; color === null; attempt++) {
        color = drawFromHash(await sha256(`draw:${input}:${attempt}`), result.rules.weights);
      }
      const matches = commitment === result.commitment && color === result.result;
      const matchesPublished = !publishedCommitment || publishedCommitment === commitment;
      setVerification(matches && matchesPublished ? "Commitment and result verified." : "The revealed draw does not match the commitment.");
    } catch {
      setVerification("Verification requires HTTPS or localhost.");
    } finally {
      setWorking(false);
    }
  }
  return <div className="proof-detail">
    <p>The table committed to this seed and these round rules before accepting predictions. Your browser can recompute the draw.</p>
    <dl><div><dt>Result</dt><dd><ResultLabel color={result.result} /></dd></div>
      <div><dt>Published odds</dt><dd>{result.rules.weights.join("% / ")}%</dd></div>
      <div><dt>Commitment</dt><dd className="hash">{result.commitment}</dd></div>
      <div><dt>Revealed seed</dt><dd className="hash">{result.seed}</dd></div>
    </dl>
    <button type="button" className="primary" disabled={working} onClick={() => void verify()}><ShieldCheck size={17} />Verify draw</button>
    {verification && <p role="status">{verification}</p>}
  </div>;
}

function Admin({ onSaved, initialTab = "table" }: { onSaved: () => void; initialTab?: "table" | "alerts" }) {
  const [admin, setAdmin] = useState<AdminState | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(true);
  const [tab, setTab] = useState<"table" | "alerts" | "users">(initialTab);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    void api<AdminState>({ action: "admin.read" }, abort.signal).then((data) => {
      setAdmin(data);
      setDraft(data.settings);
    }).catch((error: unknown) => {
      if (!abort.signal.aborted && !(error instanceof RequestError && error.status === 401)) setNotice({ text: message(error), error: true });
    }).finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => abort.abort();
  }, []);

  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setDraft((current) => current ? { ...current, [key]: value } : current);
    setNotice(null);
  }

  async function action(event: FormEvent<HTMLFormElement> | null, target: "login" | "save" | "logout") {
    event?.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      if (target === "logout") {
        await api({ action: "admin.signOut" });
        setAdmin(null);
        setDraft(null);
        setTab("table");
      } else {
        const body = target === "login" ? { action: "admin.signIn", password } : { action: "admin.save", settings: draft, revision: admin?.revision };
        const data = await api<AdminState>(body);
        setAdmin(data);
        setDraft(data.settings);
        if (target === "save") {
          setNotice({ text: "Settings saved. Round rules apply when the next round opens.", error: false });
          onSaved();
        }
      }
    } catch (error) {
      if (target === "save" && error instanceof RequestError && error.status === 401) {
        setAdmin(null);
        setDraft(null);
      }
      setNotice({ text: message(error), error: true });
    } finally {
      if (target === "login") setPassword("");
      setBusy(false);
    }
  }

  if (!admin || !draft) return <form className="admin-form" onSubmit={(event) => void action(event, "login")}>
    <p className="muted">Sign in to change the table setup.</p>
    <label>Admin password<input type="password" autoComplete="current-password" maxLength={256} required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
    {notice && <p role="alert" className="form-notice error">{notice.text}</p>}
    <button className="primary" type="submit" disabled={busy || !password}><LockKeyhole size={16} />Sign in</button>
  </form>;

  return <div className="alert-stack">
    <div className="segmented alert-tabs" aria-label="Control room sections">
      <button type="button" aria-pressed={tab === "table"} onClick={() => setTab("table")}>Table settings</button>
      <button type="button" aria-pressed={tab === "alerts"} onClick={() => setTab("alerts")}>Alerts &amp; withdrawals</button>
      <button type="button" aria-pressed={tab === "users"} onClick={() => setTab("users")}>Users</button>
    </div>
    {tab === "alerts" ? <AdminAlertTools call={api} onChange={onSaved} signOut={() => void action(null, "logout")} />
      : tab === "users" ? <AdminUsers />
      : <form className="admin-form" onSubmit={(event) => void action(event, "save")}>
    <p className="muted">Open rounds keep their published odds, stakes, and payouts.</p>
    <label>Table name<input value={draft.tableName} maxLength={36} required onChange={(event) => update("tableName", event.target.value)} /></label>
    <div className="admin-grid">
      <label>Round seconds<input type="number" min={10} max={180} required value={Number.isNaN(draft.roundSeconds) ? "" : draft.roundSeconds} onChange={(event) => update("roundSeconds", event.target.valueAsNumber)} /></label>
      <label>Starting credits<input type="number" min={draft.minStake || 1} max={100000} required value={Number.isNaN(draft.startingCredits) ? "" : draft.startingCredits} onChange={(event) => update("startingCredits", event.target.valueAsNumber)} /></label>
      <label>Minimum stake<input type="number" min={1} max={10000} required value={Number.isNaN(draft.minStake) ? "" : draft.minStake} onChange={(event) => update("minStake", event.target.valueAsNumber)} /></label>
      <label>Maximum stake<input type="number" min={draft.minStake || 1} max={10000} required value={Number.isNaN(draft.maxStake) ? "" : draft.maxStake} onChange={(event) => update("maxStake", event.target.valueAsNumber)} /></label>
    </div>
    <fieldset><legend>Difficulty</legend><div className="chips">{presets.map((preset) => <button type="button" key={preset.name}
      aria-pressed={preset.weights.every((weight, index) => weight === draft.weights[index] && preset.payouts[index] === draft.payouts[index])}
      onClick={() => { setDraft({ ...draft, weights: preset.weights, payouts: preset.payouts }); setNotice(null); }}>{preset.name}</button>)}</div></fieldset>
    <div className="admin-odds"><span /><b>Chance (%)</b><b>Payout (×)</b>
      {colors.map((color, index) => <div className="odds-row" key={color}>
        <ResultLabel color={color} />
        <input type="number" aria-label={`${color} chance`} min={1} max={98} required value={Number.isNaN(draft.weights[index]) ? "" : draft.weights[index]} onChange={(event) => {
          const weights = [...draft.weights] as Settings["weights"];
          weights[index] = event.target.valueAsNumber;
          update("weights", weights);
        }} />
        <input type="number" aria-label={`${color} payout`} min={1} max={25} step="0.1" required value={Number.isNaN(draft.payouts[index]) ? "" : draft.payouts[index] / 10} onChange={(event) => {
          const payouts = [...draft.payouts] as Settings["payouts"];
          payouts[index] = Math.round(event.target.valueAsNumber * 10);
          update("payouts", payouts);
        }} />
      </div>)}
    </div>
    <label className="check-row"><input type="checkbox" checked={draft.paused} onChange={(event) => update("paused", event.target.checked)} />Pause after the current round</label>
    {notice && <p role={notice.error ? "alert" : "status"} className={`form-notice${notice.error ? " error" : ""}`}>{notice.text}</p>}
    <div className="admin-actions"><button className="primary" type="submit" disabled={busy}>Save settings</button><button className="secondary" type="button" disabled={busy} onClick={() => void action(null, "logout")}>Sign out</button></div>
    {admin.changes.length > 0 && <details><summary>Recent settings changes</summary><ul>{admin.changes.map((change) => <li key={change.revision}>Revision {change.revision} · {new Date(change.at).toLocaleString()}</li>)}</ul></details>}
  </form>}
  </div>;
}

function AdminUsers() {
  const [players, setPlayers] = useState<PlayerSummary[]>([]);
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("Loading accounts…");
  useEffect(() => {
    const abort = new AbortController();
    void api<PlayerSummary[]>({ action: "admin.players", query: search }, abort.signal).then((result) => {
      setPlayers(result);
      setNotice(result.length ? "" : "No matching accounts.");
    }).catch((error: unknown) => { if (!abort.signal.aborted) setNotice(message(error)); });
    return () => abort.abort();
  }, [search]);
  return <div className="alert-stack">
    <form className="user-search admin-form" onSubmit={(event) => { event.preventDefault(); setSearch(input.trim()); }}>
      <label>Search users<input value={input} onChange={(event) => setInput(event.target.value)} maxLength={24} /></label>
      <button className="secondary" type="submit">Search</button>
    </form>
    {notice ? <p className="muted" role="status">{notice}</p> : <div className="history-content"><table><thead><tr><th scope="col">Username</th><th scope="col">Credits</th><th scope="col">Predictions</th></tr></thead>
      <tbody>{players.map((user) => <tr key={user.username}><td>{user.username}</td><td>{credits.format(user.balance)}</td><td>{credits.format(user.predictions)}</td></tr>)}</tbody></table></div>}
  </div>;
}

function AccountPanel({ game, refreshAccount, openWallet }: { game: GameState | null; refreshAccount: () => Promise<void>; openWallet: () => void }) {
  const [register, setRegister] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function update(action: "account.register" | "account.signIn" | "account.signOut") {
    setBusy(true);
    setError("");
    try {
      await api({ action, username, password });
      await refreshAccount();
      setRegister(false);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  return <div className="alert-stack" aria-busy={busy}>
    {error && <p className="form-notice error" role="alert">{error}</p>}
    {!game ? <p className="muted" role="status">Loading account…</p> : game.account ? <>
      <div className="account-overview"><UserRound size={22} /><div><strong>{game.account.username}</strong><p>Joined {new Date(game.account.createdAt).toLocaleDateString()}</p></div></div>
      <div className="account-overview"><Coins size={20} /><div><strong>{credits.format(game.balance)} CR</strong><p>Available play credits</p></div></div>
      <div className="admin-actions"><button className="primary" type="button" onClick={openWallet}>Open wallet</button>
        <button className="secondary" type="button" disabled={busy} onClick={() => void update("account.signOut")}>Sign out</button></div>
    </> : <>
      <div className="segmented alert-tabs" aria-label="Account access">
        <button type="button" aria-pressed={!register} onClick={() => { setRegister(false); setError(""); setPassword(""); }}>Sign in</button>
        <button type="button" aria-pressed={register} onClick={() => { setRegister(true); setError(""); setPassword(""); }}>Create account</button>
      </div>
      {register && <p className="muted">Keep your guest balance and predictions when you create an account.</p>}
      <form className="admin-form" onSubmit={(event) => { event.preventDefault(); void update(register ? "account.register" : "account.signIn"); }}>
        <label>Username<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" required minLength={3} maxLength={24} pattern="[A-Za-z0-9_]+" /></label>
        <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={register ? "new-password" : "current-password"} required minLength={12} maxLength={128} /></label>
        <button type="submit" className="primary" disabled={busy}>{register ? "Create account" : "Sign in"}</button>
      </form>
    </>}
  </div>;
}

export default function Table() {
  const [game, setGame] = useState<GameState | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const [modal, setModal] = useState<"help" | "admin" | "admin-alerts" | "account" | "wallet" | "inbox" | Result | null>(null);
  const last = useRef<{ game: GameState; hostTime: number } | null>(null);
  const commitments = useRef(new Map<number, string>());
  const pending = useRef(false);
  const accountVersion = useRef(0);
  const refresh = useRef<() => void>(() => undefined);
  const handledLaunch = useRef(false);
  const controlRoomClicks = useRef(0);
  const openAdminAlerts = useRef(false);

  const receive = useCallback((data: GameState, started: number) => {
    if (last.current && last.current.game.now > data.now) return;
    const hostTime = (started + performance.now()) / 2;
    last.current = { game: data, hostTime };
    if (data.round && !commitments.current.has(data.round.id)) {
      commitments.current.set(data.round.id, data.round.commitment);
      if (commitments.current.size > 13) {
        const oldest = commitments.current.keys().next().value;
        if (oldest !== undefined) commitments.current.delete(oldest);
      }
    }
    setGame(data);
    setRemaining(data.round ? Math.max(0, data.round.closesAt - data.now - (performance.now() - hostTime)) : 0);
    setOffline(false);
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    const abort = new AbortController();
    async function poll() {
      if (abort.signal.aborted || running) return;
      clearTimeout(timer);
      running = true;
      if (!pending.current) {
        try {
          const version = accountVersion.current;
          const started = performance.now();
          const result = await api<GameState>(undefined, abort.signal);
          if (!abort.signal.aborted && !pending.current && version === accountVersion.current) receive(result, started);
        } catch {
          if (!abort.signal.aborted) setOffline(true);
        }
      }
      running = false;
      if (abort.signal.aborted) return;
      const stamp = last.current;
      const untilClose = stamp?.game.round ? stamp.game.round.closesAt - stamp.game.now - (performance.now() - stamp.hostTime) : Infinity;
      const wait = document.hidden ? 12_000 : untilClose < 1900 ? Math.max(350, untilClose + 40) : 1900;
      timer = setTimeout(() => void poll(), wait);
    }
    const visible = () => { if (!document.hidden) void poll(); };
    const tick = setInterval(() => {
      const stamp = last.current;
      if (stamp?.game.round) setRemaining(Math.max(0, stamp.game.round.closesAt - stamp.game.now - (performance.now() - stamp.hostTime)));
    }, 125);
    refresh.current = () => void poll();
    document.addEventListener("visibilitychange", visible);
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [receive]);

  useEffect(() => {
    if (!game || handledLaunch.current) return;
    handledLaunch.current = true;
    const url = new URL(window.location.href);
    const panel = url.searchParams.get("panel");
    if (panel === "inbox" || panel === "admin") {
      if (panel === "admin") openAdminAlerts.current = true;
      else setModal("inbox");
      url.searchParams.delete("panel");
      window.history.replaceState(null, "", url);
    }
  }, [game]);

  function activateScrew() {
    controlRoomClicks.current += 1;
    if (controlRoomClicks.current < 15) return;
    controlRoomClicks.current = 0;
    setModal(openAdminAlerts.current ? "admin-alerts" : "admin");
    openAdminAlerts.current = false;
  }

  async function refreshAccount() {
    accountVersion.current += 1;
    last.current = null;
    setGame(null);
    setFeedback(null);
    const started = performance.now();
    receive(await api<GameState>(), started);
  }

  async function mutate(body: Record<string, unknown>, success: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const started = performance.now();
      receive(await api<GameState>(body), started);
      setFeedback({ text: success, error: false });
    } catch (error) {
      setFeedback({ text: message(error), error: true });
    } finally {
      pending.current = false;
      setBusy(false);
      refresh.current();
    }
  }

  const round = game?.round ?? null;
  const lastBet = game?.predictions.find((prediction) => prediction.reward !== null);
  const title = game?.tableName ?? "The Color Table";
  return <>
    <header className="topbar"><div className="topbar-inner">
      <a href="/" className="brand" aria-label="Chroma home"><Sigil /><span>Chroma</span></a>
      <div className="topbar-actions">
        <button className="help-button" type="button" onClick={() => setModal("help")}><CircleHelp size={17} /><span>How to play</span></button>
        <button className="account-button" type="button" disabled={!game} onClick={() => setModal("account")} aria-label={game?.account ? `Account, ${game.account.username}` : "Account"}><UserRound size={17} /><span>Account</span></button>
        <button className="inbox-button" type="button" disabled={!game} onClick={() => setModal("inbox")}
          aria-label={game?.unread ? `Notifications, ${game.unread} unread` : "Notifications"}><Bell size={18} />
          {!!game?.unread && <span aria-hidden="true">{game.unread > 99 ? "99+" : game.unread}</span>}
        </button>
        <button type="button" className="wallet" disabled={!game} onClick={() => setModal("wallet")} aria-label={`Wallet, ${game ? credits.format(game.balance) : 0} play credits`}><Coins size={18} /><strong>{game ? credits.format(game.balance) : "—"}</strong><span>CR</span></button>
      </div>
    </div></header>
    <main className="main-shell">
      <div className="page-intro">
        <h1>{title}</h1>
        <div className="credit-tag"><Coins size={15} /> Play credits only</div>
      </div>
      {game?.maintenance && <div className="maintenance-banner" role="status"><CalendarClock size={18} /><div><strong>{game.maintenance.title}</strong>
        <span>{round ? "Open predictions will settle as scheduled. " : "The table is paused. "}Maintenance ends at {timeFormat.format(game.maintenance.endsAt)}.</span></div></div>}
      <div className="table-grid">
        <RoundCard round={round} remaining={remaining} history={game?.history ?? []} ready={!!game} onProof={setModal} />
        <BetCard key={`${round?.id ?? "waiting"}:${game?.account?.username ?? "guest"}`} game={game} remaining={remaining} busy={busy} offline={offline}
          submit={(color, stake, roundId) => void mutate({ action: "predict", color, stake, roundId }, `Prediction locked for round #${roundId}.`)}
          refill={() => void mutate({ action: "refill" }, "Your play credits have been refilled.")} />
      </div>
      <div className="table-message" role="status">
        {offline ? <span className="error">Connection interrupted. Reconnecting…</span> : feedback?.error ? <span className="error">{feedback.text}</span>
          : round && game?.predictions.some((prediction) => prediction.roundId === round.id) ? <span>{feedback?.text ?? "Your prediction is locked for this round."}</span>
          : lastBet ? <span>Round #{lastBet.roundId} · {lastBet.reward ? `You won ${credits.format(lastBet.reward)} CR.` : `The draw was ${lastBet.result}.`}</span>
          : feedback ? <span>{feedback.text}</span> : <span><ShieldCheck size={15} /> Each round has a verifiable draw.</span>}
      </div>
      <HistoryCard history={game?.history ?? []} predictions={game?.predictions ?? []} onProof={setModal} onAdmin={activateScrew} />
    </main>
    {modal && <Modal title={modal === "admin" || modal === "admin-alerts" ? "Control room" : modal === "help" ? "How to play" : modal === "account" ? "Account" : modal === "inbox" ? "Notifications" : modal === "wallet" ? "Wallet" : `Draw proof · #${modal.id}`} onDismiss={() => setModal(null)}>
      {modal === "help" ? <div className="help-content">
        <ol><li>Choose red, green, or violet and enter a stake in play credits.</li><li>Lock one prediction before the countdown ends. Each tile shows its payout multiplier and chance of winning.</li><li>If your color is drawn, the payout includes your stake and rounds down to whole credits. Check My predictions for your result.</li></ol>
        <p>Guest credits stay in this browser. Create an account to keep your balance and predictions when you sign in on another device.</p>
        {round && <details><summary>Current draw commitment</summary><p className="hash">{round.commitment}</p></details>}
    </div> : modal === "admin" || modal === "admin-alerts" ? <Admin onSaved={() => refresh.current()} initialTab={modal === "admin-alerts" ? "alerts" : "table"} />
      : modal === "account" ? <AccountPanel game={game} refreshAccount={refreshAccount} openWallet={() => setModal("wallet")} /> : modal === "inbox" || modal === "wallet"
      ? <Inbox call={api} unread={game?.unread ?? 0} balance={game?.balance ?? 0} onChange={() => refresh.current()} initialTab={modal} />
      : <Proof result={modal} publishedCommitment={commitments.current.get(modal.id)} />}
    </Modal>}
  </>;
}
