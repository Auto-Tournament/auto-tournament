import { announceVetoTurn } from '../../../services/matchNotices';
import { withVetoLock } from './lock';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { db } from '../../../config/database';
import { log } from '../../../utils/logger';
import { emitVetoUpdate, postMatchChatLine } from '../../../services/socketService';
import { isQueuedAllocationResult, scheduler } from '../../../core/scheduler';
import type { DbMatchRow, DbTournamentRow } from '../../../types/database.types';
import type { TournamentResponse } from '../../../types/tournament.types';
import {
  buildMatchConfigFor,
  describeMatch,
  describedPlayers,
  isBracketManaged,
  serializeMatchConfig,
} from '../../../utils/matchIntegration';
import { getVetoOrder, standardVetoOrder } from './config';
import { getVetoContext } from './context';
import { normalizeConfigPlayers } from '../../../utils/playerTransform';
import { resolveViewerIdentity } from '../../../utils/viewerIdentity';
import { checkAdminAccess, requireAuth } from '../../../middleware/auth';
import { tournamentRowToResponse } from '../../../utils/tournamentRow';
import { mapService } from '../maps/mapService';
import { vetoTurnDeadline, vetoWaitingOnHold } from './timer';
import { vetoWaitsForServer } from './serverGate';
import { postVetoProgress } from './chatLines';
import { storeStandaloneVetoConfig } from './standaloneConfig';
import { isVoteVeto, MM_VOTE_SECONDS, sidesOf, votersOf } from './vote';
import { autoCompleteVetoForMatch } from './simulation';
import type { Untrusted } from '../../../utils/untrusted';
import { waitsForTournamentStart } from '../../../utils/tournamentStarted';
import { waitsForEarlierMatch } from '../../../utils/earlierMatch';

const router = Router();

/** A veto map as the board shows it: the admin's display name and picture. */
export interface VetoMapInfo {
  id: string;
  displayName: string;
  imageUrl: string | null;
}

/**
 * Names and pictures for the maps in a veto, from CS2's own maps table.
 *
 * Sent with the veto so a player's board does not have to read `/api/maps`,
 * which is admin-only: before, every player got a 403 and fell back to names
 * guessed from the map id ("Ancient Night" where the admin sees "Ancient
 * (Night)"). A map missing from the table keeps its id as its name.
 */
async function vetoMapInfo(mapIds: string[]): Promise<VetoMapInfo[]> {
  const known = new Map((await mapService.getAllMaps()).map((m) => [m.id, m]));
  return mapIds.map((id) => ({
    id,
    displayName: known.get(id)?.displayName ?? id,
    imageUrl: known.get(id)?.imageUrl ?? null,
  }));
}

/**
 * Steam ID this request should be treated as.
 *
 * Honours admin impersonation, so an admin can walk through a real team's veto
 * to reproduce and debug issues without borrowing a player's Steam account.
 */
async function getViewerSteamId(req: Request): Promise<string | null> {
  const { effectiveSteamId } = await resolveViewerIdentity(req);
  return effectiveSteamId;
}

function normalizeTeamRosterPlayers(players: string | null | undefined) {
  if (!players || players.trim().length === 0) {
    return [];
  }

  try {
    const parsed = JSON.parse(players) as Parameters<typeof normalizeConfigPlayers>[0];
    return normalizeConfigPlayers(parsed);
  } catch {
    const steamIds = players.match(/\b\d{17}\b/g) ?? [];
    return steamIds.map((steamId) => ({ steamid: steamId, name: steamId }));
  }
}

/**
 * Which side of a match a viewer plays for.
 *
 * `'both'` is a real, reachable state: nothing stops a player self-registering
 * onto two teams of the same tournament. It is reported separately from `null`
 * so callers can say what is actually wrong instead of treating the player as a
 * spectator and leaving the veto deadlocked with "it's not your turn".
 */
type ViewerTeam = 'team1' | 'team2' | 'both';

export async function resolveViewerTeamForMatch(
  match: DbMatchRow,
  viewerSteamId: string | null
): Promise<ViewerTeam | null> {
  if (!viewerSteamId) {
    return null;
  }

  let description = describeMatch(match);

  // A stored config without a roster on either side (unreadable, or taken
  // before the slot was filled): rebuild it from the tournament.
  const shouldTryRegenerateConfig =
    isBracketManaged(match) &&
    (description.team1.players.length === 0 || description.team2.players.length === 0);

  if (shouldTryRegenerateConfig) {
    try {
      const tournament = await db.queryOneAsync<DbTournamentRow>(
        'SELECT * FROM tournament WHERE id = ?',
        [match.tournament_id]
      );

      if (tournament) {
        const tournamentResponse: TournamentResponse = tournamentRowToResponse(tournament);

        const generatedConfig = await buildMatchConfigFor(
          {
            slug: match.slug,
            id: match.id,
            game: match.game,
            round: match.round,
            bracket: match.bracket,
            team1Id: match.team1_id,
            team2Id: match.team2_id,
          },
          tournamentResponse
        );
        description = describeMatch({ game: match.game, config: generatedConfig });
      }
    } catch (error) {
      log.warn(
        `Failed to regenerate match config while resolving veto viewer team for ${match.slug}`,
        {
          error,
        }
      );
    }
  }

  const normalizedTeam1Players = describedPlayers(description.team1);
  const normalizedTeam2Players = describedPlayers(description.team2);

  const isInConfigTeam1 = normalizedTeam1Players.some((p) => p.steamid === viewerSteamId);
  const isInConfigTeam2 = normalizedTeam2Players.some((p) => p.steamid === viewerSteamId);

  const [team1Roster, team2Roster] = await Promise.all([
    match.team1_id
      ? db.queryOneAsync<{ players: string | null }>('SELECT players FROM teams WHERE id = ?', [
          match.team1_id,
        ])
      : Promise.resolve(null),
    match.team2_id
      ? db.queryOneAsync<{ players: string | null }>('SELECT players FROM teams WHERE id = ?', [
          match.team2_id,
        ])
      : Promise.resolve(null),
  ]);

  const isInTeam1Roster = normalizeTeamRosterPlayers(team1Roster?.players).some(
    (player) => player.steamid === viewerSteamId
  );
  const isInTeam2Roster = normalizeTeamRosterPlayers(team2Roster?.players).some(
    (player) => player.steamid === viewerSteamId
  );

  // The stored match config is a snapshot taken when the match was created; the
  // teams table is what the admin edits. When both rosters exist they are the
  // source of truth, so removing a player from a team takes effect immediately.
  // Trusting the snapshot as well would keep a corrected roster looking wrong
  // until the tournament was recreated.
  const rostersAreAuthoritative = team1Roster !== null && team2Roster !== null;

  const isInTeam1 = rostersAreAuthoritative ? isInTeam1Roster : isInConfigTeam1 || isInTeam1Roster;
  const isInTeam2 = rostersAreAuthoritative ? isInTeam2Roster : isInConfigTeam2 || isInTeam2Roster;

  if (isInTeam1 && isInTeam2) {
    return 'both';
  }
  if (isInTeam1) {
    return 'team1';
  }
  if (isInTeam2) {
    return 'team2';
  }

  // Not playing in this match – a spectator as far as the veto is concerned.
  return null;
}

/**
 * GET /api/veto/:matchSlug
 * Get current veto state for a match.
 *
 * Public: spectators see the whole veto live (bans, picks, the turn and the
 * step) on the match page, read-only. Choosing bans and picks is protected
 * at the /action endpoint.
 */
/**
 * A match with its veto turned off (`vetoDisabled`: a manual match with preset sides) has no
 * veto: reading one used to start it, and its side pick re-allocated the running match (#1020).
 */
function noVeto(res: Response) {
  return res.status(409).json({
    success: false,
    error: 'This match has no veto: its maps and sides are set.',
  });
}

/** A bracket match of a tournament not started yet: its veto is closed (utils/tournamentStarted). */
async function vetoWaitsForStart(match: DbMatchRow): Promise<boolean> {
  if (match.tournament_id == null) return false;
  const row = await db.queryOneAsync<{ status: string }>(
    'SELECT status FROM tournament WHERE id = ?',
    [match.tournament_id]
  );
  return waitsForTournamentStart({ ...match, tournamentStatus: row?.status });
}

router.get('/:matchSlug', async (req: Request, res: Response) => {
  try {
    const { matchSlug } = req.params;

    const match = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE slug = ?', [
      matchSlug,
    ]);

    if (!match) {
      return res.status(404).json({
        success: false,
        error: 'Match not found',
      });
    }

    const description = describeMatch(match);
    if (description.skipPreMatchPhase === true) return noVeto(res);
    const isManualMatch = match.round === 0 || match.tournament_id == null;

    let team1Id: string | null = match.team1_id ?? null;
    let team2Id: string | null = match.team2_id ?? null;
    let team1Name = 'Team 1';
    let team2Name = 'Team 2';

    if (isManualMatch && !match.team1_id && !match.team2_id) {
      team1Id = 'team1';
      team2Id = 'team2';
      team1Name = description.team1.name || 'Team 1';
      team2Name = description.team2.name || 'Team 2';
    } else {
      const team1 = await db.queryOneAsync<{ name: string; id: string }>(
        'SELECT name, id FROM teams WHERE id = ?',
        [match.team1_id]
      );
      const team2 = await db.queryOneAsync<{ name: string; id: string }>(
        'SELECT name, id FROM teams WHERE id = ?',
        [match.team2_id]
      );
      if (team1) {
        team1Name = team1.name;
      }
      if (team2) {
        team2Name = team2.name;
      }
    }

    const vetoContext = await getVetoContext(match);
    if (!vetoContext) {
      return res.status(404).json({
        success: false,
        error: 'Match has no veto configuration (missing tournament or map pool).',
      });
    }
    const { format, tournamentMaps, customVetoOrder } = vetoContext;
    // The steps this match uses, and whether they are Valve's (the Major rulebook's) or the
    // organizer's own: the veto page draws them and says which.
    const order = getVetoOrder(
      format,
      customVetoOrder as Parameters<typeof getVetoOrder>[1],
      tournamentMaps.length
    );
    // Valve's order is for 7 maps; another pool size gets the same shape (standardVetoOrder).
    const standard =
      JSON.stringify(order) === JSON.stringify(standardVetoOrder(format, tournamentMaps.length));
    const orderInfo = {
      steps: order,
      source: !standard ? 'custom' : tournamentMaps.length === 7 ? 'valve' : 'standard',
      maps: tournamentMaps.length,
    };

    // Parse existing veto state or create new one
    let vetoState = match.veto_state ? JSON.parse(match.veto_state) : null;

    if (!vetoState) {
      const vetoOrder = getVetoOrder(format, customVetoOrder, tournamentMaps.length);
      vetoState = {
        matchSlug,
        format,
        status: 'pending',
        currentStep: 1,
        totalSteps: vetoOrder.length,
        availableMaps: [...tournamentMaps],
        bannedMaps: [],
        pickedMaps: [],
        allMaps: [...tournamentMaps],
        actions: [],
        currentTurn: vetoOrder[0].team,
        currentAction: vetoOrder[0].action,
        team1Id,
        team2Id,
        team1Name,
        team2Name,
      };
    } else {
      vetoState.team1Id = team1Id;
      vetoState.team2Id = team2Id;
      vetoState.team1Name = team1Name;
      vetoState.team2Name = team2Name;

      // Ensure allMaps exists for backward compatibility (reconstruct from current state)
      if (!vetoState.allMaps) {
        // Reconstruct original order by combining all maps
        const allMapsSet = new Set([
          ...vetoState.availableMaps,
          ...vetoState.bannedMaps,
          ...vetoState.pickedMaps.map((p: { mapName: string }) => p.mapName),
        ]);
        // Use tournament maps order, filtering to only include maps that exist in veto state
        vetoState.allMaps = tournamentMaps.filter((mapId: string) => allMapsSet.has(mapId));
      }
    }

    // Determine whether the current viewer is actually on one of the two teams.
    // Team members get the full veto state; spectators get a redacted, read‑only
    // view with only high‑level information (team names, status, picked maps).
    const viewerSteamId = await getViewerSteamId(req);
    const viewerTeam = await resolveViewerTeamForMatch(match, viewerSteamId);

    // A player on both teams cannot represent either side, so they see the same
    // redacted view as a spectator. The /action endpoint explains why.
    // The current turn's time limit (./timer.ts), for both views.
    const voting = isVoteVeto(match);
    // Before the tournament starts the veto is closed: no turn and no clock (the page says why).
    const notStarted = vetoState.status !== 'completed' && (await vetoWaitsForStart(match));
    if (notStarted) (vetoState as { notStarted?: boolean }).notStarted = true;
    // Round robin: one veto per team at a time, in round order.
    const waitsForMatch =
      vetoState.status !== 'completed' && !notStarted && (await waitsForEarlierMatch(matchSlug));
    if (waitsForMatch) Object.assign(vetoState, { notStarted: true, waitsForMatch: true });
    // More vetoes than servers (./serverGate.ts): it opens when a server is free.
    const waitsForServer =
      vetoState.status !== 'completed' &&
      !notStarted &&
      !waitsForMatch &&
      vetoWaitsForServer(matchSlug);
    if (waitsForServer) Object.assign(vetoState, { notStarted: true, waitsForServer: true });
    const turnClock =
      vetoState.status === 'completed' || notStarted || waitsForMatch || waitsForServer
        ? null
        : await vetoTurnDeadline(matchSlug, match.veto_state, voting ? MM_VOTE_SECONDS : undefined);
    // Matchmaking votes (./vote.ts): who may vote, for the avatars on the board.
    const vote = voting ? { seconds: MM_VOTE_SECONDS, voters: await votersOf(match) } : undefined;
    if (turnClock) {
      vetoState.turnDeadline = turnClock.deadline;
      vetoState.turnSeconds = turnClock.seconds;
      // Held (the break between a team's matches): the veto opens then.
      (vetoState as { opensAt?: string }).opensAt = turnClock.opensAt;
      if (turnClock.startsAt) (vetoState as { startsAt?: string }).startsAt = turnClock.startsAt;
    }

    // Everyone sees the veto as it happens (the MatchRoom board): which maps
    // are banned and picked, whose turn it is and the step. Nothing in it is
    // secret; both teams see each other's bans anyway. Only the two teams'
    // players can act (the /action endpoint).
    if (!viewerTeam || viewerTeam === 'both') {
      return res.json({
        success: true,
        veto: { ...vetoState, viewer: 'spectator' },
        maps: await vetoMapInfo(vetoState.allMaps ?? tournamentMaps),
        order: orderInfo,
        vote,
      });
    }

    return res.json({
      success: true,
      veto: vetoState,
      maps: await vetoMapInfo(vetoState.allMaps ?? tournamentMaps),
      order: orderInfo,
      vote,
    });
  } catch (error) {
    log.error('Error getting veto state', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to get veto state',
    });
  }
});

/**
 * POST /api/veto/:matchSlug/action
 * Submit a veto action (ban/pick/side_pick).
 *
 * Only logged‑in players who are actually on one of the two teams in this
 * match are allowed to perform veto actions. Spectators and unauthenticated
 * users are blocked here and can only see the public, read‑only views.
 */
router.post('/:matchSlug/action', (req: Request, res: Response) =>
  withVetoLock(req.params.matchSlug, () => vetoAction(req, res))
);

async function vetoAction(req: Request, res: Response) {
  try {
    const { matchSlug } = req.params;
    const { mapName, side, teamSlug, actAs } = req.body as {
      mapName?: string;
      side?: string;
      teamSlug?: string;
      /** An admin acting for a team (the admin match page's "Act for a team"). */
      actAs?: Untrusted;
    };

    const match = await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE slug = ?', [
      matchSlug,
    ]);

    if (!match) {
      return res.status(404).json({
        success: false,
        error: 'Match not found',
      });
    }
    if (describeMatch(match).skipPreMatchPhase === true) return noVeto(res);
    if (await vetoWaitsForStart(match)) {
      return res.status(409).json({
        success: false,
        error: 'The veto opens when the tournament starts.',
        code: 'not_started',
      });
    }
    if (await waitsForEarlierMatch(matchSlug)) {
      return res.status(409).json({
        success: false,
        error: 'The veto opens after your previous match.',
        code: 'waits_for_match',
      });
    }
    // An admin acting for a team overrides the wait (checked as admin below).
    if (vetoWaitsForServer(matchSlug) && actAs !== 'team1' && actAs !== 'team2') {
      return res.status(409).json({
        success: false,
        error: 'The veto opens when a server is free.',
        code: 'waits_for_server',
      });
    }
    // The break between a team's matches (or an admin's hold): the veto opens when it ends.
    const opensAt = await vetoWaitingOnHold(matchSlug);
    if (opensAt) {
      return res.status(409).json({
        success: false,
        error: 'The veto has not opened yet: it opens when the break between matches ends.',
        opensAt,
      });
    }

    // Resolve which team (if any) the current viewer belongs to based on their
    // Steam ID (from player_steam_id cookie or Passport user).
    const viewerSteamId = await getViewerSteamId(req);
    let viewerTeam = await resolveViewerTeamForMatch(match, viewerSteamId);
    // An admin acts for either team (a captain who can't, a stuck veto).
    let actingAdmin = false;
    if (actAs === 'team1' || actAs === 'team2') {
      const access = await checkAdminAccess(req);
      if (!access.ok) {
        return res.status(403).json({ success: false, error: 'Only an admin can act for a team.' });
      }
      viewerTeam = actAs;
      actingAdmin = true;
      log.info(`[VETO] ${matchSlug}: an admin acts for ${actAs}`);
    }

    if (viewerTeam === 'both') {
      return res.status(409).json({
        success: false,
        error:
          'You are on both teams in this match, so you cannot veto for either side. An admin needs to remove you from one of the teams.',
      });
    }

    if ((!viewerSteamId && !actingAdmin) || !viewerTeam) {
      return res.status(403).json({
        success: false,
        error:
          'Only logged-in players on one of the participating teams can perform veto actions for this match.',
      });
    }

    const isManualMatch = match.round === 0 || match.tournament_id == null;
    let team1Id: string | null = match.team1_id ?? null;
    let team2Id: string | null = match.team2_id ?? null;
    let team1Name = 'Team 1';
    let team2Name = 'Team 2';

    if (isManualMatch && !match.team1_id && !match.team2_id) {
      team1Id = 'team1';
      team2Id = 'team2';
      const description = describeMatch(match);
      team1Name = description.team1.name || 'Team 1';
      team2Name = description.team2.name || 'Team 2';
    } else {
      const team1 = await db.queryOneAsync<{ name: string }>(
        'SELECT name FROM teams WHERE id = ?',
        [match.team1_id]
      );
      const team2 = await db.queryOneAsync<{ name: string }>(
        'SELECT name FROM teams WHERE id = ?',
        [match.team2_id]
      );
      if (team1) team1Name = team1.name;
      if (team2) team2Name = team2.name;
    }

    const vetoContext = await getVetoContext(match);
    if (!vetoContext) {
      return res.status(404).json({
        success: false,
        error: 'Match has no veto configuration (missing tournament or map pool).',
      });
    }
    const { format, tournamentMaps, customVetoOrder } = vetoContext;
    // A tournament with the veto turned off draws each match's maps (matchConfig.ts):
    // no action may start one (a player's clicks opened a veto there, 2026-10-15).
    if (vetoContext.vetoOff) {
      return res.status(409).json({
        success: false,
        error: 'This tournament has no map veto: the map is drawn from the pool.',
      });
    }
    const vetoOrder = getVetoOrder(format, customVetoOrder, tournamentMaps.length);

    let vetoState = match.veto_state ? JSON.parse(match.veto_state) : null;

    if (!vetoState) {
      vetoState = {
        matchSlug,
        format,
        status: 'in_progress',
        currentStep: 1,
        totalSteps: vetoOrder.length,
        availableMaps: [...tournamentMaps],
        bannedMaps: [],
        pickedMaps: [],
        allMaps: [...tournamentMaps],
        actions: [],
        currentTurn: vetoOrder[0].team,
        currentAction: vetoOrder[0].action,
        team1Id,
        team2Id,
        team1Name,
        team2Name,
      };
    } else {
      vetoState.team1Id = team1Id;
      vetoState.team2Id = team2Id;
      vetoState.team1Name = team1Name;
      vetoState.team2Name = team2Name;

      // Ensure allMaps exists for backward compatibility (reconstruct from current state)
      if (!vetoState.allMaps) {
        // Reconstruct original order by combining all maps
        const allMapsSet = new Set([
          ...vetoState.availableMaps,
          ...vetoState.bannedMaps,
          ...vetoState.pickedMaps.map((p: { mapName: string }) => p.mapName),
        ]);
        // Use tournament maps order, filtering to only include maps that exist in veto state
        vetoState.allMaps = tournamentMaps.filter((mapId: string) => allMapsSet.has(mapId));
      }
    }

    if (vetoState.status === 'completed') {
      return res.status(400).json({
        success: false,
        error: 'Veto already completed',
      });
    }

    const currentStepConfig = vetoOrder[vetoState.currentStep - 1];
    const currentAction = currentStepConfig.action;

    // Security: Validate that the correct team is making this action.
    // At this point we already know the viewer belongs to one of the two
    // participating teams (viewerTeam !== null). Enforce turn order based
    // on the viewer's resolved team membership (NOT a client-provided slug),
    // so a player cannot act out of turn by forging request parameters.
    const expectedTeam = currentStepConfig.team;

    if (viewerTeam !== expectedTeam) {
      return res.status(403).json({
        success: false,
        error: `It's not your turn. Waiting for the other team.`,
      });
    }

    // Matchmaking (./vote.ts): the click is the player's vote; the step is taken when the
    // turn runs out (the timer) or the whole side has voted.
    if (isVoteVeto(match) && !actingAdmin && viewerSteamId) {
      const choice =
        currentAction === 'side_pick'
          ? side === 'CT' || side === 'T'
            ? side
            : null
          : mapName && vetoState.availableMaps.includes(mapName)
            ? mapName
            : null;
      if (!choice) {
        return res.status(400).json({
          success: false,
          error: currentAction === 'side_pick' ? 'Invalid side selection' : 'Invalid map selection',
        });
      }
      vetoState.status = 'in_progress';
      vetoState.votes = { ...(vetoState.votes ?? {}), [viewerSteamId]: choice };
      await db.updateAsync('matches', { veto_state: JSON.stringify(vetoState) }, 'slug = ?', [
        matchSlug,
      ]);
      emitVetoUpdate(matchSlug, vetoState);
      const voters = sidesOf(match)[expectedTeam];
      if (voters.length > 0 && voters.every((id) => vetoState.votes[id])) {
        const step = vetoState.currentStep;
        // Everyone voted: take the step now (after this lock is let go; the run takes it too).
        setImmediate(() => {
          void autoCompleteVetoForMatch(matchSlug, {
            timedOut: true,
            byVote: true,
            onlyStep: step,
            maxSteps: 1,
            stepDelayMs: 0,
          });
        });
      }
      return res.json({ success: true, veto: vetoState });
    }
    delete vetoState.votes;

    // Validate action
    if (currentAction === 'ban') {
      if (!mapName || !vetoState.availableMaps.includes(mapName)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid map selection',
        });
      }

      // Ban the map
      vetoState.availableMaps = vetoState.availableMaps.filter((m: string) => m !== mapName);
      vetoState.bannedMaps.push(mapName);
      vetoState.actions.push({
        step: vetoState.currentStep,
        team: currentStepConfig.team,
        action: 'ban',
        mapName,
        timestamp: new Date().toISOString(),
      });
    } else if (currentAction === 'pick') {
      if (!mapName || !vetoState.availableMaps.includes(mapName)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid map selection',
        });
      }

      // Pick the map
      const mapNumber = vetoState.pickedMaps.length + 1;
      vetoState.availableMaps = vetoState.availableMaps.filter((m: string) => m !== mapName);
      vetoState.pickedMaps.push({
        mapNumber,
        mapName,
        pickedBy: currentStepConfig.team,
        knifeRound: false, // Will be updated if it's the decider
      });
      vetoState.actions.push({
        step: vetoState.currentStep,
        team: currentStepConfig.team,
        action: 'pick',
        mapName,
        timestamp: new Date().toISOString(),
      });
    } else if (currentAction === 'side_pick') {
      log.debug('Processing side pick', {
        side,
        currentAction,
        teamSlug,
        format,
        currentStep: vetoState.currentStep,
        totalSteps: vetoState.totalSteps,
      });

      if (!side || !['CT', 'T'].includes(side)) {
        log.warn('Invalid side selection', { side });
        return res.status(400).json({
          success: false,
          error: 'Invalid side selection',
        });
      }

      // For BO1 and BO3, if this is the last step and there's exactly one map remaining, it's the decider map
      // We need to add it to pickedMaps before setting the side
      if (
        (format === 'bo1' || format === 'bo3') &&
        vetoState.currentStep === vetoState.totalSteps &&
        vetoState.availableMaps.length === 1
      ) {
        const deciderMap = vetoState.availableMaps[0];
        vetoState.pickedMaps.push({
          mapNumber: vetoState.pickedMaps.length + 1,
          mapName: deciderMap,
          pickedBy: 'decider',
          knifeRound: false, // Not a knife round, side is picked
        });
        vetoState.availableMaps = [];
        log.info(`Added decider map ${deciderMap} for ${format.toUpperCase()} before side pick`);
      }

      // Set side for the last picked map
      const lastPick = vetoState.pickedMaps[vetoState.pickedMaps.length - 1];
      log.debug('Last picked map', { lastPick, pickedMapsCount: vetoState.pickedMaps.length });

      if (lastPick) {
        if (currentStepConfig.team === 'team1') {
          lastPick.sideTeam1 = side;
          lastPick.sideTeam2 = side === 'CT' ? 'T' : 'CT';
        } else {
          lastPick.sideTeam2 = side;
          lastPick.sideTeam1 = side === 'CT' ? 'T' : 'CT';
        }
        log.success(`Side picked for ${lastPick.mapName}`, {
          team: currentStepConfig.team,
          side,
          sideTeam1: lastPick.sideTeam1,
          sideTeam2: lastPick.sideTeam2,
        });
      } else {
        log.error('No map to pick side for');
        return res.status(400).json({
          success: false,
          error: 'No map to pick side for',
        });
      }

      vetoState.actions.push({
        step: vetoState.currentStep,
        team: currentStepConfig.team,
        action: 'side_pick',
        mapName: lastPick?.mapName || 'unknown',
        side,
        timestamp: new Date().toISOString(),
      });
    }

    // The match's own work once the veto is done (status, config, a server). Runs
    // after the veto is saved and sent, so the teams see the last step at once.
    let afterCompletion: (() => Promise<void>) | null = null;

    // Move to next step
    vetoState.currentStep += 1;

    // Check if veto is complete
    if (vetoState.currentStep > vetoState.totalSteps) {
      vetoState.status = 'completed';
      vetoState.completedAt = new Date().toISOString();

      // Add remaining map as decider (if applicable)
      // Note: For BO1 and BO3, the decider map is already added during the last side_pick step
      // This is only for BO5 (if not handled in side_pick) or edge cases
      if (vetoState.availableMaps.length === 1 && format !== 'bo1' && format !== 'bo3') {
        const deciderMap = vetoState.availableMaps[0];
        vetoState.pickedMaps.push({
          mapNumber: vetoState.pickedMaps.length + 1,
          mapName: deciderMap,
          pickedBy: 'decider',
          knifeRound: format === 'bo5', // BO5 decider has knife, BO1 doesn't apply
        });
        vetoState.availableMaps = [];
      }

      log.success(`[VETO] Veto completed for match ${matchSlug}`, {
        pickedMaps: vetoState.pickedMaps.map((m: { mapName: string }) => m.mapName),
      });

      afterCompletion = async () => {
        // Update match status to 'ready' now that veto is completed
        await db.updateAsync('matches', { status: 'ready' }, 'slug = ?', [matchSlug]);
        log.info(`Match ${matchSlug} status updated to 'ready' after veto completion`);

        // NEW: Recompute and persist the fresh config snapshot so /api/matches and any readers of matches.config are in sync
        const t = await db.queryOneAsync<DbTournamentRow>('SELECT * FROM tournament WHERE id = ?', [
          match.tournament_id,
        ]);
        if (t) {
          // Tournament match: regenerate config from tournament settings
          const tournament: TournamentResponse = tournamentRowToResponse(t);
          try {
            const cfg = await buildMatchConfigFor(
              {
                slug: matchSlug,
                id: match.id,
                game: match.game,
                round: match.round,
                bracket: match.bracket,
                team1Id: match.team1_id,
                team2Id: match.team2_id,
              },
              tournament
            );
            await db.updateAsync('matches', { config: serializeMatchConfig(cfg) }, 'slug = ?', [
              matchSlug,
            ]);
            log.success(`Stored fresh config for match ${matchSlug} after veto completion`);
          } catch (e) {
            log.error(`Failed to generate/store config after veto for ${matchSlug}`, e as Error);
          }
        } else if (match.round === 0) {
          // Standalone match (manual, matchmaking): the veto's picks go into its own config.
          await storeStandaloneVetoConfig(matchSlug, match.config, vetoState.pickedMaps, format);
        }

        // Automatically allocate server and load match after veto completion (async)
        log.info(`[VETO] Auto-loading match ${matchSlug} after veto`, {
          matchSlug,
          pickedMaps: vetoState.pickedMaps.map((m: { mapName: string }) => m.mapName),
        });

        setImmediate(async () => {
          try {
            const result = await scheduler.allocateSingleMatch(matchSlug, '');

            if (result.success) {
              log.success(
                `[VETO] Match ${matchSlug} loaded on server ${result.serverId} after veto`
              );
            } else {
              if (isQueuedAllocationResult(result.error)) {
                log.info(
                  `[VETO] Match ${matchSlug} queued for a server after veto: ${result.error}`
                );
              } else {
                log.warn(
                  `[VETO] Failed to allocate server for match ${matchSlug} after veto: ${result.error}`
                );
              }

              // Start polling for available servers (checks every 10 seconds)
              // The backend will keep checking for available servers and assign one when found
              log.debug(`[VETO] Starting background polling for available servers`, { matchSlug });
              scheduler.startPollingForServer(matchSlug, '');
            }
          } catch (err) {
            log.error(`[VETO] Error loading match after veto`, err as Error);

            // Start polling even on exception if match is still ready
            log.debug(`[VETO] Starting background polling for available servers after error`, {
              matchSlug,
            });
            scheduler.startPollingForServer(matchSlug, '');
          }
        });
      };
    } else {
      // Set next step
      const nextStepConfig = vetoOrder[vetoState.currentStep - 1];
      vetoState.currentTurn = nextStepConfig.team;
      vetoState.currentAction = nextStepConfig.action;
    }

    // Save veto state
    await db.updateAsync('matches', { veto_state: JSON.stringify(vetoState) }, 'slug = ?', [
      matchSlug,
    ]);

    // Emit update via Socket.io
    emitVetoUpdate(matchSlug, vetoState);
    void postVetoProgress(matchSlug, vetoState);
    if (afterCompletion) await afterCompletion();
    // The next team's captains: a bell notice, and a DM or email if they want one.
    if (vetoState.status !== 'completed' && vetoState.currentTurn) {
      void announceVetoTurn(
        matchSlug,
        vetoState.currentTurn,
        vetoState.currentStep,
        vetoState.currentAction
      );
    }

    log.debug(`Veto action processed for ${matchSlug}`, {
      step: vetoState.currentStep - 1,
      action: currentAction,
      mapName,
      side,
    });

    return res.json({
      success: true,
      veto: vetoState,
    });
  } catch (error) {
    log.error('Error processing veto action', error as Error);
    return res.status(500).json({
      success: false,
      error: 'Failed to process veto action',
    });
  }
}

/**
 * POST /api/veto/:matchSlug/reset
 *
 * An admin wipes a match's veto so the teams do it again (a wrong pick, a bug). Allowed until
 * the match is on a server: a finished veto that is still waiting for a server stops waiting.
 * Admin only: without the guard any anonymous caller could reset a live tournament's veto.
 */
router.post('/:matchSlug/reset', requireAuth, async (req: Request, res: Response) => {
  try {
    const { matchSlug } = req.params;
    const match = await db.queryOneAsync<{ status: string; server_id: string | null }>(
      'SELECT status, server_id FROM matches WHERE slug = ?',
      [matchSlug]
    );
    if (!match) return res.status(404).json({ success: false, error: 'Match not found' });
    if ((match.status !== 'pending' && match.status !== 'ready') || match.server_id) {
      return res.status(409).json({
        success: false,
        error:
          'The match is already on a server. Restart or reallocate it from the admin controls instead.',
      });
    }

    // A finished veto made the match `ready` (waiting for a server); back to waiting for the veto.
    scheduler.stopPollingForServer(matchSlug);
    await db.updateAsync('matches', { veto_state: null, status: 'pending' }, 'slug = ?', [
      matchSlug,
    ]);

    log.info(`Veto reset for match ${matchSlug}`);

    emitVetoUpdate(matchSlug, null);
    await postMatchChatLine(matchSlug, 'vetoReset');

    return res.json({
      success: true,
      message: 'Veto reset successfully',
    });
  } catch (error) {
    log.error('Error resetting veto', error as Error);
    return res.status(500).json({
      success: false,
      error: 'Failed to reset veto',
    });
  }
});

export default router;
