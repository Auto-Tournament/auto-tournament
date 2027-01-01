/**
 * What the Data API says about matches, read for a whole page of them at once: teams, who plays
 * (a finished match: who played), map results, ratings, the map veto and the live score.
 */
import { db } from '../../config/database';
import type { MatchDescription } from '../../integrations/types';
import type { DbMatchRow } from '../../types/database.types';
import { currentMatchConfig, describeMatch } from '../../utils/matchIntegration';
import type { Untrusted } from '../../utils/untrusted';
import { getGameRatings, ratingGame } from '../gameRatings';
import { matchLiveStatsService, type MatchLiveStats } from '../matchLiveStatsService';
import { notFound, parseJson, rosterIds, SIDES, type Side, type Skill } from './format';

/** A match row as it is stored: every status, and the columns the shared type leaves out. */
export type MatchRow = Omit<DbMatchRow, 'status' | 'tournament_id'> & {
  status: string;
  tournament_id: number | null;
  played_in?: string | null;
  starts_at?: number | null;
};

export interface MapResult {
  /** 0-based. */
  number: number;
  name: string | null;
  team1: number;
  team2: number;
  winner: Side | null;
  hasDemo: boolean;
  completedAt: number;
}

export interface RosterPlayer extends Skill {
  id: string;
  name: string;
  avatar: string | null;
  banned: boolean;
  /** Their rating going into the match; before it is over, their rating now. */
  elo: number;
  /** What the match did to it; null while it is not rated. */
  eloChange: number | null;
  /** False for a player the platform has no account for. */
  known: boolean;
}

export interface SideFacts {
  teamId: string | null;
  name: string;
  tag: string | null;
  logo: string | null;
  leader: string;
  roster: RosterPlayer[];
}

export interface MapVote {
  status: string;
  maps: string[];
  banned: string[];
  picked: string[];
}

export interface MatchFacts {
  row: MatchRow;
  game: string;
  bestOf: number;
  /** The maps to play, in order, as far as they are decided. */
  maps: string[];
  sides: Record<Side, SideFacts>;
  results: MapResult[];
  winner: Side | null;
  tournament: { id: number; name: string; startedAt: number | null } | null;
  /** The matchmaking mode ('5v5'), for a matchmaking match. */
  mode: string | null;
  vote: MapVote | null;
  live: MatchLiveStats | null;
}

interface PlayerRow {
  id: string;
  name: string;
  avatar_url: string | null;
  banned_at: number | null;
}

interface TeamRow {
  id: string;
  name: string;
  tag: string | null;
  players: string;
  logo_updated_at: number | null;
  captain: string | null;
}

const distinct = (ids: ReadonlyArray<string | null | undefined>): string[] => [
  ...new Set(ids.filter((id): id is string => Boolean(id))),
];

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(keyOf(row));
    if (list) list.push(row);
    else out.set(keyOf(row), [row]);
  }
  return out;
}

const OVER: ReadonlySet<string> = new Set(['completed', 'cancelled']);

/** An unfinished bracket match plays with its teams as they are now; the rest with what is stored. */
async function descriptionOf(row: MatchRow): Promise<MatchDescription | null> {
  try {
    const config = OVER.has(row.status) ? null : await currentMatchConfig(row);
    return describeMatch(config ? { game: row.game, config } : row);
  } catch {
    // A game whose module is not installed, or a config nobody can read: the rest still shows.
    return null;
  }
}

function stringsOf(raw: Untrusted[] | undefined): string[] {
  return (raw ?? []).filter((m): m is string => typeof m === 'string' && m !== '');
}

/** The stored map veto (or matchmaking vote), read leniently. */
function voteOf(raw: string | undefined): MapVote | null {
  const state = parseJson(raw) as {
    status?: string;
    allMaps?: string[];
    availableMaps?: string[];
    bannedMaps?: string[];
    pickedMaps?: Array<{ mapName?: string; mapNumber?: number }>;
  } | null;
  if (!state || typeof state !== 'object') return null;
  const picked = [...(state.pickedMaps ?? [])].sort(
    (a, b) => (a.mapNumber ?? 0) - (b.mapNumber ?? 0)
  );
  const pickedNames = stringsOf(picked.map((m) => m.mapName));
  const banned = stringsOf(state.bannedMaps);
  const all = stringsOf(state.allMaps);
  return {
    status: state.status ?? '',
    banned,
    picked: pickedNames,
    maps: all.length
      ? all
      : [...new Set([...stringsOf(state.availableMaps), ...banned, ...pickedNames])],
  };
}

function winnerOfMap(winner: string | null, team1: number, team2: number): Side | null {
  if (winner === 'team1' || winner === 'team2') return winner;
  if (winner === 'none' || team1 === team2) return null;
  return team1 > team2 ? 'team1' : 'team2';
}

async function readResults(slugs: string[]): Promise<Map<string, MapResult[]>> {
  const rows = await db.queryAsync<{
    match_slug: string;
    map_number: number;
    map_name: string | null;
    team1_score: number;
    team2_score: number;
    winner_team: string | null;
    demo_file_path: string | null;
    completed_at: number;
  }>(
    `SELECT match_slug, map_number, map_name, team1_score, team2_score, winner_team,
            demo_file_path, completed_at
       FROM match_map_results WHERE match_slug = ANY(?::text[]) ORDER BY map_number`,
    [slugs]
  );
  const bySlug = new Map<string, MapResult[]>();
  for (const [slug, list] of groupBy(rows, (r) => r.match_slug)) {
    bySlug.set(
      slug,
      list.map((r) => ({
        number: Number(r.map_number),
        name: r.map_name,
        team1: Number(r.team1_score),
        team2: Number(r.team2_score),
        winner: winnerOfMap(r.winner_team, Number(r.team1_score), Number(r.team2_score)),
        hasDemo: Boolean(r.demo_file_path),
        completedAt: Number(r.completed_at),
      }))
    );
  }
  return bySlug;
}

interface Before extends Skill {
  player_id: string;
  match_slug: string;
  elo_before: number;
  elo_change: number;
}

/** The ratings the players of rated matches came in with. */
async function readRatingsBefore(slugs: string[]): Promise<Map<string, Before>> {
  const rows = await db.queryAsync<Before>(
    `SELECT player_id, match_slug, elo_before, elo_change, mu_before AS mu, sigma_before AS sigma
       FROM player_rating_history WHERE match_slug = ANY(?::text[])`,
    [slugs]
  );
  return new Map(rows.map((r) => [`${r.match_slug}:${r.player_id}`, r]));
}

async function readTeams(ids: string[]): Promise<Map<string, TeamRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db.queryAsync<TeamRow>(
    `SELECT t.id, t.name, t.tag, t.players, t.logo_updated_at,
            (SELECT p.id FROM team_members tm JOIN players p ON p.uid = tm.account_uid
              WHERE tm.team_id = t.id AND tm.role = 'captain'
              ORDER BY tm.created_at LIMIT 1) AS captain
       FROM teams t WHERE t.id = ANY(?::text[])`,
    [ids]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

export async function readPlayers(ids: string[]): Promise<Map<string, PlayerRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db.queryAsync<PlayerRow>(
    'SELECT id, name, avatar_url, banned_at FROM players WHERE id = ANY(?::text[])',
    [ids]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/** Who is on each side: who played a finished match, else who is set to play. */
function sideIds(
  row: MatchRow,
  side: Side,
  description: MatchDescription | null,
  played: ReadonlyArray<{ player_id: string; team: string }>,
  team: TeamRow | undefined
): string[] {
  const inStats = played.filter((p) => p.team === side).map((p) => p.player_id);
  if (row.status === 'completed' && inStats.length > 0) return distinct(inStats);
  const described = (description?.[side].players ?? []).map((p) => p.account.externalId);
  return distinct(described.length > 0 ? described : rosterIds(team?.players));
}

/** Everything the Data API shows of these matches, in the order given. */
export async function loadMatchFacts(rows: MatchRow[]): Promise<MatchFacts[]> {
  if (rows.length === 0) return [];
  const slugs = rows.map((r) => r.slug);
  const tournamentIds = [...new Set(rows.map((r) => r.tournament_id).filter((id) => id != null))];
  const [descriptions, results, before, teams, played, tournaments, modes] = await Promise.all([
    Promise.all(rows.map(descriptionOf)),
    readResults(slugs),
    readRatingsBefore(slugs),
    readTeams(distinct(rows.flatMap((r) => [r.team1_id, r.team2_id]))),
    db.queryAsync<{ match_slug: string; player_id: string; team: string }>(
      `SELECT match_slug, player_id, team FROM player_match_stats
        WHERE match_slug = ANY(?::text[]) ORDER BY id`,
      [slugs]
    ),
    db.queryAsync<{ id: number; name: string; started_at: number | null }>(
      'SELECT id, name, started_at FROM tournament WHERE id = ANY(?::int[])',
      [tournamentIds]
    ),
    db.queryAsync<{ match_slug: string; mode: string }>(
      'SELECT match_slug, mode FROM mm_lobbies WHERE match_slug = ANY(?::text[])',
      [slugs]
    ),
  ]);
  const playedBySlug = groupBy(played, (p) => p.match_slug);

  const teamOf = (row: MatchRow, side: Side) =>
    teams.get((side === 'team1' ? row.team1_id : row.team2_id) ?? '');
  const ids = rows.map((row, i) => {
    const of = (side: Side) =>
      sideIds(row, side, descriptions[i], playedBySlug.get(row.slug) ?? [], teamOf(row, side));
    return { team1: of('team1'), team2: of('team2') };
  });

  const players = await readPlayers(distinct(ids.flatMap((s) => [...s.team1, ...s.team2])));
  const ratings = new Map<string, Awaited<ReturnType<typeof getGameRatings>>>();
  for (const game of new Set(rows.map((r) => ratingGame(r.game)))) {
    const inGame = ids.filter((_, i) => ratingGame(rows[i].game) === game);
    ratings.set(
      game,
      await getGameRatings(distinct(inGame.flatMap((s) => [...s.team1, ...s.team2])), game)
    );
  }

  return rows.map((row, i) => {
    const description = descriptions[i];
    const game = ratingGame(row.game);
    const side = (which: Side): SideFacts => {
      const team = teamOf(row, which);
      const described = description?.[which];
      const names = new Map((described?.players ?? []).map((p) => [p.account.externalId, p.name]));
      const roster = ids[i][which].map((id): RosterPlayer => {
        const player = players.get(id);
        const now = ratings.get(game)?.get(id);
        const then = before.get(`${row.slug}:${id}`);
        return {
          id,
          name: player?.name ?? names.get(id) ?? id,
          avatar: player?.avatar_url ?? null,
          banned: player?.banned_at != null,
          elo: Number(then?.elo_before ?? now?.elo ?? 0),
          eloChange: then ? Number(then.elo_change) : null,
          mu: Number(then?.mu ?? now?.mu ?? 0),
          sigma: Number(then?.sigma ?? now?.sigma ?? 0),
          known: player !== undefined,
        };
      });
      const captain = team?.captain;
      return {
        teamId: (which === 'team1' ? row.team1_id : row.team2_id) ?? null,
        name: team?.name ?? described?.name ?? '',
        tag: team?.tag ?? described?.tag ?? null,
        logo: team?.logo_updated_at
          ? `/api/team-directory/${encodeURIComponent(team.id)}/logo?v=${team.logo_updated_at}`
          : null,
        leader: captain && ids[i][which].includes(captain) ? captain : (ids[i][which][0] ?? ''),
        roster,
      };
    };

    const maps = results.get(row.slug) ?? [];
    const vote = voteOf(row.veto_state);
    const sides = { team1: side('team1'), team2: side('team2') };
    const tournament = tournaments.find((t) => t.id === row.tournament_id);
    return {
      row,
      game,
      bestOf: Math.max(1, description?.seriesLength ?? 1),
      maps: vote?.picked.length ? vote.picked : plannedMaps(description, maps, vote),
      sides,
      results: maps,
      winner: winnerOfMatch(row, maps),
      tournament: tournament
        ? {
            id: tournament.id,
            name: tournament.name,
            startedAt: tournament.started_at == null ? null : Number(tournament.started_at),
          }
        : null,
      mode: modes.find((m) => m.match_slug === row.slug)?.mode ?? null,
      vote,
      live: row.status === 'live' ? matchLiveStatsService.getStats(row.slug) : null,
    };
  });
}

function plannedMaps(
  description: MatchDescription | null,
  results: MapResult[],
  vote: MapVote | null
): string[] {
  const played = results.map((r) => r.name).filter((name): name is string => Boolean(name));
  const planned = description?.maps ?? [];
  // While the veto runs, a config's map list is the pool, not the maps to play.
  if (vote && vote.status !== 'completed') return played;
  return planned.length > 0 && planned.length <= Math.max(1, description?.seriesLength ?? 1)
    ? planned
    : played;
}

/** Who won: the winner that is stored, else (teams without an id) whoever took more maps. */
function winnerOfMatch(row: MatchRow, results: MapResult[]): Side | null {
  if (row.status !== 'completed') return null;
  if (row.winner_id) {
    const stored = SIDES.find(
      (side) => row.winner_id === (side === 'team1' ? row.team1_id : row.team2_id)
    );
    if (stored) return stored;
  }
  const won = (side: Side) => results.filter((r) => r.winner === side).length;
  const [first, second] = [won('team1'), won('team2')];
  if (first === second) return null;
  return first > second ? 'team1' : 'team2';
}

/** One match by its id (the slug). */
export async function requireMatch(slug: string): Promise<MatchFacts> {
  const rows = await db.queryAsync<MatchRow>('SELECT * FROM matches WHERE slug = ?', [slug]);
  const facts = (await loadMatchFacts(rows)).at(0);
  if (!facts) throw notFound('The match');
  return facts;
}
