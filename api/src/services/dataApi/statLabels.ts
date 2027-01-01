/**
 * Player and team numbers under the names the Data API gives them ("K/D Ratio", "Headshots %").
 * Pure. Values are strings, as tools for that API read them. A number nobody recorded is left
 * out, so a missing name never reads as zero.
 */
import { average, type Side } from './format';

/** One player's numbers over one map, or over a whole series when only that was recorded. */
export interface StatLine {
  matchSlug: string;
  /** 0-based; null: these are the series' totals. */
  mapNumber: number | null;
  mapName: string | null;
  playerId: string;
  team: Side;
  /** Metric names as in `GameIntegration.playerMapStats`. */
  metrics: Record<string, number>;
}

export type Stats = Record<string, string>;
export type StatsWithResults = Record<string, string | string[]>;

/** Metrics shown as they are. */
const COUNTS: ReadonlyArray<[label: string, metric: string]> = [
  ['Kills', 'kills'],
  ['Deaths', 'deaths'],
  ['Assists', 'assists'],
  ['Headshots', 'headshots'],
  ['MVPs', 'mvps'],
  ['Damage', 'damage'],
  ['Utility Damage', 'utility_damage'],
  ['Enemies Flashed', 'enemies_flashed'],
  ['First Kills', 'entry_kills'],
  ['Double Kills', 'multi_2k'],
  ['Triple Kills', 'multi_3k'],
  ['Quadro Kills', 'multi_4k'],
  ['Penta Kills', 'multi_5k'],
];

const fixed = (n: number, digits: number) => String(Number(n.toFixed(digits)));
const ratio = (a: number, b: number, digits = 2) => fixed(a / Math.max(1, b), digits);
export const percent = (part: number, whole: number) =>
  whole > 0 ? String(Math.round((part / whole) * 100)) : '0';

/** Lines added together. A metric is in the sum when any line has it. */
export function sumMetrics(lines: readonly StatLine[]): Record<string, number> {
  const total: Record<string, number> = {};
  for (const line of lines) {
    for (const [key, value] of Object.entries(line.metrics)) {
      total[key] = (total[key] ?? 0) + value;
    }
  }
  return total;
}

function ratios(m: Partial<Record<string, number>>): Stats {
  const { kills, deaths, headshots, damage, rounds_played: rounds } = m;
  const out: Stats = {};
  if (kills === undefined) return out;
  if (deaths !== undefined) out['K/D Ratio'] = ratio(kills, deaths);
  if (headshots !== undefined) out['Headshots %'] = percent(headshots, kills);
  if (rounds) {
    out['K/R Ratio'] = ratio(kills, rounds);
    if (damage !== undefined) out.ADR = fixed(damage / rounds, 1);
  }
  return out;
}

/** One player's `player_stats` for a map. `won`: null while nobody has (or a draw). */
export function playerStats(line: StatLine, won: boolean | null): Stats {
  const m: Partial<Record<string, number>> = line.metrics;
  const out: Stats = { Result: won ? '1' : '0' };
  for (const [label, metric] of COUNTS) {
    const value = m[metric];
    if (value !== undefined) out[label] = String(value);
  }
  if (m.entry_kills !== undefined && m.entry_deaths !== undefined) {
    out['Entry Count'] = String(m.entry_kills + m.entry_deaths);
    out['Entry Wins'] = String(m.entry_kills);
  }
  return { ...out, ...ratios(m) };
}

/** What we add to a player's line: KAST, clutches and our own rating. */
export function ownStats(line: StatLine): Record<string, number | null> {
  const m: Partial<Record<string, number>> = line.metrics;
  const rounds = m.rounds_played;
  const kastRounds = m.kast_rounds;
  const kast =
    kastRounds !== undefined && rounds ? Math.round((kastRounds / rounds) * 1000) / 10 : m.kast;
  return {
    rating: m.rating ?? null,
    kast: kast ?? null,
    clutches_won: m.clutches_won ?? null,
    rounds_played: rounds ?? null,
  };
}

/** The longest run of wins, and the one going on now. `results` newest first. */
export function winStreaks(results: readonly boolean[]): { current: number; longest: number } {
  let longest = 0;
  let run = 0;
  for (const won of results) {
    run = won ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const firstLoss = results.indexOf(false);
  return { current: firstLoss === -1 ? results.length : firstLoss, longest };
}

/** Matches, wins, streaks and recent results, newest first. */
export function recordStats(results: readonly boolean[]): StatsWithResults {
  const wins = results.filter(Boolean).length;
  const streaks = winStreaks(results);
  return {
    Matches: String(results.length),
    Wins: String(wins),
    'Win Rate %': percent(wins, results.length),
    'Current Win Streak': String(streaks.current),
    'Longest Win Streak': String(streaks.longest),
    'Recent Results': results.slice(0, 5).map((won) => (won ? '1' : '0')),
  };
}

/** A player's totals and averages over `lines`. */
export function totalStats(lines: readonly StatLine[]): Stats {
  if (lines.length === 0) return {};
  const m: Partial<Record<string, number>> = sumMetrics(lines);
  const out: Stats = {};
  for (const [label, metric] of COUNTS) {
    const value = m[metric];
    if (value === undefined) continue;
    out[label === 'Headshots' ? 'Total Headshots' : label] = String(value);
  }
  const perLine = (metric: string) =>
    lines.map((l) => (l.metrics as Partial<Record<string, number>>)[metric] ?? 0);
  for (const [label, metric] of COUNTS.slice(0, 3)) {
    if (m[metric] !== undefined) out[`Average ${label}`] = fixed(average(perLine(metric)), 2);
  }
  const all: Partial<Stats> = ratios(m);
  const kills = perLine('kills');
  const deaths = perLine('deaths');
  const headshots = perLine('headshots');
  if (all['K/D Ratio'] !== undefined) {
    out['Average K/D Ratio'] = fixed(average(kills.map((k, i) => k / Math.max(1, deaths[i]))), 2);
  }
  if (all['Headshots %'] !== undefined) {
    out['Average Headshots %'] = fixed(
      average(kills.map((k, i) => (headshots[i] / Math.max(1, k)) * 100)),
      0
    );
  }
  return { ...out, ...ratios(m) };
}

/** `de_mirage` as `Mirage`. */
export function mapLabel(map: string): string {
  const name = map.replace(/^[a-z]{2,3}_/, '');
  return name.charAt(0).toUpperCase() + name.slice(1);
}
