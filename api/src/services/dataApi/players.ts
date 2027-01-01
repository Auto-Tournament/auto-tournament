/** Players for the Data API: looking one up, their profile, history, teams and current match. */
import { db, type SqlValue } from '../../config/database';
import { DEFAULT_GAME } from '../../integrations/types';
import {
  CURRENT_MATCH_ORDER,
  CURRENT_MATCH_TOURNAMENT_JOIN,
  PLAYS_IN_CONFIG,
} from '../../utils/currentMatchOrder';
import { getGameRatings, getPlayerGameRatings, ratingGame } from '../gameRatings';
import { isoDate, listOf, notFound, REGION, skillLevel, type Page } from './format';
import { loadMatchFacts, type MatchFacts, type MatchRow } from './matchFacts';
import { avatarOf, historyView, playerUrl } from './matchViews';

export interface PlayerRow {
  id: string;
  name: string;
  avatar_url: string | null;
  created_at: number;
  banned_at: number | null;
}

const COLUMNS = 'id, name, avatar_url, created_at, banned_at';

/** A player by id. Deleted players are not there; banned ones are, by name only. */
export async function requirePlayer(id: string): Promise<PlayerRow> {
  const row = await db.queryOneAsync<PlayerRow>(
    `SELECT ${COLUMNS} FROM players WHERE id = ? AND deleted_at IS NULL`,
    [id]
  );
  if (!row) throw notFound('The player');
  return row;
}

/**
 * A player by nickname. Names are not unique here: the same spelling wins over another case,
 * then whoever played the most.
 */
export async function playerByNickname(nickname: string): Promise<PlayerRow> {
  const row = await db.queryOneAsync<PlayerRow>(
    `SELECT ${COLUMNS} FROM players
      WHERE LOWER(name) = LOWER(?) AND deleted_at IS NULL
      ORDER BY (name = ?) DESC, match_count DESC, id LIMIT 1`,
    [nickname, nickname]
  );
  if (!row) throw notFound('The player');
  return row;
}

/** `/players/{id}`. */
export async function playerProfile(row: PlayerRow, origin: string) {
  const banned = row.banned_at !== null;
  const ratings = banned ? [] : await getPlayerGameRatings(row.id);
  if (!banned && !ratings.some((r) => r.game === DEFAULT_GAME)) {
    const seed = (await getGameRatings([row.id], DEFAULT_GAME)).get(row.id);
    if (seed) ratings.push({ game: DEFAULT_GAME, elo: seed.elo, matchCount: 0 });
  }
  const steamId = /^7656\d{13}$/.test(row.id) ? row.id : '';
  return {
    player_id: row.id,
    nickname: row.name,
    avatar: avatarOf(origin, { id: row.id, avatar: row.avatar_url, banned }),
    country: '',
    cover_image: '',
    cover_featured_image: '',
    platforms: steamId ? { steam: steamId } : {},
    games: Object.fromEntries(
      ratings.map((r) => [
        r.game,
        {
          region: REGION,
          regions: {},
          game_player_id: row.id,
          game_player_name: row.name,
          game_profile_id: '',
          skill_level: skillLevel(r.elo),
          skill_level_label: String(skillLevel(r.elo)),
          faceit_elo: r.elo,
        },
      ])
    ),
    settings: { language: '' },
    friends_ids: [],
    infractions: {},
    memberships: [],
    membership_type: '',
    faceit_url: playerUrl(origin, row.id),
    new_steam_id: '',
    steam_id_64: steamId,
    steam_nickname: '',
    verified: false,
    activated_at: isoDate(row.created_at),
    auto_tournament: {
      banned,
      ratings: ratings.map((r) => ({ game: r.game, rating: r.elo, matches: r.matchCount })),
    },
  };
}

/** `/players/{id}/bans`. Why someone was banned is for the admins only. */
export function playerBans(row: PlayerRow) {
  if (row.banned_at === null) return [];
  return [
    {
      user_id: row.id,
      nickname: row.name,
      game: '',
      type: 'ban',
      reason: '',
      starts_at: isoDate(row.banned_at),
      ends_at: null,
    },
  ];
}

/** `/players/{id}/history`: finished matches, newest first. Times are unix seconds. */
export async function playerHistory(
  playerId: string,
  game: string,
  range: { from: number | null; to: number | null },
  page: Page,
  origin: string
) {
  const where = ["m.status = 'completed'", 'LOWER(m.game) = ?'];
  const params: SqlValue[] = [playerId, ratingGame(game)];
  if (range.from !== null) {
    where.push('m.completed_at >= ?');
    params.push(range.from);
  }
  if (range.to !== null) {
    where.push('m.completed_at <= ?');
    params.push(range.to);
  }
  const rows = await db.queryAsync<MatchRow>(
    `SELECT m.* FROM matches m
      WHERE m.slug IN (SELECT match_slug FROM player_match_stats WHERE player_id = ?)
        AND ${where.join(' AND ')}
      ORDER BY m.completed_at DESC NULLS LAST, m.id DESC LIMIT ? OFFSET ?`,
    [...params, page.limit, page.offset]
  );
  const facts = await loadMatchFacts(rows);
  return {
    ...listOf(
      facts.map((f) => historyView(f, origin)),
      page
    ),
    from: range.from ?? 0,
    to: range.to ?? Math.floor(Date.now() / 1000),
  };
}

/** The ids of the teams a player is on. */
export async function teamIdsOf(playerId: string): Promise<string[]> {
  const rows = await db.queryAsync<{ id: string }>(
    `SELECT id FROM teams WHERE players LIKE '%"' || ? || '"%' ORDER BY name, id`,
    [playerId]
  );
  return rows.map((r) => r.id);
}

const isIn = (facts: MatchFacts, playerId: string) =>
  [...facts.sides.team1.roster, ...facts.sides.team2.roster].some((p) => p.id === playerId);

/**
 * The match a player is in, or is next up for, the same one the site shows them: on a server
 * first, then a map veto that is running, then the next one. Null when there is none.
 */
export async function currentMatchOf(playerId: string): Promise<MatchFacts | null> {
  const rows = await db.queryAsync<MatchRow>(
    `SELECT m.* FROM matches m
       LEFT JOIN teams t1 ON t1.id = m.team1_id
       LEFT JOIN teams t2 ON t2.id = m.team2_id
       ${CURRENT_MATCH_TOURNAMENT_JOIN}
      WHERE m.status IN ('pending', 'ready', 'loaded', 'live')
        AND (cmt.status IS NULL OR cmt.status <> 'setup')
        AND (t1.players LIKE '%"' || ? || '"%' OR t2.players LIKE '%"' || ? || '"%'
             OR ${PLAYS_IN_CONFIG})
      ORDER BY ${CURRENT_MATCH_ORDER}, m.id DESC LIMIT 5`,
    [playerId, playerId, playerId]
  );
  // A stored config can still name someone who has left the lineup since.
  return (await loadMatchFacts(rows)).find((facts) => isIn(facts, playerId)) ?? null;
}
