/**
 * The Data API (`/api/data/v4`): the same paths and field names as FACEIT's Data API v4, so a
 * tool written for that API reads this platform after changing its base URL. What FACEIT has no
 * field for sits in an `auto_tournament` object, so the two never collide.
 *
 * This file is the pure part: paging, statuses, levels and ids. Nothing here reads the database.
 * A value the platform does not have is left empty ('' / null / []), never made up.
 */
import { predictWin } from 'openskill';
import type { Untrusted } from '../../utils/untrusted';

/** The platform has one board per game, so every region is this one. */
export const REGION = 'global';
/** Who runs the competitions here: the platform itself. */
export const ORGANIZER_ID = 'auto-tournament';

export interface Page {
  offset: number;
  limit: number;
}

export interface ItemList<T> {
  items: T[];
  start: number;
  end: number;
}

/** A request the Data API refuses; the router answers it in the API's error shape. */
export class DataApiError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string
  ) {
    super(message);
    this.name = 'DataApiError';
  }
}

export const notFound = (what: string) => new DataApiError(404, `${what} was not found`);

const ERROR_CODES: Record<number, string> = {
  400: 'err_bad_request',
  401: 'err_unauthorized',
  403: 'err_forbidden',
  404: 'err_not_found',
  500: 'err_internal',
};

export interface ErrorBody {
  message: string;
  errors: Array<{ message: string; code: string; http_status: number; parameters: string[] }>;
}

export function errorBody(status: number, message: string): ErrorBody {
  const code = ERROR_CODES[status] ?? 'err_internal';
  return { message, errors: [{ message, code, http_status: status, parameters: [] }] };
}

/** A whole number from the query, or `fallback` when it is not there. */
export function intParam(raw: Untrusted, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 0) {
    throw new DataApiError(400, `${name} must be a whole number, 0 or higher`);
  }
  return n;
}

/** `offset` and `limit`. A limit over the most a call gives is brought down to it. */
export function pageOf(query: Record<string, Untrusted>, max = 100, fallback = 20): Page {
  const limit = intParam(query.limit, 'limit', fallback);
  if (limit < 1) throw new DataApiError(400, 'limit must be 1 or higher');
  return { offset: intParam(query.offset, 'offset', 0), limit: Math.min(limit, max) };
}

/** A page the database already cut. */
export function listOf<T>(items: T[], page: Page): ItemList<T> {
  return { items, start: page.offset, end: page.offset + items.length };
}

/** A page of a list that is all here. */
export function paged<T>(all: T[], page: Page): ItemList<T> {
  return listOf(all.slice(page.offset, page.offset + page.limit), page);
}

export function textParam(raw: Untrusted): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return text === '' ? null : text;
}

export function requiredText(raw: Untrusted, name: string): string {
  const text = textParam(raw);
  if (text === null) throw new DataApiError(400, `${name} is required`);
  return text;
}

// --- matches ---------------------------------------------------------------

export type DataMatchStatus =
  | 'SCHEDULED'
  | 'VOTING'
  | 'CONFIGURING'
  | 'READY'
  | 'ONGOING'
  | 'MANUAL_RESULT'
  | 'FINISHED'
  | 'CANCELLED';

/** The platform's match status in the Data API's words. `voting`: its map veto is running. */
export function matchStatus(status: string, voting: boolean): DataMatchStatus {
  switch (status) {
    case 'ready':
      return 'CONFIGURING';
    case 'loaded':
      return 'READY';
    case 'live':
      return 'ONGOING';
    case 'completed':
      return 'FINISHED';
    case 'cancelled':
      return 'CANCELLED';
    case 'needs_decision':
      return 'MANUAL_RESULT';
    default:
      return voting ? 'VOTING' : 'SCHEDULED';
  }
}

/** `?type=` of a competition's matches, as the platform's own statuses; null for all of them. */
export function statusesOfType(raw: Untrusted): string[] | null {
  const type = textParam(raw) ?? 'all';
  switch (type) {
    case 'all':
      return null;
    case 'upcoming':
      return ['pending', 'ready'];
    case 'ongoing':
      return ['loaded', 'live', 'needs_decision'];
    case 'past':
      return ['completed', 'cancelled'];
    default:
      throw new DataApiError(400, 'type must be all, upcoming, ongoing or past');
  }
}

/** `?type=` of a list of competitions, as the platform's tournament statuses. */
export function tournamentStatusesOfType(raw: Untrusted): string[] | null {
  const type = textParam(raw) ?? 'all';
  switch (type) {
    case 'all':
      return null;
    case 'upcoming':
      return ['setup', 'ready'];
    case 'ongoing':
      return ['in_progress'];
    case 'past':
      return ['completed', 'cancelled'];
    default:
      throw new DataApiError(400, 'type must be all, upcoming, ongoing or past');
  }
}

export type Side = 'team1' | 'team2';
export type Faction = 'faction1' | 'faction2';
export const SIDES: readonly Side[] = ['team1', 'team2'];

export function factionOf(side: Side): Faction {
  return side === 'team1' ? 'faction1' : 'faction2';
}

/** '' for a map or a series without a winner (not over, or a draw). */
export function winnerFaction(side: Side | null): Faction | '' {
  return side === null ? '' : factionOf(side);
}

/** The id of a side: its team, or the side of this match when it has no team of its own. */
export function factionId(slug: string, side: Side, teamId: string | null | undefined): string {
  return teamId ?? `${slug}:${side}`;
}

export interface Skill {
  mu: number;
  sigma: number;
}

/**
 * Each side's chance to win, 0 to 1, from the players' ratings; null while a side has nobody
 * with a rating.
 */
export function winProbability(
  team1: readonly Skill[],
  team2: readonly Skill[]
): { team1: number; team2: number } | null {
  if (team1.length === 0 || team2.length === 0) return null;
  const p = predictWin([[...team1], [...team2]])[0];
  if (!Number.isFinite(p)) return null;
  const first = Math.round(p * 1000) / 1000;
  return { team1: first, team2: Math.round((1 - first) * 1000) / 1000 };
}

// --- ratings ---------------------------------------------------------------

/** Where levels 2 to 10 begin: the steps tools written for this API already draw. */
const LEVEL_STEPS = [501, 751, 901, 1051, 1201, 1351, 1531, 1751, 2001];
/** A rating above this was typed or imported as a CS2 Premier rating. */
const PREMIER_FROM = 5000;
const PREMIER_PER_LEVEL = 3000;

/** A rating as a level from 1 to 10. */
export function skillLevel(rating: number): number {
  if (rating > PREMIER_FROM) return Math.min(10, 1 + Math.floor(rating / PREMIER_PER_LEVEL));
  return 1 + LEVEL_STEPS.filter((from) => rating >= from).length;
}

export function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

// --- small things ----------------------------------------------------------

/** Unix seconds as an ISO date, '' when there is none. */
export function isoDate(seconds: number | null | undefined): string {
  return seconds == null ? '' : new Date(Number(seconds) * 1000).toISOString();
}

/** A stored path as a full address; an address that already is one stays. */
export function absoluteUrl(origin: string, url: string | null | undefined): string {
  if (!url) return '';
  return url.startsWith('/') ? `${origin}${url}` : url;
}

export function parseJson(raw: string | null | undefined): Untrusted {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Untrusted;
  } catch {
    return null;
  }
}

/** The ids in a team's stored roster, in its order. */
export function rosterIds(players: string | null | undefined): string[] {
  const list = parseJson(players);
  if (!Array.isArray(list)) return [];
  return (list as Untrusted[])
    .map((p) => (p && typeof p === 'object' ? (p as { steamId?: Untrusted }).steamId : null))
    .filter((id): id is string => typeof id === 'string' && id !== '');
}
