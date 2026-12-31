import { logoUrl } from '../services/teamSelfService';
import { randomBytes } from 'crypto';
import type { SqlValue } from '../config/database';
import type { Untrusted } from '../utils/untrusted';
/**
 * Players API Routes
 * Handles player CRUD operations and bulk import
 */

import type { Request, Response } from 'express';
import { Router } from 'express';
import {
  playerService,
  InvalidDiscordIdError,
  PlayerExistsError,
  type CreatePlayerInput,
  type UpdatePlayerInput,
} from '../services/playerService';
import { abbreviateId, isValidDiscordId, parseDiscordIdEdit } from '../utils/discordId';
import { getRatingHistory } from '../services/ratingService';
import { matchmakingService } from '../services/matchmaking/matchmakingService';
import { MAX_DISPLAY_ELO, MIN_DISPLAY_ELO } from '../utils/ratingMath';
import { steamService } from '../services/steamService';
import { requireAuth, requireIntegratorAuth, requestActorId } from '../middleware/auth';
import { bulkRemovesEveryAdmin, removesLastAdmin } from '../utils/adminRules';
import { log } from '../utils/logger';
import { db } from '../config/database';
import { playerConnectionService } from '../services/playerConnectionService';
import type { NormalizedServerPlayer } from '../utils/playerTransform';
import { teamService } from '../services/teamService';
import { teamMembers } from '../services/teamMembers';
import { matchLiveStatsService } from '../services/matchLiveStatsService';
import type { DbMatchRow } from '../types/database.types';
import { getMapResults } from '../services/matchMapResultService';
import { currentMatchConfig, describeMatch, describedPlayers } from '../utils/matchIntegration';
import { generateAvatarSvg } from '../generation/avatar';
import { getEffectiveViewerSteamId, resolveViewerIdentity } from '../utils/viewerIdentity';
import { getIntegration, integrationForMatch } from '../integrations/registry';
import { DEFAULT_GAME } from '../integrations/types';
import { XP } from '../services/matchmaking/progression';

import {
  banPlayer,
  deletePlayer,
  ModerationError,
  moderationOf,
  unbanPlayer,
} from '../services/playerModeration';
import type { Actor } from '../services/matchHolds';
import { PresetAccountError, presetAccounts } from '../services/gameAccounts';
import { CURRENT_MATCH_ORDER, CURRENT_MATCH_TOURNAMENT_JOIN } from '../utils/currentMatchOrder';

function actorOf(req: Request): Actor {
  const id = requestActorId(req) ?? 'admin';
  return { userId: id, name: id };
}

const router = Router();

/**
 * Deleted and banned players: their public pages show only who they are.
 * GET /:playerId and /summary answer a stub ({ id, name, avatar, deleted |
 * banned, restricted }); their matches, rating history, team and current
 * match answer 404 with `restricted`. Admin routes (writes, the admin list)
 * are not affected.
 */
const RESTRICTED_SUBPATHS = new Set([
  '',
  'summary',
  'team',
  'current-match',
  'rating-history',
  'matches',
]);
router.param('playerId', async (req: Request, res: Response, next, playerId: string) => {
  if (req.method !== 'GET') return next();
  const sub = req.path.split('/').filter(Boolean).slice(1).join('/');
  if (!RESTRICTED_SUBPATHS.has(sub)) return next();
  try {
    const state = await moderationOf(playerId);
    if (!state.deleted && !state.banned) return next();
    const player = await playerService.getPlayerById(playerId);
    if (!player) return next();
    const stub = {
      id: player.id,
      name: player.name,
      avatar: `/api/players/${encodeURIComponent(player.id)}/avatar.svg`,
      ...(state.deleted ? { deleted: true } : { banned: true }),
      restricted: true,
    };
    if (sub === '' || sub === 'summary')
      return res.json({ success: true, player: stub, restricted: true });
    return res
      .status(404)
      .json({ success: false, error: 'Not shown for this player', restricted: true });
  } catch {
    return next();
  }
});

// ============================================================================
// PUBLIC ROUTES (no authentication required)
// ============================================================================

/**
 * @openapi
 * /api/players/presence:
 *   get:
 *     tags: [Players]
 *     summary: What players are doing now (online, away, searching, playing)
 *     description: For player names anywhere on the site. Up to 100 ids, comma-separated.
 *     parameters:
 *       - { in: query, name: ids, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "`presence`: { [playerId]: { online, status, activity } }; `status` is online, away or offline. Live changes: socket event `presence:update` { playerId, status } after `presence:subscribe`." }
 *       400: { description: No ids }
 */
router.get('/presence', async (req: Request, res: Response) => {
  try {
    const ids = String(req.query.ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z0-9_:.-]{1,64}$/.test(s));
    if (ids.length === 0) return res.status(400).json({ success: false, error: 'ids is required' });
    const { presenceOf } = await import('../services/presenceService');
    const presence = Object.fromEntries(await presenceOf(ids));
    return res.json({ success: true, presence });
  } catch (error) {
    log.error('Failed to read presence', error as Error);
    return res.status(500).json({ success: false, error: 'Failed to read presence' });
  }
});

/**
 * GET /api/players/find
 * Find player by Steam URL or Steam ID (public)
 * NOTE: This route must come before /:playerId to avoid route conflicts
 */
router.get('/find', async (req: Request, res: Response) => {
  try {
    const { query, steamId } = req.query;

    // Support both 'query' and 'steamId' parameters for backward compatibility
    const searchQuery = (query || steamId) as string;

    if (!searchQuery || typeof searchQuery !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Missing query or steamId parameter',
      });
    }

    // Extract Steam ID from various formats
    let resolvedSteamId: string | null = null;
    const steamApiAvailable = await steamService.isAvailable();

    // Direct Steam ID (64-bit)
    if (/^7656\d{13}$/.test(searchQuery)) {
      resolvedSteamId = searchQuery;
    }
    // Steam profile URL
    else if (searchQuery.includes('steamcommunity.com')) {
      // Extract from URL: https://steamcommunity.com/profiles/76561198012345678
      const profileMatch = searchQuery.match(/\/profiles\/(\d+)/);
      if (profileMatch) {
        resolvedSteamId = profileMatch[1];
      }
      // Extract from vanity URL: https://steamcommunity.com/id/username
      // Try to resolve via Steam API if available
      else if (searchQuery.includes('/id/')) {
        try {
          if (steamApiAvailable) {
            const resolvedId = await steamService.resolveSteamId(searchQuery);
            if (resolvedId) {
              resolvedSteamId = resolvedId;
            }
          }
        } catch (error) {
          log.debug(
            `Failed to resolve vanity URL: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    }
    // Try to resolve as vanity URL/ID if Steam API is available
    else if (steamApiAvailable) {
      try {
        const resolvedId = await steamService.resolveSteamId(searchQuery);
        if (resolvedId) {
          resolvedSteamId = resolvedId;
        }
      } catch (error) {
        log.debug(
          `Failed to resolve Steam input: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    if (resolvedSteamId) {
      const player = await playerService.getPlayerById(resolvedSteamId);
      if (player) {
        return res.json({
          success: true,
          players: [player],
        });
      }
    }

    // Fallback: search by name
    const players = await playerService.searchPlayers(searchQuery, 10);
    if (players.length === 1) {
      return res.json({
        success: true,
        players: [players[0]],
      });
    } else if (players.length > 1) {
      return res.json({
        success: true,
        players, // Return multiple results
        message: 'Multiple players found',
      });
    }

    // No players found - provide clearer errors for vanity URLs vs general search
    if (!steamApiAvailable && searchQuery.includes('steamcommunity.com')) {
      log.debug('Steam API not configured, cannot resolve vanity URL in /api/players/find');
      return res.json({
        success: false,
        error:
          'Steam API is not configured, so Steam vanity URLs cannot be resolved. Enter a Steam ID64 instead, or ask an admin to set the Steam Web API key on the Settings page.',
        steamApiConfigured: false,
      });
    }

    return res.json({
      success: false,
      error: 'Player not found',
      steamApiConfigured: steamApiAvailable,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error finding player', { error, query: req.query.query });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/public-selection
 * Lightweight player list for public selection/autocomplete (no auth required)
 */
router.get('/public-selection', async (_req: Request, res: Response) => {
  try {
    const players = await playerService.getAllPlayers();
    // Each player's teams (by the teams' rosters), for the Players directory.
    const teamsOf = new Map<string, Array<{ id: string; name: string }>>();
    const teams = await db.queryAsync<{ id: string; name: string; players: string | null }>(
      'SELECT id, name, players FROM teams'
    );
    for (const team of teams) {
      for (const steamId of new Set((team.players ?? '').match(/\d{15,20}/g) ?? [])) {
        teamsOf.set(steamId, [...(teamsOf.get(steamId) ?? []), { id: team.id, name: team.name }]);
      }
    }

    // Return only the fields needed for public selection/autocomplete
    const simplifiedPlayers = players.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      currentElo: p.currentElo,
      // For the public Players page (sort by matches / newest).
      matchCount: p.matchCount,
      createdAt: p.createdAt,
      isAdmin: p.isAdmin,
      teams: teamsOf.get(p.id) ?? [],
    }));

    return res.json({
      success: true,
      count: simplifiedPlayers.length,
      players: simplifiedPlayers,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching public player selection list', { error });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/selection
 * Get players for selection modal (with team membership status)
 *
 * NOTE: Declared before any /:playerId routes so that the literal segment
 * "selection" is not treated as a dynamic :playerId by the parameterized
 * handlers below. Access is restricted to admins via requireAuth.
 */
router.get('/selection', requireAuth, async (req: Request, res: Response) => {
  try {
    const { teamId } = req.query;
    const players = await playerService.getAllPlayers();

    // If teamId provided, mark which players are already in that team
    let teamPlayerIds: string[] = [];
    if (teamId && typeof teamId === 'string') {
      const team = await db.queryOneAsync<{ players: string }>(
        'SELECT players FROM teams WHERE id = ?',
        [teamId]
      );
      if (team) {
        const teamPlayers = JSON.parse(team.players) as Array<{ steamId: string }>;
        teamPlayerIds = teamPlayers.map((p) => p.steamId);
      }
    }

    const playersWithStatus = players.map((p) => ({
      ...p,
      inTeam: teamPlayerIds.includes(p.id),
    }));

    return res.json({
      success: true,
      players: playersWithStatus,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching players for selection', { error });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/:playerId/team
 * Resolve the team a player belongs to (public).
 *
 * Used by the public player page's team chip ("Nordlys · captain") even when
 * the player has no current/upcoming match. `role` is the player's role in it,
 * or null when `team_members` has no row for them. `?for=profile`: the team the
 * player chose to show (PUT /me/shown-team) while they are still on it, else
 * the same as without it (the most recently changed team they are on).
 */
router.get('/:playerId/team', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;

    // Ensure player exists (consistent with other public player endpoints)
    const player = await playerService.getPlayerById(playerId);
    if (!player) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    const likeParam = `%${playerId}%`;

    // Prefilter: string LIKE on JSON column, then verify by parsing to avoid false positives.
    const rows = await db.queryAsync<{
      id: string;
      name: string;
      tag: string | null;
      players: string;
      created_at: number;
      updated_at: number | null;
    }>(
      `SELECT id, name, tag, players, created_at, updated_at
       FROM teams
       WHERE players LIKE ? ESCAPE '\\'
       ORDER BY COALESCE(updated_at, created_at) DESC`,
      [likeParam]
    );

    const parsePlayers = (
      playersJson: string
    ): Array<{ steamId: string; name: string; avatar?: string }> => {
      try {
        const parsed = JSON.parse(playersJson) as Untrusted;
        if (!parsed) return [];

        // Canonical format: Player[]
        if (Array.isArray(parsed)) {
          return parsed
            .map((p) => {
              if (!p || typeof p !== 'object') return null;
              const anyP = p as { steamId?: Untrusted; name?: Untrusted; avatar?: Untrusted };
              if (typeof anyP.steamId !== 'string' || typeof anyP.name !== 'string') return null;
              const base: { steamId: string; name: string; avatar?: string } = {
                steamId: anyP.steamId,
                name: anyP.name,
              };
              if (typeof anyP.avatar === 'string') {
                base.avatar = anyP.avatar;
              }
              return base;
            })
            .filter((p): p is { steamId: string; name: string; avatar?: string } => !!p);
        }

        // Legacy formats:
        // - Object map { idx: { steamId, name, avatar? } }
        // - Object map { steamId: name }
        if (typeof parsed === 'object') {
          const record = parsed as Record<string, Untrusted>;

          // Old: { steamId: name }
          const fromEntries = Object.entries(record)
            .map(([k, v]) => {
              if (typeof v === 'string' && k.trim().length > 0) {
                return { steamId: k, name: v };
              }
              return null;
            })
            .filter((p): p is { steamId: string; name: string } => !!p);
          if (fromEntries.length > 0) return fromEntries;

          // New-ish map: { idx: { steamId, name, avatar? } }
          return Object.values(record)
            .map((v) => {
              if (!v || typeof v !== 'object') return null;
              const anyV = v as { steamId?: Untrusted; name?: Untrusted; avatar?: Untrusted };
              if (typeof anyV.steamId !== 'string' || typeof anyV.name !== 'string') return null;
              const base: { steamId: string; name: string; avatar?: string } = {
                steamId: anyV.steamId,
                name: anyV.name,
              };
              if (typeof anyV.avatar === 'string') {
                base.avatar = anyV.avatar;
              }
              return base;
            })
            .filter((p): p is { steamId: string; name: string; avatar?: string } => !!p);
        }
      } catch {
        // ignore parse errors, treat as empty
      }
      return [];
    };

    const onIt = (team: { players: string }) =>
      parsePlayers(team.players).some((p) => p.steamId === playerId);
    const chosen =
      req.query.for === 'profile'
        ? (
            await db.queryOneAsync<{ shown_team_id: string | null }>(
              'SELECT shown_team_id FROM players WHERE id = ?',
              [playerId]
            )
          )?.shown_team_id
        : null;
    const matching = rows.find((team) => team.id === chosen && onIt(team)) ?? rows.find(onIt);

    if (!matching) {
      return res.json({
        success: true,
        team: null,
      });
    }

    // The player's role in it (captain or member), for the profile's team chip.
    const account = await db.queryOneAsync<{ uid: string }>(
      'SELECT uid FROM players WHERE id = ?',
      [playerId]
    );
    const role = account ? await teamMembers.roleFor(matching.id, String(account.uid)) : null;

    return res.json({
      success: true,
      team: {
        id: matching.id,
        name: matching.name,
        tag: matching.tag ?? undefined,
        players: parsePlayers(matching.players),
        role,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error resolving player team', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * Where the signed-in player's match lives, for `/match/now`: a tournament or
 * hand-made match in its match room (`/match/<slug>`), a matchmaking match in
 * its lobby. With no match coming up, a tournament they are still in (its
 * Overview says what is next), else nothing.
 */
/**
 * A match's config names its players as `"<steam id>": "<name>"` in each
 * team's players; the same id elsewhere in it (`admins`, coaches) is not a
 * player. The queries below match `"<id>":` only (an admin who runs the site
 * was sent to a bots' match as "your match").
 */
export async function matchNowPath(steamId: string): Promise<string | null> {
  const like = `%${steamId}%`;
  const match = await db.queryOneAsync<{
    slug: string;
    source: string | null;
    round: number;
    tournament_id: number | null;
    team1_id: string | null;
    team2_id: string | null;
    in_team2: boolean;
  }>(
    `SELECT m.slug, m.source, m.round, m.tournament_id, m.team1_id, m.team2_id,
            (t2.players LIKE ? ESCAPE '\\') AS in_team2
       FROM matches m
       LEFT JOIN teams t1 ON m.team1_id = t1.id
       LEFT JOIN teams t2 ON m.team2_id = t2.id
       ${CURRENT_MATCH_TOURNAMENT_JOIN}
      WHERE m.status IN ('pending', 'ready', 'loaded', 'live')
        AND ((t1.players LIKE ? ESCAPE '\\') OR (t2.players LIKE ? ESCAPE '\\') OR (m.config LIKE ('%"' || TRIM(BOTH '%' FROM ?) || '":%')))
      ORDER BY ${CURRENT_MATCH_ORDER}
      LIMIT 1`,
    [like, like, like, like]
  );
  if (match) {
    if (match.source === 'matchmaking') {
      const lobby = await db.queryOneAsync<{ id: string }>(
        'SELECT id FROM mm_lobbies WHERE match_slug = ?',
        [match.slug]
      );
      return lobby ? `/play/${lobby.id}` : '/play';
    }
    return `/match/${encodeURIComponent(match.slug)}`;
  }
  // Between matches of a tournament still running: its Overview shows what comes next.
  const running = await db.queryOneAsync<{ id: number }>(
    `SELECT DISTINCT t.id FROM tournament t
       JOIN matches m ON m.tournament_id = t.id
       LEFT JOIN teams t1 ON m.team1_id = t1.id
       LEFT JOIN teams t2 ON m.team2_id = t2.id
      WHERE t.status = 'in_progress' AND m.round > 0
        AND ((t1.players LIKE ? ESCAPE '\\') OR (t2.players LIKE ? ESCAPE '\\'))
      ORDER BY t.id DESC LIMIT 1`,
    [like, like]
  );
  return running ? `/tournament/${running.id}` : null;
}

/**
 * GET /api/players/me/match-now
 * Where `/match/now` sends the signed-in player: `{ path }`, null with no match.
 */
router.get('/me/match-now', async (req: Request, res: Response) => {
  try {
    const steamId = await getEffectiveViewerSteamId(req);
    if (!steamId) return res.status(401).json({ success: false, error: 'Sign in first' });
    return res.json({ success: true, path: await matchNowPath(steamId) });
  } catch (error) {
    log.error("Failed to find the player's match for /me/match-now", error as Error);
    return res.status(500).json({ success: false, error: 'Failed to find your match' });
  }
});

/**
 * GET /api/players/me/match-status
 * Lightweight status for the navbar CTA: "YOUR TURN IN VETO", "Match ready", etc.
 * Requires player_steam_id cookie (Steam sign-in). Returns status, matchSlug, and a label key.
 */
router.get('/me/match-status', async (req: Request, res: Response) => {
  try {
    // Honour admin impersonation so the navbar CTA reflects the player being
    // impersonated, not the admin doing the impersonating.
    const steamId = await getEffectiveViewerSteamId(req);
    if (!steamId) {
      return res.json({
        success: true,
        status: 'none',
        matchSlug: null,
        label: null,
      });
    }

    const player = await playerService.getPlayerById(steamId);
    if (!player) {
      return res.json({
        success: true,
        status: 'none',
        matchSlug: null,
        label: null,
      });
    }

    const likeParam = `%${steamId}%`;

    let match = await db.queryOneAsync<
      DbMatchRow & { team1_players?: string | null; team2_players?: string | null }
    >(
      `SELECT m.id, m.slug, m.status, m.config, m.veto_state, m.held_until, m.team1_id, m.team2_id,
              m.round, m.tournament_id,
              t1.players as team1_players, t2.players as team2_players
       FROM matches m
       LEFT JOIN teams t1 ON m.team1_id = t1.id
       LEFT JOIN teams t2 ON m.team2_id = t2.id
       WHERE m.status IN ('loaded', 'live')
         AND (
           (t1.players LIKE ? ESCAPE '\\')
           OR (t2.players LIKE ? ESCAPE '\\')
           OR (m.config LIKE ('%"' || TRIM(BOTH '%' FROM ?) || '":%'))
         )
       ORDER BY m.loaded_at DESC
       LIMIT 1`,
      [likeParam, likeParam, likeParam]
    );

    if (!match) {
      match = await db.queryOneAsync<
        DbMatchRow & { team1_players?: string | null; team2_players?: string | null }
      >(
        `SELECT m.id, m.slug, m.status, m.config, m.veto_state, m.held_until, m.team1_id, m.team2_id,
                m.round, m.tournament_id,
                t1.players as team1_players, t2.players as team2_players
         FROM matches m
         LEFT JOIN teams t1 ON m.team1_id = t1.id
         LEFT JOIN teams t2 ON m.team2_id = t2.id
         ${CURRENT_MATCH_TOURNAMENT_JOIN}
         WHERE m.status IN ('pending', 'ready')
           AND (
             (t1.players LIKE ? ESCAPE '\\')
             OR (t2.players LIKE ? ESCAPE '\\')
             OR (m.config LIKE ('%"' || TRIM(BOTH '%' FROM ?) || '":%'))
           )
         ORDER BY ${CURRENT_MATCH_ORDER}
         LIMIT 1`,
        [likeParam, likeParam, likeParam]
      );
    }

    if (!match) {
      return res.json({
        success: true,
        status: 'none',
        matchSlug: null,
        label: null,
      });
    }

    const description = describeMatch(match);
    // "Team A vs Team B" for the navbar toast; null when the config names no teams.
    const matchName =
      description.team1.name && description.team2.name
        ? `${description.team1.name} vs ${description.team2.name}`
        : null;
    const t1 = describedPlayers(description.team1);
    const t2 = describedPlayers(description.team2);
    const in1 = t1.some((p) => p.steamid === steamId);
    const in2 = t2.some((p) => p.steamid === steamId);
    const team1Json = (match.team1_players ?? '') as string;
    const team2Json = (match.team2_players ?? '') as string;
    const in1Json = team1Json.includes(steamId);
    const in2Json = team2Json.includes(steamId);
    const isTeam1 = in1 || (in1Json && !in2Json) || (!in2 && !in2Json);

    // Your team against theirs, with logos: the next-match dialog shows the matchup.
    const logos = await db.queryAsync<{ id: string; logo_updated_at: number | null }>(
      'SELECT id, logo_updated_at FROM teams WHERE id IN (?, ?)',
      [match.team1_id ?? '', match.team2_id ?? '']
    );
    const sideOf = (side: 'team1' | 'team2') => {
      const id = side === 'team1' ? match!.team1_id : match!.team2_id;
      const d = side === 'team1' ? description.team1 : description.team2;
      const row = logos.find((l) => l.id === id);
      return {
        name: d.name ?? null,
        tag: (d as { tag?: string | null }).tag ?? null,
        logoUrl: id && row ? logoUrl(id, row.logo_updated_at) : null,
      };
    };
    const matchup = {
      you: sideOf(isTeam1 ? 'team1' : 'team2'),
      opponent: sideOf(isTeam1 ? 'team2' : 'team1'),
    };

    if (!in1 && !in2 && !in1Json && !in2Json) {
      return res.json({
        success: true,
        status: 'none',
        matchSlug: null,
        label: null,
      });
    }

    // A match before its tournament starts, or still waiting for an opponent, has no veto or
    // server yet: the top bar shows nothing for it (it said "your turn in veto" before start).
    if (match.status === 'pending' || match.status === 'ready') {
      const tournament = match.tournament_id
        ? await db.queryOneAsync<{ status: string }>('SELECT status FROM tournament WHERE id = ?', [
            match.tournament_id,
          ])
        : null;
      const started = !match.tournament_id || tournament?.status === 'in_progress';
      if (!started || !match.team1_id || !match.team2_id) {
        return res.json({ success: true, status: 'none', matchSlug: null, label: null });
      }
    }

    const vetoState = match.veto_state
      ? (JSON.parse(match.veto_state) as {
          status?: string;
          currentTurn?: string;
          actions?: Array<{ team?: string }>;
        })
      : null;
    const vetoCompleted = vetoState?.status === 'completed';

    // Do NOT read currentTurn straight off veto_state: that row is only written
    // once the first action is submitted, so on step 1 it is NULL and the team
    // that has to act first would be told "waiting for veto" instead of
    // "your turn". The integration's preMatchTurn derives the opening step
    // from the configured veto order in that case.
    const currentTurn = vetoCompleted
      ? null
      : ((await integrationForMatch(match).preMatchTurn?.(match)) ?? null);

    if (['loaded', 'live'].includes(match.status)) {
      // On the server, or dropped off it (the site offers to reconnect).
      const connection = playerConnectionService.connectionOf(match.slug, steamId);
      return res.json({
        success: true,
        status: 'match_ready',
        matchSlug: match.slug,
        label: 'match_ready',
        connection: connection.state,
        droppedAt: connection.droppedAt,
        matchName,
        matchup,
      });
    }

    // A tournament without a veto (2v2, shuffle): the break and the wait are for the match, never
    // "waiting for veto" (the navbar said "Veto in 3:12" for a veto-off final, 2026-10-15).
    const tournamentSettings = match.tournament_id
      ? await db.queryOneAsync<{ settings: string | null }>(
          'SELECT settings FROM tournament WHERE id = ?',
          [match.tournament_id]
        )
      : null;
    let vetoOff = false;
    try {
      vetoOff = !(
        integrationForMatch(match).usesPreMatchPhase?.({
          settings: tournamentSettings?.settings ? JSON.parse(tournamentSettings.settings) : {},
        }) ?? true
      );
    } catch {
      vetoOff = false;
    }

    // Held before its veto started (the break between a team's matches, or an
    // admin's hold): "the veto opens at …", with the time for a countdown.
    const heldUntil = Number((match as { held_until?: number | null }).held_until ?? 0);
    const vetoStarted = Array.isArray(vetoState?.actions) && vetoState.actions.length > 0;
    if (
      (match.status === 'pending' || match.status === 'ready') &&
      !vetoCompleted &&
      !vetoStarted &&
      heldUntil > Math.floor(Date.now() / 1000)
    ) {
      return res.json({
        success: true,
        status: 'veto_soon',
        matchSlug: match.slug,
        label: 'veto_soon',
        // No veto: the countdown is to the match itself.
        vetoOff,
        matchName,
        matchup,
        viewerTeam: isTeam1 ? 'team1' : 'team2',
        vetoActionCount: 0,
        lastVetoActionTeam: null,
        opensAt: new Date(heldUntil * 1000).toISOString(),
      });
    }

    // No veto, or its veto waits for a free server: the match waits for a server.
    const waitsForResource =
      integrationForMatch(match).preMatchWaitsForResource?.(match.slug) ?? false;
    if ((match.status === 'pending' || match.status === 'ready') && (vetoOff || waitsForResource)) {
      return res.json({
        success: true,
        status: 'waiting_server',
        matchSlug: match.slug,
        label: 'waiting_server',
        matchName,
        matchup,
      });
    }

    if ((match.status === 'pending' || match.status === 'ready') && !vetoCompleted) {
      const myTurn =
        currentTurn &&
        ((currentTurn === 'team1' && isTeam1) || (currentTurn === 'team2' && !isTeam1));
      // Who made the most recent veto move, so the navbar can tell "the
      // opponent made their choice" apart from the viewer's own action.
      const vetoActions = Array.isArray(vetoState?.actions) ? vetoState.actions : [];
      const lastTeam = vetoActions[vetoActions.length - 1]?.team;
      return res.json({
        success: true,
        status: myTurn ? 'your_turn_veto' : 'waiting_veto',
        matchSlug: match.slug,
        label: myTurn ? 'your_turn_veto' : 'waiting_veto',
        matchName,
        matchup,
        viewerTeam: isTeam1 ? 'team1' : 'team2',
        vetoActionCount: vetoActions.length,
        lastVetoActionTeam: lastTeam === 'team1' || lastTeam === 'team2' ? lastTeam : null,
      });
    }

    if ((match.status === 'pending' || match.status === 'ready') && vetoCompleted) {
      return res.json({
        success: true,
        status: 'waiting_server',
        matchSlug: match.slug,
        label: 'waiting_server',
        matchName,
        matchup,
      });
    }

    return res.json({
      success: true,
      status: 'match_ready',
      matchSlug: match.slug,
      label: 'match_ready',
      matchName,
      matchup,
    });
  } catch (e) {
    log.error('Failed to compute match status for /me/match-status', e as Error);
    return res.status(500).json({
      success: false,
      error: 'Failed to load match status',
    });
  }
});

// ----------------------------------------------------------------------------
// Player self-service: the signed-in player's own Discord ID
// ----------------------------------------------------------------------------

/**
 * Work out whose Discord ID a self-service request may touch, or answer it.
 *
 * Deliberately the REAL viewer (Passport session, or the signed
 * `player_steam_id` cookie), never the effective one, and never a Steam ID from
 * the URL or body: a player can only ever read or change their own. There is no
 * parameter to get wrong.
 *
 * An admin who is impersonating is refused outright rather than served either
 * identity. Acting on the impersonated player would let an admin quietly edit a
 * child's contact details through a page built for the player; acting on the
 * admin's own row while the UI shows someone else would be worse. Admins have
 * the Players page for this, which is the edit an audit would expect to find.
 *
 * These routes sit above `router.use(requireAuth)` because a normal player is
 * not an admin; they do their own authentication here. A service token carries
 * no Steam ID, so it gets 401 like any anonymous caller.
 */
async function resolveSelfServiceSteamId(req: Request, res: Response): Promise<string | null> {
  const identity = await resolveViewerIdentity(req);

  if (!identity.realSteamId) {
    res.status(401).json({ success: false, error: 'Sign in with Steam to manage your Discord ID' });
    return null;
  }

  if (identity.isImpersonating) {
    res.status(403).json({
      success: false,
      error:
        "You are impersonating a player. Admins edit a player's Discord ID on the Players page; " +
        'stop impersonating to manage your own.',
    });
    return null;
  }

  return identity.realSteamId;
}

/**
 * GET /api/players/me/discord-id
 * The signed-in player's own Discord ID (player session, not admin).
 */
router.get('/me/discord-id', async (req: Request, res: Response) => {
  try {
    const steamId = await resolveSelfServiceSteamId(req, res);
    if (!steamId) return;

    const discordId = await playerService.getDiscordId(steamId);
    if (discordId === undefined) {
      return res
        .status(404)
        .json({ success: false, error: 'No player record for this Steam account' });
    }

    const linked = await playerService.hasLinkedDiscord(steamId);
    return res.json({ success: true, steamId, discordId, linked });
  } catch (error) {
    log.error('Error reading own Discord ID', { error });
    return res.status(500).json({ success: false, error: 'Failed to load Discord ID' });
  }
});

/**
 * PUT /api/players/me/discord-id
 * Set (string) or clear (null / "") the signed-in player's own Discord ID.
 *
 * An explicit edit: it overwrites whatever is stored, including a value an
 * import filled in. That is the point — the player is the authority on their
 * own Discord account, and a later re-import will not undo this (imports never
 * overwrite).
 */
router.put('/me/discord-id', async (req: Request, res: Response) => {
  try {
    const steamId = await resolveSelfServiceSteamId(req, res);
    if (!steamId) return;

    const body = (req.body ?? {}) as { discordId?: Untrusted };
    if (!('discordId' in body)) {
      return res.status(400).json({
        success: false,
        error: 'discordId is required: a Discord user ID string, or null to remove it',
      });
    }

    const edit = parseDiscordIdEdit(body.discordId);
    if (edit.kind === 'invalid') {
      return res.status(400).json({ success: false, error: edit.error });
    }

    const updated = await playerService.updatePlayer(steamId, {
      discordId: edit.kind === 'set' ? edit.value : null,
    });
    if (!updated) {
      return res
        .status(404)
        .json({ success: false, error: 'No player record for this Steam account' });
    }

    const discordId = (await playerService.getDiscordId(steamId)) ?? null;
    log.info(
      `Player ${steamId} ${discordId ? `set their Discord ID to ${abbreviateId(discordId)}` : 'cleared their Discord ID'}`
    );
    return res.json({ success: true, steamId, discordId });
  } catch (error) {
    if (error instanceof InvalidDiscordIdError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    log.error('Error updating own Discord ID', { error });
    return res.status(500).json({ success: false, error: 'Failed to save Discord ID' });
  }
});

/**
 * @openapi
 * /api/players/me/shown-team:
 *   put:
 *     tags: [Players]
 *     summary: Choose which of your teams shows under your name on your profile
 *     description: A team the signed-in player is on, or null for the default (the team they were last active with).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { teamId: { type: string, nullable: true } } }
 *     responses:
 *       200: { description: "`shownTeamId`" }
 *       400: { description: Not a team the player is on }
 *       401: { description: Not signed in }
 */
router.put('/me/shown-team', async (req: Request, res: Response) => {
  try {
    const steamId = await resolveSelfServiceSteamId(req, res);
    if (!steamId) return;
    const teamId = (req.body as { teamId?: Untrusted } | undefined)?.teamId ?? null;
    if (teamId !== null && typeof teamId !== 'string') {
      return res.status(400).json({ success: false, error: 'teamId must be a team id or null' });
    }
    if (teamId) {
      const team = await db.queryOneAsync<{ players: string }>(
        'SELECT players FROM teams WHERE id = ?',
        [teamId]
      );
      let onIt = false;
      try {
        const list = JSON.parse(team?.players ?? '[]') as Array<{
          steamId?: string;
          steamid?: string;
        }>;
        onIt = Array.isArray(list) && list.some((p) => (p.steamId ?? p.steamid) === steamId);
      } catch {
        onIt = false;
      }
      if (!onIt) {
        return res
          .status(400)
          .json({ success: false, error: 'You can only show a team you are on' });
      }
    }
    await db.runAsync('UPDATE players SET shown_team_id = ? WHERE id = ?', [teamId, steamId]);
    return res.json({ success: true, shownTeamId: teamId });
  } catch (error) {
    log.error('Error saving the shown team', { error });
    return res.status(500).json({ success: false, error: 'Failed to save the team to show' });
  }
});

/**
 * GET /api/players/:playerId/current-match
 * Get the current or next match for a player (public)
 * This is primarily used for the public player page to show connect info
 */
router.get('/:playerId/current-match', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;

    // Ensure player exists
    const player = await playerService.getPlayerById(playerId);
    if (!player) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    const likeParam = `%${playerId}%`;

    // First look for an active match (loaded or live)
    let match = await db.queryOneAsync<
      DbMatchRow & {
        team1_name?: string;
        team1_tag?: string;
        team1_players?: string | null;
        team2_name?: string;
        team2_tag?: string;
        team2_players?: string | null;
        server_name?: string;
        server_host?: string;
        server_port?: number;
      }
    >(
      `SELECT 
        m.*,
        t1.name as team1_name, t1.tag as team1_tag, t1.players as team1_players,
        t2.name as team2_name, t2.tag as team2_tag, t2.players as team2_players,
        s.name as server_name, s.host as server_host, s.port as server_port
      FROM matches m
      LEFT JOIN teams t1 ON m.team1_id = t1.id
      LEFT JOIN teams t2 ON m.team2_id = t2.id
      LEFT JOIN cs2_servers s ON m.server_id = s.id
      WHERE m.status IN ('loaded', 'live')
        AND (
          (t1.players LIKE ? ESCAPE '\\')
          OR (t2.players LIKE ? ESCAPE '\\')
          OR (m.config LIKE ('%"' || TRIM(BOTH '%' FROM ?) || '":%'))
        )
      ORDER BY m.loaded_at DESC
      LIMIT 1`,
      [likeParam, likeParam, likeParam]
    );

    // If no active match, look for the next pending/ready match
    if (!match) {
      match = await db.queryOneAsync<
        DbMatchRow & {
          team1_name?: string;
          team1_tag?: string;
          team1_players?: string | null;
          team2_name?: string;
          team2_tag?: string;
          team2_players?: string | null;
          server_name?: string;
          server_host?: string;
          server_port?: number;
        }
      >(
        `SELECT 
          m.*,
          t1.name as team1_name, t1.tag as team1_tag, t1.players as team1_players,
          t2.name as team2_name, t2.tag as team2_tag, t2.players as team2_players,
          s.name as server_name, s.host as server_host, s.port as server_port
        FROM matches m
        LEFT JOIN teams t1 ON m.team1_id = t1.id
        LEFT JOIN teams t2 ON m.team2_id = t2.id
        LEFT JOIN cs2_servers s ON m.server_id = s.id
        ${CURRENT_MATCH_TOURNAMENT_JOIN}
        WHERE m.status IN ('pending', 'ready')
          AND (
            (t1.players LIKE ? ESCAPE '\\')
            OR (t2.players LIKE ? ESCAPE '\\')
            OR (m.config LIKE ('%"' || TRIM(BOTH '%' FROM ?) || '":%'))
          )
        ORDER BY ${CURRENT_MATCH_ORDER}
        LIMIT 1`,
        [likeParam, likeParam, likeParam]
      );
    }

    if (!match) {
      return res.json({
        success: true,
        player: {
          id: player.id,
          name: player.name,
          avatar: (player as { avatar_url?: string }).avatar_url,
        },
        hasMatch: false,
        message: 'No upcoming matches found',
      });
    }

    // Determine if this player is on team1 or team2 based on config players.
    // For bracket-managed matches (round >= 1) we rebuild the config on-demand
    // so team rosters always reflect the latest team membership instead of a
    // stale snapshot from bracket generation.
    // Manual/non-bracket matches keep their stored config as-is.
    const cfg = describeMatch({ game: match.game, config: await currentMatchConfig(match) });

    const normalizedTeam1Players = describedPlayers(cfg.team1);
    const normalizedTeam2Players = describedPlayers(cfg.team2);

    const isPlayerInTeam1 = normalizedTeam1Players.some((p) => p.steamid === playerId);
    const isPlayerInTeam2 = normalizedTeam2Players.some((p) => p.steamid === playerId);

    // Fallback to team players JSON if config is ambiguous
    const team1PlayersStr = match.team1_players || '';
    const team2PlayersStr = match.team2_players || '';
    const isInTeam1Json = team1PlayersStr.includes(playerId);
    const isInTeam2Json = team2PlayersStr.includes(playerId);

    const isPlayerOnTeam1 = isPlayerInTeam1 || (isInTeam1Json && !isInTeam2Json);
    const isPlayerOnTeam2 = isPlayerInTeam2 || (isInTeam2Json && !isInTeam1Json);

    // If the player cannot be found on either side (neither config nor team JSON),
    // treat this as a false positive from the broad SQL LIKE match (for example,
    // a shuffle tournament where the player is registered for the event but not
    // actually playing in this specific match). In that case, do NOT claim the
    // player has a current match.
    if (!isPlayerOnTeam1 && !isPlayerOnTeam2) {
      return res.json({
        success: true,
        player: {
          id: player.id,
          name: player.name,
          avatar: (player as { avatar_url?: string }).avatar_url,
        },
        hasMatch: false,
        message: 'No upcoming matches found',
      });
    }

    // At this point we know the player is on exactly one of the teams. Resolve
    // which side we should render from the player's perspective.
    let isTeam1: boolean;

    if (isPlayerOnTeam1 && !isPlayerOnTeam2) {
      isTeam1 = true;
    } else if (!isPlayerOnTeam1 && isPlayerOnTeam2) {
      isTeam1 = false;
    } else {
      // Extremely defensive fallback: if our checks disagree, default to team1.
      isTeam1 = true;
    }

    const isManualMatch = match.round === 0 && !match.team1_id && !match.team2_id;
    const t1Name = match.team1_name ?? (cfg.team1.name || undefined);
    const t2Name = match.team2_name ?? (cfg.team2.name || undefined);
    const t1Tag = match.team1_tag ?? cfg.team1.tag ?? '';
    const t2Tag = match.team2_tag ?? cfg.team2.tag ?? '';

    const playerTeam = isTeam1
      ? {
          id: isManualMatch ? 'team1' : match.team1_id,
          name: t1Name,
          tag: t1Tag,
        }
      : {
          id: isManualMatch ? 'team2' : match.team2_id,
          name: t2Name,
          tag: t2Tag,
        };

    const opponent = isTeam1
      ? { id: isManualMatch ? 'team2' : match.team2_id, name: t2Name, tag: t2Tag }
      : { id: isManualMatch ? 'team1' : match.team1_id, name: t1Name, tag: t1Tag };

    // Get veto state to determine actual picked maps
    let pickedMaps: string[] = [];
    let vetoSummary: {
      status: 'pending' | 'in_progress' | 'completed';
      team1Name?: string;
      team2Name?: string;
      pickedMaps: Array<{
        mapNumber?: number;
        mapName: string;
        pickedBy?: string;
        sideTeam1?: string;
        sideTeam2?: string;
        knifeRound?: boolean;
      }>;
      actions: Array<{
        step: number;
        team: 'team1' | 'team2';
        action: string;
        mapName?: string;
        side?: string;
        timestamp?: number;
      }>;
    } | null = null;

    if (match.veto_state) {
      try {
        const vetoState = JSON.parse(match.veto_state) as {
          status?: 'pending' | 'in_progress' | 'completed' | string;
          team1Name?: string;
          team2Name?: string;
          pickedMaps?: Array<{ mapNumber?: number; mapName?: string }>;
          actions?: Array<{
            step?: number;
            team?: 'team1' | 'team2';
            action?: string;
            mapName?: string;
            side?: string;
            timestamp?: number;
          }>;
        };
        if (vetoState) {
          const orderedPickedMaps = Array.isArray(vetoState.pickedMaps)
            ? [...vetoState.pickedMaps].sort(
                (a: { mapNumber?: number }, b: { mapNumber?: number }) =>
                  (a.mapNumber || 0) - (b.mapNumber || 0)
              )
            : [];

          const sanitizedPickedMaps = orderedPickedMaps.filter(
            (m): m is { mapNumber?: number; mapName: string } =>
              typeof m.mapName === 'string' && m.mapName.trim().length > 0
          );

          pickedMaps = sanitizedPickedMaps.map((m) => m.mapName);

          const status: 'pending' | 'in_progress' | 'completed' =
            vetoState.status === 'completed' || vetoState.status === 'in_progress'
              ? vetoState.status
              : 'pending';

          vetoSummary = {
            status,
            team1Name: vetoState.team1Name || match.team1_name || cfg.team1.name || 'Team 1',
            team2Name: vetoState.team2Name || match.team2_name || cfg.team2.name || 'Team 2',
            pickedMaps: sanitizedPickedMaps,
            actions: Array.isArray(vetoState.actions)
              ? vetoState.actions
                  .filter(
                    (
                      a
                    ): a is {
                      step: number;
                      team: 'team1' | 'team2';
                      action: string;
                      mapName?: string;
                      side?: string;
                      timestamp?: number;
                    } =>
                      typeof a.step === 'number' &&
                      (a.team === 'team1' || a.team === 'team2') &&
                      typeof a.action === 'string'
                  )
                  .sort((a, b) => (a.step || 0) - (b.step || 0))
              : [],
          };
        }
      } catch (e) {
        console.error('[PlayerMatch] Failed to parse veto_state:', e);
      }
    }

    // Get tournament status and format
    const tournament = await db.queryOneAsync<{
      status: string;
      format: string;
      settings: Untrusted;
    }>('SELECT status, format, settings FROM tournament WHERE id = ?', [match.tournament_id]);

    // Note: We're NOT exposing RCON password to players
    const serverPassword = null;

    // Get real-time server status from custom plugin ConVars (with 2s timeout)
    let realServerStatus = null;
    let serverStatusDescription = null;
    if (match.server_id) {
      try {
        const statusInfo = await Promise.race([
          integrationForMatch(match).resourceStatus?.(match.server_id) ?? Promise.resolve(null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
        ]);

        if (statusInfo) {
          realServerStatus = statusInfo.status;
          serverStatusDescription = statusInfo.description;
        }
      } catch (error) {
        // Silently fail - server status is nice-to-have, not critical
        log.debug('[PlayerMatch] Server status check failed (plugin ConVars may not exist yet)', {
          matchSlug: match.slug,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // IMPORTANT: Do NOT force a fresh match report here.
    // This endpoint may be hit frequently from the public player page, and
    // we don't want a single player spamming this route to repeatedly ping
    // the CS2 server via RCON. Instead, we rely on:
    //   - webhook-driven live stats (match events)
    //   - periodic/TTL-based refreshes from the team views and /api/events/*
    //
    // That means this route only ever reads the most recent cached snapshots.
    const connectionStatus = playerConnectionService.getStatus(match.slug);
    const liveStats = matchLiveStatsService.getStats(match.slug);

    const rawMapResults = await getMapResults(match.slug);
    const normalizedMapResults = rawMapResults.map((result) => ({
      mapNumber: result.mapNumber,
      mapName: result.mapName,
      team1Score: result.team1Score,
      team2Score: result.team2Score,
      winner: result.winnerTeam,
      winnerTeam: result.winnerTeam,
      demoFilePath: result.demoFilePath,
      completedAt: result.completedAt,
    }));

    // Normalize and enrich config players with avatars from team data or players table
    const enrichPlayers = async (normalizedPlayers: NormalizedServerPlayer[], teamId?: string) => {
      if (teamId) {
        try {
          const teamData = await teamService.getTeamById(teamId);
          if (teamData?.players) {
            const avatarMap = new Map(
              teamData.players.map((p) => [p.steamId.toLowerCase(), p.avatar])
            );
            return normalizedPlayers.map((p) => ({
              ...p,
              avatar: avatarMap.get(p.steamid.toLowerCase()),
            }));
          }
        } catch (error) {
          log.debug('[PlayerMatch] Failed to enrich players with avatars', {
            teamId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return normalizedPlayers;
    };

    let [enrichedTeam1Players, enrichedTeam2Players] = await Promise.all([
      enrichPlayers(normalizedTeam1Players, cfg.team1.id),
      enrichPlayers(normalizedTeam2Players, cfg.team2.id),
    ]);

    // Manual matches: no team rows, enrich from players table
    if (isManualMatch) {
      const allSteamIds = [
        ...enrichedTeam1Players.map((p) => p.steamid),
        ...enrichedTeam2Players.map((p) => p.steamid),
      ];
      if (allSteamIds.length > 0) {
        try {
          const placeholders = allSteamIds.map(() => '?').join(', ');
          const rows = await db.queryAsync<{ id: string; avatar_url: string | null }>(
            `SELECT id, avatar_url FROM players WHERE id IN (${placeholders})`,
            allSteamIds
          );
          const avatarMap = new Map(
            rows.map((r) => [r.id.toLowerCase(), r.avatar_url ?? undefined])
          );
          enrichedTeam1Players = enrichedTeam1Players.map((p) => ({
            ...p,
            avatar: p.avatar || avatarMap.get(p.steamid.toLowerCase()),
          }));
          enrichedTeam2Players = enrichedTeam2Players.map((p) => ({
            ...p,
            avatar: p.avatar || avatarMap.get(p.steamid.toLowerCase()),
          }));
        } catch (error) {
          log.debug('[PlayerMatch] Failed to enrich manual-match players with avatars', {
            matchSlug: match.slug,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return res.json({
      success: true,
      player: {
        id: player.id,
        name: player.name,
        avatar: (player as { avatar_url?: string }).avatar_url,
      },
      hasMatch: true,
      tournamentStatus: tournament?.status || 'setup',
      match: {
        slug: match.slug,
        round: match.round,
        matchNumber: match.match_number,
        status: match.status,
        isTeam1,
        currentMap: match.current_map ?? null,
        mapNumber: match.map_number ?? null,
        team1: isTeam1
          ? playerTeam.id
            ? { id: playerTeam.id, name: playerTeam.name, tag: playerTeam.tag }
            : null
          : opponent.id
            ? { id: opponent.id, name: opponent.name, tag: opponent.tag }
            : null,
        team2: !isTeam1
          ? playerTeam.id
            ? { id: playerTeam.id, name: playerTeam.name, tag: playerTeam.tag }
            : null
          : opponent.id
            ? { id: opponent.id, name: opponent.name, tag: opponent.tag }
            : null,
        opponent: opponent.id
          ? {
              id: opponent.id,
              name: opponent.name,
              tag: opponent.tag,
            }
          : null,
        server: match.server_id
          ? {
              id: match.server_id,
              name: match.server_name,
              host: match.server_host,
              port: match.server_port,
              password: serverPassword,
              status: realServerStatus,
              statusDescription: serverStatusDescription,
            }
          : null,
        connectionStatus: connectionStatus
          ? {
              ...connectionStatus,
              connectedPlayers: connectionStatus.connectedPlayers.map((connectedPlayer) => ({
                steamId: connectedPlayer.steamId,
                name: connectedPlayer.name,
                team: connectedPlayer.team,
                connectedAt: connectedPlayer.connectedAt,
                isReady: connectedPlayer.isReady,
              })),
            }
          : null,
        liveStats,
        maps: pickedMaps.length > 0 ? pickedMaps : [],
        mapResults: normalizedMapResults,
        veto: vetoSummary,
        matchFormat:
          (tournament?.format as 'bo1' | 'bo3' | 'bo5') ||
          (cfg.seriesLength === 1 ? 'bo1' : cfg.seriesLength === 5 ? 'bo5' : 'bo3'),
        loadedAt: match.loaded_at,
        // Neutral match summary, kept in the shape the player page reads.
        config: {
          maplist: cfg.maps.length > 0 ? cfg.maps : null,
          num_maps: cfg.seriesLength,
          players_per_team: cfg.playersPerTeam ?? null,
          expected_players_total: cfg.playersPerTeam !== undefined ? cfg.playersPerTeam * 2 : 10,
          expected_players_team1: cfg.playersPerTeam ?? 5,
          expected_players_team2: cfg.playersPerTeam ?? 5,
          // Before the match has a config (a later round in its break), the tournament says
          // whether there is a veto: the page showed one for a tournament without (2026-10-15).
          vetoDisabled:
            cfg.skipPreMatchPhase ??
            (tournament
              ? !(
                  integrationForMatch(match).usesPreMatchPhase?.({
                    settings:
                      typeof tournament.settings === 'string'
                        ? JSON.parse(tournament.settings)
                        : tournament.settings,
                  }) ?? true
                )
              : undefined),
          team1: {
            id: cfg.team1.id,
            name: cfg.team1.name,
            tag: cfg.team1.tag,
            flag: cfg.team1.flag,
            players: enrichedTeam1Players,
          },
          team2: {
            id: cfg.team2.id,
            name: cfg.team2.name,
            tag: cfg.team2.tag,
            flag: cfg.team2.flag,
            players: enrichedTeam2Players,
          },
        },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching player current match', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * @openapi
 * /api/players/{playerId}/summary:
 *   get:
 *     tags: [Players]
 *     summary: Aggregate player view used by the public player page
 *     description: >
 *       Player details (with matchesPlayed normalized from stats), rating
 *       history, deduplicated match history (each row carries the `game` id
 *       it was played under), basic derived stats, and the distinct games
 *       this player has recorded matches in.
 *     parameters:
 *       - name: playerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: tournamentId
 *         in: query
 *         required: false
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Player summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 player: { type: object }
 *                 stats:
 *                   type: object
 *                   properties:
 *                     matchesPlayed: { type: integer }
 *                     wins: { type: integer }
 *                     losses: { type: integer }
 *                     winRate: { type: number }
 *                     averageAdr: { type: number }
 *                     recentForm: { type: string }
 *                 ratingHistory: { type: array, items: { type: object } }
 *                 ratingChanges:
 *                   type: array
 *                   description: Ratings an admin set by hand, newest first. They are not part of a win or loss.
 *                   items: { type: object }
 *                 matches:
 *                   type: array
 *                   description: Deduplicated match history; each row includes `game`.
 *                   items: { type: object }
 *                 games:
 *                   type: array
 *                   description: Distinct games this player has recorded matches in, newest first.
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string, example: 'cs2' }
 *                       name: { type: string, example: 'Counter-Strike 2' }
 *       404:
 *         description: Player not found
 */
router.get('/:playerId/summary', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const { tournamentId } = req.query;

    const player = await playerService.getPlayerById(playerId);
    if (!player) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    // Derive "matches played" from stats table so duplicates in rating history
    // or other bookkeeping do not inflate the visible count.
    const matchCountRow = await db.queryOneAsync<{ count: number | string }>(
      'SELECT COUNT(DISTINCT match_slug) as count FROM player_match_stats WHERE player_id = ?',
      [playerId]
    );
    const matchesPlayed = Number(matchCountRow?.count ?? 0);

    // Rating history (same as /:playerId/rating-history)
    const ratingHistory = await getRatingHistory(
      playerId,
      tournamentId ? parseInt(tournamentId as string, 10) : undefined
    );

    // Ratings an admin set by hand: the chart marks them, and they are no win or loss.
    const ratingChanges = await db.queryAsync<{
      game: string;
      elo_before: number;
      elo_after: number;
      created_at: number;
    }>(
      'SELECT game, elo_before, elo_after, created_at FROM player_rating_changes WHERE player_id = ? ORDER BY created_at DESC, id DESC LIMIT 100',
      [playerId]
    );

    // Match history (same as /:playerId/matches) but deduplicated by slug
    let query = `
      SELECT 
        m.slug,
        m.round,
        m.match_number,
        m.status,
        m.completed_at,
        -- Quoted: Postgres folds an unquoted identifier to lower case, so
        -- without the quotes this came back as tournamentid and every client
        -- reading tournamentId got undefined.
        m.tournament_id as "tournamentId",
        m.team1_id,
        m.team2_id,
        m.winner_id,
        m.game,
        t1.name as team1_name,
        t1.tag as team1_tag,
        t2.name as team2_name,
        t2.tag as team2_tag,
        tr.name as tournament_name,
        pms.team,
        pms.won_match,
        pms.adr,
        pms.total_damage,
        pms.kills,
        pms.deaths,
        pms.assists,
        pms.headshots,
        -- Whether there is a demo to download: the profile only offers the
        -- button for a match that has one.
        (m.demo_file_path IS NOT NULL) as has_demo
      FROM player_match_stats pms
      JOIN matches m ON pms.match_slug = m.slug
      LEFT JOIN teams t1 ON m.team1_id = t1.id
      LEFT JOIN teams t2 ON m.team2_id = t2.id
      LEFT JOIN tournament tr ON m.tournament_id = tr.id
      WHERE pms.player_id = ?
    `;
    const params: SqlValue[] = [playerId];

    if (tournamentId) {
      query += ' AND m.tournament_id = ?';
      params.push(parseInt(tournamentId as string, 10));
    }

    // Order by match completion time and then by stats row creation time so that,
    // when multiple player_match_stats rows exist for the same (player, match),
    // the most recent stats entry (with the best data) is the one we keep when
    // deduplicating by slug below.
    query += ' ORDER BY m.completed_at DESC, m.round DESC, pms.created_at DESC';

    type RawMatchRow = {
      slug: string;
      round: number;
      match_number: number;
      status: string;
      completed_at: number;
      tournamentId?: number;
      team1_id?: string | null;
      team2_id?: string | null;
      winner_id?: string | null;
      game?: string | null;
      team1_name?: string | null;
      team1_tag?: string | null;
      team2_name?: string | null;
      team2_tag?: string | null;
      tournament_name?: string | null;
      team: 'team1' | 'team2';
      won_match: boolean;
      adr?: number | null;
      total_damage?: number | null;
      kills?: number | null;
      deaths?: number | null;
      assists?: number | null;
      headshots?: number | null;
      has_demo?: boolean;
    };

    const rawMatches = await db.queryAsync<RawMatchRow>(query, params);

    // Deduplicate by match slug so a single match only appears once in history
    const bySlug = new Map<string, RawMatchRow>();
    for (const row of rawMatches) {
      if (!bySlug.has(row.slug)) {
        bySlug.set(row.slug, row);
      }
    }
    // Each match's maps (name and score, team1 first as stored): the profile's
    // match list and rating chart show the map and the score.
    const mapRows =
      bySlug.size > 0
        ? await db.queryAsync<{
            match_slug: string;
            map_name: string | null;
            team1_score: number;
            team2_score: number;
            winner_team: string | null;
          }>(
            `SELECT match_slug, map_name, team1_score, team2_score, winner_team
               FROM match_map_results WHERE match_slug = ANY(?::text[]) ORDER BY match_slug, map_number`,
            [Array.from(bySlug.keys())]
          )
        : [];
    const mapsBySlug = new Map<
      string,
      Array<{ name: string | null; team1Score: number; team2Score: number; winner: string | null }>
    >();
    for (const r of mapRows) {
      const list = mapsBySlug.get(r.match_slug) ?? [];
      list.push({
        name: r.map_name,
        team1Score: Number(r.team1_score) || 0,
        team2Score: Number(r.team2_score) || 0,
        winner: r.winner_team,
      });
      mapsBySlug.set(r.match_slug, list);
    }
    const matches = Array.from(bySlug.values()).map((m) => ({
      ...m,
      maps: mapsBySlug.get(m.slug) ?? [],
    }));

    // Tournaments this player placed in (1st to 4th): the placement XP every
    // finished tournament pays its top teams' players is the record. Its note
    // says the place; older rows only have the amount, which is per place.
    const placementRows = await db.queryAsync<{
      match_slug: string | null;
      amount: number;
      note: string | null;
      created_at: number;
    }>(
      "SELECT match_slug, amount, note, created_at FROM xp_events WHERE player_id = ? AND reason = 'placement'",
      [playerId]
    );
    const placeOf = (r: { amount: number; note: string | null }): number => {
      const noted = /^place:(\d)$/.exec(r.note ?? '');
      if (noted) return Number(noted[1]);
      const i = (XP.placement as readonly number[]).indexOf(Number(r.amount));
      return i >= 0 ? i + 1 : 0;
    };
    const placed = placementRows
      .map((r) => ({
        tournamentId: Number(/^tournament:(\d+)$/.exec(r.match_slug ?? '')?.[1] ?? 0),
        place: placeOf(r),
        at: Number(r.created_at) || 0,
      }))
      .filter((p) => p.tournamentId > 0 && p.place > 0);
    const placedTournaments =
      placed.length > 0
        ? await db.queryAsync<{
            id: number;
            name: string;
            type: string;
            team_ids: string | null;
            team_size: number | null;
            completed_at: number | null;
          }>(
            'SELECT id, name, type, team_ids, team_size, completed_at FROM tournament WHERE id = ANY(?::int[])',
            [placed.map((p) => p.tournamentId)]
          )
        : [];
    const tournamentById = new Map(placedTournaments.map((t) => [Number(t.id), t]));
    const trophies = placed
      .flatMap((p) => {
        const t = tournamentById.get(p.tournamentId);
        if (!t) return [];
        let teams = 0;
        try {
          const ids: Untrusted = JSON.parse(t.team_ids ?? '[]');
          teams = Array.isArray(ids) ? ids.length : 0;
        } catch {
          teams = 0;
        }
        return [
          {
            tournamentId: p.tournamentId,
            name: t.name,
            place: p.place,
            teams,
            teamSize: t.team_size ?? null,
            completedAt: Number(t.completed_at) || p.at,
          },
        ];
      })
      .sort((a, b) => b.completedAt - a.completedAt);

    // Derived stats
    const wins = matches.filter((m) => m.won_match).length;
    const totalMatches = matches.length;
    const losses = totalMatches - wins;
    const winRate = totalMatches > 0 ? wins / totalMatches : 0;
    const averageAdr =
      totalMatches > 0
        ? matches.reduce((sum, m) => sum + (typeof m.adr === 'number' ? m.adr : 0), 0) /
          totalMatches
        : 0;

    const sortedByCompleted = [...matches].sort(
      (a, b) => (a.completed_at || 0) - (b.completed_at || 0)
    );
    const recentForm = sortedByCompleted
      .slice(-5)
      .map((m) => (m.won_match ? 'W' : 'L'))
      .reverse()
      .join('');

    let bestAdrMatch: RawMatchRow | null = null;
    let worstAdrMatch: RawMatchRow | null = null;
    for (const m of matches) {
      if (typeof m.adr !== 'number') continue;
      if (!bestAdrMatch || (bestAdrMatch.adr ?? 0) < m.adr) {
        bestAdrMatch = m;
      }
      if (!worstAdrMatch || (worstAdrMatch.adr ?? Infinity) > m.adr) {
        worstAdrMatch = m;
      }
    }

    // Rated matches whose match row is gone (the tournament was deleted):
    // their stats rows went with it, but the rating history keeps them, with
    // the game they were played under. They are matches this player played,
    // so they count in `matchCount` and the profile's per-game totals.
    const matchSlugs = new Set(matches.map((m) => m.slug));
    const archivedRated = ratingHistory.filter(
      (entry) => !entry.match_slug || !matchSlugs.has(entry.match_slug)
    );

    // Distinct games this player has recorded matches in (newest match first),
    // read from the already-computed integration registry rather than
    // hard-coding a game name on the client.
    const gameIds: string[] = [];
    for (const m of matches) {
      const id = m.game || DEFAULT_GAME;
      if (!gameIds.includes(id)) gameIds.push(id);
    }
    for (const entry of archivedRated) {
      const id = entry.game || DEFAULT_GAME;
      if (!gameIds.includes(id)) gameIds.push(id);
    }
    const games = gameIds.map((id) => {
      try {
        return { id, name: getIntegration(id).displayName };
      } catch {
        return { id, name: id };
      }
    });

    return res.json({
      success: true,
      player: {
        ...player,
        // Distinct matches played: the stats rows (deduplicated by match), plus
        // the rated matches of deleted tournaments, which only the rating
        // history still knows. Never the raw counter, which duplicate rows
        // could inflate.
        matchCount: matchesPlayed + archivedRated.length,
      },
      stats: {
        matchesPlayed,
        wins,
        losses,
        winRate,
        averageAdr,
        recentForm,
        bestAdrMatch,
        worstAdrMatch,
      },
      ratingHistory,
      ratingChanges,
      matches,
      games,
      trophies,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching player summary', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/:playerId/avatar.svg
 * Deterministic placeholder avatar for a player, seeded from player ID.
 * Public endpoint so the frontend can embed SVGs directly.
 */
router.get('/:playerId/avatar.svg', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const player = await playerService.getPlayerById(playerId);

    if (!player) {
      return res.status(404).send('Player not found');
    }

    const svg = generateAvatarSvg(player.id);
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');

    return res.send(svg);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error generating player avatar', { error, playerId: req.params.playerId });
    return res.status(500).send(message);
  }
});

/**
 * GET /api/players/:playerId
 * Get player details (public - no auth required for viewing)
 */
router.get('/:playerId', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const player = await playerService.getPlayerById(playerId);

    if (!player) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    return res.json({
      success: true,
      player,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching player', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/:playerId/rating-history
 * Get player rating history (public)
 */
router.get('/:playerId/rating-history', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const { tournamentId } = req.query;

    const history = await getRatingHistory(
      playerId,
      tournamentId ? parseInt(tournamentId as string, 10) : undefined
    );

    return res.json({
      success: true,
      history,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching rating history', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/:playerId/matches
 * Get player match history (public)
 */
router.get('/:playerId/matches', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const { tournamentId } = req.query;

    // Get all matches this player participated in (with team names for nicer display)
    let query = `
      SELECT 
        m.slug,
        m.round,
        m.match_number,
        m.status,
        m.completed_at,
        -- Quoted: Postgres folds an unquoted identifier to lower case, so
        -- without the quotes this came back as tournamentid and every client
        -- reading tournamentId got undefined.
        m.tournament_id as "tournamentId",
        m.team1_id,
        m.team2_id,
        m.winner_id,
        t1.name as team1_name,
        t1.tag as team1_tag,
        t2.name as team2_name,
        t2.tag as team2_tag,
        pms.team,
        pms.won_match,
        pms.adr,
        pms.total_damage,
        pms.kills,
        pms.deaths,
        pms.assists
      FROM player_match_stats pms
      JOIN matches m ON pms.match_slug = m.slug
      LEFT JOIN teams t1 ON m.team1_id = t1.id
      LEFT JOIN teams t2 ON m.team2_id = t2.id
      WHERE pms.player_id = ?
    `;
    const params: SqlValue[] = [playerId];

    if (tournamentId) {
      query += ' AND m.tournament_id = ?';
      params.push(parseInt(tournamentId as string, 10));
    }

    query += ' ORDER BY m.completed_at DESC, m.round DESC';

    const matches = await db.queryAsync(query, params);

    return res.json({
      success: true,
      matches,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching player matches', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

// ============================================================================
// PROTECTED ROUTES (authentication required)
// ============================================================================

// All player management routes require authentication (admin only)
// The players import (documented below) takes an integrator token too: an event site sends its
// players with the same token as its teams (/api/integrations/teams).
router.post('/import', requireIntegratorAuth, (req: Request, res: Response) =>
  importPlayers(req, res)
);

router.use(requireAuth);

/**
 * @openapi
 * /api/players/{playerId}/accounts:
 *   get:
 *     tags: [Players]
 *     summary: A player's game accounts other than Steam
 *     description: |
 *       Admin. Accounts the games need (Epic Games for Rocket League, ...):
 *       entered by an admin (`verified: false`, the player lands on this
 *       player when they first sign in with it) or proven by signing in.
 *     parameters:
 *       - in: path
 *         name: playerId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "`accounts`: [{ provider, externalId, verified }]"
 */
router.get('/:playerId/accounts', async (req: Request, res: Response) => {
  return res.json({ success: true, accounts: await presetAccounts.list(req.params.playerId) });
});

/** Set the `accounts` a create or update carried; a refusal is answered and returns false. */
async function applyAccounts(
  playerId: string,
  accounts: Untrusted,
  res: Response
): Promise<boolean> {
  if (accounts === undefined) return true;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) {
    res.status(400).json({ success: false, error: 'accounts: { provider: account id or null }' });
    return false;
  }
  try {
    await presetAccounts.set(playerId, accounts as Record<string, Untrusted>);
    return true;
  } catch (error) {
    if (error instanceof PresetAccountError) {
      res.status(error.status).json({ success: false, error: error.message, code: 'account' });
      return false;
    }
    throw error;
  }
}

/**
 * GET /api/players
 * Get all players (for admin management)
 */
router.get('/', async (_req: Request, res: Response) => {
  try {
    // Admin mapping: includes the Discord ID. Public routes use getAllPlayers.
    const players = await playerService.getAllPlayersForAdmin();
    return res.json({
      success: true,
      count: players.length,
      players,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error fetching players', { error });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * GET /api/players/by-discord-id/:discordId
 * Every player with this Discord ID — how the Discord bot finds a player.
 *
 * Admin-guarded (the bot uses a service token; a read-only one is enough). An
 * ARRAY, and 200 with `[]` when nobody matches: the ID is not unique (a parent
 * may list theirs on several children), and "not registered" is an ordinary
 * answer for a bot, not an error it should have to parse.
 *
 * Two segments, so no `/:playerId` route can shadow it; the public
 * `/:playerId/<fixed>` routes above all end in a different literal.
 */
router.get('/by-discord-id/:discordId', async (req: Request, res: Response) => {
  try {
    const { discordId } = req.params;
    if (!isValidDiscordId(discordId)) {
      return res.status(400).json({
        success: false,
        error: 'discordId must be a Discord user ID: 17–20 digits',
      });
    }

    const players = await playerService.getPlayersByDiscordId(discordId);
    return res.json({ success: true, players });
  } catch (error) {
    log.error('Error looking up players by Discord ID', { error });
    return res.status(500).json({ success: false, error: 'Failed to look up players' });
  }
});

/**
 * POST /api/players
 * Create a new player
 */
router.post('/', async (req: Request, res: Response) => {
  try {
    const input: CreatePlayerInput = req.body;

    if (!input.name) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: name',
      });
    }
    // Steam is optional: a player without a Steam ID gets an account id of its own.
    if (!input.id) input.id = `acc_${randomBytes(12).toString('hex')}`;

    // An explicit edit: an invalid discordId refuses the whole create (400).
    const created = await playerService.createPlayer(input);
    // Game accounts (Epic Games, ...): a refused one undoes the create.
    const accounts = (req.body as { accounts?: Untrusted }).accounts;
    if (!(await applyAccounts(created.id, accounts, res))) {
      await playerService.deletePlayer(created.id).catch(() => undefined);
      return;
    }
    const player = (await playerService.getPlayerByIdForAdmin(created.id)) ?? created;

    return res.status(201).json({
      success: true,
      message: 'Player created successfully',
      player,
    });
  } catch (error) {
    if (error instanceof InvalidDiscordIdError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    if (error instanceof PlayerExistsError) {
      return res.status(409).json({
        success: false,
        error: error.message,
        code: 'player_exists',
        playerId: error.playerId,
      });
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    const statusCode = message.includes('already exists') ? 409 : 400;
    log.error('Error creating player', { error });
    return res.status(statusCode).json({
      success: false,
      error: message,
    });
  }
});

/**
 * @openapi
 * /api/players/import:
 *   post:
 *     tags: [Players]
 *     summary: Create or update players without teams (integrators)
 *     description: |
 *       For a site that registers its players before teams exist (the same API
 *       token as the teams API). Body: an array of players, or
 *       `{ "players": [...] }`. Each player: `steamId`, `name`, and
 *       optionally `discordId` (string), `discordVerified` (true when
 *       the site checked that Discord account, for example through a Discord
 *       login on its side: it is then linked like a Discord sign-in here),
 *       `oidcSubject` (the `sub` of
 *       their login on the site's OpenID Connect server) and `rating` (a
 *       starting rating on this site's scale, 100–50000: a CS2 Premier
 *       rating fits; new players start at 1500). Shuffle teams are balanced on it. A rating only applies while
 *       the player has no rated matches here; after that their results rule
 *       (`ratingsKept` lists them).
 *
 *       A player who already exists keeps their rating, stats and match
 *       history: only the display name is updated, and a Discord ID or
 *       OpenID Connect subject they don't have yet is added (one on file is
 *       never overwritten). Someone who later signs in with OpenID Connect
 *       with that subject lands on this player.
 *     responses:
 *       200:
 *         description: "`created`, `updated`, `errors` and `warnings` (values not stored)"
 *       400:
 *         description: No players, or a player without steamId or name
 */

/**
 * POST /api/players/bulk-import
 * Bulk import players from CSV/JSON
 */
router.post('/bulk-import', async (req: Request, res: Response) => {
  try {
    const players: CreatePlayerInput[] = req.body;

    if (!Array.isArray(players) || players.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Request body must be an array of players',
      });
    }

    // Validate each player has required fields
    for (const player of players) {
      if (!player.name) {
        return res.status(400).json({
          success: false,
          error: 'Each player must have a name',
        });
      }
      if (!player.id) player.id = `acc_${randomBytes(12).toString('hex')}`;
    }

    const result = await playerService.bulkImportPlayers(players);
    const statusCode = result.errors.length > 0 ? 207 : 201; // 207 Multi-Status if some failed

    return res.status(statusCode).json({
      success: result.errors.length === 0,
      message: `Imported ${result.created} player(s), updated ${result.updated}, ${result.errors.length} error(s)`,
      created: result.created,
      updated: result.updated,
      errors: result.errors,
      // Discord IDs follow the import rule: never overwritten, bad ones dropped.
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error bulk importing players', { error });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * POST /api/players/bulk-delete
 * Bulk delete players by ID array
 */
router.post('/bulk-delete', async (req: Request, res: Response) => {
  try {
    const { ids } = req.body as { ids?: string[] };

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Request body must include a non-empty ids array',
      });
    }

    // Never delete every admin at once: nobody could get back in.
    const unique = [...new Set(ids.map(String))];
    const adminIdsToRemove = (
      await Promise.all(unique.map((id) => playerService.getPlayerById(id)))
    ).filter((p) => p?.isAdmin).length;
    if (
      bulkRemovesEveryAdmin({ adminIdsToRemove, adminCount: await playerService.countAdmins() })
    ) {
      return res.status(409).json({ success: false, error: LAST_ADMIN_ERROR });
    }

    let deletedCount = 0;
    let missingCount = 0;

    for (const id of ids) {
      // Reuse existing single-delete semantics so cascades/logging stay consistent
      const deleted = await deletePlayer(String(id), actorOf(req));
      if (deleted) {
        deletedCount += 1;
      } else {
        missingCount += 1;
      }
    }

    return res.json({
      success: missingCount === 0,
      deleted: deletedCount,
      missing: missingCount,
      message: `Deleted ${deletedCount} player(s), ${missingCount} not found`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error bulk deleting players', { error });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/** Why a change that would leave the site without an admin is refused. */
const LAST_ADMIN_ERROR =
  'This is the only admin. Make someone else an admin first, so the site is not left without one.';

/**
 * PUT /api/players/:playerId
 * Update a player (admin only). `isAdmin` grants or removes admin; removing
 * it from the only admin is refused (409). Admin changes are logged with the
 * acting admin. `matchmakingElo` also sets the player's matchmaking rating, in
 * every mode.
 */
router.put('/:playerId', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const input: UpdatePlayerInput = req.body;

    if (input.isAdmin !== undefined && typeof input.isAdmin !== 'boolean') {
      return res.status(400).json({ success: false, error: 'isAdmin must be true or false' });
    }
    if (input.game !== undefined && (typeof input.game !== 'string' || !input.game.trim())) {
      return res.status(400).json({ success: false, error: 'game must be a game id, such as cs2' });
    }
    const matchmakingElo = (req.body as { matchmakingElo?: Untrusted }).matchmakingElo;
    if (
      matchmakingElo !== undefined &&
      !(
        typeof matchmakingElo === 'number' &&
        Number.isFinite(matchmakingElo) &&
        matchmakingElo >= MIN_DISPLAY_ELO &&
        matchmakingElo <= MAX_DISPLAY_ELO
      )
    ) {
      return res.status(400).json({
        success: false,
        error: `matchmakingElo must be a number from ${MIN_DISPLAY_ELO} to ${MAX_DISPLAY_ELO}`,
      });
    }
    const before = await playerService.getPlayerById(playerId);
    const adminChange =
      before && input.isAdmin !== undefined && before.isAdmin !== input.isAdmin
        ? input.isAdmin
        : undefined;
    if (
      adminChange === false &&
      removesLastAdmin({ targetIsAdmin: true, adminCount: await playerService.countAdmins() })
    ) {
      return res.status(409).json({ success: false, error: LAST_ADMIN_ERROR });
    }

    // An explicit edit: a string overwrites, null/"" clears, an absent key
    // leaves it alone, and an invalid value refuses the whole update (400).
    if (
      before &&
      !(await applyAccounts(playerId, (req.body as { accounts?: Untrusted }).accounts, res))
    ) {
      return;
    }
    const updated = await playerService.updatePlayer(playerId, input);

    if (!updated) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    if (matchmakingElo !== undefined) {
      await matchmakingService.setPlayerRating(playerId, Math.round(matchmakingElo));
      log.info(`[AUDIT] Matchmaking rating of ${playerId} set to ${Math.round(matchmakingElo)}`, {
        actor: requestActorId(req),
      });
    }

    const player = (await playerService.getPlayerByIdForAdmin(playerId)) ?? updated;

    if (adminChange !== undefined) {
      // Audit: who granted or removed admin, from whom.
      log.info(`[ADMIN] ${adminChange ? 'Granted' : 'Removed'} admin`, {
        playerId,
        actor: requestActorId(req),
      });
    }

    return res.json({
      success: true,
      message: 'Player updated successfully',
      player,
    });
  } catch (error) {
    if (error instanceof InvalidDiscordIdError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error updating player', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/**
 * POST /api/players/:playerId/ban
 * Ban a player (admin only): no sign-in, public pages show only the name and
 * "Banned", and they leave the lineups of running tournaments. Body: { reason? }.
 */
router.post('/:playerId/ban', async (req: Request, res: Response) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : null;
    await banPlayer(req.params.playerId, reason, actorOf(req));
    return res.json({
      success: true,
      player: await playerService.getPlayerById(req.params.playerId),
    });
  } catch (error) {
    if (error instanceof ModerationError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    log.error('Error banning player', { error, playerId: req.params.playerId });
    return res.status(500).json({ success: false, error: 'Could not ban the player' });
  }
});

/**
 * DELETE /api/players/:playerId/ban
 * Lift a ban (admin only).
 */
router.delete('/:playerId/ban', async (req: Request, res: Response) => {
  try {
    await unbanPlayer(req.params.playerId, actorOf(req));
    return res.json({
      success: true,
      player: await playerService.getPlayerById(req.params.playerId),
    });
  } catch (error) {
    log.error('Error unbanning player', { error, playerId: req.params.playerId });
    return res.status(500).json({ success: false, error: 'Could not lift the ban' });
  }
});

/**
 * DELETE /api/players/:playerId
 * Delete a player (admin only). A tombstone: the row stays, named "Deleted
 * player", so match stats keep their rows; everything personal is removed
 * and cannot be undone (services/playerModeration.ts).
 */
router.delete('/:playerId', async (req: Request, res: Response) => {
  try {
    const { playerId } = req.params;
    const target = await playerService.getPlayerById(playerId);
    if (
      target?.isAdmin &&
      removesLastAdmin({ targetIsAdmin: true, adminCount: await playerService.countAdmins() })
    ) {
      return res.status(409).json({ success: false, error: LAST_ADMIN_ERROR });
    }
    const deleted = await deletePlayer(playerId, actorOf(req));

    if (!deleted) {
      return res.status(404).json({
        success: false,
        error: `Player '${playerId}' not found`,
      });
    }

    return res.json({
      success: true,
      message: 'Player deleted successfully',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    log.error('Error deleting player', { error, playerId: req.params.playerId });
    return res.status(500).json({
      success: false,
      error: message,
    });
  }
});

/** POST /api/players/import (the @openapi block for /api/players/import documents it). */
async function importPlayers(req: Request, res: Response) {
  const body = req.body as Untrusted;
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { players?: Untrusted }).players)
      ? (body as { players: Untrusted[] }).players
      : null;
  if (!list || list.length === 0) {
    return res.status(400).json({ success: false, error: 'Send an array of players' });
  }
  const players: CreatePlayerInput[] = [];
  const seeds: Array<{ id: string; rating: number }> = [];
  for (const raw of list) {
    const p = (raw ?? {}) as Record<string, Untrusted>;
    const steamId = typeof p.steamId === 'string' ? p.steamId.trim() : '';
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!/^\d{17}$/.test(steamId) || !name) {
      return res
        .status(400)
        .json({ success: false, error: 'Each player needs a steamId (SteamID64) and a name' });
    }
    if (p.rating !== undefined) {
      const rating = Number(p.rating);
      if (!Number.isFinite(rating) || rating < 100 || rating > MAX_DISPLAY_ELO) {
        return res.status(400).json({
          success: false,
          error: `rating must be a number from 100 to ${MAX_DISPLAY_ELO} (this site starts players at 1500)`,
        });
      }
      seeds.push({ id: steamId, rating: Math.round(rating) });
    }
    players.push({
      id: steamId,
      name,
      ...(p.discordId !== undefined ? { discordId: p.discordId } : {}),
      ...(p.oidcSubject !== undefined ? { oidcSubject: p.oidcSubject } : {}),
      ...(p.discordVerified === true ? { discordVerified: true } : {}),
    } as CreatePlayerInput);
  }
  try {
    const result = await playerService.bulkImportPlayers(players);
    const seeded = await playerService.seedRatings(seeds);
    return res.status(result.errors.length > 0 ? 207 : 200).json({
      ...(seeds.length > 0 ? { ratingsSet: seeded.set, ratingsKept: seeded.kept } : {}),
      success: result.errors.length === 0,
      created: result.created,
      updated: result.updated,
      errors: result.errors.map((e) => ({ steamId: e.player.id, error: e.error })),
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    });
  } catch (error) {
    log.error('Error importing players', { error });
    return res.status(500).json({ success: false, error: 'Could not import the players' });
  }
}

export default router;
