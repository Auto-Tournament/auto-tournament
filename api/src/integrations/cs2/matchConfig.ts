import { gotvCvars } from './gotv';
import {
  storedCs2Settings,
  tournamentMatchRules,
  type Cs2TournamentSettings,
} from './tournamentSettings';
import { MM_MATCH_RULES, matchRuleCvars, parseMatchRules } from './matchRules';
import { db } from '../../config/database';
import type { DbTeamRow, DbMatchRow } from '../../types/database.types';
import type { TournamentResponse } from '../../types/tournament.types';
import type { MatchConfig, MatchPlayer } from '../../types/match.types';
import { log } from '../../utils/logger';
import { isEliminationTournamentType } from '../../utils/matchStatusHelpers';
import { settingsService } from '../../services/settingsService';
import { tournamentSignupService } from '../../services/tournamentSignupService';
import { cs2Settings } from './settingsReaders';
import { pluginConfigService } from './services/pluginConfigService';
import { simulationTvCvars } from './utils/serverTurnover';
import type { StoredConfigPlayers } from '../../utils/playerTransform';

/**
 * Determine whether matches should be simulated (bots instead of real players).
 *
 * This is intended as a dev-mode helper. In production, it always returns false
 * regardless of the stored setting so we never accidentally run live events in
 * simulation mode.
 */
async function getSimulationFlag(): Promise<boolean> {
  try {
    return await settingsService.isSimulationModeEnabled();
  } catch (error) {
    log.warn('Failed to read simulate_matches setting, defaulting simulation=false', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function getSimulationTimescale(): Promise<number> {
  try {
    return await settingsService.getSimulationTimescale();
  } catch (error) {
    log.warn('Failed to read simulation_timescale setting, defaulting to 1.0', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 1;
  }
}

/**
 * Normalize the tournament's maxRounds into a safe mp_maxrounds value.
 * - Accepts number or string (from DB / serialized JSON)
 * - Falls back to 24 (MR24) when missing/invalid.
 */
function resolveMaxRounds(tournament: TournamentResponse): number {
  // Older rows stored it as text.
  const raw = tournament.maxRounds as number | string | undefined;
  const parsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : undefined;

  const maxRounds =
    typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : 24;

  return maxRounds;
}

/** The tournament's own Ready Up rules as match config fields. */
function ruleFields(cs2: Parameters<typeof tournamentMatchRules>[0]): Partial<MatchConfig> {
  const r = tournamentMatchRules(cs2);
  return {
    ...(Object.keys(r.overrides).length ? { rule_overrides: r.overrides } : {}),
    ...(r.teamReady !== undefined ? { team_ready: r.teamReady } : {}),
    ...(r.giveUpVote !== undefined ? { gg_vote: r.giveUpVote } : {}),
  };
}

/** A side for a map nobody picked one for, the same on every read (seeded by the match and map). */
export function drawnSide(slug: string, mapIndex: number): 'team1_ct' | 'team2_ct' {
  let h = mapIndex + 1;
  for (const c of slug) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 2 === 0 ? 'team1_ct' : 'team2_ct';
}

export interface GenerateMatchConfigOptions {
  /**
   * The slot's round. Shuffle picks the round's map from the map sequence by
   * the stored row; this is the fallback while the row does not exist yet
   * (config built before the insert).
   */
  round?: number;
}

/** A match an admin put on stage gets every GOTV seat (gotv.ts). */
async function onStage(slug: string): Promise<boolean> {
  const row = await db
    .queryOneAsync<{ on_stage: number | null }>('SELECT on_stage FROM matches WHERE slug = ?', [
      slug,
    ])
    .catch(() => null);
  return Number(row?.on_stage ?? 0) === 1;
}

export const generateMatchConfig = async (
  tournament: TournamentResponse,
  team1Id?: string,
  team2Id?: string,
  slug?: string,
  options: GenerateMatchConfigOptions = {}
): Promise<MatchConfig> => {
  // Hard safety check: never generate a config where both slots are the same team.
  // If this happens, it's a bracket progression bug and we should fail fast
  // instead of spinning up a "Team vs Team" match on a live server.
  if (team1Id && team2Id && team1Id === team2Id) {
    throw new Error(
      `Invalid match configuration: team1 and team2 are both '${team1Id}'. ` +
        'This indicates a tournament progression bug (duplicate winner advance).'
    );
  }
  // Handle shuffle tournaments specially
  if (tournament.type === 'shuffle') {
    return generateShuffleMatchConfig(tournament, team1Id, team2Id, slug, options);
  }
  // 1) DB reads (await!)
  const team1 = team1Id
    ? await db.queryOneAsync<DbTeamRow & { players: string }>('SELECT * FROM teams WHERE id = ?', [
        team1Id,
      ])
    : null;
  const team2 = team2Id
    ? await db.queryOneAsync<DbTeamRow & { players: string }>('SELECT * FROM teams WHERE id = ?', [
        team2Id,
      ])
    : null;

  const numMaps = tournament.format === 'bo1' ? 1 : tournament.format === 'bo3' ? 3 : 5;

  // Parse players from database and convert to MatchZy Enhanced format
  // Database format: {0: {name, steamId}, 1: {name, steamId}}
  // MatchZy Enhanced format: {steamId: name, steamId2: name2}
  const convertPlayersToPluginFormat = (playersJson: string): Record<string, string> => {
    try {
      // teams.players as the platform stored it over time (StoredConfigPlayers).
      const parsed = JSON.parse(playersJson || '{}') as StoredConfigPlayers;
      const result: Record<string, string> = {};

      // If it's already in MatchZy Enhanced format (all keys are Steam IDs), return as-is
      const keys = Object.keys(parsed);
      if (keys.length > 0 && keys.every((k) => /^7656\d{13}$/.test(k))) {
        return parsed as Record<string, string>;
      }

      // Convert from database array-like format to MatchZy Enhanced format
      Object.values(parsed).forEach((player) => {
        if (
          player &&
          typeof player === 'object' &&
          typeof player.steamId === 'string' &&
          typeof player.name === 'string'
        ) {
          const typedPlayer = { steamId: player.steamId, name: player.name };
          // CS2 needs a Steam account: a player without one (an acc_… account id)
          // cannot join the server, so leave them out of the roster.
          if (!/^\d{17}$/.test(typedPlayer.steamId)) {
            console.warn(`CS2 roster: ${typedPlayer.name} has no Steam ID and is left out`);
            return;
          }
          result[typedPlayer.steamId] = typedPlayer.name;
        }
      });

      return result;
    } catch (e) {
      console.error('Failed to parse players JSON:', e);
      return {};
    }
  };

  // A team that signed itself up plays with its lineup (starters and subs),
  // not its whole roster (services/tournamentSignupService).
  const team1Roster = team1
    ? await tournamentSignupService.lineupRoster(tournament.id, team1.id, team1.players)
    : null;
  const team2Roster = team2
    ? await tournamentSignupService.lineupRoster(tournament.id, team2.id, team2.players)
    : null;
  // A team bigger than the team size plays the lineup picked for this match
  // (services/matchLineups). The bench is not on the server at all, not even
  // as spectators: they watch through the delayed GOTV like everyone else
  // (no ghosting).
  const { lineupFor } = await import('../../services/matchLineups');
  const playing = async (teamId: string, players: Record<string, string>) => {
    const lineup = slug ? await lineupFor(slug, tournament.id, teamId, 'cs2') : null;
    if (!lineup) return players;
    const out: Record<string, string> = {};
    for (const [id, name] of Object.entries(players)) {
      if (lineup.has(id)) out[id] = name;
    }
    return out;
  };
  const team1Players =
    team1 && team1Roster ? await playing(team1.id, convertPlayersToPluginFormat(team1Roster)) : {};
  const team2Players =
    team2 && team2Roster ? await playing(team2.id, convertPlayersToPluginFormat(team2Roster)) : {};
  const team1Count = Object.keys(team1Players).length;
  const team2Count = Object.keys(team2Players).length;

  // A lineup carries subs, so its size is not the number of players per side:
  // that is the tournament's team size.
  const usesLineup =
    (team1 && team1Roster !== team1.players) || (team2 && team2Roster !== team2.players);
  const fillTeamsWithBots = storedCs2Settings(tournament.settings)?.fillTeamsWithBots === true;
  // Wingman is 2v2 whatever the team size says (a bot-filled wingman match
  // fills to two a side).
  const wingman = storedCs2Settings(tournament.settings)?.mapMode === 'wingman';
  const playersPerTeam = wingman
    ? 2
    : (usesLineup || fillTeamsWithBots) && tournament.teamSize
      ? tournament.teamSize
      : Math.max(team1Count, team2Count, 1);

  // Only set maplist after veto completes - no point storing the map pool
  let maplist: string[] | null = null;
  // We'll carry *per map* sides here, based on the UI veto
  type PerMapSide = 'team1_ct' | 'team2_ct' | 'knife';
  let per_map_sides: PerMapSide[] = Array.from({ length: numMaps }, () => 'knife');

  // 2) If we have a match/veto, use it
  let existingMatch: DbMatchRow | null = null;
  if (slug) {
    existingMatch =
      (await db.queryOneAsync<DbMatchRow>('SELECT id, veto_state FROM matches WHERE slug = ?', [
        slug,
      ])) ?? null;
    if (existingMatch?.veto_state) {
      try {
        const veto = JSON.parse(existingMatch.veto_state) as {
          status: 'in_progress' | 'completed';
          pickedMaps: Array<{
            mapName: string;
            mapNumber: number; // used in the UI
            sideTeam1?: 'CT' | 'T'; // set during side_pick
          }>;
        };

        log.debug('Building match config from veto state', {
          matchSlug: slug,
          vetoStatus: veto?.status,
          pickedMaps: veto?.pickedMaps?.map((p) => p.mapName),
        });

        if (
          veto?.status === 'completed' &&
          Array.isArray(veto.pickedMaps) &&
          veto.pickedMaps.length > 0
        ) {
          // 2a) Order by mapNumber to match the BO1/3/5 series order shown in UI
          const ordered = [...veto.pickedMaps].sort(
            (a, b) => (a.mapNumber ?? 0) - (b.mapNumber ?? 0)
          );

          // 2b) Build maplist from the ordered picks
          maplist = ordered.map((p) => p.mapName);
          maplist = maplist.slice(0, numMaps); // ensure we only have the number of maps we need

          // 2c) Translate side picks (UI is per-map; backend previously only had a global toggle)
          // MatchZy Enhanced format: 'team1_ct' means team1 starts CT, 'team2_ct' means team2 starts CT (team1 starts T)
          per_map_sides = ordered.map((p, index) => {
            let result: PerMapSide;
            if (p.sideTeam1 === 'CT') {
              result = 'team1_ct';
            } else if (p.sideTeam1 === 'T') {
              result = 'team2_ct';
            } else {
              result = 'knife';
            }
            log.debug('Translating side pick to MatchZy Enhanced format', {
              mapName: p.mapName,
              mapIndex: index,
              sideTeam1: p.sideTeam1,
              pluginSide: result,
            });
            return result;
          });
          // Ensure per_map_sides matches the number of maps
          per_map_sides = per_map_sides.slice(0, numMaps);

          // Config is rebuilt on every fetch/poll, so this is per-request noise.
          log.debug('Per-map sides configured from veto', {
            maplist,
            per_map_sides,
            matchSlug: slug,
          });
        }
      } catch (e) {
        console.error('Failed to parse veto_state JSON:', e);
        // fall back to tournament defaults
      }
    }
  }

  // 2d) No veto (settings.cs2.veto false): the match plays maps drawn from
  //     the pool, the same ones on every read (seeded by the slug), and a
  //     knife round picks the sides.
  if (!maplist && storedCs2Settings(tournament.settings)?.veto === false) {
    const pool = storedCs2Settings(tournament.settings)?.maps ?? [];
    if (pool.length > 0) maplist = drawMaps(pool, numMaps, slug ?? String(existingMatch?.id ?? ''));
  }

  // 3) Use per_map_sides for map_sides - MatchZy Enhanced expects map_sides array to correspond
  //    to each map in maplist. If we have veto picks, use them; otherwise use defaults.
  let map_sides: Array<'team1_ct' | 'team2_ct' | 'knife'>;
  if (maplist && maplist.length > 0 && per_map_sides.some((s) => s !== 'knife')) {
    // Use the per-map sides from veto
    map_sides = per_map_sides.slice(0, numMaps) as Array<'team1_ct' | 'team2_ct' | 'knife'>;
  } else {
    // Fallback: use default pattern if no veto sides were chosen
    const anyKnife = per_map_sides.some((s) => s === 'knife');
    map_sides = (anyKnife ? ['team1_ct', 'team2_ct', 'knife'] : ['team1_ct', 'team2_ct']).slice(
      0,
      numMaps
    ) as Array<'team1_ct' | 'team2_ct' | 'knife'>;
  }

  // No knife round (the tournament's setting, off in esports): a side the veto left open is drawn.
  if (!tournamentMatchRules(storedCs2Settings(tournament.settings)).knifeRound)
    map_sides = map_sides.map((side, i) => (side === 'knife' ? drawnSide(slug ?? '', i) : side));

  const fillBots = storedCs2Settings(tournament.settings)?.fillTeamsWithBots === true;
  const simulation = !fillBots && (await getSimulationFlag());
  const simulationTimescale = simulation ? await getSimulationTimescale() : undefined;

  const maxRounds = resolveMaxRounds(tournament);

  // In MatchZy Enhanced, min_players_to_ready is interpreted as a per-team threshold.
  // 0 = everyone connected on that team must ready.
  const minPlayersToReadyRaw = await cs2Settings.getAtMinimumReadyRequired();
  const minPlayersToReady = Math.max(0, Math.min(playersPerTeam, minPlayersToReadyRaw));

  // Generate MatchZy Enhanced v1.3.0 cvars based on tournament type
  const atEnhancedCvars = await pluginConfigService.generateAtEnhancedCvars(tournament.type);

  const cvars: Record<string, string | number> = {
    // The match rules first: what the tournament decides elsewhere wins over a line in them.
    ...(await tournamentRuleCvars(storedCs2Settings(tournament.settings))),
    mp_maxrounds: maxRounds,
    // Add MatchZy Enhanced cvars
    ...atEnhancedCvars,
    // Simulated matches: short SourceTV delay so the demo stops and uploads quickly.
    ...simulationTvCvars(simulation),
    // GOTV: the delay, the seats, this match's password, insecure observers (gotv.ts).
    ...(slug
      ? await gotvCvars(slug, {
          simulation,
          onStage: await onStage(slug),
          broadcast: storedCs2Settings(tournament.settings)?.broadcast,
        })
      : {}),
  };

  const config: MatchConfig = {
    // MatchZy Enhanced expects numeric matchid; fall back to 0 only if we somehow
    // don't have a DB row yet (should be rare, but keeps config valid).
    matchid: existingMatch?.id ?? 0,
    num_maps: numMaps,
    players_per_team: playersPerTeam,
    min_players_to_ready: minPlayersToReady,
    // A wingman tournament (settings.cs2.mapMode) runs CS2's wingman mode.
    wingman: storedCs2Settings(tournament.settings)?.mapMode === 'wingman',

    // veto
    maplist, // ordered maps from the veto
    map_sides, // per-map sides matching maplist order

    // >>> new: carry per-map sides chosen in the UI <<<
    // Your allocator / match loader should read this and configure the server accordingly.
    // veto_per_map_sides: per_map_sides, // ['team1_ct' | 'team2_ct' | 'knife'] per map index

    spectators: { players: {} },

    // Round limit configuration
    cvars,

    // Explicit round-limit metadata for MatchZy Enhanced JSON consumers
    maxRounds,
    // An elimination match needs a winner: a tie plays overtime, whatever the setting (#419).
    overtimeMode: isEliminationTournamentType(tournament.type)
      ? 'enabled'
      : tournament.overtimeMode,
    overtimeSegments: tournament.overtimeSegments,

    // Custom fields used by your frontend
    expected_players_total: team1Count + team2Count,
    expected_players_team1: team1Count,
    expected_players_team2: team2Count,
    team1: team1
      ? {
          id: team1.id,
          name: team1.name,
          tag: team1.tag || team1.name.substring(0, 4).toUpperCase(),
          players: team1Players,
          series_score: 0,
        }
      : { name: 'TBD', tag: 'TBD', players: {}, series_score: 0 },
    team2: team2
      ? {
          id: team2.id,
          name: team2.name,
          tag: team2.tag || team2.name.substring(0, 4).toUpperCase(),
          players: team2Players,
          series_score: 0,
        }
      : { name: 'TBD', tag: 'TBD', players: {}, series_score: 0 },
    ...(fillBots ? { bot_fill: true } : {}),
    ...(storedCs2Settings(tournament.settings)?.esportsMode === true ? { esports: true } : {}),
    ...ruleFields(storedCs2Settings(tournament.settings)),
    simulation,
    simulation_timescale: simulation ? (simulationTimescale ?? 1) : undefined,
  };

  // Attach global admin Steam IDs to the config so they always have in‑game
  // admin rights on every standard (non‑shuffle) match.
  try {
    const adminRows = await db.queryAsync<{ id: string }>(
      'SELECT id FROM players WHERE is_admin = 1'
    );
    config.admins = Array.isArray(adminRows) ? adminRows.map((row) => row.id) : [];
  } catch (e) {
    console.error('Failed to attach admins to standard match config', e);
  }

  // Debug: GET /api/matches rebuilds configs, so at info this logged every
  // config (cvars included) on each poll.
  log.debug('Match config generated (standard)', {
    matchSlug: slug,
    matchId: config.matchid,
    numMaps: config.num_maps,
    maplist: config.maplist,
    map_sides: config.map_sides,
    maxRounds,
    cvars,
    team1: config.team1.name,
    team2: config.team2.name,
  });
  return config;
};

/**
 * Generate match config for shuffle tournaments
 * Shuffle tournaments: BO1, no veto, fixed map per round, random sides
 */
async function generateShuffleMatchConfig(
  tournament: TournamentResponse,
  team1Id?: string,
  team2Id?: string,
  slug?: string,
  options: GenerateMatchConfigOptions = {}
): Promise<MatchConfig> {
  const team1 = team1Id
    ? await db.queryOneAsync<DbTeamRow & { players: string }>('SELECT * FROM teams WHERE id = ?', [
        team1Id,
      ])
    : null;
  const team2 = team2Id
    ? await db.queryOneAsync<DbTeamRow & { players: string }>('SELECT * FROM teams WHERE id = ?', [
        team2Id,
      ])
    : null;

  // Get map for this round from match
  let mapForRound: string | null = null;
  let matchId: number | null = null;
  const match = slug
    ? await db.queryOneAsync<DbMatchRow>(
        'SELECT id, current_map, round FROM matches WHERE slug = ?',
        [slug]
      )
    : null;
  if (match) {
    matchId = match.id;
  }
  // The stored row decides; before it exists, the slot's round does.
  const round = match ? match.round : options.round;
  if (match?.current_map) {
    mapForRound = match.current_map;
  } else if (round) {
    // Fallback: get map from sequence
    const mapSequence = tournament.mapSequence || tournament.maps;
    if (round > 0 && round <= mapSequence.length) {
      mapForRound = mapSequence[round - 1];
    }
  }

  // Fallback to first map if not found
  if (!mapForRound) {
    const mapSequence = tournament.mapSequence || tournament.maps;
    mapForRound = mapSequence[0] || tournament.maps[0];
  }

  // Convert players
  const convertPlayersToPluginFormat = (playersJson: string): Record<string, string> => {
    try {
      // teams.players as the platform stored it over time (StoredConfigPlayers).
      const parsed = JSON.parse(playersJson || '{}') as StoredConfigPlayers;
      const result: Record<string, string> = {};

      const keys = Object.keys(parsed);
      if (keys.length > 0 && keys.every((k) => /^7656\d{13}$/.test(k))) {
        return parsed as Record<string, string>;
      }

      Object.values(parsed).forEach((player) => {
        if (
          player &&
          typeof player === 'object' &&
          typeof player.steamId === 'string' &&
          typeof player.name === 'string'
        ) {
          const typedPlayer = { steamId: player.steamId, name: player.name };
          result[typedPlayer.steamId] = typedPlayer.name;
        }
      });

      return result;
    } catch (e) {
      console.error('Failed to parse players JSON:', e);
      return {};
    }
  };

  const team1Players = team1 ? convertPlayersToPluginFormat(team1.players) : {};
  const team2Players = team2 ? convertPlayersToPluginFormat(team2.players) : {};
  const team1Count = Object.keys(team1Players).length;
  const team2Count = Object.keys(team2Players).length;

  // Shuffle tournaments: BO1, single map, random side, no veto
  const maplist = mapForRound ? [mapForRound] : null;
  const map_sides: Array<'team1_ct' | 'team2_ct'> = [Math.random() > 0.5 ? 'team1_ct' : 'team2_ct'];

  const rules = await shuffleRules(tournament, slug, resolveMaxRounds(tournament));

  // For shuffle we want players_per_team to reflect the configured teamSize
  // (e.g. 2 for 2v2) so the plugin's ready logic is correct. Fall back to the
  // actual player counts when teamSize is not defined.
  const playersPerTeam =
    typeof tournament.teamSize === 'number' && tournament.teamSize > 0
      ? tournament.teamSize
      : Math.max(team1Count, team2Count, 1);

  const config: MatchConfig = {
    // MatchZy Enhanced expects matchid to be an integer; use the numeric DB id when available.
    // Fall back to 0 only if the match row is unexpectedly missing.
    matchid: matchId ?? 0,
    num_maps: 1, // Shuffle tournaments are always BO1
    players_per_team: playersPerTeam,
    // Require a full team to be ready before going live; for example, 2/2 in 2v2.
    min_players_to_ready: playersPerTeam,

    // Shuffle: no veto, fixed map, random side
    maplist,
    map_sides,

    ...rules,

    spectators: { players: {} },

    // Expected players are purely informational for our own UIs. MatchZy Enhanced uses
    // players_per_team + min_players_to_ready as the authoritative values.
    expected_players_total: playersPerTeam * 2,
    expected_players_team1: playersPerTeam,
    expected_players_team2: playersPerTeam,
    team1: team1
      ? {
          id: team1.id,
          name: team1.name,
          tag: team1.tag || team1.name.substring(0, 4).toUpperCase(),
          players: team1Players,
          series_score: 0,
        }
      : { name: 'TBD', tag: 'TBD', players: {}, series_score: 0 },
    team2: team2
      ? {
          id: team2.id,
          name: team2.name,
          tag: team2.tag || team2.name.substring(0, 4).toUpperCase(),
          players: team2Players,
          series_score: 0,
        }
      : { name: 'TBD', tag: 'TBD', players: {}, series_score: 0 },
  };

  log.debug('Shuffle match config generated', {
    matchSlug: slug,
    map: mapForRound,
    team1: config.team1.name,
    team2: config.team2.name,
    maxRounds: rules.maxRounds,
    cvars: rules.cvars,
    atProfile: 'shuffle',
  });

  return config;
}

/** The tournament's own match rules, else matchmaking's, as cvars. */
async function tournamentRuleCvars(
  cs2: Cs2TournamentSettings | undefined
): Promise<Record<string, string | number>> {
  return matchRuleCvars(
    parseMatchRules(cs2?.matchRules ?? (await db.getAppSettingAsync(MM_MATCH_RULES)))
  );
}

/**
 * The rules every match of a shuffle tournament plays by, generated or made by
 * hand (`POST /api/tournament/:id/manual-matches`): the round limit, overtime,
 * the tournament's own rules, GOTV, simulation and the admins.
 */
async function shuffleRules(
  tournament: TournamentResponse,
  slug: string | undefined,
  maxRounds: number
): Promise<Partial<MatchConfig>> {
  const cs2 = storedCs2Settings(tournament.settings);
  const fillBots = cs2?.fillTeamsWithBots === true;
  const simulation = !fillBots && (await getSimulationFlag());

  // Global admins always have in-game admin rights.
  let admins: string[] = [];
  try {
    const rows = await db.queryAsync<{ id: string }>('SELECT id FROM players WHERE is_admin = 1');
    admins = Array.isArray(rows) ? rows.map((row) => row.id) : [];
  } catch (e) {
    log.warn('Failed to attach admins to shuffle match config', e as Error);
  }

  return {
    // A wingman tournament (settings.cs2.mapMode) runs CS2's wingman mode.
    wingman: cs2?.mapMode === 'wingman',
    // Overtime goes in the fields below, not as mp_overtime_* cvars.
    cvars: {
      ...(await tournamentRuleCvars(cs2)),
      mp_maxrounds: maxRounds,
      ...(await pluginConfigService.generateAtEnhancedCvars('shuffle')),
      // Simulated matches: short SourceTV delay so the demo stops and uploads quickly.
      ...simulationTvCvars(simulation),
      // GOTV: the delay, the seats, this match's password, insecure observers (gotv.ts).
      ...(slug
        ? await gotvCvars(slug, {
            simulation,
            onStage: await onStage(slug),
            broadcast: cs2?.broadcast,
          })
        : {}),
    },
    maxRounds,
    overtimeMode: tournament.overtimeMode,
    overtimeSegments: tournament.overtimeSegments,
    ...(fillBots ? { bot_fill: true } : {}),
    ...(cs2?.esportsMode === true ? { esports: true } : {}),
    ...ruleFields(cs2),
    simulation,
    simulation_timescale: simulation ? await getSimulationTimescale() : undefined,
    admins,
  };
}

// ---------------------------------------------------------------------------
// Standalone (manual) matches
// ---------------------------------------------------------------------------

/**
 * The config stored for a new standalone match: the admin's MatchZy Enhanced config
 * from the "Create manual match" modal, with the instance-wide rules applied
 * (simulation mode, the primary tournament's round limit, the default MatchZy Enhanced
 * Enhanced cvars and the admin list), so manual matches behave like
 * tournament-generated ones.
 *
 * `rulesFrom`: the shuffle tournament a hand-made match belongs to. It plays by
 * that tournament's rules, with its own `maxRounds` when it has one (#1726).
 */
export async function buildStandaloneMatchConfig(
  slug: string,
  input: Partial<MatchConfig>,
  defaults: TournamentResponse | null,
  rulesFrom: TournamentResponse | null = null
): Promise<MatchConfig> {
  if (rulesFrom) {
    const rules = await shuffleRules(
      rulesFrom,
      slug,
      input.maxRounds ?? resolveMaxRounds(rulesFrom)
    );
    return { ...input, ...rules } as MatchConfig;
  }

  const config = { ...input } as MatchConfig;

  try {
    // Apply global simulation mode (development only, mirrors generateMatchConfig).
    const simulationEnabled = await settingsService.isSimulationModeEnabled();
    if (simulationEnabled) {
      const timescale = await settingsService.getSimulationTimescale();
      config.simulation = true;
      config.simulation_timescale = timescale;
    } else {
      // Explicitly clear simulation flags for manual matches when simulation mode is off.
      config.simulation = false;
      config.simulation_timescale = undefined;
    }

    // Respect a manually provided mp_maxrounds from the match config when present.
    const hasManualMaxRounds =
      typeof config.cvars?.mp_maxrounds === 'number' &&
      Number.isFinite(config.cvars.mp_maxrounds) &&
      config.cvars.mp_maxrounds > 0;

    // Apply mp_maxrounds from the defaults tournament's maxRounds (the caller
    // picks it) only when the manual match config did not already specify a
    // value. This keeps the manual match modal's "Max rounds" field
    // authoritative while still providing a sensible default that mirrors
    // tournament-generated matches.
    // A maxRounds on the match config itself (the API / manual match) wins over the tournament
    // fallback too: a standalone match with maxRounds 8 got mp_maxrounds 4 from the running
    // tournament, and the server played 4.
    const configMaxRounds =
      typeof config.maxRounds === 'number' &&
      Number.isFinite(config.maxRounds) &&
      config.maxRounds > 0
        ? Math.floor(config.maxRounds)
        : null;
    if (!hasManualMaxRounds && configMaxRounds !== null) {
      config.cvars = { ...(config.cvars || {}), mp_maxrounds: configMaxRounds };
    } else if (!hasManualMaxRounds && defaults) {
      config.cvars = {
        ...(config.cvars || {}),
        mp_maxrounds: resolveMaxRounds(defaults),
      };
    }

    // Apply MatchZy Enhanced v1.3.0 cvars for manual matches.
    // Use the 'default' profile (safe, permissive settings) unless the config
    // already includes specific MatchZy Enhanced cvars (allowing customization).
    const hasAtEnhancedCvars =
      config.cvars &&
      ('at_autoready_enabled' in config.cvars ||
        'at_gg_enabled' in config.cvars ||
        'at_ffw_enabled' in config.cvars);

    if (!hasAtEnhancedCvars) {
      const atEnhancedCvars = pluginConfigService.getDefaultAtEnhancedCvars();
      config.cvars = {
        ...(config.cvars || {}),
        ...atEnhancedCvars,
      };
      log.debug('Applied default MatchZy Enhanced cvars to manual match', {
        matchSlug: slug,
      });
    }
  } catch (simError) {
    log.warn(
      'Failed to apply simulation / round-limit settings to manual match config',
      simError as Error
    );
  }

  // Always attach current admin Steam64 IDs to manual match configs so they
  // have in‑game admin rights just like tournament-generated matches.
  try {
    const adminRows = await db.queryAsync<{ id: string }>(
      'SELECT id FROM players WHERE is_admin = 1'
    );
    config.admins = Array.isArray(adminRows) ? adminRows.map((row) => row.id) : [];
  } catch (e) {
    log.warn('Failed to attach admins to manual match config', e as Error);
  }

  return config;
}

/** Player lists in stored manual configs: a steamId -> name map, or the modal's array. */
function normalizeManualPlayers(value: StoredConfigPlayers | undefined): MatchPlayer {
  if (!value) return {};

  // Case 1: already a map of steamId -> name
  if (typeof value === 'object' && !Array.isArray(value)) {
    const result: MatchPlayer = {};
    for (const [steamId, name] of Object.entries(value)) {
      if (typeof name === 'string') {
        result[steamId] = name;
      }
    }
    return result;
  }

  // Case 2: array of { steamid/name } objects from the manual match modal
  if (Array.isArray(value)) {
    const result: MatchPlayer = {};
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const steamid = entry.steamid || entry.steamId;
      const name = typeof entry.name === 'string' ? entry.name : undefined;
      if (steamid && name) {
        result[steamid] = name;
      }
    }
    return result;
  }

  // Fallback: unknown shape
  return {};
}

/**
 * The config served to MatchZy Enhanced for a standalone match (round 0): the stored
 * config, not a tournament-backed rebuild, so admins can run ad hoc matches
 * independent from the bracket. Fills in the fields MatchZy Enhanced requires.
 *
 * Returns null when the match does not exist.
 */
export async function serveStandaloneMatchConfig(slug: string): Promise<MatchConfig | null> {
  const match = await db.queryOneAsync<DbMatchRow>(
    'SELECT id, config FROM matches WHERE slug = ?',
    [slug]
  );
  if (!match) return null;

  let storedConfig: Partial<MatchConfig> = {};
  try {
    storedConfig = match.config ? (JSON.parse(match.config) as Partial<MatchConfig>) : {};
  } catch (e) {
    console.error('Failed to parse stored match config for manual match', e);
    storedConfig = {};
  }

  // Put on stage after it was made: every GOTV seat.
  const cvars = storedConfig.cvars;
  const stageSeats = cvars?.tv_maxclients !== undefined && (await onStage(slug));

  // Ensure required fields for MatchZy Enhanced are present.
  return {
    ...storedConfig,
    ...(stageSeats ? { cvars: { ...cvars, tv_maxclients: 128 } } : {}),
    matchid: match.id,
    players_per_team:
      typeof storedConfig.players_per_team === 'number' && storedConfig.players_per_team > 0
        ? storedConfig.players_per_team
        : 5,
    num_maps:
      typeof storedConfig.num_maps === 'number' && storedConfig.num_maps > 0
        ? storedConfig.num_maps
        : Array.isArray(storedConfig.maplist) && storedConfig.maplist.length > 0
          ? storedConfig.maplist.length
          : 1,
    maplist: storedConfig.maplist ?? null,
    spectators: {
      players: normalizeManualPlayers(storedConfig.spectators?.players),
    },
    team1:
      storedConfig.team1 && storedConfig.team1.name
        ? {
            ...storedConfig.team1,
            players: normalizeManualPlayers(
              (storedConfig.team1 as { players?: StoredConfigPlayers } | undefined)?.players
            ),
          }
        : {
            name: 'Team 1',
            players: {},
          },
    team2:
      storedConfig.team2 && storedConfig.team2.name
        ? {
            ...storedConfig.team2,
            players: normalizeManualPlayers(
              (storedConfig.team2 as { players?: StoredConfigPlayers } | undefined)?.players
            ),
          }
        : {
            name: 'Team 2',
            players: {},
          },
  };
}

/**
 * `count` maps from `pool` for a match without a veto: a shuffle seeded by
 * `seed` (the match slug), so every read of the config draws the same maps.
 * A pool smaller than the series repeats maps.
 */
export function drawMaps(pool: readonly string[], count: number, seed: string): string[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  const next = () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
    return (h ^= h >>> 16) / 4294967296;
  };
  const order = [...pool];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return Array.from({ length: count }, (_, i) => order[i % order.length]);
}
