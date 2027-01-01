/**
 * Tournaments for the Data API. FACEIT has championships and tournaments; here a tournament is
 * both, under the same id, so either set of paths finds it. One still being set up with sign-up
 * closed is not there, as on the site.
 */
import { db, type SqlValue } from '../../config/database';
import type { DbTournamentRow } from '../../types/database.types';
import type { TournamentResponse, TournamentSettings } from '../../types/tournament.types';
import { tournamentPlaces } from '../../utils/matchProgression';
import { tournamentRowToResponse } from '../../utils/tournamentRow';
import { ratingGame } from '../gameRatings';
import { matchTimesOf } from '../matchTimes';
import { windowOfSettings } from '../tournamentSignupService';
import {
  absoluteUrl,
  listOf,
  matchStatus,
  notFound,
  ORGANIZER_ID,
  paged,
  REGION,
  tournamentStatusesOfType,
  winnerFaction,
  type Page,
  type Side,
} from './format';
import { loadMatchFacts, type MatchFacts, type MatchRow } from './matchFacts';
import { matchView, seriesScore } from './matchViews';
import { teamIdsOf } from './players';
import { teamsById } from './teams';
import type { Untrusted } from '../../utils/untrusted';

interface Entries {
  /** Team ids in it (a shuffle: none until its rounds are drawn). */
  teams: string[];
  registered: string[];
  /** Teams with a player checked in. */
  checkedIn: string[];
  /** Players of a shuffle. */
  players: number;
}

export interface Event {
  id: number;
  t: TournamentResponse;
  settings: Partial<TournamentSettings>;
  signup: ReturnType<typeof windowOfSettings>;
  entries: Entries;
}

const isDraft = (t: TournamentResponse) =>
  t.status === 'setup' && (t.settings as Partial<TournamentSettings>).registrationOpen !== true;

async function withEntries(rows: DbTournamentRow[]): Promise<Event[]> {
  const ids = rows.map((r) => r.id);
  const [registered, checkedIn, pool] = await Promise.all([
    db.queryAsync<{ tournament_id: number; team_id: string }>(
      `SELECT tournament_id, team_id FROM tournament_registrations
        WHERE tournament_id = ANY(?::int[]) ORDER BY created_at, team_id`,
      [ids]
    ),
    db.queryAsync<{ tournament_id: number; team_id: string }>(
      `SELECT DISTINCT tournament_id, team_id FROM tournament_checkins
        WHERE tournament_id = ANY(?::int[])`,
      [ids]
    ),
    db.queryAsync<{ tournament_id: number; players: number }>(
      `SELECT tournament_id, COUNT(*)::int AS players FROM shuffle_tournament_players
        WHERE tournament_id = ANY(?::int[]) AND left_at IS NULL GROUP BY tournament_id`,
      [ids]
    ),
  ]);
  return rows.map((row) => {
    const t = tournamentRowToResponse(row);
    const of = (list: Array<{ tournament_id: number; team_id: string }>) =>
      list.filter((r) => r.tournament_id === row.id).map((r) => r.team_id);
    return {
      id: row.id,
      t,
      settings: t.settings,
      signup: windowOfSettings(row.settings ?? null),
      entries: {
        teams: t.teamIds,
        registered: of(registered),
        checkedIn: of(checkedIn),
        players: pool.find((p) => p.tournament_id === row.id)?.players ?? 0,
      },
    };
  });
}

/** The public tournaments, newest first. */
export async function listEvents(filter: { game?: string | null; type?: Untrusted } = {}) {
  const statuses = tournamentStatusesOfType(filter.type);
  const where: string[] = ['TRUE'];
  const params: SqlValue[] = [];
  if (filter.game) {
    where.push("LOWER(COALESCE(game, 'cs2')) = ?");
    params.push(ratingGame(filter.game));
  }
  if (statuses) {
    where.push('status = ANY(?::text[])');
    params.push(statuses);
  }
  const rows = await db.queryAsync<DbTournamentRow>(
    `SELECT * FROM tournament WHERE ${where.join(' AND ')} ORDER BY id DESC`,
    params
  );
  return (await withEntries(rows)).filter((e) => !isDraft(e.t));
}

export async function requireEvent(rawId: string): Promise<Event> {
  const id = /^\d{1,9}$/.test(rawId) ? Number(rawId) : null;
  const rows =
    id === null
      ? []
      : await db.queryAsync<DbTournamentRow>('SELECT * FROM tournament WHERE id = ?', [id]);
  const event = (await withEntries(rows)).at(0);
  if (!event || isDraft(event.t)) throw notFound('The competition');
  return event;
}

// --- what one looks like ---------------------------------------------------

const eventUrl = (origin: string, id: number) => `${origin}/tournament/${id}`;
const bestOfFormat = (format: string) => Number(/(\d+)/.exec(format)?.[1] ?? 1);
const unix = (iso: string | null | undefined) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};

/** Every team in it: the field once it is set, until then whoever signed up. */
const teamsIn = (e: Event) => (e.entries.teams.length > 0 ? e.entries.teams : e.entries.registered);
const sizeOfTeam = (e: Event) => e.t.teamSize ?? 5;

function playersIn(e: Event) {
  const count = e.entries.players > 0 ? e.entries.players : teamsIn(e).length * sizeOfTeam(e);
  return { count, checkedIn: e.entries.checkedIn.length * sizeOfTeam(e) };
}

/** Our statuses in the words FACEIT uses for a championship. */
function championshipStatus(e: Event): string {
  const words: Record<TournamentResponse['status'], string> = {
    setup: 'join',
    ready: 'schedule',
    in_progress: 'started',
    completed: 'finished',
    cancelled: 'cancelled',
  };
  return words[e.t.status];
}

/** When it starts, or started (unix seconds); 0 when no time is set. */
function startOf(e: Event): number {
  const rounds: Record<number, number> = matchTimesOf(e.settings)?.rounds ?? {};
  const first = Math.min(...Object.values(rounds));
  return e.t.started_at ?? (Number.isFinite(first) ? first : 0);
}

const ownFields = (e: Event) => ({
  id: e.id,
  status: e.t.status,
  format: e.t.type,
  best_of: bestOfFormat(e.t.format),
  created_at: e.t.created_at,
  started_at: e.t.started_at ?? null,
  completed_at: e.t.completed_at ?? null,
  team_ids: teamsIn(e),
});

export function championshipView(e: Event, origin: string) {
  const slots = e.settings.maxTeams ?? teamsIn(e).length;
  return {
    id: String(e.id),
    championship_id: String(e.id),
    name: e.t.name,
    description: e.settings.description ?? '',
    type: e.t.type,
    status: championshipStatus(e),
    game_id: ratingGame(e.t.game),
    organizer_id: ORGANIZER_ID,
    region: REGION,
    avatar: '',
    background_image: '',
    cover_image: absoluteUrl(origin, e.t.bannerUrl),
    featured: false,
    full: e.settings.maxTeams != null && teamsIn(e).length >= e.settings.maxTeams,
    anticheat_required: false,
    slots,
    current_subscriptions: teamsIn(e).length,
    subscription_start: unix(e.signup.registrationOpensAt),
    subscription_end: unix(e.signup.registrationClosesAt),
    subscriptions_locked: e.settings.registrationOpen !== true,
    championship_start: startOf(e),
    checkin_enabled: e.settings.checkInRequired === true,
    checkin_start: unix(e.settings.checkInOpensAt),
    checkin_clear: unix(e.settings.checkInClosesAt),
    join_checks: {},
    prizes: [],
    schedule: {},
    screening: {},
    stream: {},
    substitution_configuration: {},
    seeding_strategy: e.settings.seedingMethod ?? '',
    rules_id: '',
    total_groups: 1,
    total_prizes: 0,
    total_rounds: 0,
    faceit_url: eventUrl(origin, e.id),
    auto_tournament: {
      ...ownFields(e),
      organizer: e.settings.organizer ?? null,
      location: e.settings.location ?? null,
      prizes: e.settings.prizes ?? [],
      rules: e.settings.rules ?? [],
    },
  };
}

export function tournamentView(e: Event, origin: string) {
  const players = playersIn(e);
  const size = sizeOfTeam(e);
  return {
    tournament_id: String(e.id),
    competition_id: String(e.id),
    name: e.t.name,
    description: e.settings.description ?? '',
    status: championshipStatus(e),
    game_id: ratingGame(e.t.game),
    organizer_id: ORGANIZER_ID,
    region: REGION,
    featured_image: absoluteUrl(origin, e.t.bannerUrl),
    cover_image: absoluteUrl(origin, e.t.bannerUrl),
    match_type: `${size}v${size}`,
    invite_type: '',
    membership_type: '',
    prize_type: '',
    total_prize: '',
    rule: '',
    anticheat_required: false,
    calculate_elo: true,
    custom: false,
    best_of: bestOfFormat(e.t.format),
    team_size: size,
    min_skill: 0,
    max_skill: 0,
    number_of_players: players.count,
    number_of_players_joined: players.count,
    number_of_players_checkedin: players.checkedIn,
    number_of_players_participants: players.count,
    subscriptions_count: teamsIn(e).length,
    substitutes_allowed: 0,
    substitutions_allowed: 0,
    whitelist_countries: [],
    rounds: [],
    voting: {},
    started_at: startOf(e),
    faceit_url: eventUrl(origin, e.id),
    auto_tournament: ownFields(e),
  };
}

/** A championship or tournament in a search result. */
export function competitionHit(e: Event, organizerName: string) {
  return {
    competition_id: String(e.id),
    competition_type: 'championship',
    name: e.t.name,
    game: ratingGame(e.t.game),
    region: REGION,
    status: championshipStatus(e),
    organizer_id: ORGANIZER_ID,
    organizer_name: organizerName,
    organizer_type: '',
    prize_type: '',
    total_prize: '',
    number_of_members: playersIn(e).count,
    players_joined: playersIn(e).count,
    players_checkedin: playersIn(e).checkedIn,
    slots: e.settings.maxTeams ?? teamsIn(e).length,
    started_at: startOf(e),
  };
}

// --- its matches, teams and result -----------------------------------------

/** A tournament's matches, in the order of its bracket. */
export async function eventMatches(
  e: Event,
  statuses: string[] | null,
  page: Page,
  origin: string
) {
  const rows = await db.queryAsync<MatchRow>(
    `SELECT * FROM matches WHERE tournament_id = ? ${statuses ? 'AND status = ANY(?::text[])' : ''}
      ORDER BY round, match_number, id LIMIT ? OFFSET ?`,
    [e.id, ...(statuses ? [statuses] : []), page.limit, page.offset]
  );
  const facts = await loadMatchFacts(rows);
  return listOf(
    facts.map((f) => matchView(f, origin)),
    page
  );
}

function bracketMatch(facts: MatchFacts, position: number, origin: string) {
  const score = seriesScore(facts);
  const view = (side: Side) => ({
    team_id: facts.sides[side].teamId ?? '',
    nickname: facts.sides[side].name,
    avatar: absoluteUrl(origin, facts.sides[side].logo),
  });
  return {
    match_id: facts.row.slug,
    round: facts.row.round,
    position,
    state: matchStatus(facts.row.status, facts.vote?.status === 'in_progress').toLowerCase(),
    teams: { faction1: view('team1'), faction2: view('team2') },
    results: {
      winner: winnerFaction(facts.winner),
      score: { faction1: score.team1, faction2: score.team2 },
    },
    faceit_url: `${origin}/match/${encodeURIComponent(facts.row.slug)}`,
    auto_tournament: {
      bracket: facts.row.bracket ?? null,
      next_match_id: facts.row.next_match_id ?? null,
      id: facts.row.id,
    },
  };
}

/** `/tournaments/{id}/brackets`. */
export async function eventBracket(e: Event, origin: string) {
  const rows = await db.queryAsync<MatchRow>(
    'SELECT * FROM matches WHERE tournament_id = ? AND round > 0 ORDER BY round, match_number, id',
    [e.id]
  );
  const facts = await loadMatchFacts(rows);
  const times: Partial<Record<number, number>> = matchTimesOf(e.settings)?.rounds ?? {};
  const rounds = [...new Set(rows.map((r) => r.round))];
  const inRound = (round: number) => facts.filter((f) => f.row.round === round);
  return {
    game: ratingGame(e.t.game),
    name: e.t.name,
    status: championshipStatus(e),
    rounds: rounds.map((round) => ({
      round,
      label: `Round ${round}`,
      best_of: Math.max(1, ...inRound(round).map((f) => f.bestOf)),
      matches: inRound(round).length,
      start_time: times[round] ?? 0,
      starts_asap: times[round] === undefined,
      substitution_time: 0,
      substitutions_allowed: false,
    })),
    matches: rounds.flatMap((round) =>
      inRound(round).map((f, i) => bracketMatch(f, i + 1, origin))
    ),
  };
}

/** `/tournaments/{id}/teams`. */
export async function eventTeams(e: Event, origin: string) {
  const teams = await teamsById([...new Set([...e.entries.registered, ...teamsIn(e)])], origin);
  const views = teams.map((team) => ({
    team_id: team.team_id,
    nickname: team.name,
    team_leader: team.leader,
    team_type: '',
    skill_level: Math.round(
      team.members.reduce((sum, m) => sum + m.skill_level, 0) / Math.max(1, team.members.length)
    ),
    subs_done: 0,
  }));
  const inField = new Set(e.entries.teams);
  const only = (keep: (id: string) => boolean) => views.filter((v) => keep(v.team_id));
  return {
    joined: views,
    checked_in: only((id) => e.entries.checkedIn.includes(id)),
    started: e.t.status === 'in_progress' ? only((id) => inField.has(id)) : [],
    finished: e.t.status === 'completed' ? only((id) => inField.has(id)) : [],
  };
}

/** `/championships/{id}/subscriptions`: the teams in it, with who plays. */
export async function eventSubscriptions(e: Event, page: Page, origin: string) {
  const slice = paged(teamsIn(e), page);
  const teams = await teamsById(slice.items, origin);
  return listOf(
    teams.map((team) => ({
      team,
      leader: team.leader,
      coleader: '',
      coach: '',
      roster: team.members.map((m) => m.user_id),
      substitutes: [],
      group: 1,
      status: e.entries.checkedIn.includes(team.team_id) ? 'checked_in' : 'joined',
    })),
    page
  );
}

/** `/championships/{id}/results`: who came where, as far as the format decides it. */
export async function eventResults(e: Event, page: Page) {
  const places = e.t.status === 'completed' ? await tournamentPlaces(e.id, e.t) : [];
  const ids = places.map((p) => p.teamId).filter((id): id is string => id !== null);
  const rows = await db.queryAsync<{ id: string; name: string }>(
    'SELECT id, name FROM teams WHERE id = ANY(?::text[])',
    [ids]
  );
  const names = new Map(rows.map((r) => [r.id, r.name]));
  const items = places.flatMap(({ place, teamId }) =>
    teamId === null
      ? []
      : [
          {
            bounds: { left: place, right: place },
            placements: [{ id: teamId, name: names.get(teamId) ?? teamId, type: 'team' }],
          },
        ]
  );
  return paged(items, page);
}

// --- whose tournaments -----------------------------------------------------

export async function eventsOfTeam(teamId: string): Promise<Event[]> {
  return (await listEvents()).filter(
    (e) => e.entries.teams.includes(teamId) || e.entries.registered.includes(teamId)
  );
}

/** The tournaments a player is in with a team, signed up for alone, or has played in. */
export async function eventsOfPlayer(playerId: string): Promise<Event[]> {
  const [teams, played, alone] = await Promise.all([
    teamIdsOf(playerId),
    db.queryAsync<{ id: number | null }>(
      `SELECT DISTINCT m.tournament_id AS id FROM player_match_stats s
         JOIN matches m ON m.slug = s.match_slug WHERE s.player_id = ?`,
      [playerId]
    ),
    db.queryAsync<{ id: number }>(
      `SELECT tournament_id AS id FROM shuffle_tournament_players
        WHERE player_id = ? AND left_at IS NULL`,
      [playerId]
    ),
  ]);
  const own = new Set(teams);
  const ids = new Set([...played, ...alone].map((r) => r.id));
  return (await listEvents()).filter(
    (e) => ids.has(e.id) || [...e.entries.teams, ...e.entries.registered].some((id) => own.has(id))
  );
}
