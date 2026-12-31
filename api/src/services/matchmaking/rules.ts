/**
 * Matchmaking rules with no database: cooldowns, who gets matched together,
 * and how a found group is split into two teams (docs/design/matchmaking.md,
 * phase 1). Kept pure so it is tested on its own.
 */
import { randomInt } from 'crypto';
import type { Untrusted } from '../../utils/untrusted';
import { pointsPerMu, type RatingScale } from './ratingScale';

export type MatchmakingMode = '5v5' | '2v2' | '1v1';

/**
 * Players per team for each mode. 2v2 is wingman (CS2's wingman rules and
 * maps). 2v2 and 1v1 are off unless an admin turns them on (`mm_modes`); 1v1
 * is an aim duel on the wingman maps, and the way to test matchmaking with two
 * accounts.
 */
export const TEAM_SIZE: Record<MatchmakingMode, number> = { '5v5': 5, '2v2': 2, '1v1': 1 };

/** The admin's map pool per mode (`mm_mode_pools`, JSON `{ mode: poolId }`); unknown modes and bad ids dropped. */
export function parseModePools(raw: Untrusted): Partial<Record<MatchmakingMode, number>> {
  let v: Untrusted = raw;
  try {
    if (typeof raw === 'string') v = JSON.parse(raw);
  } catch {
    v = null;
  }
  const out: Partial<Record<MatchmakingMode, number>> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [mode, id] of Object.entries(v as Record<string, Untrusted>)) {
    if (isMode(mode) && typeof id === 'number' && Number.isInteger(id) && id > 0) out[mode] = id;
  }
  return out;
}

/** Modes on when the admin never chose (`mm_modes` unset). */
export const DEFAULT_MODES: MatchmakingMode[] = Object.keys(TEAM_SIZE) as MatchmakingMode[];

/** The admin's modes (`mm_modes`, a JSON array); anything unknown is dropped, nothing left = the default. */
export function parseEnabledModes(raw: Untrusted): MatchmakingMode[] {
  let v: Untrusted = raw;
  try {
    if (typeof raw === 'string') v = JSON.parse(raw);
  } catch {
    v = null;
  }
  const modes = Array.isArray(v)
    ? [...new Set(v.filter((m): m is MatchmakingMode => isMode(m)))]
    : [];
  return modes.length > 0 ? modes : DEFAULT_MODES;
}

export const MODES = Object.keys(TEAM_SIZE) as MatchmakingMode[];

export function isMode(value: Untrusted): value is MatchmakingMode {
  return typeof value === 'string' && (MODES as string[]).includes(value);
}

/** Seconds to accept a found match, unless an admin chose (`mm_accept_seconds`). */
export const DEFAULT_ACCEPT_SECONDS = 20;

export const isAcceptSeconds = (v: Untrusted): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 5 && v <= 300;

/** The admin's accept time as stored; anything invalid is the default. */
export function parseAcceptSeconds(raw: Untrusted): number {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return isAcceptSeconds(n) ? n : DEFAULT_ACCEPT_SECONDS;
}

export interface DeclineCooldown {
  /** Off: declines and no-shows are still recorded, but nobody has to wait. */
  enabled: boolean;
  /** Seconds for the 1st, 2nd, … offence in 24 hours; the last one repeats. */
  steps: number[];
}

/** The cooldown for a decline or no-show: 2 min, 10 min, 1 h, 24 h. */
export const DEFAULT_DECLINE_COOLDOWN: DeclineCooldown = {
  enabled: true,
  steps: [2 * 60, 10 * 60, 60 * 60, 24 * 60 * 60],
};

/** Validate an admin's new decline cooldown; null when it is not valid. */
export function validateDeclineCooldown(input: Untrusted): DeclineCooldown | null {
  const v = (input ?? {}) as Record<string, Untrusted>;
  const steps = v.steps;
  if (typeof v.enabled !== 'boolean' || !Array.isArray(steps)) return null;
  if (steps.length < 1 || steps.length > 10) return null;
  if (!steps.every((s) => Number.isInteger(s) && s >= 1 && s <= 7 * 24 * 60 * 60)) return null;
  return { enabled: v.enabled, steps: steps as number[] };
}

/** The admin's decline cooldown (`mm_decline_cooldown`, JSON); anything invalid is the default. */
export function parseDeclineCooldown(raw: Untrusted): DeclineCooldown {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return validateDeclineCooldown(v) ?? DEFAULT_DECLINE_COOLDOWN;
  } catch {
    return DEFAULT_DECLINE_COOLDOWN;
  }
}

/** Offences count toward the ladder for this long; a clean day resets it. */
export const OFFENCE_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * The cooldown for a new offence, given how many the player already had in
 * the last 24 hours (not counting this one).
 */
export function cooldownSeconds(
  previousOffencesIn24h: number,
  { enabled, steps }: DeclineCooldown = DEFAULT_DECLINE_COOLDOWN
): number {
  if (!enabled) return 0;
  const step = Math.max(0, Math.floor(previousOffencesIn24h));
  return steps[Math.min(step, steps.length - 1)];
}

/** Abandons (left or never joined): 1 h, doubling for each one in the last 7 days, at most 7 days. */
export const ABANDON_WINDOW_SECONDS = 7 * 24 * 60 * 60;
export const ABANDON_BASE_SECONDS = 60 * 60;

export function abandonCooldownSeconds(previousAbandonsIn7d: number): number {
  const n = Math.max(0, Math.floor(previousAbandonsIn7d));
  return Math.min(ABANDON_WINDOW_SECONDS, ABANDON_BASE_SECONDS * 2 ** Math.min(n, 10));
}

/** How long a player may be missing from a match before it counts as an abandon. */
export const ABANDON_GRACE_SECONDS = 5 * 60;

/**
 * Presence rule for one player of a matchmaking match, from what the watcher
 * saw. `serverReadyAt`: when the match was loaded on the server.
 * `watchingSince`: when the watcher started seeing this match (a restart
 * forgets who was connected, so nobody is judged on time it did not see).
 */
export function isAbandon(input: {
  now: number;
  serverReadyAt: number;
  watchingSince: number;
  /** Last time the player was seen connected; null = never. */
  lastSeen: number | null;
}): boolean {
  const from = Math.max(input.serverReadyAt, input.watchingSince);
  if (input.now - from < ABANDON_GRACE_SECONDS) return false;
  if (input.lastSeen === null) return true;
  return input.now - input.lastSeen >= ABANDON_GRACE_SECONDS;
}

/**
 * Every player of a match is gone at once (none seen connected): what a map change, a server
 * restart or a crash looks like, so nobody is penalized for it. `alreadyFlagged` players count as
 * gone. An admin's change_map banned all ten players of a game for an hour (NTLAN, 2026-10-16).
 */
export function everyoneGone(players: number, newlyGone: number, alreadyFlagged: number): boolean {
  return players > 0 && newlyGone + alreadyFlagged >= players;
}

/** Seconds after a matchmaking match ends that its players can agree to a rematch. */
export const REMATCH_SECONDS = 120;

/**
 * A rematch can still be agreed: the match finished (not cancelled) less than REMATCH_SECONDS
 * ago. `completedAt` in epoch seconds.
 */
export function rematchOpen(
  match: { status: string; completed_at: number | null } | null,
  now: number
): boolean {
  if (!match || match.status !== 'completed' || !match.completed_at) return false;
  return now - Number(match.completed_at) < REMATCH_SECONDS;
}

/** Seconds the other team has to answer once a player asked for a rematch. */
export const REMATCH_ANSWER_SECONDS = 30;

/**
 * One team's answer to a rematch, from its players' votes (true = yes, false = no, null = not
 * answered; a party's vote is already on every member). Before the time is up a team has decided
 * once a majority of its players said yes, or once a yes majority can no longer be reached (a tie
 * is a no). When time is up not answering counts as no: a yes still needs a majority of the whole
 * team. A team with no players (the bots' side of a bot-filled game) always says yes.
 */
export function teamRematchAnswer(
  votes: Array<boolean | null>,
  expired: boolean
): 'yes' | 'no' | 'open' {
  const n = votes.length;
  if (n === 0) return 'yes';
  const yes = votes.filter((v) => v === true).length;
  const no = votes.filter((v) => v === false).length;
  if (yes * 2 > n) return 'yes';
  return expired || (n - no) * 2 <= n ? 'no' : 'open';
}

/** The rematch from both teams' answers: both yes = ready, either no = declined. */
export function rematchOutcome(
  players: Array<{ team: number; vote: boolean | null }>,
  expired: boolean
): 'ready' | 'declined' | 'voting' {
  const answers = [1, 2].map((team) =>
    teamRematchAnswer(
      players.filter((p) => p.team === team).map((p) => p.vote),
      expired
    )
  );
  if (answers.includes('no')) return 'declined';
  if (answers.every((a) => a === 'yes')) return 'ready';
  return 'voting';
}

/** A party waiting in the queue. */
export interface QueuedParty {
  entryId: string;
  partyId: string;
  /** Player ids in the party (1 to team size). */
  players: string[];
  /** Epoch seconds; kept when a party is put back at the front. */
  queuedAt: number;
  /** Each player's matchmaking mu, same order as `players` (phase 2). Omitted: no ratings. */
  mus?: number[];
  /** The party's rating for matching (`partyRating`). */
  rating?: number;
  /** How far from `rating` this party accepts others, in mu (`searchWindow`). */
  window?: number;
  /** The party asked for bots in the empty seats (`findBotFillGroup`). */
  botFill?: boolean;
  /** Its lowest member's `trustScore` (never shown); omitted without enough votes. */
  trust?: number;
}

/** Votes before a player's trust counts: a few bad games say little. */
export const TRUST_MIN_VOTES = 20;
/** Waiting this much longer outweighs the widest trust gap: a preference, never a block. */
const TRUST_GAP_WAIT_SECONDS = 120;

/**
 * How well a player's votes hold up: the lower bound of the Wilson interval at
 * 95%, so 19 of 20 scores below 950 of 1000. Null below `TRUST_MIN_VOTES`.
 */
export function trustScore(up: number, down: number): number | null {
  const n = up + down;
  if (n < TRUST_MIN_VOTES) return null;
  const z = 1.96;
  const p = up / n;
  const spread = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return (p + (z * z) / (2 * n) - spread) / (1 + (z * z) / n);
}

/**
 * The order to try `candidates` for a group led by `anchor`: oldest first, with
 * a party of different trust treated as having joined up to 2 minutes later.
 * It only changes who is picked first when there is a choice.
 */
function byWaitAndTrust(candidates: QueuedParty[], anchor: QueuedParty): QueuedParty[] {
  const at = (p: QueuedParty) =>
    p.queuedAt +
    (p.trust === undefined || anchor.trust === undefined
      ? 0
      : Math.abs(p.trust - anchor.trust) * TRUST_GAP_WAIT_SECONDS);
  return [...candidates].sort((a, b) => at(a) - at(b));
}

/** Modes a party may fill with bots: 1v1 against a bot is no match. */
export const BOT_FILL_MODES: readonly MatchmakingMode[] = ['2v2', '5v5'];

/**
 * A bot-filled game for parties that asked for one, when no full match formed
 * (`findGroup` first). The oldest such party anchors it and other bot-fill
 * parties join, oldest first, while the players still fit; ratings play no part
 * (bot-filled games are unrated). Null when no party asked for bots.
 */
export function findBotFillGroup(queue: QueuedParty[], teamSize: number): QueuedParty[] | null {
  const ordered = queue
    .filter((p) => p.botFill && p.players.length > 0 && p.players.length <= teamSize)
    .sort((a, b) => a.queuedAt - b.queuedAt || a.entryId.localeCompare(b.entryId));
  if (ordered.length === 0) return null;
  const group: QueuedParty[] = [];
  for (const party of ordered) {
    if (splitBotFill([...group, party], teamSize)) group.push(party);
  }
  return group;
}

/**
 * Two teams of at most `teamSize` for a bot-filled game, parties kept whole:
 * largest party first, each to the side with fewer players. One party alone
 * plays together against bots. Null when they do not fit.
 */
export function splitBotFill(
  group: QueuedParty[],
  teamSize: number
): [QueuedParty[], QueuedParty[]] | null {
  const teams: [QueuedParty[], QueuedParty[]] = [[], []];
  const size = (t: QueuedParty[]) => t.reduce((n, p) => n + p.players.length, 0);
  const bySize = [...group].sort(
    (a, b) => b.players.length - a.players.length || a.queuedAt - b.queuedAt
  );
  for (const party of bySize) {
    const order = size(teams[0]) <= size(teams[1]) ? [0, 1] : [1, 0];
    const fits = order.find((i) => size(teams[i]) + party.players.length <= teamSize);
    if (fits === undefined) return null;
    teams[fits].push(party);
  }
  return teams;
}

// --- ratings (phase 2) -------------------------------------------------
//
// Matching uses OpenSkill mu (the design's "for finding fair games, it uses
// mu"). The settings are in the points players see: 200 per mu on the standard
// scale, more on the CS2 Premier one (ratingScale.ts).

const STANDARD_POINTS = pointsPerMu('standard');

export interface SearchWindowSettings {
  /** Display Elo at the start of the search. */
  start: number;
  /** Display Elo added every `everySeconds`. */
  step: number;
  everySeconds: number;
  /** Display Elo cap while waiting less than `uncappedAfterSeconds`. */
  cap: number;
  /** After this long in the queue, any rating is accepted. */
  uncappedAfterSeconds: number;
  /** Points per mu of the scale these numbers are on. */
  pointsPerMu: number;
}

export const DEFAULT_SEARCH_WINDOW: SearchWindowSettings = {
  start: 100,
  step: 50,
  everySeconds: 30,
  cap: 400,
  uncappedAfterSeconds: 5 * 60,
  pointsPerMu: STANDARD_POINTS,
};

/** How much wider a scale's numbers are than the standard one's. */
export function windowFactor(scale: RatingScale): number {
  return pointsPerMu(scale) / STANDARD_POINTS;
}

/** A stored search window's numbers on another scale, the same width in skill. */
export function rescaleSearchWindow(
  raw: string | null,
  from: RatingScale,
  to: RatingScale
): string | null {
  if (!raw || from === to) return raw;
  const w = parseSearchWindow(raw, from);
  const by = windowFactor(to) / windowFactor(from);
  return JSON.stringify({
    start: Math.round(w.start * by),
    step: Math.round(w.step * by),
    cap: Math.round(w.cap * by),
    uncappedAfterMinutes: Number.isFinite(w.uncappedAfterSeconds)
      ? w.uncappedAfterSeconds / 60
      : null,
  });
}

/** Matches in 30 days that give a place on the leaderboard (10 unless an admin changed it). */
export function parseLeaderboardMinGames(raw: Untrusted): number {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return isLeaderboardMinGames(n) ? n : 10;
}

export function isLeaderboardMinGames(value: Untrusted): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100;
}

/**
 * The admin's search window (Settings -> Matchmaking), as stored in
 * `mm_search_window`: display Elo, and minutes until any rating is accepted
 * (null = never). Anything missing or out of range falls back to the default.
 * Defaults and limits follow the rating scale.
 */
export function parseSearchWindow(
  raw: Untrusted,
  scale: RatingScale = 'standard'
): SearchWindowSettings {
  const by = windowFactor(scale);
  let v: Record<string, Untrusted> = {};
  try {
    v = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, Untrusted>;
  } catch {
    v = {};
  }
  if (!v || typeof v !== 'object') v = {};
  const num = (x: Untrusted, min: number, max: number, fallback: number) =>
    typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? Math.round(x) : fallback;
  const d = DEFAULT_SEARCH_WINDOW;
  const start = num(v.start, 0, 2000 * by, d.start * by);
  const step = num(v.step, 0, 1000 * by, d.step * by);
  const cap = Math.max(start, num(v.cap, 0, 5000 * by, d.cap * by));
  const minutes =
    v.uncappedAfterMinutes === null
      ? null
      : num(v.uncappedAfterMinutes, 1, 120, d.uncappedAfterSeconds / 60);
  return {
    start,
    step,
    everySeconds: d.everySeconds,
    cap,
    uncappedAfterSeconds: minutes === null ? Number.POSITIVE_INFINITY : minutes * 60,
    pointsPerMu: pointsPerMu(scale),
  };
}

/** Validate an admin's new search window; null when it is not valid. */
export function validateSearchWindow(
  input: Untrusted,
  scale: RatingScale = 'standard'
): { start: number; step: number; cap: number; uncappedAfterMinutes: number | null } | null {
  const v = (input ?? {}) as Record<string, Untrusted>;
  const int = (x: Untrusted, min: number, max: number) =>
    typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;
  const by = windowFactor(scale);
  if (!int(v.start, 0, 2000 * by) || !int(v.step, 0, 1000 * by) || !int(v.cap, 0, 5000 * by))
    return null;
  if ((v.cap as number) < (v.start as number)) return null;
  if (v.uncappedAfterMinutes !== null && !int(v.uncappedAfterMinutes, 1, 120)) return null;
  return {
    start: v.start as number,
    step: v.step as number,
    cap: v.cap as number,
    uncappedAfterMinutes: v.uncappedAfterMinutes as number | null,
  };
}

/** The search window in mu after `waitedSeconds` in the queue (Infinity = any rating). */
export function searchWindow(
  waitedSeconds: number,
  s: SearchWindowSettings = DEFAULT_SEARCH_WINDOW
): number {
  const waited = Math.max(0, waitedSeconds);
  if (waited >= s.uncappedAfterSeconds) return Number.POSITIVE_INFINITY;
  const elo = Math.min(s.cap, s.start + Math.floor(waited / s.everySeconds) * s.step);
  return elo / s.pointsPerMu;
}

/** Points (standard scale) a party pays per extra member (decided 2026-09-29: "a small premium"). */
export const PARTY_PREMIUM_ELO = 20;

/**
 * A party's rating: leans towards its best player so a strong player can't
 * carry a weak friend into low games (`0.7 × average + 0.3 × max`), plus a
 * small premium per extra member for playing together.
 */
export function partyRating(mus: number[]): number {
  if (mus.length === 0) return 0;
  const avg = mus.reduce((a, b) => a + b, 0) / mus.length;
  const max = Math.max(...mus);
  return 0.7 * avg + 0.3 * max + ((mus.length - 1) * PARTY_PREMIUM_ELO) / STANDARD_POINTS;
}

/** Two parties may meet when each is inside the other's window. */
function compatible(a: QueuedParty, b: QueuedParty): boolean {
  if (a.rating === undefined || b.rating === undefined) return true;
  const gap = Math.abs(a.rating - b.rating);
  return (
    gap <= (a.window ?? Number.POSITIVE_INFINITY) && gap <= (b.window ?? Number.POSITIVE_INFINITY)
  );
}

/**
 * Pick one group that fills a match exactly (2 × team size players), never
 * splitting a party. Greedy and fair to the longest wait: the oldest entry is
 * the anchor, then others are added oldest first; if no exact fill exists for
 * that anchor, the next oldest is tried. Returns null when nothing fits.
 */
/**
 * Few searching: fewer players in the mode's queue than two matches need. Then
 * ratings do not hold anyone back, a match now beats a close one later (two
 * players far apart waited five minutes in an empty 1v1 queue, 2026-10-12).
 * With more searching, the rating window applies as before.
 */
export function fewSearching(queue: QueuedParty[], teamSize: number): boolean {
  const players = queue.reduce((n, p) => n + p.players.length, 0);
  return players < teamSize * 2 * 2;
}

export function findGroup(queue: QueuedParty[], teamSize: number): QueuedParty[] | null {
  const need = teamSize * 2;
  const open = fewSearching(queue, teamSize);
  const ordered = [...queue]
    .map((p) => (open ? { ...p, window: Number.POSITIVE_INFINITY } : p))
    .filter((p) => p.players.length > 0 && p.players.length <= teamSize)
    .sort((a, b) => a.queuedAt - b.queuedAt || a.entryId.localeCompare(b.entryId));

  for (let anchor = 0; anchor < ordered.length; anchor++) {
    const picked = pickExact(
      byWaitAndTrust(ordered.slice(anchor + 1), ordered[anchor]),
      need - ordered[anchor].players.length,
      [ordered[anchor]]
    );
    if (picked) {
      const group = [ordered[anchor], ...picked];
      if (splitTeams(group, teamSize)) return group;
    }
  }
  return null;
}

/**
 * Oldest-first subset of `candidates` with exactly `need` players, each
 * compatible with every party already `chosen` (backtracking; queues are small).
 */
function pickExact(
  candidates: QueuedParty[],
  need: number,
  chosen: QueuedParty[]
): QueuedParty[] | null {
  if (need === 0) return [];
  for (let i = 0; i < candidates.length; i++) {
    const size = candidates[i].players.length;
    if (size > need || !chosen.every((c) => compatible(c, candidates[i]))) continue;
    const rest = pickExact(candidates.slice(i + 1), need - size, [...chosen, candidates[i]]);
    if (rest) return [candidates[i], ...rest];
  }
  return null;
}

/**
 * Split a group into two teams of `teamSize`, parties kept whole. With
 * ratings (`mus` on every party) it is the fairest split: the smallest gap in
 * total mu, then in the strongest player per team, ties broken at random.
 * Without, random among the valid ones (`random` is injectable for tests).
 * Returns null when parties can't be split evenly (for example a 4-stack and
 * a 3-stack in 5v5 with only three solos).
 */
export function splitTeams(
  group: QueuedParty[],
  teamSize: number,
  random: () => number = Math.random
): [QueuedParty[], QueuedParty[]] | null {
  const total = group.reduce((n, p) => n + p.players.length, 0);
  if (total !== teamSize * 2) return null;

  const splits: number[] = [];
  const count = group.length;
  // Party 0 always goes to team 1, so mirrored splits are counted once.
  for (let mask = 0; mask < 1 << count; mask++) {
    if (!(mask & 1)) continue;
    let size = 0;
    for (let i = 0; i < count; i++) if (mask & (1 << i)) size += group[i].players.length;
    if (size === teamSize) splits.push(mask);
  }
  if (splits.length === 0) return null;

  let candidates = splits;
  if (group.every((p) => p.mus && p.mus.length === p.players.length)) {
    const score = (mask: number): [number, number] => {
      const side = (inTeam1: boolean) =>
        group.filter((_, i) => !!(mask & (1 << i)) === inTeam1).flatMap((p) => p.mus!);
      const a = side(true);
      const b = side(false);
      const sum = (xs: number[]) => xs.reduce((x, y) => x + y, 0);
      return [Math.abs(sum(a) - sum(b)), Math.abs(Math.max(...a) - Math.max(...b))];
    };
    const scored = splits.map((mask) => ({ mask, s: score(mask) }));
    const EPS = 1e-9;
    const bestTotal = Math.min(...scored.map((x) => x.s[0]));
    const byTotal = scored.filter((x) => x.s[0] <= bestTotal + EPS);
    const bestTop = Math.min(...byTotal.map((x) => x.s[1]));
    candidates = byTotal.filter((x) => x.s[1] <= bestTop + EPS).map((x) => x.mask);
  }

  const mask =
    candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
  const team1 = group.filter((_, i) => mask & (1 << i));
  const team2 = group.filter((_, i) => !(mask & (1 << i)));
  return random() < 0.5 ? [team1, team2] : [team2, team1];
}

/**
 * A party invite code: 10 characters from 32 without lookalikes (50 bits).
 * It is the only thing that lets someone join a party, so it comes from the
 * crypto RNG.
 */
export function inviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 10; i++) code += alphabet[randomInt(alphabet.length)];
  return code;
}

/**
 * Free servers a tournament match may take while matchmaking is in use:
 * tournaments go first, but `reserved` servers stay free for matchmaking
 * (decided 2026-09-29). Only while matchmaking has players waiting, so
 * nothing is held back for nobody.
 */
export function freeForTournament(
  free: number,
  reserved: number,
  matchmakingWaiting: boolean
): number {
  if (!matchmakingWaiting || reserved <= 0) return free;
  return Math.max(0, free - reserved);
}

/** The admin's "servers kept free for matchmaking": a whole number 0-50, else 0. */
export function parseReservedServers(raw: Untrusted): number {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 50 ? n : 0;
}

/**
 * The captain of a team: the leader of its largest party (a tie: the party
 * that queued first); a team of solos: the highest rated (a tie: queued first,
 * then id). `members` are one team's players, `leaders` maps party id to its
 * leader's player id, `mus` is each player's rating.
 */
export function pickCaptain(
  members: { playerId: string; partyId: string; queuedAt: number | null }[],
  leaders: Map<string, string>,
  mus: Map<string, number>
): string | null {
  if (members.length === 0) return null;
  const at = (m: { queuedAt: number | null }) => m.queuedAt ?? Number.MAX_SAFE_INTEGER;
  const sizes = new Map<string, number>();
  for (const m of members) sizes.set(m.partyId, (sizes.get(m.partyId) ?? 0) + 1);
  const best = [...members].sort(
    (a, b) =>
      sizes.get(b.partyId)! - sizes.get(a.partyId)! ||
      at(a) - at(b) ||
      (mus.get(b.playerId) ?? 0) - (mus.get(a.playerId) ?? 0) ||
      a.playerId.localeCompare(b.playerId)
  )[0];
  if (sizes.get(best.partyId)! > 1) {
    const leader = leaders.get(best.partyId);
    if (leader && members.some((m) => m.playerId === leader && m.partyId === best.partyId))
      return leader;
  }
  // Solos: highest rated.
  return [...members].sort(
    (a, b) =>
      (mus.get(b.playerId) ?? 0) - (mus.get(a.playerId) ?? 0) ||
      at(a) - at(b) ||
      a.playerId.localeCompare(b.playerId)
  )[0].playerId;
}
