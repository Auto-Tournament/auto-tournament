/**
 * The rating the in-game scoreboard shows for a match. Matchmaking and tournaments are rated apart:
 * a matchmaking match shows the rating of its own mode (`mm_ratings`), on the scale the site shows
 * it, and every other match the tournament rating (`player_game_ratings`). Players who are not
 * rated there yet are left out, so the scoreboard shows no number for them.
 */
import { db } from '../config/database';
import { ratingGame } from './gameRatings';
import { displayRating, parseRatingScale } from './matchmaking/ratingScale';

export interface ScoreboardRating {
  rating: number;
  wins: number;
}

async function matchmakingRatings(
  mode: string,
  playerIds: string[]
): Promise<Map<string, ScoreboardRating>> {
  const [stored, rows] = await Promise.all([
    db.getAppSettingAsync('mm_rating_scale'),
    db.queryAsync<{ player_id: string; mu: number; sigma: number; wins: number }>(
      `SELECT player_id, mu, sigma, wins FROM mm_ratings
        WHERE game = 'cs2' AND mode = ? AND player_id = ANY(?::text[])`,
      [mode, playerIds]
    ),
  ]);
  const scale = parseRatingScale(stored);
  return new Map(
    rows.map((r) => [
      r.player_id,
      {
        rating: displayRating({ mu: Number(r.mu), sigma: Number(r.sigma) }, scale),
        wins: Number(r.wins),
      },
    ])
  );
}

async function tournamentRatings(
  game: string,
  playerIds: string[]
): Promise<Map<string, ScoreboardRating>> {
  const [ratings, wins] = await Promise.all([
    db.queryAsync<{ player_id: string; current_elo: number }>(
      `SELECT player_id, current_elo FROM player_game_ratings
        WHERE game = ? AND player_id = ANY(?::text[])`,
      [game, playerIds]
    ),
    // As the leaderboard counts them.
    db.queryAsync<{ player_id: string; wins: number | string }>(
      `SELECT player_id, COUNT(*) AS wins FROM player_rating_history
        WHERE match_result = 'win' AND LOWER(TRIM(COALESCE(game, 'cs2'))) = ?
          AND player_id = ANY(?::text[])
        GROUP BY player_id`,
      [game, playerIds]
    ),
  ]);
  const winsOf = new Map(wins.map((w) => [w.player_id, Number(w.wins)]));
  // A row means a rated match or a rating an admin set.
  return new Map(
    ratings.map((r) => [
      r.player_id,
      { rating: Number(r.current_elo), wins: winsOf.get(r.player_id) ?? 0 },
    ])
  );
}

/** Each rated player's rating and wins for `matchSlug`'s scoreboard. */
export async function scoreboardRatings(
  matchSlug: string,
  playerIds: string[]
): Promise<Map<string, ScoreboardRating>> {
  if (playerIds.length === 0) return new Map();
  const match = await db.queryOneAsync<{
    game: string | null;
    source: string | null;
    mode: string | null;
  }>(
    `SELECT m.game, m.source, l.mode
       FROM matches m LEFT JOIN mm_lobbies l ON l.match_slug = m.slug
      WHERE m.slug = ?`,
    [matchSlug]
  );
  if (match?.source === 'matchmaking') {
    return match.mode ? matchmakingRatings(match.mode, playerIds) : new Map();
  }
  return tournamentRatings(ratingGame(match?.game), playerIds);
}
