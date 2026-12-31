/** A player's matchmaking ratings, one per mode (GET /api/matchmaking/players/:id/ratings). */
export interface MatchmakingRatings {
  /** The game matchmaking plays. */
  game: string;
  scale: 'standard' | 'premier';
  /** Null: no rated match in that mode yet. */
  ratings: Record<string, { elo: number; games: number; wins: number } | null>;
}

export const MATCHMAKING_MODES = ['5v5', '2v2', '1v1'];

/** Null when matchmaking is off for the viewer, or the request failed. */
export async function fetchMatchmakingRatings(
  playerId: string
): Promise<MatchmakingRatings | null> {
  try {
    const res = await fetch(`/api/matchmaking/players/${encodeURIComponent(playerId)}/ratings`, {
      credentials: 'same-origin',
    });
    return res.ok ? ((await res.json()) as MatchmakingRatings) : null;
  } catch {
    return null;
  }
}
