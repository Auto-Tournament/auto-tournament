/** Match, player and team statistics for the Data API. The names are in ./statLabels. */
import { db } from '../../config/database';
import { integrationForMatch } from '../../integrations/registry';
import type { PlayerMapStatsQuery } from '../../integrations/types';
import { ratingGame } from '../gameRatings';
import {
  factionId,
  notFound,
  paged,
  REGION,
  SIDES,
  type ItemList,
  type Page,
  type Side,
} from './format';
import type { MapResult, MatchFacts } from './matchFacts';
import { competitionOf } from './matchViews';
import {
  mapLabel,
  ownStats,
  percent,
  playerStats,
  recordStats,
  sumMetrics,
  totalStats,
  type StatLine,
  type Stats,
  type StatsWithResults,
} from './statLabels';

interface SeriesRow {
  player_id: string;
  match_slug: string;
  team: string;
  won_match: boolean;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  headshots: number | null;
  total_damage: number | null;
  utility_damage: number | null;
  mvps: number | null;
  kast: number | null;
  rounds_played: number | null;
}

const SERIES_COLUMNS = `s.player_id, s.match_slug, s.team, s.won_match, s.kills, s.deaths, s.assists,
  s.headshots, s.total_damage, s.utility_damage, s.mvps, s.kast, s.rounds_played`;

const sideOf = (team: string): Side => (team === 'team2' ? 'team2' : 'team1');

/** The series totals the core stored, for a match whose game keeps nothing per map. */
function seriesLine(row: SeriesRow): StatLine {
  const metrics: Record<string, number> = {};
  const add = (key: string, value: number | null) => {
    if (value !== null) metrics[key] = Number(value);
  };
  add('kills', row.kills);
  add('deaths', row.deaths);
  add('assists', row.assists);
  add('headshots', row.headshots);
  add('damage', row.total_damage);
  add('utility_damage', row.utility_damage);
  add('mvps', row.mvps);
  add('kast', row.kast);
  add('rounds_played', row.rounds_played);
  return {
    matchSlug: row.match_slug,
    mapNumber: null,
    mapName: null,
    playerId: row.player_id,
    team: sideOf(row.team),
    metrics,
  };
}

/** What the game's module recorded per map; nothing when it keeps none or isn't installed. */
async function mapLines(game: string, of: PlayerMapStatsQuery): Promise<StatLine[]> {
  try {
    return (await integrationForMatch({ game }).playerMapStats?.(of)) ?? [];
  } catch {
    return [];
  }
}

// --- one match -------------------------------------------------------------

function roundView(
  facts: MatchFacts,
  lines: StatLine[],
  result: MapResult | undefined,
  matchRound: number
) {
  const { row } = facts;
  const winner = result ? result.winner : facts.winner;
  const idOf = (side: Side) => factionId(row.slug, side, facts.sides[side].teamId);
  const names = new Map(SIDES.flatMap((s) => facts.sides[s].roster).map((p) => [p.id, p.name]));
  const size = Math.max(1, ...SIDES.map((side) => facts.sides[side].roster.length));
  const roundStats: Stats = {
    Region: REGION,
    Winner: winner ? idOf(winner) : '',
    Map: result?.name ?? facts.maps.at(matchRound - 1) ?? '',
  };
  if (result) {
    roundStats.Score = `${result.team1} / ${result.team2}`;
    roundStats.Rounds = String(result.team1 + result.team2);
  }
  return {
    best_of: String(facts.bestOf),
    competition_id: competitionOf(facts).competition_id || null,
    game_id: facts.game,
    game_mode: facts.mode ?? `${size}v${size}`,
    match_id: row.slug,
    match_round: String(matchRound),
    played: '1',
    round_stats: roundStats,
    teams: SIDES.map((side) => {
      const own = lines.filter((l) => l.team === side);
      const total: Partial<Record<string, number>> = sumMetrics(own);
      const teamStats: Stats = {
        Team: facts.sides[side].name,
        'Team Win': winner === side ? '1' : '0',
      };
      if (result) teamStats['Final Score'] = String(result[side]);
      if (total.headshots !== undefined) {
        teamStats['Team Headshots'] = percent(total.headshots, total.kills ?? 0);
      }
      return {
        team_id: idOf(side),
        premade: facts.sides[side].teamId !== null && row.source !== 'matchmaking',
        team_stats: teamStats,
        players: own.map((line) => ({
          player_id: line.playerId,
          nickname: names.get(line.playerId) ?? line.playerId,
          player_stats: playerStats(line, winner === side),
          auto_tournament: ownStats(line),
        })),
      };
    }),
  };
}

/** `/matches/{id}/stats`: a round per finished map. 404 while no map is finished. */
export async function matchStats(facts: MatchFacts) {
  const slug = facts.row.slug;
  const lines = await mapLines(facts.game, { slugs: [slug] });
  if (facts.results.length > 0 && lines.length > 0) {
    return {
      rounds: facts.results.map((result, i) =>
        roundView(
          facts,
          lines.filter((l) => l.mapNumber === result.number),
          result,
          i + 1
        )
      ),
    };
  }
  const rows = await db.queryAsync<SeriesRow>(
    `SELECT ${SERIES_COLUMNS} FROM player_match_stats s WHERE s.match_slug = ? ORDER BY s.id`,
    [slug]
  );
  if (facts.results.length === 0 && rows.length === 0) throw notFound('Statistics for this match');
  const series = rows.map(seriesLine);
  // One map: the series' totals are that map's. More: they belong to no single map.
  if (facts.results.length <= 1) {
    return { rounds: [roundView(facts, series, facts.results.at(0), 1)] };
  }
  return {
    rounds: facts.results.map((result, i) => roundView(facts, [], result, i + 1)),
    auto_tournament: {
      series: series.map((line) => ({
        player_id: line.playerId,
        player_stats: playerStats(line, facts.winner === line.team),
      })),
    },
  };
}

// --- a player --------------------------------------------------------------

type PlayedRow = SeriesRow & { completed_at: number | null };

interface Played {
  matches: PlayedRow[];
  lines: StatLine[];
  results: Map<string, Side | 'none'>;
  scores: Map<string, { name: string | null; team1: number; team2: number }>;
}

async function playedBy(playerId: string, game: string): Promise<Played> {
  const matches = await db.queryAsync<PlayedRow>(
    `SELECT ${SERIES_COLUMNS}, m.completed_at
       FROM player_match_stats s JOIN matches m ON m.slug = s.match_slug
      WHERE s.player_id = ? AND m.status = 'completed' AND LOWER(m.game) = ?
      ORDER BY m.completed_at DESC NULLS LAST, m.id DESC`,
    [playerId, game]
  );
  const slugs = matches.map((m) => m.match_slug);
  const mine = new Set(slugs);
  const perMap = (await mapLines(game, { playerIds: [playerId] })).filter((l) =>
    mine.has(l.matchSlug)
  );
  const withMaps = new Set(perMap.map((l) => l.matchSlug));
  const rows = await db.queryAsync<{
    match_slug: string;
    map_number: number;
    map_name: string | null;
    team1_score: number;
    team2_score: number;
    winner_team: string | null;
  }>(
    `SELECT match_slug, map_number, map_name, team1_score, team2_score, winner_team
       FROM match_map_results WHERE match_slug = ANY(?::text[])`,
    [slugs]
  );
  const results: Played['results'] = new Map();
  const scores: Played['scores'] = new Map();
  for (const r of rows) {
    const key = `${r.match_slug}:${r.map_number}`;
    const won = r.winner_team === 'team1' || r.winner_team === 'team2' ? r.winner_team : 'none';
    results.set(key, won);
    scores.set(key, {
      name: r.map_name,
      team1: Number(r.team1_score),
      team2: Number(r.team2_score),
    });
  }
  return {
    matches,
    results,
    scores,
    lines: [
      ...perMap,
      ...matches.filter((m) => !withMaps.has(m.match_slug)).map((m) => seriesLine(m)),
    ],
  };
}

interface Segment {
  label: string;
  mode: string;
  type: string;
  img_regular: string;
  img_small: string;
  stats: StatsWithResults;
}

const mapSegment = (map: string, stats: StatsWithResults): Segment => ({
  label: mapLabel(map),
  mode: 'all',
  type: 'Map',
  img_regular: '',
  img_small: '',
  stats,
});

function wonMap(played: Played, line: StatLine): boolean {
  if (line.mapNumber === null) {
    return played.matches.some((m) => m.match_slug === line.matchSlug && m.won_match);
  }
  return played.results.get(`${line.matchSlug}:${line.mapNumber}`) === line.team;
}

/** `/players/{id}/stats/{game}`: everything they played here, and the same per map. */
export async function playerLifetime(playerId: string, gameId: string) {
  const game = ratingGame(gameId);
  const played = await playedBy(playerId, game);
  if (played.matches.length === 0) throw notFound('Statistics for this player in this game');
  const byMap = new Map<string, StatLine[]>();
  for (const line of played.lines) {
    if (line.mapName) byMap.set(line.mapName, [...(byMap.get(line.mapName) ?? []), line]);
  }
  return {
    player_id: playerId,
    game_id: game,
    lifetime: {
      ...totalStats(played.lines),
      ...recordStats(played.matches.map((m) => m.won_match)),
    },
    segments: [...byMap.entries()].map(([map, lines]) => {
      const wins = lines.filter((l) => wonMap(played, l)).length;
      return mapSegment(map, {
        ...totalStats(lines),
        Matches: String(lines.length),
        Wins: String(wins),
        'Win Rate %': percent(wins, lines.length),
      });
    }),
  };
}

/** `/players/{id}/games/{game}/stats`: one item per map, newest first. `from`/`to` in ms. */
export async function playerGameStats(
  player: { id: string; name: string },
  gameId: string,
  range: { from: number | null; to: number | null },
  page: Page
): Promise<ItemList<{ stats: Stats }>> {
  const game = ratingGame(gameId);
  const played = await playedBy(player.id, game);
  const items: Array<{ stats: Stats }> = [];
  for (const match of played.matches) {
    const finished = Number(match.completed_at ?? 0) * 1000;
    if (range.from !== null && finished < range.from) continue;
    if (range.to !== null && finished > range.to) continue;
    const lines = played.lines
      .filter((l) => l.matchSlug === match.match_slug)
      .sort((a, b) => (b.mapNumber ?? 0) - (a.mapNumber ?? 0));
    for (const line of lines) {
      const score = played.scores.get(`${line.matchSlug}:${line.mapNumber ?? 0}`);
      const stats: Stats = {
        ...playerStats(line, wonMap(played, line)),
        'Player Id': player.id,
        Nickname: player.name,
        Game: game,
        'Match Id': match.match_slug,
        'Match Round': String((line.mapNumber ?? 0) + 1),
        'Match Finished At': String(finished),
        Map: line.mapName ?? score?.name ?? '',
      };
      if (score) {
        stats.Score = `${score.team1} / ${score.team2}`;
        stats.Rounds = String(score.team1 + score.team2);
        stats['Final Score'] = String(score[line.team]);
      }
      items.push({ stats });
    }
  }
  return paged(items, page);
}

// --- a team ----------------------------------------------------------------

/** `/teams/{id}/stats/{game}`. */
export async function teamLifetime(teamId: string, gameId: string) {
  const game = ratingGame(gameId);
  const matches = await db.queryAsync<{ slug: string; side: string; won: boolean }>(
    `SELECT slug, CASE WHEN team1_id = ? THEN 'team1' ELSE 'team2' END AS side,
            COALESCE(winner_id = ?, FALSE) AS won
       FROM matches
      WHERE (team1_id = ? OR team2_id = ?) AND status = 'completed' AND LOWER(game) = ?
      ORDER BY completed_at DESC NULLS LAST, id DESC`,
    [teamId, teamId, teamId, teamId, game]
  );
  if (matches.length === 0) throw notFound('Statistics for this team in this game');
  const sides = new Map(matches.map((m) => [m.slug, m.side]));
  const slugs = [...sides.keys()];
  const [maps, totals] = await Promise.all([
    db.queryAsync<{ match_slug: string; map_name: string | null; winner_team: string | null }>(
      `SELECT match_slug, map_name, winner_team FROM match_map_results
        WHERE match_slug = ANY(?::text[])`,
      [slugs]
    ),
    db.queryAsync<SeriesRow>(
      `SELECT ${SERIES_COLUMNS} FROM player_match_stats s WHERE s.match_slug = ANY(?::text[])`,
      [slugs]
    ),
  ]);
  const own = totals.filter((t) => t.team === sides.get(t.match_slug)).map(seriesLine);
  const total: Partial<Record<string, number>> = sumMetrics(own);
  const { kills, deaths, headshots } = total;
  const lifetime: StatsWithResults = recordStats(matches.map((m) => m.won));
  if (kills !== undefined && deaths !== undefined) {
    lifetime['Team Average K/D Ratio'] = String(Number((kills / Math.max(1, deaths)).toFixed(2)));
  }
  if (kills !== undefined && headshots !== undefined) {
    lifetime['Team Average Headshots %'] = percent(headshots, kills);
  }
  const byMap = new Map<string, boolean[]>();
  for (const m of maps) {
    if (!m.map_name) continue;
    const won = m.winner_team === sides.get(m.match_slug);
    byMap.set(m.map_name, [...(byMap.get(m.map_name) ?? []), won]);
  }
  return {
    team_id: teamId,
    game_id: game,
    lifetime,
    segments: [...byMap.entries()].map(([map, results]) => {
      const wins = results.filter(Boolean).length;
      return mapSegment(map, {
        Matches: String(results.length),
        Wins: String(wins),
        'Win Rate %': percent(wins, results.length),
      });
    }),
  };
}
