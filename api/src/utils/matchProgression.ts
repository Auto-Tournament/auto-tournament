/**
 * Match Progression Utilities
 * Handles tournament bracket progression logic
 */

import { db } from '../config/database';
import { log } from '../utils/logger';
import { emitBracketUpdate } from '../services/socketService';
import { scheduler } from '../core/scheduler';
import { buildMatchConfigFor, matchContextFor, serializeMatchConfig } from './matchIntegration';
import type { DbMatchRow, DbTeamRow, DbTournamentRow } from '../types/database.types';
import type { TournamentResponse, TournamentSettings } from '../types/tournament.types';
import { integrationForMatch } from '../integrations/registry';
import { tournamentIdForMatch, tournamentRowToResponse } from './tournamentRow';
import { bareSlug, tournamentSlugPrefix } from './matchSlug';
import type { SqlValue } from '../config/database';
import type { Untrusted } from './untrusted';

/**
 * Advance winner to next match in bracket
 */
export async function advanceWinnerToNextMatch(
  currentMatch: DbMatchRow,
  winnerId: string
): Promise<void> {
  try {
    // Resolve the next match in the bracket. Prefer the explicit next_match_id
    // when present, but gracefully fall back to inferring the destination from
    // the winners‑bracket slug pattern for legacy brackets that were generated
    // before we started populating next_match_id for double elimination.
    let nextMatch: DbMatchRow | null = null;

    if (currentMatch.next_match_id) {
      nextMatch =
        (await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
          currentMatch.next_match_id,
        ])) ?? null;
    } else {
      const tournamentId = tournamentIdForMatch(currentMatch);
      const tournament = await db.queryOneAsync<DbTournamentRow>(
        'SELECT * FROM tournament WHERE id = ?',
        [tournamentId]
      );

      // Only infer progression for traditional bracket types.
      if (
        tournament &&
        (tournament.type === 'single_elimination' || tournament.type === 'double_elimination')
      ) {
        // Winners bracket matches use slugs like "r1m1", "r2m3", etc. Losers
        // bracket and grand final use "lb-..." / "gf" and are NOT handled here.
        const wbSlugMatch = bareSlug(currentMatch.slug).match(/^r(\d+)m(\d+)$/);

        if (wbSlugMatch) {
          const wbRound = parseInt(wbSlugMatch[1], 10);
          const wbMatchNum = parseInt(wbSlugMatch[2], 10);

          const maxRoundRow = await db.queryOneAsync<{ max_round: number }>(
            `SELECT MAX(round) as max_round 
             FROM matches 
             WHERE tournament_id = ? 
               AND regexp_replace(slug, '^t[0-9]+-', '') NOT LIKE 'lb-%'`,
            [tournamentId]
          );

          if (maxRoundRow && typeof maxRoundRow.max_round === 'number') {
            const maxRound = maxRoundRow.max_round;
            if (wbRound < maxRound) {
              const nextMatchNum = Math.ceil(wbMatchNum / 2);
              const inferredSlug = `${tournamentSlugPrefix(tournamentId)}r${wbRound + 1}m${nextMatchNum}`;

              const inferred = await db.queryOneAsync<DbMatchRow>(
                'SELECT * FROM matches WHERE slug = ?',
                [inferredSlug]
              );

              if (inferred) {
                nextMatch = inferred;
                // Self-heal the missing link so future calls can use next_match_id directly.
                await db.updateAsync('matches', { next_match_id: inferred.id }, 'id = ?', [
                  currentMatch.id,
                ]);
                currentMatch.next_match_id = inferred.id;
                log.debug('Backfilled next_match_id for winners bracket match', {
                  slug: currentMatch.slug,
                  inferredSlug,
                  nextMatchId: inferred.id,
                });
              } else {
                log.warn('Could not infer next winners-bracket match by slug', {
                  slug: currentMatch.slug,
                  inferredSlug,
                });
              }
            }
          }
        }
      }
    }

    if (!nextMatch) {
      log.warn('Next match not found', { nextMatchId: currentMatch.next_match_id });
      return;
    }

    // Defensive guard: avoid advancing the same winner twice into the same next match.
    // This can happen if we receive both a plugin 'series_end' event and a synthetic
    // series_end generated from map_end for the same match.
    if (nextMatch.team1_id === winnerId || nextMatch.team2_id === winnerId) {
      log.warn('Winner already advanced to next match, skipping duplicate advance', {
        nextMatchSlug: nextMatch.slug,
        winnerId,
      });
      return;
    }

    // Determine which slot to fill (team1 or team2)
    if (!nextMatch.team1_id) {
      await db.updateAsync('matches', { team1_id: winnerId }, 'id = ?', [nextMatch.id]);
      log.debug(`Advanced ${winnerId} to ${nextMatch.slug} as team1`);
    } else if (!nextMatch.team2_id) {
      await db.updateAsync('matches', { team2_id: winnerId }, 'id = ?', [nextMatch.id]);
      log.debug(`Advanced ${winnerId} to ${nextMatch.slug} as team2`);
    } else {
      log.warn('Next match already has both teams assigned', { nextMatchSlug: nextMatch.slug });
      return;
    }

    // Check if both teams are now assigned
    const updatedNextMatch = await db.queryOneAsync<DbMatchRow>(
      'SELECT * FROM matches WHERE id = ?',
      [nextMatch.id]
    );

    if (updatedNextMatch && updatedNextMatch.team1_id && updatedNextMatch.team2_id) {
      await makeMatchReady(updatedNextMatch);
    }
  } catch (error) {
    log.error('Error advancing winner to next match', error);
  }
}

/**
 * Advance loser to losers bracket (for double elimination)
 */
export async function advanceLoserToLosersBracket(
  currentMatch: DbMatchRow,
  _winnerId: string
): Promise<void> {
  try {
    // Only for winners bracket matches
    const bare = bareSlug(currentMatch.slug);
    if (!bare.startsWith('wb-') && !bare.startsWith('r')) {
      return;
    }

    const tournament = await db.queryOneAsync<DbTournamentRow>(
      'SELECT * FROM tournament WHERE id = ?',
      [tournamentIdForMatch(currentMatch)]
    );
    if (!tournament || tournament.type !== 'double_elimination') {
      return;
    }

    // Always derive winner/loser from the latest persisted match row instead
    // of trusting the winnerId argument directly. This makes losers‑bracket
    // progression robust against any inconsistencies in upstream events or
    // synthetic series_end payloads.
    const freshMatch = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
      currentMatch.id,
    ]);

    if (!freshMatch) {
      log.warn('Cannot advance loser: match not found when refreshing from DB', {
        matchId: currentMatch.id,
      });
      return;
    }

    const winnerTeamId = freshMatch.winner_id;
    if (!winnerTeamId) {
      log.warn('Cannot advance loser: winner_id is null on completed match', {
        matchSlug: freshMatch.slug,
      });
      return;
    }

    let loserId: string | null = null;
    if (freshMatch.team1_id === winnerTeamId) {
      loserId = freshMatch.team2_id ?? null;
    } else if (freshMatch.team2_id === winnerTeamId) {
      loserId = freshMatch.team1_id ?? null;
    } else {
      log.warn('Cannot advance loser: winner_id does not match either team', {
        matchSlug: freshMatch.slug,
        winnerTeamId,
        team1_id: freshMatch.team1_id,
        team2_id: freshMatch.team2_id,
      });
      return;
    }

    if (!loserId) {
      log.warn('Could not determine loser', { matchSlug: currentMatch.slug });
      return;
    }

    // Find the losers bracket destination
    const lbMatch = await findLosersBracketMatch(freshMatch);
    if (!lbMatch) {
      return;
    }

    // Defensive guard: avoid advancing the same loser twice into the same losers
    // bracket match. This can happen if we receive both a plugin 'series_end'
    // event and a synthetic series_end generated from map_end for the same
    // winners‑bracket match.
    if (lbMatch.team1_id === loserId || lbMatch.team2_id === loserId) {
      log.warn('Loser already advanced to losers bracket match, skipping duplicate advance', {
        lbSlug: lbMatch.slug,
        winnerSlug: currentMatch.slug,
        loserId,
      });
      return;
    }

    // Assign loser to losers bracket
    if (!lbMatch.team1_id) {
      await db.updateAsync('matches', { team1_id: loserId }, 'id = ?', [lbMatch.id]);
      log.debug(`Advanced loser ${loserId} to ${lbMatch.slug} as team1`);
    } else if (!lbMatch.team2_id) {
      await db.updateAsync('matches', { team2_id: loserId }, 'id = ?', [lbMatch.id]);
      log.debug(`Advanced loser ${loserId} to ${lbMatch.slug} as team2`);
    } else {
      log.warn('Losers bracket match already full', { lbSlug: lbMatch.slug });
      return;
    }

    // Check if losers bracket match is now ready
    const updatedLbMatch = await db.queryOneAsync<DbMatchRow>(
      'SELECT * FROM matches WHERE id = ?',
      [lbMatch.id]
    );

    if (updatedLbMatch && updatedLbMatch.team1_id && updatedLbMatch.team2_id) {
      await makeMatchReady(updatedLbMatch);
    }
  } catch (error) {
    log.error('Error advancing loser to losers bracket', error);
  }
}

/**
 * Generic slot-based progression.
 *
 * For any completed match, look for downstream matches that declare this match
 * as a source in team1_from_match_id / team2_from_match_id and populate the
 * corresponding team slots based on the expected outcome ('winner' | 'loser').
 *
 * This completely avoids any reliance on slug / round heuristics and works
 * for arbitrary double-elimination sizes as long as the bracket was generated
 * with explicit wiring.
 */
export async function propagateMatchBySlotSources(matchId: number): Promise<void> {
  try {
    const match = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
      matchId,
    ]);
    if (!match) {
      log.warn('Cannot propagate by slot sources: match not found', { matchId });
      return;
    }

    const winnerId = match.winner_id ?? null;
    if (!winnerId) {
      // Drawn or manual matches are not expected to participate in wired
      // progression; log and bail out gracefully.
      log.debug('Skipping slot-based propagation for match without winner_id', {
        matchId,
        slug: match.slug,
      });
      return;
    }

    let loserId: string | null = null;
    if (match.team1_id && match.team2_id) {
      if (match.team1_id === winnerId) {
        loserId = match.team2_id ?? null;
      } else if (match.team2_id === winnerId) {
        loserId = match.team1_id ?? null;
      }
    }

    const children = await db.queryAsync<DbMatchRow>(
      'SELECT * FROM matches WHERE tournament_id = ? AND (team1_from_match_id = ? OR team2_from_match_id = ?)',
      [tournamentIdForMatch(match), matchId, matchId]
    );

    if (!children.length) {
      return;
    }

    for (const child of children) {
      const updates: Record<string, SqlValue> = {};

      if (child.team1_from_match_id === matchId) {
        const outcome = (child.team1_from_outcome ?? null) as 'winner' | 'loser' | null;
        const targetId = outcome === 'winner' ? winnerId : outcome === 'loser' ? loserId : null;

        if (targetId && child.team1_id !== targetId) {
          if (child.team1_id && child.team1_id !== targetId) {
            log.warn('Overwriting existing team1_id during slot propagation', {
              childSlug: child.slug,
              previous: child.team1_id,
              next: targetId,
            });
          }
          updates.team1_id = targetId;
        }
      }

      if (child.team2_from_match_id === matchId) {
        const outcome = (child.team2_from_outcome ?? null) as 'winner' | 'loser' | null;
        const targetId = outcome === 'winner' ? winnerId : outcome === 'loser' ? loserId : null;

        if (targetId && child.team2_id !== targetId) {
          if (child.team2_id && child.team2_id !== targetId) {
            log.warn('Overwriting existing team2_id during slot propagation', {
              childSlug: child.slug,
              previous: child.team2_id,
              next: targetId,
            });
          }
          updates.team2_id = targetId;
        }
      }

      if (Object.keys(updates).length === 0) {
        continue;
      }

      await db.updateAsync('matches', updates, 'id = ?', [child.id]);

      const refreshed = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
        child.id,
      ]);

      if (refreshed && refreshed.status === 'pending' && refreshed.team1_id && refreshed.team2_id) {
        await makeMatchReady(refreshed);
      }
    }
  } catch (error) {
    log.error('Error propagating match via slot sources', error, { matchId });
  }
}

/**
 * Check if tournament is completed
 * For bracket tournaments (single/double elimination, round robin, swiss), all matches
 * are generated upfront. If all matches are completed, the tournament is complete.
 * For shuffle tournaments, matches are generated dynamically per round, so completion
 * is handled separately in shuffleTournamentService.
 */
/**
 * The teams placed 1st, 2nd and 3rd of a finished elimination tournament, each
 * with the players who played for it (a map or more in this tournament; a
 * reserve who never played gets nothing), handed to the game's module (CS2:
 * skin rewards). A team with no recorded stats at all (results typed in by
 * hand) falls back to its lineup.
 */
async function reportTournamentPlacements(
  tournamentId: number,
  tournament: DbTournamentRow
): Promise<void> {
  const places = await tournamentPlaces(tournamentId, tournament);
  if (places.length > 0) await awardTeamPlaces(tournamentId, tournament, places);
}

export interface TeamPlace {
  place: 1 | 2 | 3 | 4;
  teamId: string | null;
}

/**
 * The first four teams of a finished tournament, as far as its format decides
 * them (single elimination without a third-place match: the first two). Empty
 * for a shuffle, which places players.
 */
export async function tournamentPlaces(
  tournamentId: number,
  tournament: Pick<DbTournamentRow, 'type'>
): Promise<TeamPlace[]> {
  if (tournament.type === 'round_robin' || tournament.type === 'swiss') {
    // The standings' top three teams (the same order the bracket shows).
    const entries =
      tournament.type === 'round_robin'
        ? await (
            await import('../services/roundRobinStandingsService')
          ).getRoundRobinStandingEntries(tournamentId)
        : await (
            await import('../services/swissProgressionService')
          ).getSwissStandingEntries(tournamentId);
    return entries.slice(0, 4).map((e, i) => ({
      place: (i + 1) as 1 | 2 | 3 | 4,
      teamId: (e as { teamId: string }).teamId,
    }));
  }
  if (
    tournament.type !== 'single_elimination' &&
    tournament.type !== 'double_elimination' &&
    tournament.type !== 'groups'
  )
    return [];
  // Groups: the playoffs decide the places (their slugs carry `po-`).
  const playoffsOnly = tournament.type === 'groups' ? "AND slug LIKE '%po-%'" : '';
  const finals = await db.queryAsync<{
    team1_id: string | null;
    team2_id: string | null;
    winner_id: string | null;
    round: number;
  }>(
    `SELECT team1_id, team2_id, winner_id, round FROM matches
      WHERE tournament_id = ? AND round >= 1 AND next_match_id IS NULL AND status = 'completed' ${playoffsOnly}
      ORDER BY round DESC, match_number ASC`,
    [tournamentId]
  );
  const final = finals[0];
  if (!final?.winner_id) return [];
  const loserOf = (m: {
    team1_id: string | null;
    team2_id: string | null;
    winner_id: string | null;
  }) => (m.winner_id === m.team1_id ? m.team2_id : m.team1_id);
  const third = finals.find((m) => m !== final && m.winner_id);
  return [
    { place: 1, teamId: final.winner_id },
    { place: 2, teamId: loserOf(final) },
    { place: 3, teamId: third?.winner_id ?? null },
    // Fourth only when a third-place match was played (its loser).
    { place: 4, teamId: third ? loserOf(third) : null },
  ];
}

/** The players of each placed team (those who played), handed to the game's placement hook. */
async function awardTeamPlaces(
  tournamentId: number,
  tournament: DbTournamentRow,
  places: TeamPlace[]
): Promise<void> {
  const { tournamentSignupService } = await import('../services/tournamentSignupService');
  const placements: Array<{ place: 1 | 2 | 3 | 4; steamIds: string[] }> = [];
  for (const { place, teamId } of places) {
    if (!teamId) continue;
    const team = await db.queryOneAsync<{ players: string }>(
      'SELECT players FROM teams WHERE id = ?',
      [teamId]
    );
    if (!team) continue;
    const roster = JSON.parse(
      await tournamentSignupService.lineupRoster(tournamentId, teamId, team.players)
    ) as Array<{
      steamId?: string;
      steamid?: string;
    }>;
    const lineup = roster.map((p) => (p.steamId ?? p.steamid) as string).filter(Boolean);
    const played = await db.queryAsync<{ player_id: string }>(
      `SELECT DISTINCT s.player_id FROM player_match_stats s JOIN matches m ON m.slug = s.match_slug
        WHERE m.tournament_id = ?
          AND ((s.team = 'team1' AND m.team1_id = ?) OR (s.team = 'team2' AND m.team2_id = ?))
          AND COALESCE(s.rounds_played, 1) > 0`,
      [tournamentId, teamId, teamId]
    );
    // Bots play too: only Steam accounts can own a skin.
    const humans = played.map((r) => r.player_id).filter((id) => /^7656\d{13}$/.test(id));
    const steamIds = humans.length > 0 ? humans : lineup;
    if (humans.length > 0 && steamIds.length !== lineup.length) {
      log.info(
        `[TOURNAMENT] Place ${place} (${teamId}): ${steamIds.length} of ${lineup.length} in the lineup played; only they get the reward`
      );
    }
    placements.push({ place, steamIds });
  }
  await awardPlacements(tournament, placements);
}

/**
 * Hand a finished tournament's top three (each place's Steam accounts) to its
 * game module (CS2: skin rewards). Shuffle tournaments place players, the
 * others teams.
 */
export async function awardPlacements(
  tournament: DbTournamentRow,
  placements: Array<{ place: 1 | 2 | 3 | 4; steamIds: string[] }>
): Promise<void> {
  if (placements.length === 0) return;
  // The placement XP bonus (every game), then the game's own prizes.
  const { progressionService } = await import('../services/matchmaking/progressionService');
  await progressionService
    .awardPlacementXp(tournament.id, placements)
    .catch((error) => log.warn('[TOURNAMENT] Placement XP failed', { error: String(error) }));
  const onPlacements = integrationForMatch(tournament).onTournamentPlacements;
  if (!onPlacements) return;
  const settings = (() => {
    try {
      return JSON.parse(tournament.settings ?? '{}') as TournamentSettings;
    } catch {
      return {} as TournamentSettings;
    }
  })();
  await onPlacements({
    tournamentId: tournament.id,
    tournamentName: tournament.name,
    settings,
    placements,
  });
}

export async function checkTournamentCompletion(tournamentId: number): Promise<void> {
  try {
    log.debug(`[TOURNAMENT] Starting completion check for tournament ${tournamentId}`);

    const tournament = await db.queryOneAsync<DbTournamentRow>(
      'SELECT * FROM tournament WHERE id = ?',
      [tournamentId]
    );

    if (!tournament) {
      log.debug(`[TOURNAMENT] Tournament ${tournamentId} not found`);
      return;
    }

    if (tournament.status === 'completed') {
      log.debug(`[TOURNAMENT] Tournament ${tournamentId} already completed, skipping check`);
      return;
    }

    log.debug(
      `[TOURNAMENT] Tournament ${tournamentId} status: ${tournament.status}, type: ${tournament.type}`
    );

    // Skip shuffle tournaments - they handle completion in shuffleTournamentService
    if (tournament.type === 'shuffle') {
      log.debug(`[TOURNAMENT] Skipping shuffle tournament ${tournamentId} (handled separately)`);
      return;
    }

    // Swiss pairs each round once the previous one is done. Doing it here
    // (rather than only on series_end) also unsticks a tournament whose round
    // finished while advancement was broken: the next bracket fetch pairs it.
    if (tournament.type === 'swiss') {
      const { advanceSwissTournament } = await import('../services/swissProgressionService');
      await advanceSwissTournament(tournamentId);
    }

    // Round robin generates every match with its teams up front and holds the
    // rounds after 1 as `pending`. CS2 opens them through the map veto; a game
    // without a pre-match phase needs the finished round to open the next one,
    // or the tournament stalls after round 1. The service is a no-op for a
    // game that has a veto.
    if (tournament.type === 'round_robin' || tournament.type === 'groups') {
      const { advanceRoundRobinTournament } =
        await import('../services/roundRobinProgressionService');
      await advanceRoundRobinTournament(tournamentId);
    }

    // Groups, then playoffs: every group match over puts the qualifiers into the playoffs.
    if (tournament.type === 'groups') {
      const { advanceGroupsTournament } = await import('../services/groupsTournament');
      await advanceGroupsTournament(tournamentId);
    }

    // Count all matches for this tournament (bracket matches have round >= 1)
    const totalMatches = await db.queryOneAsync<{ count: number | string }>(
      'SELECT COUNT(*) as count FROM matches WHERE tournament_id = ? AND round >= 1',
      [tournamentId]
    );

    // Count non-completed matches
    const pendingMatches = await db.queryOneAsync<{ count: number | string }>(
      'SELECT COUNT(*) as count FROM matches WHERE tournament_id = ? AND round >= 1 AND status != ?',
      [tournamentId, 'completed']
    );

    // Get detailed match status breakdown for debugging
    const matchStatusBreakdown = await db.queryAsync<{ status: string; count: number | string }>(
      `SELECT status, COUNT(*) as count 
       FROM matches 
       WHERE tournament_id = ? AND round >= 1 
       GROUP BY status`,
      [tournamentId]
    );

    // Convert counts to numbers (PostgreSQL may return strings)
    const totalMatchesCount = Number(totalMatches?.count ?? 0);
    const pendingMatchesCount = Number(pendingMatches?.count ?? 0);

    const statusBreakdown = matchStatusBreakdown.reduce(
      (acc, row) => {
        acc[row.status] = Number(row.count);
        return acc;
      },
      {} as Record<string, number>
    );

    log.debug(`[TOURNAMENT] Completion check for tournament ${tournamentId}:`, {
      totalBracketMatches: totalMatchesCount,
      pendingMatches: pendingMatchesCount,
      statusBreakdown,
    });

    // Tournament is complete if:
    // 1. There is at least one bracket match (tournament bracket was generated)
    // 2. All bracket matches are completed
    if (totalMatchesCount > 0 && pendingMatchesCount === 0) {
      log.info(
        `[TOURNAMENT] All ${totalMatchesCount} bracket match(es) completed. Marking tournament ${tournamentId} as completed.`
      );

      await db.updateAsync(
        'tournament',
        {
          status: 'completed',
          completed_at: Math.floor(Date.now() / 1000),
        },
        'id = ?',
        [tournamentId]
      );

      // Verify the update
      const updated = await db.queryOneAsync<{ status: string; completed_at: number | null }>(
        'SELECT status, completed_at FROM tournament WHERE id = ?',
        [tournamentId]
      );

      log.success(
        `[TOURNAMENT] Tournament ${tournamentId} marked as completed! Status: ${updated?.status}, completed_at: ${updated?.completed_at}`
      );
      emitBracketUpdate({ action: 'tournament_completed' });

      // Virtual skin rewards for the top three (off unless skins are on).
      await reportTournamentPlacements(tournamentId, tournament).catch((error) =>
        log.warn('[TOURNAMENT] The game module failed on the placements', {
          tournamentId,
          error: (error as Error).message,
        })
      );
    } else {
      log.debug(`[TOURNAMENT] Tournament ${tournamentId} not complete yet:`, {
        hasMatches: totalMatchesCount > 0,
        allCompleted: pendingMatchesCount === 0,
        reason:
          totalMatchesCount === 0
            ? 'No bracket matches found'
            : `Still ${pendingMatchesCount} pending match(es)`,
      });
    }
  } catch (error) {
    log.error('Error checking tournament completion', error, { tournamentId });
  }
}

/**
 * Make a match ready by generating config and auto-allocating server
 */
export async function makeMatchReady(match: DbMatchRow): Promise<void> {
  try {
    // The match's own tournament
    const tournament = await db.queryOneAsync<DbTournamentRow>(
      'SELECT * FROM tournament WHERE id = ?',
      [match.tournament_id]
    );
    if (!tournament) {
      log.error('Tournament not found');
      return;
    }

    // Build tournament response object for config generation
    const tournamentData: TournamentResponse = tournamentRowToResponse(tournament);

    // The integration may hold the match for a pre-match phase and ready it
    // itself (CS2 in simulation mode: the automated veto, for every round
    // once both teams are known).
    const integration = integrationForMatch(match);
    // Its start time (Manage › Schedule): held until its veto opens (services/matchTimes.ts).
    await (
      await import('../services/matchTimes')
    )
      .holdForStartTime(match.slug)
      .catch((error) => log.warn('[MATCH-TIMES] could not hold for the start time', { error }));
    if (integration.isReadyToAllocate) {
      const ctx = await matchContextFor(match, tournamentData);
      if (!(await integration.isReadyToAllocate(ctx))) {
        await integration.onMatchReady?.(ctx);
        return;
      }
    }

    // Build the match config through the match's game integration
    const config = await buildMatchConfigFor(
      {
        slug: match.slug,
        id: match.id,
        game: match.game,
        round: match.round,
        bracket: match.bracket,
        team1Id: match.team1_id,
        team2Id: match.team2_id,
      },
      tournamentData
    );

    // Update match with config and ready status
    await db.updateAsync(
      'matches',
      { config: serializeMatchConfig(config), status: 'ready' },
      'id = ?',
      [match.id]
    );

    // Get team names for logging
    const team1 = await db.queryOneAsync<DbTeamRow>('SELECT name FROM teams WHERE id = ?', [
      match.team1_id,
    ]);
    const team2 = await db.queryOneAsync<DbTeamRow>('SELECT name FROM teams WHERE id = ?', [
      match.team2_id,
    ]);

    log.success(
      `Match ${match.slug} is now ready: ${team1?.name || 'TBD'} vs ${team2?.name || 'TBD'}`
    );

    emitBracketUpdate({ action: 'match_ready', matchSlug: match.slug });

    // Auto-allocate server to this ready match
    await scheduler.allocateReadyMatch(match.slug);
  } catch (error) {
    log.error('Error making match ready', error, { matchSlug: match.slug });
  }
}

/**
 * Reconcile progression for a standard 8‑team double‑elimination bracket.
 *
 * This function inspects the current state of all matches and ensures that
 * winners and losers are wired into the correct downstream matches based on
 * fixed slug conventions:
 *
 * Winners bracket:
 *   r1m1 → r2m1 (team1)
 *   r1m2 → r2m1 (team2)
 *   r1m3 → r2m2 (team1)
 *   r1m4 → r2m2 (team2)
 *   r2m1 → r3m1 (team1)
 *   r2m2 → r3m1 (team2)
 *
 * Losers bracket:
 *   L(r1m1) → lb-r4m1 (team1)
 *   L(r1m2) → lb-r4m1 (team2)
 *   L(r1m3) → lb-r4m2 (team1)
 *   L(r1m4) → lb-r4m2 (team2)
 *   lb-r4m1 winner vs L(r2m1) → lb-r5m1
 *   lb-r4m2 winner vs L(r2m2) → lb-r5m2
 *   lb-r5m1 winner vs lb-r5m2 winner → lb-r6m1
 *   lb-r6m1 winner vs L(r3m1) → lb-r7m1
 *   r3m1 winner vs lb-r7m1 winner → gf
 *
 * Whenever both inputs for a downstream match are known, this helper also
 * marks that match as ready (generating its config and triggering allocation)
 * via `makeMatchReady`, mirroring what `advanceWinnerToNextMatch` would do.
 */
export async function reconcileDoubleElimination8Bracket(tournamentId: number): Promise<void> {
  try {
    const tournament = await db.queryOneAsync<DbTournamentRow>(
      'SELECT * FROM tournament WHERE id = ?',
      [tournamentId]
    );
    if (!tournament || tournament.type !== 'double_elimination') {
      return;
    }

    let teamIds: Untrusted;
    try {
      teamIds = JSON.parse(tournament.team_ids);
    } catch {
      return;
    }

    if (!Array.isArray(teamIds) || teamIds.length !== 8) {
      // Only handle the canonical 8‑team case here; fall back to generic logic
      // for other team counts.
      return;
    }

    const rows = await db.queryAsync<DbMatchRow>('SELECT * FROM matches WHERE tournament_id = ?', [
      tournamentId,
    ]);

    const bySlug = new Map<string, DbMatchRow>();
    for (const row of rows) {
      if (row.slug) {
        bySlug.set(bareSlug(row.slug), row);
      }
    }

    const get = (slug: string): DbMatchRow | undefined => bySlug.get(slug);

    const r1m1 = get('r1m1');
    const r1m2 = get('r1m2');
    const r1m3 = get('r1m3');
    const r1m4 = get('r1m4');
    const r2m1 = get('r2m1');
    const r2m2 = get('r2m2');
    const r3m1 = get('r3m1');

    const lb_r4m1 = get('lb-r4m1');
    const lb_r4m2 = get('lb-r4m2');
    const lb_r5m1 = get('lb-r5m1');
    const lb_r5m2 = get('lb-r5m2');
    const lb_r6m1 = get('lb-r6m1');
    const lb_r7m1 = get('lb-r7m1');
    const gf = get('gf');

    const loserOf = (m?: DbMatchRow | null): string | null => {
      if (!m || !m.winner_id || !m.team1_id || !m.team2_id) return null;
      return m.team1_id === m.winner_id ? (m.team2_id ?? null) : (m.team1_id ?? null);
    };

    const updateTeamsIfChanged = async (
      m: DbMatchRow | undefined,
      team1Id?: string | null,
      team2Id?: string | null
    ): Promise<DbMatchRow | undefined> => {
      if (!m) return undefined;
      const updates: Record<string, SqlValue> = {};

      if (team1Id && m.team1_id !== team1Id) {
        updates.team1_id = team1Id;
      }
      if (team2Id && m.team2_id !== team2Id) {
        updates.team2_id = team2Id;
      }

      if (Object.keys(updates).length > 0) {
        await db.updateAsync('matches', updates, 'id = ?', [m.id]);
        const refreshed = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
          m.id,
        ]);
        if (refreshed) {
          bySlug.set(bareSlug(refreshed.slug), refreshed);
          return refreshed;
        }
      }
      return m;
    };

    const maybeMakeReady = async (m?: DbMatchRow | null): Promise<void> => {
      if (!m) return;
      if (m.status === 'pending' && m.team1_id && m.team2_id) {
        await makeMatchReady(m);
        // Refresh local cache after status/config updates
        const refreshed = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE id = ?', [
          m.id,
        ]);
        if (refreshed) {
          bySlug.set(bareSlug(refreshed.slug), refreshed);
        }
      }
    };

    // --- Winners bracket: R1 -> R2 ---
    const w_r1m1 = r1m1?.winner_id ?? null;
    const w_r1m2 = r1m2?.winner_id ?? null;
    const w_r1m3 = r1m3?.winner_id ?? null;
    const w_r1m4 = r1m4?.winner_id ?? null;

    if (w_r1m1 && w_r1m2 && r2m1) {
      const updated = await updateTeamsIfChanged(r2m1, w_r1m1, w_r1m2);
      await maybeMakeReady(updated);
    }
    if (w_r1m3 && w_r1m4 && r2m2) {
      const updated = await updateTeamsIfChanged(r2m2, w_r1m3, w_r1m4);
      await maybeMakeReady(updated);
    }

    // --- Winners bracket: R2 -> R3 (winners final) ---
    const w_r2m1 = r2m1?.winner_id ?? null;
    const w_r2m2 = r2m2?.winner_id ?? null;
    if (w_r2m1 && w_r2m2 && r3m1) {
      const updated = await updateTeamsIfChanged(r3m1, w_r2m1, w_r2m2);
      await maybeMakeReady(updated);
    }

    // --- Losers bracket: seed R4 from R1 losers ---
    const l_r1m1 = loserOf(r1m1);
    const l_r1m2 = loserOf(r1m2);
    const l_r1m3 = loserOf(r1m3);
    const l_r1m4 = loserOf(r1m4);

    if (l_r1m1 && l_r1m2 && lb_r4m1) {
      const updated = await updateTeamsIfChanged(lb_r4m1, l_r1m1, l_r1m2);
      await maybeMakeReady(updated);
    }
    if (l_r1m3 && l_r1m4 && lb_r4m2) {
      const updated = await updateTeamsIfChanged(lb_r4m2, l_r1m3, l_r1m4);
      await maybeMakeReady(updated);
    }

    // --- Losers bracket: seed R5 from R2 losers + LB R4 winners ---
    const l_r2m1 = loserOf(r2m1);
    const l_r2m2 = loserOf(r2m2);
    const w_lb_r4m1 = lb_r4m1?.winner_id ?? null;
    const w_lb_r4m2 = lb_r4m2?.winner_id ?? null;

    if (w_lb_r4m1 && l_r2m1 && lb_r5m1) {
      const updated = await updateTeamsIfChanged(lb_r5m1, w_lb_r4m1, l_r2m1);
      await maybeMakeReady(updated);
    }
    if (w_lb_r4m2 && l_r2m2 && lb_r5m2) {
      const updated = await updateTeamsIfChanged(lb_r5m2, w_lb_r4m2, l_r2m2);
      await maybeMakeReady(updated);
    }

    // --- Losers bracket: R6 from R5 winners ---
    const w_lb_r5m1 = lb_r5m1?.winner_id ?? null;
    const w_lb_r5m2 = lb_r5m2?.winner_id ?? null;
    if (w_lb_r5m1 && w_lb_r5m2 && lb_r6m1) {
      const updated = await updateTeamsIfChanged(lb_r6m1, w_lb_r5m1, w_lb_r5m2);
      await maybeMakeReady(updated);
    }

    // --- Losers bracket: R7 from R6 winner + R3 loser ---
    const w_lb_r6m1 = lb_r6m1?.winner_id ?? null;
    const l_r3m1 = loserOf(r3m1);
    if (w_lb_r6m1 && l_r3m1 && lb_r7m1) {
      const updated = await updateTeamsIfChanged(lb_r7m1, w_lb_r6m1, l_r3m1);
      await maybeMakeReady(updated);
    }

    // --- Grand final from winners final + losers final winners ---
    const w_r3m1 = r3m1?.winner_id ?? null;
    const w_lb_r7m1 = lb_r7m1?.winner_id ?? null;
    if (w_r3m1 && w_lb_r7m1 && gf) {
      const updated = await updateTeamsIfChanged(gf, w_r3m1, w_lb_r7m1);
      await maybeMakeReady(updated);
    }
  } catch (error) {
    log.error('Error reconciling 8-team double elimination bracket', error);
  }
}

/**
 * Find the losers bracket match for a winners bracket loser
 */
async function findLosersBracketMatch(wbMatch: DbMatchRow): Promise<DbMatchRow | undefined> {
  // Parse winners bracket match slug
  const wbSlugMatch = bareSlug(wbMatch.slug).match(/^(?:wb-)?r(\d+)m(\d+)$/);
  if (!wbSlugMatch) {
    log.warn('Invalid winners bracket slug format', { slug: wbMatch.slug });
    return undefined;
  }

  const wbRound = parseInt(wbSlugMatch[1], 10);
  const wbMatchNum = parseInt(wbSlugMatch[2], 10);
  const tournamentId = tournamentIdForMatch(wbMatch);

  // Derive how brackets-manager has laid out rounds across winners and losers
  // groups. In our schema, "round" is a single counter shared by both groups,
  // so losers bracket rounds often start at a higher numeric value (e.g. 4)
  // even though conceptually it's "Losers Round 1".
  const winnersRoundRow = await db.queryOneAsync<{ min_round: number }>(
    "SELECT MIN(round) as min_round FROM matches WHERE tournament_id = ? AND regexp_replace(slug, '^t[0-9]+-', '') NOT LIKE 'lb-%'",
    [tournamentId]
  );
  const losersRoundRow = await db.queryOneAsync<{ min_round: number }>(
    "SELECT MIN(round) as min_round FROM matches WHERE tournament_id = ? AND regexp_replace(slug, '^t[0-9]+-', '') LIKE 'lb-%'",
    [tournamentId]
  );

  if (!winnersRoundRow?.min_round || !losersRoundRow?.min_round) {
    log.warn('Cannot derive losers bracket round mapping (missing winners/losers rounds)', {
      wbSlug: wbMatch.slug,
      winnersMinRound: winnersRoundRow?.min_round,
      losersMinRound: losersRoundRow?.min_round,
    });
    return undefined;
  }

  const winnersBase = winnersRoundRow.min_round;
  const losersBase = losersRoundRow.min_round;
  const roundOffset = losersBase - winnersBase;
  const winnersMaxRoundRow = await db.queryOneAsync<{ max_round: number }>(
    "SELECT MAX(round) as max_round FROM matches WHERE tournament_id = ? AND regexp_replace(slug, '^t[0-9]+-', '') NOT LIKE 'lb-%'",
    [tournamentId]
  );
  const lbRounds = await db.queryAsync<{ round: number }>(
    "SELECT DISTINCT round FROM matches WHERE tournament_id = ? AND regexp_replace(slug, '^t[0-9]+-', '') LIKE 'lb-%'",
    [tournamentId]
  );

  const winnersMaxRound =
    winnersMaxRoundRow && typeof winnersMaxRoundRow.max_round === 'number'
      ? winnersMaxRoundRow.max_round
      : null;
  const lbRoundNumbers = lbRounds.map((r) => r.round);
  const lastLbRound = lbRoundNumbers.length > 0 ? Math.max(...lbRoundNumbers) : null;

  // Map Winners Round R to the appropriate losers-bracket round:
  //
  // - For all winners rounds *before* the final, we offset relative to the
  //   first losers round so that:
  //     R1 → lb-r4*, R2 → lb-r5*, ...
  //
  // - For the winners‑bracket final itself, we send the loser to the *last*
  //   losers round. This matches the standard double‑elimination flow where
  //   the winners‑final loser faces the losers‑bracket champion in the LB
  //   final (just before grand finals). For an 8‑team bracket this yields:
  //     R1 → lb-r4*, R2 → lb-r5*, R3 (final) → lb-r7*.
  let lbRound: number;
  if (winnersMaxRound !== null && lastLbRound !== null && wbRound === winnersMaxRound) {
    lbRound = lastLbRound;
  } else {
    lbRound = wbRound + roundOffset;
  }

  // Within that losers round we need slightly different pairing rules:
  //
  // - For the *first* winners round, losers are paired in twos:
  //     r1m1 + r1m2 → lb‑r4m1
  //     r1m3 + r1m4 → lb‑r4m2
  //
  // - For all *later* winners rounds, each losers‑bracket match receives
  //   exactly one winners‑bracket loser (the other slot is filled by a
  //   prior losers‑bracket winner), so we map 1:1 by match number:
  //     r2m1 → lb‑r5m1
  //     r2m2 → lb‑r5m2
  //
  // This generalises cleanly for larger brackets (16, 32 teams).
  const lbMatchNum = wbRound === winnersBase ? Math.ceil(wbMatchNum / 2) : wbMatchNum;
  const lbSlug = `${tournamentSlugPrefix(tournamentIdForMatch(wbMatch))}lb-r${lbRound}m${lbMatchNum}`;

  const lbMatch = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE slug = ?', [
    lbSlug,
  ]);

  if (!lbMatch) {
    log.warn('Losers bracket match not found', { lbSlug, wbSlug: wbMatch.slug });
    return undefined;
  }

  return lbMatch;
}
