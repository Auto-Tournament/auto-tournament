/** What the Data API lists that belongs to no single entity: matches, rankings, games, search. */
import { db, type SqlValue } from '../../config/database';
import { fuzzyRank } from '../../utils/fuzzy';
import type { Untrusted } from '../../utils/untrusted';
import { getPlayableGames, type PlayableGame } from '../gameCatalogService';
import { ratingGame } from '../gameRatings';
import { matchmakingService } from '../matchmaking/matchmakingService';
import { settingsService } from '../settingsService';
import { competitionHit, listEvents, type Event } from './competitions';
import {
  absoluteUrl,
  listOf,
  notFound,
  ORGANIZER_ID,
  paged,
  REGION,
  skillLevel,
  type ItemList,
  type Page,
} from './format';
import { loadMatchFacts, type MatchRow } from './matchFacts';
import { avatarOf, matchmakingId, matchView, playerUrl } from './matchViews';
import { teamHit } from './teams';

/** Matches of every kind, newest first (`GET /matches`, our own addition). */
export async function listMatches(
  filter: { game: string | null; statuses: string[] | null; player: string | null },
  page: Page,
  origin: string
) {
  const where = ['TRUE'];
  const params: SqlValue[] = [];
  if (filter.game) {
    where.push('LOWER(m.game) = ?');
    params.push(ratingGame(filter.game));
  }
  if (filter.statuses) {
    where.push('m.status = ANY(?::text[])');
    params.push(filter.statuses);
  }
  if (filter.player) {
    where.push('m.slug IN (SELECT match_slug FROM player_match_stats WHERE player_id = ?)');
    params.push(filter.player);
  }
  const rows = await db.queryAsync<MatchRow>(
    `SELECT m.* FROM matches m LEFT JOIN tournament t ON t.id = m.tournament_id
      WHERE ${where.join(' AND ')} AND (t.status IS NULL OR t.status <> 'setup')
      ORDER BY COALESCE(m.completed_at, m.loaded_at, m.created_at) DESC, m.id DESC
      LIMIT ? OFFSET ?`,
    [...params, page.limit, page.offset]
  );
  const facts = await loadMatchFacts(rows);
  return listOf(
    facts.map((f) => matchView(f, origin)),
    page
  );
}

/** The one organizer there is: this site. */
export async function organizerView(origin: string) {
  return {
    organizer_id: ORGANIZER_ID,
    name: await settingsService.getSiteName(),
    description: '',
    avatar: '',
    cover: '',
    type: '',
    followers_count: 0,
    website: origin,
    facebook: '',
    twitch: '',
    twitter: '',
    vk: '',
    youtube: '',
    faceit_url: origin,
  };
}

// --- rankings --------------------------------------------------------------

interface RankingRow {
  id: string;
  name: string;
  current_elo: number;
  position: number;
}

/** Everyone with a rated match in the game, in the order of the site's leaderboard. */
const RANKED = `SELECT p.id, p.name, g.current_elo,
    (ROW_NUMBER() OVER (ORDER BY g.current_elo DESC, g.match_count DESC, p.name, p.id))::int AS position
  FROM player_game_ratings g JOIN players p ON p.id = g.player_id
 WHERE g.game = ? AND g.match_count > 0 AND p.deleted_at IS NULL AND p.banned_at IS NULL`;

const rankingView = (r: RankingRow) => ({
  player_id: r.id,
  nickname: r.name,
  country: '',
  position: Number(r.position),
  faceit_elo: Number(r.current_elo),
  game_skill_level: skillLevel(Number(r.current_elo)),
});

async function rankedPage(game: string, page: Page) {
  const rows = await db.queryAsync<RankingRow>(
    `SELECT * FROM (${RANKED}) r ORDER BY position LIMIT ? OFFSET ?`,
    [game, page.limit, page.offset]
  );
  return listOf(rows.map(rankingView), page);
}

export const ranking = (gameId: string, page: Page) => rankedPage(ratingGame(gameId), page);

/** Where a player stands, with the players around them. */
export async function playerRanking(gameId: string, playerId: string, limit: number) {
  const game = ratingGame(gameId);
  const row = await db.queryOneAsync<RankingRow>(`SELECT * FROM (${RANKED}) r WHERE id = ?`, [
    game,
    playerId,
  ]);
  if (!row) throw notFound('The player in this ranking');
  const position = Number(row.position);
  const offset = Math.max(0, position - 1 - Math.floor(limit / 2));
  return { position, ...(await rankedPage(game, { offset, limit })) };
}

// --- a tournament's leaderboard --------------------------------------------

const leaderboardView = (e: Event) => ({
  leaderboard_id: `championship-${e.id}`,
  leaderboard_name: e.t.name,
  leaderboard_type: 'championship',
  leaderboard_mode: '',
  competition_id: String(e.id),
  competition_type: 'championship',
  game_id: ratingGame(e.t.game),
  region: REGION,
  status: e.t.status === 'completed' ? 'FINISHED' : 'ONGOING',
  ranking_type: 'PLAYER',
  points_type: 'WINS',
  group: 1,
  round: 0,
  season: 0,
  start_date: e.t.started_at ?? 0,
  end_date: e.t.completed_at ?? 0,
  min_matches: 1,
  points_per_win: 1,
  points_per_draw: 0,
  points_per_loss: 0,
  starting_points: 0,
  ranking_boost: 0,
});

export const leaderboardsOf = (e: Event, page: Page) => paged([leaderboardView(e)], page);

/** The players of a tournament by matches won, then by share of matches won. */
export async function leaderboard(e: Event, page: Page, origin: string) {
  const rows = await db.queryAsync<{
    id: string;
    name: string;
    avatar_url: string | null;
    banned_at: number | null;
    played: number;
    won: number;
  }>(
    `SELECT p.id, p.name, p.avatar_url, p.banned_at, COUNT(*)::int AS played,
            (COUNT(*) FILTER (WHERE s.won_match))::int AS won
       FROM player_match_stats s
       JOIN matches m ON m.slug = s.match_slug
       JOIN players p ON p.id = s.player_id
      WHERE m.tournament_id = ? AND m.status = 'completed' AND p.deleted_at IS NULL
      GROUP BY p.id, p.name, p.avatar_url, p.banned_at
      ORDER BY won DESC, played, p.name, p.id LIMIT ? OFFSET ?`,
    [e.id, page.limit, page.offset]
  );
  const items = rows.map((r, i) => ({
    position: page.offset + i + 1,
    points: Number(r.won),
    played: Number(r.played),
    won: Number(r.won),
    lost: Number(r.played) - Number(r.won),
    draw: 0,
    current_streak: 0,
    win_rate: Math.round((Number(r.won) / Number(r.played)) * 100) / 100,
    player: {
      user_id: r.id,
      nickname: r.name,
      avatar: avatarOf(origin, { id: r.id, avatar: r.avatar_url, banned: r.banned_at !== null }),
      country: '',
      membership_type: '',
      memberships: [],
      skill_level: 0,
      faceit_url: playerUrl(origin, r.id),
    },
  }));
  return { leaderboard: leaderboardView(e), ...listOf(items, page) };
}

// --- games and matchmaking -------------------------------------------------

const gameView = (origin: string) => (game: PlayableGame, index: number) => {
  const icon = absoluteUrl(origin, game.appIconUrl ?? game.moduleIcon);
  const image = absoluteUrl(origin, game.imageUrl);
  return {
    game_id: ratingGame(game.gameRef),
    short_label: game.name,
    long_label: game.name,
    order: index + 1,
    parent_game_id: '',
    platforms: [],
    regions: [REGION],
    assets: {
      cover: image,
      featured_img_l: image,
      featured_img_m: image,
      featured_img_s: image,
      flag_img_icon: icon,
      flag_img_l: icon,
      flag_img_m: icon,
      flag_img_s: icon,
      landing_page: '',
    },
  };
};

export async function gameList(origin: string) {
  return (await getPlayableGames()).map(gameView(origin));
}

export async function requireGame(gameId: string, origin: string) {
  const wanted = ratingGame(gameId);
  const game = (await gameList(origin)).find((g) => g.game_id === wanted);
  if (!game) throw notFound('The game');
  return game;
}

/** Matchmaking runs CS2 only; each mode that is on is one matchmaking. */
const MATCHMAKING_GAME = 'cs2';

async function matchmakings() {
  const open = (await db.getAppSettingAsync('mm_open_to_players')) !== '0';
  return (await matchmakingService.enabledModes()).map((mode) => ({
    id: matchmakingId(MATCHMAKING_GAME, mode),
    name: `Matchmaking ${mode}`,
    game: MATCHMAKING_GAME,
    region: REGION,
    mode,
    open,
  }));
}

export async function matchmakingList(gameId: string, page: Page) {
  const own = (await matchmakings()).filter((m) => m.game === ratingGame(gameId));
  return paged(
    own.map(({ id, name, game, region }) => ({ id, name, game, region, has_league: false })),
    page
  );
}

export async function matchmakingDetail(id: string) {
  const found = (await matchmakings()).find((m) => m.id === id);
  if (!found) throw notFound('The matchmaking');
  const { name, game, region, mode, open } = found;
  return {
    id,
    name,
    game,
    region,
    icon: '',
    league_id: '',
    short_description: '',
    long_description: '',
    queues: [{ id, name: mode, open, paused: false, organizer_id: ORGANIZER_ID }],
  };
}

// --- search ----------------------------------------------------------------

/** How many of each kind are searched, as in the site's own search. */
const CANDIDATES = 5000;

export async function searchPlayers(
  nickname: string,
  game: string | null,
  page: Page,
  origin: string
) {
  const rows = await db.queryAsync<{ id: string; name: string; avatar_url: string | null }>(
    `SELECT id, name, avatar_url FROM players p
      WHERE deleted_at IS NULL AND banned_at IS NULL
        ${game ? 'AND EXISTS (SELECT 1 FROM player_game_ratings g WHERE g.player_id = p.id AND g.game = ?)' : ''}
      ORDER BY match_count DESC, name LIMIT ?`,
    [...(game ? [ratingGame(game)] : []), CANDIDATES]
  );
  const exact = rows.filter((p) => p.id === nickname);
  const found = paged(
    exact.length > 0 ? exact : fuzzyRank(nickname, rows, (p) => [p.name]).map((r) => r.item),
    page
  );
  const ratings = await db.queryAsync<{ player_id: string; game: string; current_elo: number }>(
    `SELECT player_id, game, current_elo FROM player_game_ratings
      WHERE player_id = ANY(?::text[]) ORDER BY match_count DESC, game`,
    [found.items.map((p) => p.id)]
  );
  return {
    ...found,
    items: found.items.map((p) => ({
      player_id: p.id,
      nickname: p.name,
      avatar: avatarOf(origin, { id: p.id, avatar: p.avatar_url, banned: false }),
      country: '',
      status: '',
      verified: false,
      games: ratings
        .filter((r) => r.player_id === p.id)
        .map((r) => ({ name: r.game, skill_level: String(skillLevel(Number(r.current_elo))) })),
    })),
  };
}

export async function searchTeams(name: string, game: string | null, page: Page, origin: string) {
  const rows = await db.queryAsync<{
    id: string;
    name: string;
    tag: string | null;
    game: string | null;
    logo_updated_at: number | null;
  }>('SELECT id, name, tag, game, logo_updated_at FROM teams ORDER BY name LIMIT ?', [CANDIDATES]);
  const own = game ? rows.filter((t) => ratingGame(t.game) === ratingGame(game)) : rows;
  const found = fuzzyRank(name, own, (t) => [t.name, { text: t.tag ?? '', weight: 0.9 }]);
  return paged(
    found.map((r) => teamHit(origin, r.item)),
    page
  );
}

export async function searchCompetitions(
  name: string,
  filter: { game: string | null; type: Untrusted },
  page: Page
) {
  const events = await listEvents(filter);
  const organizer = await settingsService.getSiteName();
  const found = fuzzyRank(name, events, (e) => [e.t.name]);
  return paged(
    found.map((r) => competitionHit(r.item, organizer)),
    page
  );
}

export async function searchOrganizers(name: string, page: Page) {
  const site = { organizer_id: ORGANIZER_ID, name: await settingsService.getSiteName() };
  const games = (await getPlayableGames()).map((g) => ratingGame(g.gameRef));
  const found = fuzzyRank(name, [site], (o) => [o.name]).map((r) => ({
    ...r.item,
    avatar: '',
    active: true,
    partner: false,
    countries: [],
    regions: [REGION],
    games,
  }));
  return paged(found, page);
}

/** What this platform has none of (hubs, leagues, clans). */
export const emptyList = (page: Page): ItemList<never> => listOf([], page);
