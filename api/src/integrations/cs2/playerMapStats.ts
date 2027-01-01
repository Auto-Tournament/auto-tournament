/** CS2's per-map player numbers (`playerMapStats`), from cs2_player_map_stats. */
import { db } from '../../config/database';
import type { PlayerMapStats, PlayerMapStatsQuery } from '../types';
import { atRating } from './rating';

/** Columns handed on as they are, by the metric names the core knows. */
const METRICS = {
  kills: 'kills',
  deaths: 'deaths',
  assists: 'assists',
  headshots: 'headshot_kills',
  damage: 'damage',
  utility_damage: 'utility_damage',
  rounds_played: 'rounds_played',
  kast_rounds: 'kast_rounds',
  entry_kills: 'entry_kills',
  entry_deaths: 'entry_deaths',
  clutches_won: 'clutches_won',
  enemies_flashed: 'enemies_flashed',
  multi_2k: 'multi_2k',
  multi_3k: 'multi_3k',
  multi_4k: 'multi_4k',
  multi_5k: 'multi_5k',
} as const;

type Row = {
  match_slug: string;
  map_number: number;
  map_name: string | null;
  player_id: string;
  team: string;
} & Record<(typeof METRICS)[keyof typeof METRICS], number>;

export async function playerMapStats(of: PlayerMapStatsQuery): Promise<PlayerMapStats[]> {
  const [column, ids] =
    'slugs' in of ? (['match_slug', of.slugs] as const) : (['player_id', of.playerIds] as const);
  if (ids.length === 0) return [];
  const rows = await db.queryAsync<Row>(
    `SELECT match_slug, map_number, map_name, player_id, team,
            ${Object.values(METRICS).join(', ')}
       FROM cs2_player_map_stats WHERE ${column} = ANY(?::text[])
      ORDER BY match_slug, map_number, team, kills DESC`,
    [ids]
  );
  return rows.map((r) => {
    const metrics: Record<string, number> = {};
    for (const [key, from] of Object.entries(METRICS)) metrics[key] = Number(r[from]);
    const rating = atRating(r);
    if (rating !== null) metrics.rating = rating;
    return {
      matchSlug: r.match_slug,
      mapNumber: Number(r.map_number),
      mapName: r.map_name,
      playerId: r.player_id,
      team: r.team === 'team2' ? 'team2' : 'team1',
      metrics,
    };
  });
}
