export const colors = ["red", "green", "violet"] as const;
export type Color = (typeof colors)[number];
export type Triplet = [number, number, number];

export interface Rules {
  weights: Triplet;
  payouts: Triplet;
  minStake: number;
  maxStake: number;
}

export interface Settings extends Rules {
  tableName: string;
  roundSeconds: number;
  startingCredits: number;
  paused: boolean;
}

export const defaults: Settings = {
  tableName: "The Color Table",
  roundSeconds: 30,
  startingCredits: 1000,
  minStake: 10,
  maxStake: 250,
  weights: [45, 45, 10],
  payouts: [20, 20, 90],
  paused: false,
};

export const presets: { name: string; weights: Triplet; payouts: Triplet }[] = [
  { name: "Easy", weights: [40, 40, 20], payouts: [24, 24, 48] },
  { name: "Classic", weights: [45, 45, 10], payouts: [20, 20, 90] },
  { name: "High risk", weights: [47, 47, 6], payouts: [18, 18, 138] },
];

export interface Round {
  id: number;
  opensAt: number;
  closesAt: number;
  commitment: string;
  rules: Rules;
}

export interface Result extends Round {
  result: Color;
  seed: string;
}

export interface Prediction {
  roundId: number;
  color: Color;
  stake: number;
  result: Color | null;
  reward: number | null;
}

export interface GameState {
  now: number;
  balance: number;
  tableName: string;
  round: Round | null;
  history: Result[];
  predictions: Prediction[];
  canRefill: boolean;
  unread: number;
  maintenance: { title: string; endsAt: number } | null;
  account: { username: string; createdAt: number } | null;
}

export interface PlayerSummary {
  username: string;
  createdAt: number;
  balance: number;
  predictions: number;
}

export type AlertKind = "round" | "wallet" | "withdrawal" | "maintenance" | "newsletter";

export interface AlertItem {
  id: number;
  kind: AlertKind;
  title: string;
  body: string;
  createdAt: number;
}

export interface Withdrawal {
  id: number;
  amount: number;
  status: "pending" | "approved" | "declined";
  createdAt: number;
  resolvedAt: number | null;
}

export interface InboxState {
  alerts: AlertItem[];
  seen: number;
  rounds: boolean;
  newsletters: boolean;
  pushKey: string | null;
  withdrawals: Withdrawal[];
}

export interface AlertSchedule {
  id: number;
  kind: "maintenance" | "newsletter";
  title: string;
  body: string;
  startsAt: number;
  endsAt: number | null;
  status: "scheduled" | "active" | "done" | "cancelled";
}

export interface AdminAlerts {
  alerts: AlertItem[];
  schedules: AlertSchedule[];
  withdrawals: Withdrawal[];
  pushKey: string | null;
  delivery: { mode: "rabbitmq" | "direct" | "inbox", pending: number, failed: number, sent: number };
}

export interface AdminState {
  settings: Settings;
  revision: number;
  changes: { revision: number; at: number }[];
}

export function roundProofInput(round: Pick<Round, "id" | "opensAt" | "closesAt" | "rules">, seed: string) {
  const { weights, payouts, minStake, maxStake } = round.rules;
  return ["chroma-v1", round.id, round.opensAt, round.closesAt, ...weights, ...payouts, minStake, maxStake, seed].join(":");
}

// Rejection sampling removes modulo bias from the 32-bit draw.
export function drawFromHash(hash: string, weights: Triplet): Color | null {
  const total = weights[0] + weights[1] + weights[2];
  const sample = Number.parseInt(hash.slice(0, 8), 16);
  const range = 2 ** 32;
  if (sample >= range - (range % total)) return null;
  const point = sample % total;
  if (point < weights[0]) return "red";
  return point < weights[0] + weights[1] ? "green" : "violet";
}

export function isColor(value: unknown): value is Color {
  return colors.some((color) => color === value);
}
