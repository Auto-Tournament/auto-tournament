import type { Untrusted } from './untrusted';

/** How many players a side of a stored match config lists (an array, or a map by Steam ID). */
function seated(side: Untrusted): number {
  const players = (side as { players?: Untrusted } | null | undefined)?.players;
  return players && typeof players === 'object' ? Object.keys(players).length : 0;
}

/**
 * Whether bots took seats in a match: bot fill is on (`bot_fill`, the tournament's "fill teams with
 * bots") and a side has fewer players than seats. Two full teams played each other, bot fill or not.
 */
export function botsTookSeats(config: Untrusted): boolean {
  let parsed = config;
  try {
    if (typeof config === 'string') parsed = JSON.parse(config);
  } catch {
    return false;
  }
  const c = parsed as {
    bot_fill?: Untrusted;
    players_per_team?: Untrusted;
    team1?: Untrusted;
    team2?: Untrusted;
  } | null;
  if (c?.bot_fill !== true) return false;
  const seats = Number(c.players_per_team) || 5;
  return Math.min(seated(c.team1), seated(c.team2)) < seats;
}
