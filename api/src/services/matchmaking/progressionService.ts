/**
 * XP, levels, commends and the post-match screen for matchmaking matches
 * (docs/design/matchmaking.md, "After the match"). XP is a ledger
 * (`xp_events`); `player_progress` caches each player's total.
 */
import { playedMapOf } from './playedMap';
import { db } from '../../config/database';
import { displayRating, parseRatingScale } from './ratingScale';
import { log } from '../../utils/logger';
import type { DbMatchRow } from '../../types/database.types';
import {
  COMMEND_WINDOW_SECONDS,
  levelFor,
  parseCommend,
  positivePercent,
  XP,
  xpForMatch,
  type XpReason,
} from './progression';
import { trustScore } from './rules';
import type { Untrusted } from '../../utils/untrusted';

export class ProgressionError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string
  ) {
    super(message);
  }
}

/** Setting: the rating scale (matchmakingService.MM_RATING_SCALE). */
const ratingScale = async () => parseRatingScale(await db.getAppSettingAsync('mm_rating_scale'));

const now = () => Math.floor(Date.now() / 1000);
const startOfUtcDay = (t: number) => t - (t % 86400);

export interface LeaderboardRow {
  rank: number;
  id: string;
  name: string;
  elo: number;
  games: number;
  /** Rated matches in the last 30 days: what gives a place. */
  recentGames: number;
  /** The ones won of those. */
  recentWins: number;
  wins: number;
  level: number;
}

interface LobbyPlayer {
  player_id: string;
  team: number;
}

async function lobbyPlayersOfMatch(matchSlug: string): Promise<LobbyPlayer[]> {
  return db.queryAsync<LobbyPlayer>(
    `SELECT lp.player_id, lp.team FROM mm_lobby_players lp
       JOIN mm_lobbies l ON l.id = lp.lobby_id
      WHERE l.match_slug = ?`,
    [matchSlug]
  );
}

async function addXp(
  playerId: string,
  matchSlug: string | null,
  amount: number,
  reason: XpReason,
  note?: string
): Promise<boolean> {
  const res = await db.runAsync(
    `INSERT INTO xp_events (player_id, match_slug, amount, reason, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [playerId, matchSlug, amount, reason, note ?? null, now()]
  );
  if (!res.changes) return false;
  await db.runAsync(
    `INSERT INTO player_progress (player_id, total_xp, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (player_id) DO UPDATE SET total_xp = player_progress.total_xp + EXCLUDED.total_xp, updated_at = EXCLUDED.updated_at`,
    [playerId, amount, now()]
  );
  return true;
}

export const progressionService = {
  /**
   * XP for everyone in a finished matchmaking or tournament match (called once per match,
   * after the rating update). The unique (player, match, reason) index keeps a
   * second call from paying twice.
   */
  async awardMatchXp(
    matchSlug: string,
    winner: 'team1' | 'team2' | 'none',
    abandoned: ReadonlySet<string> = new Set(),
    /** A tournament match's players (no lobby): who played on which team. */
    roster?: LobbyPlayer[]
  ): Promise<void> {
    // No XP for a player who abandoned the match.
    const players = (roster ?? (await lobbyPlayersOfMatch(matchSlug))).filter(
      (p) => !abandoned.has(p.player_id)
    );
    if (players.length === 0) return;
    const stats = await db.queryAsync<{
      player_id: string;
      score: number | null;
      adr: number | null;
    }>('SELECT player_id, score, adr FROM player_match_stats WHERE match_slug = ?', [matchSlug]);
    // Ranked only when the game reported how they played: rows with no
    // score and no damage for anyone (a game without stats, or stats that
    // never arrived) hold zeros, and ranking those would hand the
    // performance XP to whoever sorted first.
    const reported = stats.some((s) => Number(s.score ?? 0) > 0 || Number(s.adr ?? 0) > 0);
    const ranked = reported
      ? [...stats].sort(
          (a, b) =>
            Number(b.score ?? 0) - Number(a.score ?? 0) || Number(b.adr ?? 0) - Number(a.adr ?? 0)
        )
      : [];
    const rankOf = new Map(ranked.map((s, i) => [s.player_id, i]));
    const dayStart = startOfUtcDay(now());
    const totalOf = async (id: string) =>
      Number(
        (
          await db.queryOneAsync<{ total_xp: number }>(
            'SELECT total_xp FROM player_progress WHERE player_id = ?',
            [id]
          )
        )?.total_xp ?? 0
      );
    const levelUps: Array<{ playerId: string; level: number }> = [];
    for (const p of players) {
      const before = levelFor(await totalOf(p.player_id)).level;
      const side = p.team === 1 ? 'team1' : 'team2';
      const result = winner === 'none' ? 'draw' : winner === side ? 'win' : 'loss';
      const hadFirstWin =
        result === 'win'
          ? await db.queryOneAsync<{ id: number }>(
              "SELECT id FROM xp_events WHERE player_id = ? AND reason = 'first_win' AND created_at >= ? LIMIT 1",
              [p.player_id, dayStart]
            )
          : undefined;
      const parts = xpForMatch({
        result,
        performanceRank: rankOf.has(p.player_id) ? rankOf.get(p.player_id)! : null,
        rankedPlayers: ranked.length,
        firstWinToday: result === 'win' && !hadFirstWin,
      });
      for (const part of parts) await addXp(p.player_id, matchSlug, part.amount, part.reason);
      const after = levelFor(await totalOf(p.player_id)).level;
      for (let level = before + 1; level <= after; level++)
        levelUps.push({ playerId: p.player_id, level });
    }
    log.info(`[MATCHMAKING] XP awarded for ${matchSlug}`);
    // Each new level goes to the game's module (CS2: a skin drop to pick from).
    if (levelUps.length > 0) {
      const match = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE slug = ?', [
        matchSlug,
      ]);
      // Loaded here: the registry reaches the game modules, which use this service.
      const { integrationForMatch } = await import('../../integrations/registry');
      const onLevelUp = match ? integrationForMatch(match).onLevelUp : undefined;
      for (const up of levelUps) {
        await onLevelUp?.({ ...up, matchSlug }).catch((error) =>
          log.warn('[MATCHMAKING] The game module failed on a level-up', {
            matchSlug,
            error: String(error),
          })
        );
      }
    }
  },

  /**
   * A finished tournament's top three get a placement bonus on top of their
   * matches' XP (XP.placement). Once per tournament and player.
   */
  async awardPlacementXp(
    tournamentId: number,
    placements: Array<{ place: 1 | 2 | 3 | 4; steamIds: string[] }>
  ): Promise<void> {
    for (const { place, steamIds } of placements) {
      for (const id of steamIds) {
        await addXp(
          id,
          `tournament:${tournamentId}`,
          XP.placement[place - 1],
          'placement',
          `place:${place}`
        );
      }
    }
  },

  /**
   * Level, XP and commend totals for a profile. The negative ones only with
   * `withNegatives`: the player and admins see them, nobody else.
   */
  async progress(
    playerId: string,
    withNegatives = false
  ): Promise<{
    level: number;
    totalXp: number;
    intoLevel: number;
    forNext: number;
    thumbsUp: number;
    /** Share of votes that were positive, once there are enough to mean anything. */
    positivePercent: number | null;
    topTags: Array<{ tag: string; count: number }>;
    thumbsDown?: number;
    downTags?: Array<{ tag: string; count: number }>;
  }> {
    const row = await db.queryOneAsync<{ total_xp: number }>(
      'SELECT total_xp FROM player_progress WHERE player_id = ?',
      [playerId]
    );
    const totalXp = Number(row?.total_xp ?? 0);
    const counts = await db.queryOneAsync<{ up: number | string; down: number | string }>(
      `SELECT COUNT(*) FILTER (WHERE value = 1) AS up, COUNT(*) FILTER (WHERE value = -1) AS down
         FROM commends WHERE to_player_id = ?`,
      [playerId]
    );
    const tags = await db.queryAsync<{ tag: string; value: number; n: number | string }>(
      `SELECT tag, value, COUNT(*) AS n FROM commends WHERE to_player_id = ? AND tag IS NOT NULL
        GROUP BY tag, value ORDER BY n DESC, tag`,
      [playerId]
    );
    const ofValue = (value: number) =>
      tags.filter((t) => t.value === value).map((t) => ({ tag: t.tag, count: Number(t.n) }));
    const up = Number(counts?.up ?? 0);
    const down = Number(counts?.down ?? 0);
    return {
      ...levelFor(totalXp),
      totalXp,
      thumbsUp: up,
      positivePercent: positivePercent(up, down),
      topTags: ofValue(1),
      ...(withNegatives ? { thumbsDown: Number(counts?.down ?? 0), downTags: ofValue(-1) } : {}),
    };
  },

  /** Give (or change) a thumbs up / down to another player of the same match, within 24 h. */
  async commend(
    fromId: string,
    matchSlug: string,
    toId: string,
    body: Untrusted
  ): Promise<{ value: 1 | -1; tag: string | null }> {
    const parsed = parseCommend(body);
    if (!parsed.ok) throw new ProgressionError(400, parsed.error);
    if (fromId === toId) throw new ProgressionError(400, 'You cannot rate yourself');
    const players = await lobbyPlayersOfMatch(matchSlug);
    if (
      !players.some((p) => p.player_id === fromId) ||
      !players.some((p) => p.player_id === toId)
    ) {
      throw new ProgressionError(404, 'No such match for you');
    }
    const match = await db.queryOneAsync<{ status: string; completed_at: number | null }>(
      'SELECT status, completed_at FROM matches WHERE slug = ?',
      [matchSlug]
    );
    if (match?.status !== 'completed')
      throw new ProgressionError(409, 'The match has not ended yet');
    if (match.completed_at && now() - Number(match.completed_at) > COMMEND_WINDOW_SECONDS) {
      throw new ProgressionError(409, 'Commends close 24 hours after the match');
    }
    await db.runAsync(
      `INSERT INTO commends (match_slug, from_player_id, to_player_id, value, tag, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (match_slug, from_player_id, to_player_id) DO UPDATE SET value = EXCLUDED.value, tag = EXCLUDED.tag, created_at = EXCLUDED.created_at`,
      [matchSlug, fromId, toId, parsed.value, parsed.tag, now()]
    );
    return { value: parsed.value, tag: parsed.tag };
  },

  /** The post-match screen for a player of the match. */
  async result(playerId: string, matchSlug: string) {
    const players = await lobbyPlayersOfMatch(matchSlug);
    if (!players.some((p) => p.player_id === playerId))
      throw new ProgressionError(404, 'No such match for you');
    const match = await db.queryOneAsync<{
      status: string;
      loaded_at: number | null;
      completed_at: number | null;
    }>('SELECT status, loaded_at, completed_at FROM matches WHERE slug = ?', [matchSlug]);
    const ids = players.map((p) => p.player_id);
    const marks = ids.map(() => '?').join(', ');
    const names = new Map(
      (
        await db.queryAsync<{ id: string; name: string | null }>(
          `SELECT id, name FROM players WHERE id IN (${marks})`,
          ids
        )
      ).map((r) => [r.id, r.name || r.id])
    );
    const stats = new Map(
      (
        await db.queryAsync<{
          player_id: string;
          kills: number | null;
          deaths: number | null;
          assists: number | null;
          adr: number | null;
          headshots: number | null;
          mvps: number | null;
          score: number | null;
          won_match: boolean;
        }>('SELECT * FROM player_match_stats WHERE match_slug = ?', [matchSlug])
      ).map((s) => [s.player_id, s])
    );
    const maps = await db.queryAsync<{
      map_name: string | null;
      team1_score: number;
      team2_score: number;
      winner_team: string | null;
    }>(
      'SELECT map_name, team1_score, team2_score, winner_team FROM match_map_results WHERE match_slug = ? ORDER BY map_number',
      [matchSlug]
    );
    const rating = await db.queryOneAsync<{
      mu_before: number;
      sigma_before: number;
      mu_after: number;
      sigma_after: number;
    }>(
      'SELECT mu_before, sigma_before, mu_after, sigma_after FROM mm_rating_history WHERE player_id = ? AND match_slug = ?',
      [playerId, matchSlug]
    );
    const xp = await db.queryAsync<{ reason: string; amount: number }>(
      'SELECT reason, amount FROM xp_events WHERE player_id = ? AND match_slug = ? ORDER BY id',
      [playerId, matchSlug]
    );
    const given = await db.queryAsync<{ to_player_id: string; value: number; tag: string | null }>(
      'SELECT to_player_id, value, tag FROM commends WHERE match_slug = ? AND from_player_id = ?',
      [matchSlug, playerId]
    );
    return {
      matchSlug,
      status: match?.status ?? null,
      /** The caller's team (1 or 2), for "Victory" or "Defeat". */
      myTeam: players.find((p) => p.player_id === playerId)?.team ?? null,
      /** From loading on the server to the end, warmup included; null until it ended. */
      durationSeconds:
        match?.loaded_at && match.completed_at && match.completed_at > match.loaded_at
          ? Number(match.completed_at) - Number(match.loaded_at)
          : null,
      maps: maps.map((m) => ({
        map: m.map_name,
        team1: Number(m.team1_score),
        team2: Number(m.team2_score),
        winner: m.winner_team,
      })),
      scoreboard: [1, 2].map((team) => ({
        team,
        players: players
          .filter((p) => p.team === team)
          .map((p) => {
            const s = stats.get(p.player_id);
            return {
              id: p.player_id,
              name: names.get(p.player_id) ?? p.player_id,
              kills: s?.kills ?? null,
              deaths: s?.deaths ?? null,
              assists: s?.assists ?? null,
              adr: s?.adr ?? null,
              hsPercent: s?.kills ? Math.round(((s.headshots ?? 0) / s.kills) * 100) : null,
              mvps: s?.mvps ?? null,
              score: s?.score ?? null,
            };
          })
          .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0)),
      })),
      rating: rating
        ? {
            before: Number(rating.mu_before),
            after: Number(rating.mu_after),
            sigmaBefore: Number(rating.sigma_before),
            sigmaAfter: Number(rating.sigma_after),
            eloBefore: displayRating(
              { mu: Number(rating.mu_before), sigma: Number(rating.sigma_before) },
              await ratingScale()
            ),
            eloAfter: displayRating(
              { mu: Number(rating.mu_after), sigma: Number(rating.sigma_after) },
              await ratingScale()
            ),
          }
        : null,
      xp: xp.map((x) => ({ reason: x.reason, amount: Number(x.amount) })),
      progress: await progressionService.progress(playerId),
      commendsGiven: given.map((g) => ({
        playerId: g.to_player_id,
        value: Number(g.value),
        tag: g.tag,
      })),
    };
  },

  /**
   * The leaderboard for a mode: players with at least `minGames` rated
   * matchmaking matches in the last 30 days, best conservative rating
   * (mu − 3 sigma, as shown) first. `unplaced`: players with fewer, the
   * ones closest to a place first.
   */
  async leaderboard(
    mode: string,
    minGames: number
  ): Promise<{ players: LeaderboardRow[]; unplaced: Array<Omit<LeaderboardRow, 'rank'>> }> {
    const scale = await ratingScale();
    const since = now() - 30 * 86400;
    const rows = await db.queryAsync<{
      player_id: string;
      name: string | null;
      mu: number;
      sigma: number;
      games: number;
      wins: number;
      total_xp: number | null;
      recent: number | string;
      recent_wins: number | string;
    }>(
      `SELECT r.player_id, p.name, r.mu, r.sigma, r.games, r.wins, pp.total_xp, h.recent, h.recent_wins
         FROM mm_ratings r
         JOIN players p ON p.id = r.player_id
         JOIN (SELECT rh.player_id, COUNT(*) AS recent, COUNT(x.id) AS recent_wins
                 FROM mm_rating_history rh
                 LEFT JOIN xp_events x ON x.player_id = rh.player_id
                      AND x.match_slug = rh.match_slug AND x.reason = 'win'
                WHERE rh.game = 'cs2' AND rh.mode = ? AND rh.created_at > ?
                GROUP BY rh.player_id) h
           ON h.player_id = r.player_id
         LEFT JOIN player_progress pp ON pp.player_id = r.player_id
        WHERE r.game = 'cs2' AND r.mode = ? AND p.deleted_at IS NULL
        ORDER BY (r.mu - 3 * r.sigma) DESC, r.games DESC`,
      [mode, since, mode]
    );
    const row = (r: (typeof rows)[number]) => ({
      id: r.player_id,
      name: r.name || r.player_id,
      elo: displayRating({ mu: Number(r.mu), sigma: Number(r.sigma) }, scale),
      games: Number(r.games),
      recentGames: Number(r.recent),
      recentWins: Number(r.recent_wins),
      wins: Number(r.wins),
      level: levelFor(Number(r.total_xp ?? 0)).level,
    });
    return {
      players: rows
        .filter((r) => Number(r.recent) >= minGames)
        .slice(0, 100)
        .map((r, i) => ({ rank: i + 1, ...row(r) })),
      unplaced: rows
        .filter((r) => Number(r.recent) < minGames)
        .map(row)
        // A stable sort: the same number of matches keeps the better rating first.
        .sort((a, b) => b.recentGames - a.recentGames)
        .slice(0, 100),
    };
  },

  /** A player's matchmaking matches, newest first, with the rating before and after each. */
  async history(
    playerId: string,
    limit = 20,
    mode: string | null = null
  ): Promise<
    Array<{
      matchSlug: string;
      mode: string;
      at: number;
      map: string | null;
      own: number | null;
      other: number | null;
      result: 'win' | 'loss' | 'draw' | null;
      eloBefore: number;
      eloAfter: number;
    }>
  > {
    const scale = await ratingScale();
    const rows = await db.queryAsync<{
      match_slug: string;
      mode: string;
      created_at: number;
      mu_before: number;
      sigma_before: number;
      mu_after: number;
      sigma_after: number;
      team: number | null;
      map: string | null;
    }>(
      `SELECT h.match_slug, h.mode, h.created_at, h.mu_before, h.sigma_before, h.mu_after, h.sigma_after, lp.team, l.map
         FROM mm_rating_history h
         LEFT JOIN mm_lobbies l ON l.match_slug = h.match_slug
         LEFT JOIN mm_lobby_players lp ON lp.lobby_id = l.id AND lp.player_id = h.player_id
        WHERE h.player_id = ?${mode ? ' AND h.mode = ?' : ''}
        ORDER BY h.created_at DESC, h.id DESC
        LIMIT ?`,
      [playerId, ...(mode ? [mode] : []), Math.min(100, Math.max(1, limit))]
    );
    const out = [];
    for (const r of rows) {
      const m = await db.queryOneAsync<{
        team1_score: number;
        team2_score: number;
        winner_team: string | null;
      }>(
        'SELECT team1_score, team2_score, winner_team FROM match_map_results WHERE match_slug = ? ORDER BY map_number LIMIT 1',
        [r.match_slug]
      );
      const side = r.team === 1 ? 'team1' : r.team === 2 ? 'team2' : null;
      const own = m && side ? Number(side === 'team1' ? m.team1_score : m.team2_score) : null;
      const other = m && side ? Number(side === 'team1' ? m.team2_score : m.team1_score) : null;
      const result: 'win' | 'loss' | 'draw' | null =
        own === null || other === null ? null : own > other ? 'win' : own < other ? 'loss' : 'draw';
      out.push({
        matchSlug: r.match_slug,
        mode: r.mode,
        at: Number(r.created_at),
        map: r.map ?? (await playedMapOf(r.match_slug)),
        own,
        other,
        result,
        eloBefore: displayRating({ mu: Number(r.mu_before), sigma: Number(r.sigma_before) }, scale),
        eloAfter: displayRating({ mu: Number(r.mu_after), sigma: Number(r.sigma_after) }, scale),
      });
    }
    return out;
  },

  /**
   * Admin review list: players who got a thumbs down from at least `min`
   * different voters in the last 30 days. Voters who were in the same party
   * in that match count as one, so a group can't pile on.
   */
  async reviewList(min = 5): Promise<
    Array<{
      id: string;
      name: string;
      voters: number;
      reasons: Array<{ tag: string; count: number }>;
    }>
  > {
    const since = now() - 30 * 86400;
    const rows = await db.queryAsync<{ to_player_id: string; voters: number | string }>(
      `SELECT c.to_player_id, COUNT(DISTINCT c.match_slug || ':' || COALESCE(lp.party_id, c.from_player_id)) AS voters
         FROM commends c
         LEFT JOIN mm_lobbies l ON l.match_slug = c.match_slug
         LEFT JOIN mm_lobby_players lp ON lp.lobby_id = l.id AND lp.player_id = c.from_player_id
        WHERE c.value = -1 AND c.created_at > ?
        GROUP BY c.to_player_id
       HAVING COUNT(DISTINCT c.match_slug || ':' || COALESCE(lp.party_id, c.from_player_id)) >= ?
        ORDER BY voters DESC
        LIMIT 100`,
      [since, min]
    );
    const out = [];
    for (const r of rows) {
      const name = await db.queryOneAsync<{ name: string | null }>(
        'SELECT name FROM players WHERE id = ?',
        [r.to_player_id]
      );
      const reasons = await db.queryAsync<{ tag: string; n: number | string }>(
        `SELECT tag, COUNT(*) AS n FROM commends WHERE to_player_id = ? AND value = -1 AND created_at > ?
          GROUP BY tag ORDER BY n DESC, tag`,
        [r.to_player_id, since]
      );
      out.push({
        id: r.to_player_id,
        name: name?.name || r.to_player_id,
        voters: Number(r.voters),
        reasons: reasons.map((x) => ({ tag: x.tag, count: Number(x.n) })),
      });
    }
    return out;
  },

  /**
   * Each player's hidden trust (`trustScore`), from 180 days of votes. A party
   * votes as one, per match. Players without enough votes aren't in the map.
   */
  async trustScores(playerIds: string[]): Promise<Map<string, number>> {
    if (playerIds.length === 0) return new Map();
    const rows = await db.queryAsync<{
      to_player_id: string;
      value: number;
      voters: number | string;
    }>(
      `SELECT c.to_player_id, c.value,
              COUNT(DISTINCT c.match_slug || ':' || COALESCE(lp.party_id, c.from_player_id)) AS voters
         FROM commends c
         LEFT JOIN mm_lobbies l ON l.match_slug = c.match_slug
         LEFT JOIN mm_lobby_players lp ON lp.lobby_id = l.id AND lp.player_id = c.from_player_id
        WHERE c.to_player_id = ANY(?::text[]) AND c.created_at > ?
        GROUP BY c.to_player_id, c.value`,
      [playerIds, now() - 180 * 86400]
    );
    const votes = (id: string, value: number) =>
      Number(rows.find((r) => r.to_player_id === id && Number(r.value) === value)?.voters ?? 0);
    const out = new Map<string, number>();
    for (const id of playerIds) {
      const score = trustScore(votes(id, 1), votes(id, -1));
      if (score !== null) out.set(id, score);
    }
    return out;
  },

  /** Admin: add or remove XP by hand (`reason = admin`, with a note). */
  async adjustXp(playerId: string, amount: number, note: string): Promise<void> {
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1_000_000) {
      throw new ProgressionError(400, 'amount must be a whole number other than 0');
    }
    await addXp(playerId, null, amount, 'admin', note.slice(0, 200));
    // XP never goes below 0 in total.
    await db.runAsync(
      'UPDATE player_progress SET total_xp = GREATEST(total_xp, 0) WHERE player_id = ?',
      [playerId]
    );
  },
};
