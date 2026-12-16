import { withoutConfigSecrets } from '../utils/matchConfigSecrets';
import { discardTournamentRatings } from './ratingService';
import { db } from '../config/database';
import { log } from '../utils/logger';
import { getBracketGenerator } from './bracketGenerators';
import { validateTeamCount, calculateTotalRounds } from '../utils/tournamentHelpers';
import { moduleTournamentFields, normalizeTournamentSettings } from '../utils/tournamentRow';
import { matchTimeFields } from './matchTimes';
import { moduleSettingsChangeBracket, withModuleSettings } from '../utils/moduleTournamentSettings';
import {
  buildMatchConfigFor,
  describeMatch,
  parseStoredMatchConfig,
  serializeMatchConfig,
} from '../utils/matchIntegration';
import { applyScoreFields, enrichMatch } from '../utils/matchEnrichment';
import { getMapResults } from './matchMapResultService';
import { forgetMatches } from './forgetMatches';
import { matchLiveStatsService } from './matchLiveStatsService';
import { getSwissStandings, getSwissStandingEntries } from './swissProgressionService';
import { getRoundRobinStandings, getRoundRobinStandingEntries } from './roundRobinStandingsService';
import type { DbMatchRow, DbTeamRow } from '../types/database.types';
import { DEFAULT_GAME, type GameId } from '../integrations/types';
import { integrationForMatch } from '../integrations/registry';
import { determineInitialMatchStatus } from '../utils/matchStatusHelpers';
import { bannerUrl } from './tournamentBannerService';
import type {
  Tournament,
  TournamentRow,
  TournamentResponse,
  CreateTournamentInput,
  UpdateTournamentInput,
  TournamentSettings,
  BracketMatch,
  BracketResponse,
} from '../types/tournament.types';
import {
  nextTournamentId,
  noteTournamentId,
  refreshCurrentTournamentId,
} from './currentTournament';
import { playerEmailService } from './playerEmailService';
import {
  bareSlug,
  isGrandFinalSlug,
  isLosersBracketSlug,
  shuffleTeamLike,
  tournamentSlugPrefix,
} from '../utils/matchSlug';
import { finalFormatOf, finalSlugOf } from '../utils/seriesFormat';
import type { SqlValue } from '../config/database';
import type { Untrusted } from '../utils/untrusted';

/** Players per team from a request (2-10), or null when it names none. */
function validTeamSize(value: Untrusted): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10)
    throw new Error('Players per team must be a whole number from 1 to 10.');
  return n;
}

/**
 * A generated slot's stored status. The generators hold every match with both
 * teams as `pending` for the map veto (all series formats have one); a game
 * without a pre-match phase gets the status the same helper gives a format
 * without a veto, so its first-round matches are ready to allocate.
 */
function initialSlotStatus<S extends string>(
  slot: { team1Id: string | null; team2Id: string | null; round: number; status: S },
  format: string,
  preMatchPhase: boolean
): S | 'pending' | 'ready' | 'completed' {
  if (preMatchPhase || slot.status !== 'pending') return slot.status;
  return determineInitialMatchStatus(slot.team1Id, slot.team2Id, format, slot.round, {
    preMatchPhase: false,
  });
}

export const DEFAULT_SETTINGS: TournamentSettings = {
  matchFormat: 'bo3',
  thirdPlaceMatch: false,
  autoAdvance: true,
  checkInRequired: false,
  seedingMethod: 'random',
  grandFinalMode: 'simple',
};

function signupIsOpen(settings: Untrusted): boolean {
  return (settings as { registrationOpen?: Untrusted } | undefined)?.registrationOpen === true;
}

/** Sign-up has just opened: email the players who asked for it (in the background). */
function emailSignupOpen(t: { id: number; name: string }): void {
  void playerEmailService
    .notifySignupOpen({ id: t.id, name: t.name })
    .catch((error) => log.error('[EMAIL] Sign-up open emails failed', error as Error));
}

class TournamentService {
  /**
   * Get a tournament by id. Callers resolve the id through utils/tournamentRow
   * (3.0 has a single row; 3.1 resolves it per request).
   */
  async getTournament(tournamentId: number): Promise<TournamentResponse | null> {
    const row = await db.queryOneAsync<TournamentRow>('SELECT * FROM tournament WHERE id = ?', [
      tournamentId,
    ]);
    if (!row) return null;

    const tournament = this.rowToTournament(row);
    const teams = await this.getTeamsForTournament(tournament.team_ids);

    log.debug('getTournament normalized tournament', {
      id: tournament.id,
      type: tournament.type,
      format: tournament.format,
      status: tournament.status,
      mapSequence: tournament.mapSequence,
      teamSize: tournament.teamSize,
      maxRounds: tournament.maxRounds,
      overtimeMode: tournament.overtimeMode,
      overtimeSegments: tournament.overtimeSegments,
      eloTemplateId: tournament.eloTemplateId,
    });

    return {
      id: tournament.id,
      name: tournament.name,
      type: tournament.type,
      format: tournament.format,
      status: tournament.status,
      game: tournament.game,
      maps: tournament.maps,
      teamIds: tournament.team_ids,
      settings: tournament.settings,
      // The game module's 2.x fields (CS2: from settings.cs2)
      mapSequence: tournament.mapSequence,
      teamSize: tournament.teamSize,
      maxRounds: tournament.maxRounds,
      overtimeMode: tournament.overtimeMode,
      overtimeSegments: tournament.overtimeSegments,
      ...(tournament.mapPoolId !== undefined ? { mapPoolId: tournament.mapPoolId } : {}),
      eloTemplateId: tournament.eloTemplateId || undefined,
      created_at: tournament.created_at,
      updated_at: tournament.updated_at,
      started_at: tournament.started_at,
      completed_at: tournament.completed_at,
      bannerUrl: bannerUrl(row.id, row.banner_updated_at),
      teams,
      winner:
        tournament.status === 'completed'
          ? await this.getTournamentWinner(tournament.id, tournament.type, teams)
          : null,
    };
  }

  /**
   * Champion of a completed tournament.
   *
   * - Single/double elimination: winner of the final (the grand final `gf`
   *   when present, otherwise the last winners-bracket round, skipping a
   *   third-place match fed by losers).
   * - Swiss: top of the Swiss standings (see utils/swissPairing).
   * - Round robin: top of the round robin standings (wins, head-to-head,
   *   round difference, rounds won, seed; see utils/roundRobinStandings).
   * - Shuffle: null (players, not teams, are ranked on the leaderboard).
   */
  async getTournamentWinner(
    tournamentId: number,
    type: string,
    teams: Array<{ id: string; name: string; tag?: string }>
  ): Promise<{ id: string; name: string; tag?: string } | null> {
    if (type === 'shuffle') return null;

    const rows = await db.queryAsync<DbMatchRow>(
      'SELECT id, slug, round, match_number, status, team1_id, team2_id, winner_id, team1_from_outcome, team2_from_outcome FROM matches WHERE tournament_id = ? AND round >= 1',
      [tournamentId]
    );
    if (rows.length === 0) return null;

    const teamById = new Map(teams.map((t) => [t.id, t]));
    const resolveTeam = async (teamId: string | null | undefined) => {
      if (!teamId) return null;
      const known = teamById.get(teamId);
      if (known) return known;
      const row = await db.queryOneAsync<DbTeamRow>(
        'SELECT id, name, tag FROM teams WHERE id = ?',
        [teamId]
      );
      return row ? { id: row.id, name: row.name, tag: row.tag || undefined } : null;
    };

    if (type === 'single_elimination' || type === 'double_elimination' || type === 'groups') {
      // Groups: the playoffs' final (its slugs carry `po-`).
      if (type === 'groups')
        rows.splice(0, rows.length, ...rows.filter((r) => /(^|-)po-/.test(r.slug)));
      if (rows.length === 0) return null;
      const grandFinal = rows.find((r) => isGrandFinalSlug(r.slug));
      let final: DbMatchRow | undefined = grandFinal;
      if (!final) {
        const winnersBracket = rows.filter((r) => !isLosersBracketSlug(r.slug));
        const maxRound = Math.max(...winnersBracket.map((r) => r.round));
        const candidates = winnersBracket
          .filter((r) => r.round === maxRound)
          .filter((r) => r.team1_from_outcome !== 'loser' && r.team2_from_outcome !== 'loser')
          .sort((a, b) => a.match_number - b.match_number);
        final = candidates[0];
      }
      if (!final || final.status !== 'completed') return null;
      return resolveTeam(final.winner_id);
    }

    // Swiss: top of the standings (wins, losses, Buchholz, round differential,
    // then seed), so there is always a champion once every round is played.
    if (type === 'swiss') {
      const [top] = await getSwissStandings(tournamentId);
      return top ? resolveTeam(top.teamId) : null;
    }

    // Round robin: top of the standings. The tiebreaks make the order strict,
    // so a finished round robin always has a champion (#225).
    if (type === 'round_robin') {
      if (!rows.some((r) => r.status === 'completed' && r.winner_id)) return null;
      const [top] = await getRoundRobinStandings(tournamentId);
      return top ? resolveTeam(top.teamId) : null;
    }

    return null;
  }

  /**
   * Create or replace the tournament
   */
  /**
   * `options.game` picks the integration that runs the tournament; omitted,
   * the row gets the column default (CS2). The public create route never
   * passes it: only built-in callers choose a game (today the test-only fake
   * integration).
   */
  async createTournament(
    tournamentId: number,
    input: CreateTournamentInput,
    options: { game?: GameId; draft?: boolean } = {}
  ): Promise<TournamentResponse> {
    const { name, type, format, teamIds, settings } = input;
    // The team size can come in the settings too (the MCP tool, older clients): the row's
    // column is what matches and rosters use, so it takes either (it stayed 5 for a 2v2).
    const teamSize = validTeamSize(
      input.teamSize ?? (settings as { teamSize?: Untrusted } | undefined)?.teamSize
    );
    if (type === 'shuffle' && teamSize !== null && teamSize < 2)
      throw new Error('Team size must be between 2 and 10 players');
    // A draft with no teams yet: no count check and no bracket until it has some.
    const emptyDraft = options.draft === true && (teamIds?.length ?? 0) === 0;

    // Shuffle tournaments don't use teams, skip validation. With sign-up open
    // the teams sign themselves up later; the count is checked at start.
    const signupOpen =
      (settings as { registrationOpen?: Untrusted } | undefined)?.registrationOpen === true;
    if (type !== 'shuffle' && !signupOpen && !emptyDraft) {
      // Validate team count based on tournament type
      validateTeamCount(type, teamIds.length);
    }

    // `format` wins over any matchFormat inside settings: the two must agree.
    // The game module's object (CS2: settings.cs2, the map pool and round
    // rules) is built by the module from the request.
    const tournamentSettings: TournamentSettings = withModuleSettings(
      options.game ?? DEFAULT_GAME,
      normalizeTournamentSettings({ ...DEFAULT_SETTINGS, ...settings }, format),
      { ...input },
      undefined,
      'tournament'
    );

    const now = Math.floor(Date.now() / 1000);

    // A tournament id whose matches were played is never given again: the new
    // tournament's slugs (t<id>-r1m1) must not meet the old ones' demos,
    // clips and analyses. A finished one at this id stays, with its matches;
    // a running one is replaced and its matches forgotten. A draft nobody
    // played (its matches never loaded) is replaced in place.
    const existing = await db.queryOneAsync<{ status: string }>(
      'SELECT status FROM tournament WHERE id = ?',
      [tournamentId]
    );
    if (existing) {
      const played = await tournamentWasPlayed(tournamentId);
      if (existing.status === 'completed') {
        await noteTournamentId(tournamentId);
      } else {
        const gone = await db.queryAsync<{ slug: string }>(
          'SELECT slug FROM matches WHERE tournament_id = ?',
          [tournamentId]
        );
        if (played) await noteTournamentId(tournamentId);
        await db.runAsync('DELETE FROM tournament WHERE id = ?', [tournamentId]);
        await forgetMatches(gone.map((r) => r.slug));
      }
      if (existing.status === 'completed' || played) tournamentId = await nextTournamentId();
    }

    // Insert new tournament
    await db.insertAsync('tournament', {
      id: tournamentId,
      name,
      type,
      format,
      status: 'setup',
      ...(options.game ? { game: options.game } : {}),
      team_ids: JSON.stringify(teamIds || []), // Shuffle tournaments have no fixed teams
      // A shuffle too: it draws teams of this size (it stayed 5 for a wingman shuffle made here).
      ...(teamSize !== null ? { team_size: teamSize } : {}),
      settings: JSON.stringify(tournamentSettings),
      created_at: now,
      updated_at: now,
    });

    log.success(`Tournament created: ${name} (${type})`);

    // Shuffle tournaments don't use bracket generation. With sign-up open and
    // too few teams for the format yet, the bracket is drawn as teams sign up.
    let drawNow = !emptyDraft;
    if (signupOpen && drawNow) {
      try {
        validateTeamCount(type, teamIds.length);
      } catch {
        drawNow = false;
      }
    }
    if (type !== 'shuffle' && !drawNow) {
      log.info('Sign-up tournament created - the bracket is drawn once enough teams are in');
    } else if (type !== 'shuffle') {
      // Auto-generate bracket
      try {
        await this.generateBracket(tournamentId);
        log.success('Bracket automatically generated');
      } catch (err) {
        log.error('Failed to auto-generate bracket', err);

        // Clean up: Delete the tournament since bracket generation failed
        await db.runAsync('DELETE FROM tournament WHERE id = ?', [tournamentId]);
        log.warn('Tournament deleted due to bracket generation failure');

        // Re-throw to prevent returning tournament in broken state
        throw new Error(
          `Bracket generation failed: ${err instanceof Error ? err.message : 'Unknown error'}`
        );
      }
    } else {
      log.info('Shuffle tournament created - bracket generation skipped (not applicable)');
    }

    const created = await this.getTournament(tournamentId);
    if (!created) {
      throw new Error('Failed to create tournament');
    }

    await refreshCurrentTournamentId();
    if (signupIsOpen(created.settings)) emailSignupOpen(created);
    return created;
  }

  /**
   * Update existing tournament
   */
  async updateTournament(
    tournamentId: number,
    input: UpdateTournamentInput
  ): Promise<TournamentResponse> {
    const existing = await this.getTournament(tournamentId);
    if (!existing) {
      throw new Error('No tournament exists to update');
    }

    const { name, type, format, teamIds, settings } = input;

    // Validate team count if changing teams or type (not while teams sign
    // themselves up: then it is checked at start)
    const signupOpen =
      ((settings as { registrationOpen?: Untrusted } | undefined)?.registrationOpen ??
        (existing.settings as { registrationOpen?: Untrusted } | undefined)?.registrationOpen) ===
      true;
    if ((type || teamIds) && !signupOpen) {
      validateTeamCount(type || existing.type, (teamIds || existing.teamIds).length);
    }

    const updates: Partial<TournamentRow> = {
      updated_at: Math.floor(Date.now() / 1000),
    };

    if (name) updates.name = name;
    if (type) updates.type = type;
    if (format) updates.format = format;
    if (teamIds) updates.team_ids = JSON.stringify(teamIds);
    const teamSize = validTeamSize(
      input.teamSize ?? (input.settings as { teamSize?: Untrusted } | undefined)?.teamSize
    );
    if (teamSize !== null && (type ?? existing.type) === 'shuffle' && teamSize < 2)
      throw new Error('Team size must be between 2 and 10 players');
    // A shuffle's team size is the size of the teams each round draws.
    if (teamSize !== null) updates.team_size = teamSize;
    // settings.matchFormat mirrors `format`, so settings are rewritten when
    // either changes (or an edited format leaves the old value behind in
    // settings), and whenever the game module's object changes: the module
    // reads its own fields (CS2: settings.cs2, or the 2.x top-level maps,
    // maxRounds, overtimeMode, overtimeSegments) from the request.
    const merged = withModuleSettings(
      existing.game,
      normalizeTournamentSettings(
        { ...existing.settings, ...(settings ?? {}) },
        format || existing.format
      ),
      { ...input },
      existing.settings,
      'tournament'
    );
    if (settings || format || JSON.stringify(merged) !== JSON.stringify(existing.settings)) {
      updates.settings = JSON.stringify(merged);
    }

    await db.updateAsync('tournament', updates, 'id = ?', [tournamentId]);

    log.debug('Tournament updated');

    // Auto-regenerate bracket if structural changes were made (CS2: the map
    // pool changed size).
    const needsRegeneration =
      type || teamIds || moduleSettingsChangeBracket(existing.game, existing.settings, merged);
    let teamsReverted = false;
    if (needsRegeneration) {
      try {
        await this.regenerateBracket(tournamentId, true);
        log.debug('Bracket regenerated after update');
      } catch (err) {
        if (signupOpen) {
          // Teams are still signing up: a count the format cannot draw yet
          // (3 of 4) stands, with no bracket until it can (as a sign-up does).
          await db.runAsync("DELETE FROM matches WHERE tournament_id = ? AND status = 'pending'", [
            tournamentId,
          ]);
        } else {
          log.error('Failed to regenerate bracket after update', err);
          // Revert changes to teams if bracket generation fails
          if (teamIds) {
            teamsReverted = true;
            const oldTeamId = existing.teamIds;
            await db.updateAsync('tournament', { team_ids: JSON.stringify(oldTeamId) }, 'id = ?', [
              tournamentId,
            ]);
          }
        }
      }
    }
    if (teamIds && !teamsReverted) {
      // A signed-up team taken out loses its sign-up, lineup and check-ins.
      const { tournamentSignupService } = await import('./tournamentSignupService');
      await tournamentSignupService.dropRemovedTeams(tournamentId, teamIds);
    }

    const updated = await this.getTournament(tournamentId);
    if (!updated) {
      throw new Error('Failed to retrieve updated tournament');
    }

    if (!signupIsOpen(existing.settings) && signupIsOpen(updated.settings))
      emailSignupOpen(updated);
    return updated;
  }

  /**
   * Delete tournament and all associated matches
   * Note: Server cleanup (ending matches) should be done by the caller before this
   */
  /**
   * Delete a tournament. With `keepPlayed` (the admin UI's delete), its
   * played matches stay; without it (scripts, tests, wipes) everything goes,
   * as it always did.
   */
  async deleteTournament(
    tournamentId: number,
    options: { keepPlayed?: boolean } = {}
  ): Promise<void> {
    // Its matches' live stats go with it; other tournaments' stay.
    const slugs = await db.queryAsync<{ slug: string }>(
      'SELECT slug FROM matches WHERE tournament_id = ?',
      [tournamentId]
    );
    // First, clear server_id from all matches to clean up references
    await db.runAsync('UPDATE matches SET server_id = NULL WHERE tournament_id = ?', [
      tournamentId,
    ]);
    log.debug('Cleared server references from matches');

    // Matches that were played stay, with their stats, ratings and demos
    // (Vikunja 1834): they leave the tournament (tournament_id NULL, like a
    // standalone match) and keep its name in played_in. Their slugs carry the
    // tournament's id, so that id is never given out again
    // (currentTournament.nextTournamentId).
    const keptSlugs = new Set<string>();
    if (options.keepPlayed) {
      const kept = await db.queryAsync<{ slug: string }>(
        `UPDATE matches SET tournament_id = NULL,
                played_in = (SELECT name FROM tournament WHERE id = ?), played_in_id = ?,
                team1_from_match_id = NULL, team2_from_match_id = NULL, next_match_id = NULL
          WHERE tournament_id = ? AND status = 'completed' RETURNING slug`,
        [tournamentId, tournamentId, tournamentId]
      );
      for (const { slug } of kept) keptSlugs.add(slug);
      if (kept.length > 0) {
        log.info(`Kept ${kept.length} played match(es) of deleted tournament ${tournamentId}`);
      }
    }

    // A played tournament's id is not given out again (its slugs had data).
    if (await tournamentWasPlayed(tournamentId)) await noteTournamentId(tournamentId);

    // Delete tournament (CASCADE will also delete matches and events)
    await db.runAsync('DELETE FROM tournament WHERE id = ?', [tournamentId]);
    log.debug('Tournament deleted from database');

    // A shuffle tournament's teams are its own (shuffle-t<id>-…, made per round or per
    // manual match): they go too, except those a kept match still shows.
    await db.runAsync(
      `DELETE FROM teams t WHERE t.id LIKE ?
          AND NOT EXISTS (SELECT 1 FROM matches m
                           WHERE t.id IN (m.team1_id, m.team2_id, m.winner_id))`,
      [shuffleTeamLike(tournamentId)]
    );

    // The next tournament gets this id and so these slugs: the gone matches
    // leave nothing under them. Kept ones keep theirs (and their id stays taken).
    await forgetMatches(slugs.map((r) => r.slug).filter((slug) => !keptSlugs.has(slug)));
    await refreshCurrentTournamentId();
  }

  /**
   * Generate bracket for the tournament
   */
  async generateBracket(tournamentId: number): Promise<BracketResponse> {
    const tournament = await this.getTournament(tournamentId);
    if (!tournament) {
      throw new Error('No tournament exists');
    }

    if (tournament.status !== 'setup') {
      throw new Error('Cannot regenerate bracket after tournament has started');
    }

    // Delete existing matches
    await db.runAsync('DELETE FROM matches WHERE tournament_id = ?', [tournamentId]);

    let matches: BracketMatch[] = [];

    try {
      // Get the appropriate generator for this tournament type
      const generator = getBracketGenerator(tournament.type);

      // Reset state if available
      if (generator.reset) {
        generator.reset();
      }

      const result = await generator.generate(tournament);

      // Every match belongs to the tournament's game.
      const game = tournament.game || DEFAULT_GAME;
      const integration = integrationForMatch({ game });
      const preMatchPhase =
        integration.capabilities.veto && (integration.usesPreMatchPhase?.(tournament) ?? true);

      // The generator returns neutral slots. Each slot's game config comes
      // from the match's integration, built before the rows are inserted (the
      // slugs have no row yet, exactly as when the generators built them).
      // A tournament after the first carries its id in its slugs (utils/matchSlug.ts).
      const slugPrefix = tournamentSlugPrefix(tournamentId);
      // The final can be longer (or shorter) than the rest (issue #103).
      const finalSlug = finalSlugOf(
        tournament.type,
        result.matches.map((slot) => slot.slug)
      );
      const finalFormat = finalFormatOf(tournament.settings);
      if (finalSlug && finalFormat) {
        const final = result.matches.find((slot) => slot.slug === finalSlug);
        if (final) final.format = finalFormat;
      }
      const configs = await Promise.all(
        result.matches.map((slot) =>
          buildMatchConfigFor(
            {
              slug: slugPrefix + slot.slug,
              game,
              round: slot.round,
              bracket: slot.bracket ?? null,
              team1Id: slot.team1Id,
              team2Id: slot.team2Id,
            },
            slot.format ? { ...tournament, format: slot.format } : tournament
          )
        )
      );

      // Insert matches into database and track IDs for linking
      const slugToDbId: Map<string, number> = new Map();

      for (const [index, matchData] of result.matches.entries()) {
        const config = configs[index];
        const description = describeMatch({ game, config });
        const status = initialSlotStatus(matchData, tournament.format, preMatchPhase);
        const createdAt = Math.floor(Date.now() / 1000);
        const insertResult = await db.insertAsync('matches', {
          slug: slugPrefix + matchData.slug,
          tournament_id: tournamentId,
          game,
          round: matchData.round,
          match_number: matchData.matchNum,
          bracket: matchData.bracket ?? null,
          team1_id: matchData.team1Id,
          team2_id: matchData.team2Id,
          winner_id: matchData.winnerId,
          server_id: null,
          config: serializeMatchConfig(config),
          status,
          next_match_id: null, // Will be set in a second pass
          created_at: createdAt,
          // A playoff slot's qualifier seeds (groups, then playoffs).
          ...(matchData.team1Seed ? { team1_seed: matchData.team1Seed } : {}),
          ...(matchData.team2Seed ? { team2_seed: matchData.team2Seed } : {}),
          ...(matchData.completedAt ? { completed_at: matchData.completedAt } : {}),
        });

        slugToDbId.set(matchData.slug, insertResult.lastInsertRowid as number);

        matches.push({
          id: insertResult.lastInsertRowid as number,
          slug: slugPrefix + matchData.slug,
          round: matchData.round,
          matchNumber: matchData.matchNum,
          // Bracket grouping is currently inferred from slug in the client,
          // so we don't need to expose it explicitly here yet.
          team1: matchData.team1Id
            ? {
                id: matchData.team1Id,
                name: description.team1.name || 'TBD',
                tag: description.team1.tag || 'TBD',
              }
            : null,
          team2: matchData.team2Id
            ? {
                id: matchData.team2Id,
                name: description.team2.name || 'TBD',
                tag: description.team2.tag || 'TBD',
              }
            : null,
          winner: null,
          status,
          serverId: null,
          // Integration-owned config, forwarded as-is (client slots: PR 12).
          config: config as BracketMatch['config'],
          nextMatchId: null,
          createdAt,
        });
      }

      // Link matches (set next_match_id based on bracket structure). Groups:
      // the playoff slots' wiring below gives each match its next one instead.
      if (tournament.type !== 'groups') {
        await this.linkMatches(matches, slugToDbId, tournament.type);
      }

      // Apply declarative slot wiring (team*_from_match_id / outcome)
      // using the slugs produced by the generator. This makes runtime
      // progression size-agnostic and independent of any slug heuristics.
      for (const matchData of result.matches) {
        const dbId = slugToDbId.get(matchData.slug);
        if (!dbId) continue;

        const updates: Record<string, SqlValue> = {};

        if (matchData.team1FromMatchSlug) {
          const fromId = slugToDbId.get(matchData.team1FromMatchSlug) ?? null;
          updates.team1_from_match_id = fromId;
          updates.team1_from_outcome = matchData.team1FromOutcome ?? null;
        }

        if (matchData.team2FromMatchSlug) {
          const fromId = slugToDbId.get(matchData.team2FromMatchSlug) ?? null;
          updates.team2_from_match_id = fromId;
          updates.team2_from_outcome = matchData.team2FromOutcome ?? null;
        }

        if (Object.keys(updates).length > 0) {
          await db.updateAsync('matches', updates, 'id = ?', [dbId]);
        }
        // Groups' playoffs: a winner's slot is the match's next one (placements read it).
        if (tournament.type === 'groups') {
          for (const [from, outcome] of [
            [matchData.team1FromMatchSlug, matchData.team1FromOutcome],
            [matchData.team2FromMatchSlug, matchData.team2FromOutcome],
          ] as const) {
            const fromId = from ? slugToDbId.get(from) : undefined;
            if (fromId && outcome === 'winner') {
              await db.updateAsync('matches', { next_match_id: dbId }, 'id = ?', [fromId]);
            }
          }
        }
      }

      // Swiss always answered with the stored rows (scores and standings
      // enrichment included); keep that response.
      if (tournament.type === 'swiss') {
        matches = await this.getMatches(tournamentId);
      }

      // Keep tournament in 'setup' status - it will change to 'ready' when user starts it
      await db.updateAsync('tournament', { updated_at: Math.floor(Date.now() / 1000) }, 'id = ?', [
        tournamentId,
      ]);

      log.debug(`Bracket generated: ${matches.length} matches created`);

      const totalRounds = calculateTotalRounds(tournament.teamIds.length, tournament.type);
      return { tournament, matches, totalRounds };
    } catch (err) {
      log.error('Failed to generate bracket', err);
      throw err;
    }
  }

  /**
   * Explicitly regenerate brackets (DESTRUCTIVE - wipes all match data)
   * Should only be called with user confirmation
   */
  async regenerateBracket(tournamentId: number, force: boolean = false): Promise<BracketResponse> {
    const tournament = await this.getTournament(tournamentId);
    if (!tournament) {
      throw new Error('No tournament exists');
    }

    // Safety check: prevent regeneration of live/completed tournaments unless forced
    if (!force && tournament.status !== 'setup') {
      throw new Error(
        'Cannot regenerate bracket for a live or completed tournament. ' +
          'Use force=true to override (this will delete all match data).'
      );
    }

    log.warn('Regenerating bracket - all existing match data will be deleted');

    // Generate new bracket (this also sets status to 'ready')
    const result = await this.generateBracket(tournamentId);

    log.success('Bracket regenerated successfully');
    return result;
  }

  /**
   * Reset tournament back to setup mode
   * Clears all matches and resets status
   */
  async resetTournament(tournamentId: number): Promise<TournamentResponse> {
    const tournament = await this.getTournament(tournamentId);
    if (!tournament) {
      throw new Error('No tournament exists');
    }

    // Count matches before deletion for logging
    const matchCount = await db.queryOneAsync<{ count: number }>(
      'SELECT COUNT(*) as count FROM matches WHERE tournament_id = ?',
      [tournamentId]
    );

    // Reset means "play it again": roll ratings back and drop this run's
    // history before the matches go. (deleteTournament keeps both.)
    await discardTournamentRatings(tournamentId);

    // The new bracket reuses these slugs: the old matches leave nothing under
    // them (live stats, clips, demos); other tournaments' stay.
    const resetSlugs = await db.queryAsync<{ slug: string }>(
      'SELECT slug FROM matches WHERE tournament_id = ?',
      [tournamentId]
    );
    await forgetMatches(resetSlugs.map((r) => r.slug));

    // Delete all matches (this also clears all veto states stored in matches)
    await db.runAsync('DELETE FROM matches WHERE tournament_id = ?', [tournamentId]);

    // Shuffle tournaments have their own dynamic match/round generation and
    // temporary teams. Resetting should NOT attempt to regenerate a static bracket.
    if (tournament.type === 'shuffle') {
      // Clean up shuffle-specific state. We intentionally KEEP registrations in
      // shuffle_tournament_players so admins don't lose their selected player
      // pool when resetting back to setup.
      await db.runAsync('DELETE FROM teams WHERE id LIKE ?', [shuffleTeamLike(tournamentId)]);

      await db.updateAsync(
        'tournament',
        {
          status: 'setup',
          updated_at: Math.floor(Date.now() / 1000),
          started_at: null,
          completed_at: null,
        },
        'id = ?',
        [tournamentId]
      );

      log.success(
        `Shuffle tournament reset to setup mode. Deleted ${
          matchCount?.count || 0
        } match(es) and cleared shuffle teams (registrations preserved).`
      );

      const result = await this.getTournament(tournamentId);
      if (!result) throw new Error('Failed to retrieve tournament after reset');
      return result;
    }

    // Non-shuffle tournaments: reset and regenerate bracket as before
    await db.updateAsync(
      'tournament',
      {
        status: 'setup',
        updated_at: Math.floor(Date.now() / 1000),
        started_at: null,
        completed_at: null,
      },
      'id = ?',
      [tournamentId]
    );

    log.success(
      `Tournament reset to setup mode. Deleted ${
        matchCount?.count || 0
      } match(es) and cleared all veto states.`
    );

    // Regenerate bracket after reset
    try {
      await this.generateBracket(tournamentId);
      log.success('Bracket regenerated after tournament reset');
    } catch (err) {
      log.error('Failed to regenerate bracket after reset', err);
      throw new Error(
        `Tournament reset completed but bracket regeneration failed: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`
      );
    }

    const result = await this.getTournament(tournamentId);
    if (!result) throw new Error('Failed to retrieve tournament after reset');
    return result;
  }

  /**
   * Get bracket with all matches
   */
  async getBracket(tournamentId: number): Promise<BracketResponse | null> {
    const tournament = await this.getTournament(tournamentId);
    if (!tournament) return null;

    const matches = await this.getMatches(tournamentId);
    // Start times and when each veto opens (Manage › Schedule).
    for (const match of matches) {
      Object.assign(
        match,
        matchTimeFields({ round: match.round, starts_at: match.ownStartsAt }, tournament.settings)
      );
    }
    const totalRounds = calculateTotalRounds(tournament.teamIds.length, tournament.type);

    if (tournament.type === 'swiss') {
      const swissStandings = await getSwissStandingEntries(tournament.id);
      return { tournament, matches, totalRounds, swissStandings };
    }
    if (tournament.type === 'round_robin') {
      const roundRobinStandings = await getRoundRobinStandingEntries(tournament.id);
      return { tournament, matches, totalRounds, roundRobinStandings };
    }
    if (tournament.type === 'groups') {
      const { groupStandings } = await import('./groupsTournament');
      const groups = (await groupStandings(tournament.id)).map((g) => ({
        group: g.group,
        done: g.done,
        standings: g.standings.map((s) => ({
          rank: s.rank,
          teamId: s.teamId,
          wins: s.wins,
          losses: s.losses,
          roundDiff: s.roundDiff,
          roundsWon: s.roundsWon,
        })),
      }));
      const rounds = Math.max(0, ...matches.map((m) => m.round ?? 0));
      return { tournament, matches, totalRounds: rounds, groupStandings: groups };
    }
    return { tournament, matches, totalRounds };
  }

  /**
   * Get all matches for the tournament
   */
  private async getMatches(tournamentId: number): Promise<BracketMatch[]> {
    const rows = await db.queryAsync<DbMatchRow>(
      'SELECT * FROM matches WHERE tournament_id = ? ORDER BY round, match_number',
      [tournamentId]
    );

    const matches: BracketMatch[] = [];

    for (const row of rows) {
      const match: BracketMatch = {
        id: row.id,
        slug: row.slug,
        round: row.round,
        matchNumber: row.match_number,
        serverId: row.server_id,
        status: row.status,
        nextMatchId: row.next_match_id,
        createdAt: row.created_at,
        loadedAt: row.loaded_at,
        completedAt: row.completed_at,
        bracket: row.bracket ?? null,
        currentMap: row.current_map ?? null,
        mapNumber: row.map_number ?? null,
        ownStartsAt: (row as { starts_at?: number | null }).starts_at ?? null,
        vetoing:
          row.status === 'pending' &&
          Boolean(row.team1_id && row.team2_id) &&
          !String(row.veto_state ?? '').includes('"status":"completed"'),
      };

      // Integration-owned config, forwarded as-is (client slots: PR 12).
      if (row.config) {
        // The public bracket: no GOTV password with no delay (utils/matchConfigSecrets).
        match.config = withoutConfigSecrets(
          parseStoredMatchConfig(row.config)
        ) as BracketMatch['config'];
      }

      // Attach team info if available
      if (row.team1_id) {
        const team1 = await db.queryOneAsync<DbTeamRow>(
          'SELECT id, name, tag FROM teams WHERE id = ?',
          [row.team1_id]
        );
        if (team1) match.team1 = { id: team1.id, name: team1.name, tag: team1.tag || undefined };
      }
      if (row.team2_id) {
        const team2 = await db.queryOneAsync<DbTeamRow>(
          'SELECT id, name, tag FROM teams WHERE id = ?',
          [row.team2_id]
        );
        if (team2) match.team2 = { id: team2.id, name: team2.name, tag: team2.tag || undefined };
      }
      if (row.winner_id) {
        const winner = await db.queryOneAsync<DbTeamRow>(
          'SELECT id, name, tag FROM teams WHERE id = ?',
          [row.winner_id]
        );
        if (winner)
          match.winner = { id: winner.id, name: winner.name, tag: winner.tag || undefined };
      }

      // Enrich match with player stats and scores from persisted events
      await enrichMatch(match, row.slug);

      // Normalise score fields (series = maps won, map score = current map
      // rounds, headline team1Score/team2Score). Completed matches keep their
      // persisted series result; live stats are only consulted in progress.
      const mapResults = await getMapResults(row.slug);
      if (mapResults.length > 0) {
        match.mapResults = mapResults;
      }
      applyScoreFields(match, {
        status: row.status,
        mapResults,
        liveStats: row.status !== 'completed' ? matchLiveStatsService.getStats(row.slug) : null,
      });

      matches.push(match);
    }
    return matches;
  }

  /**
   * Link matches by setting next_match_id for progression
   */
  private async linkMatches(
    matches: BracketMatch[],
    slugToDbId: Map<string, number>,
    tournamentType: string
  ): Promise<void> {
    // Link winners‑bracket matches (both single and double elimination)
    if (tournamentType === 'single_elimination' || tournamentType === 'double_elimination') {
      const winnersMatches = matches.filter(
        (m) => !isLosersBracketSlug(m.slug) && !isGrandFinalSlug(m.slug)
      );
      if (winnersMatches.length > 0) {
        const maxRound = Math.max(...winnersMatches.map((m) => m.round));

        for (const match of winnersMatches) {
          let nextMatchSlug: string | null = null;

          // Winners‑bracket progression:
          //
          //   Match N in round R → match ceil(N/2) in round R+1
          //
          // For double elimination we stop at the winners‑bracket final; linking
          // that (and the losers‑bracket final) into the grand final is handled
          // in a separate pass below.
          if (match.round < maxRound) {
            const nextMatchNum = Math.ceil(match.matchNumber / 2);
            nextMatchSlug = `r${match.round + 1}m${nextMatchNum}`;
          }

          if (nextMatchSlug) {
            const nextMatchId = slugToDbId.get(nextMatchSlug);
            if (nextMatchId) {
              await db.updateAsync('matches', { next_match_id: nextMatchId }, 'id = ?', [match.id]);
              match.nextMatchId = nextMatchId;
            }
          }
        }
      }

      if (tournamentType === 'double_elimination') {
        // Link losers‑bracket *winners* within the losers bracket itself based
        // purely on the generated bracket shape. We do *not* hard‑code team
        // counts; instead we look at how many lb‑rounds and matches per round
        // brackets‑manager produced:
        //
        //   - When successive losers rounds have the same match count
        //       (e.g. 2 → 2), winners map 1:1 by matchNumber.
        //   - When the next round has fewer matches
        //       (e.g. 2 → 1, 4 → 2), we compress by grouping:
        //         factor = currentCount / nextCount
        //         nextMatchNumber = ceil(currentMatchNumber / factor)
        //
        // This matches the standard double‑elimination structure where some
        // losers rounds "fan in" multiple prior matches.
        const lbMatches = matches.filter((m) => isLosersBracketSlug(m.slug));
        if (lbMatches.length > 0) {
          const lbRounds = Array.from(new Set(lbMatches.map((m) => m.round))).sort((a, b) => a - b);

          for (let i = 0; i < lbRounds.length - 1; i++) {
            const currentRound = lbRounds[i];
            const nextRound = lbRounds[i + 1];

            const currentRoundMatches = lbMatches
              .filter((m) => m.round === currentRound)
              .sort((a, b) => a.matchNumber - b.matchNumber);
            const nextRoundMatches = lbMatches
              .filter((m) => m.round === nextRound)
              .sort((a, b) => a.matchNumber - b.matchNumber);

            const currentCount = currentRoundMatches.length;
            const nextCount = nextRoundMatches.length;

            if (nextCount === 0 || currentCount === 0) {
              continue;
            }

            for (const m of currentRoundMatches) {
              let targetMatchNumber: number | null = null;

              if (currentCount === nextCount) {
                // 1:1 mapping by match number
                targetMatchNumber = m.matchNumber;
              } else if (currentCount > nextCount && currentCount % nextCount === 0) {
                const factor = currentCount / nextCount;
                targetMatchNumber = Math.ceil(m.matchNumber / factor);
              } else {
                // Unexpected shape – skip linking for this transition but keep others.
                log.warn('Skipping losers bracket linking due to unexpected round sizes', {
                  currentRound,
                  nextRound,
                  currentCount,
                  nextCount,
                });
                continue;
              }

              const target = nextRoundMatches.find((nm) => nm.matchNumber === targetMatchNumber);
              if (!target) continue;

              const nextMatchId = slugToDbId.get(bareSlug(target.slug));
              if (!nextMatchId) continue;

              await db.updateAsync('matches', { next_match_id: nextMatchId }, 'id = ?', [m.id]);
              m.nextMatchId = nextMatchId;
            }
          }
        }

        // Finally, wire the winners‑bracket final and losers‑bracket final into
        // the grand final (slug `gf`) when present. We treat both as parents
        // of the same terminal match.
        //
        // A two-team bracket has no losers-bracket matches at all — both grand
        // finalists come out of the single winners match — so this runs outside
        // the losers-bracket linking above, which would otherwise skip it and
        // leave the grand final with no parent link.
        const grandFinalId = slugToDbId.get('gf');
        if (grandFinalId && winnersMatches.length > 0) {
          const lastWinnersRound = Math.max(...winnersMatches.map((m) => m.round));
          const winnersFinal = winnersMatches.find(
            (m) => m.round === lastWinnersRound && !isLosersBracketSlug(m.slug)
          );

          const losersFinal =
            lbMatches.length > 0
              ? lbMatches.find((m) => m.round === Math.max(...lbMatches.map((lm) => lm.round)))
              : undefined;

          const finals = [winnersFinal, losersFinal].filter((m): m is BracketMatch => Boolean(m));

          for (const parent of finals) {
            await db.updateAsync('matches', { next_match_id: grandFinalId }, 'id = ?', [parent.id]);
            parent.nextMatchId = grandFinalId;
          }
        }
      }
    } else if (tournamentType === 'round_robin') {
      // Round robin doesn't have progression (all matches are independent)
      return;
    }
  }

  /**
   * Get teams for tournament
   */
  private async getTeamsForTournament(
    teamIds: string[]
  ): Promise<Array<{ id: string; name: string; tag?: string }>> {
    if (teamIds.length === 0) return [];

    const placeholders = teamIds.map(() => '?').join(',');
    const teams = await db.queryAsync<DbTeamRow>(
      `SELECT id, name, tag FROM teams WHERE id IN (${placeholders})`,
      teamIds
    );

    return teams as Array<{ id: string; name: string; tag?: string }>;
  }

  /**
   * Convert database row to Tournament object
   */
  private rowToTournament(row: TournamentRow): Tournament {
    log.debug('rowToTournament raw row', {
      id: row.id,
      type: row.type,
      format: row.format,
      status: row.status,
      team_size: row.team_size,
      elo_template_id: row.elo_template_id,
    });

    const game = row.game || DEFAULT_GAME;
    const settings = normalizeTournamentSettings(JSON.parse(row.settings), row.format);
    const moduleFields = moduleTournamentFields(game, settings);
    return {
      ...row,
      game,
      team_ids: JSON.parse(row.team_ids),
      settings,
      // The game module's 2.x fields, from its object in settings.
      ...moduleFields,
      teamSize: row.team_size === null || row.team_size === undefined ? undefined : row.team_size,
      eloTemplateId: row.elo_template_id ?? null,
    };
  }
}

/**
 * Whether any match of the tournament was played: put on a server, live or
 * over (kept matches count too: they still carry its slugs).
 */
async function tournamentWasPlayed(tournamentId: number): Promise<boolean> {
  const row = await db.queryOneAsync<{ one: number }>(
    `SELECT 1 AS one FROM matches
      WHERE (tournament_id = ? OR played_in_id = ?)
        AND (status NOT IN ('pending', 'ready') OR loaded_at IS NOT NULL)
      LIMIT 1`,
    [tournamentId, tournamentId]
  );
  return !!row;
}

export const tournamentService = new TournamentService();
