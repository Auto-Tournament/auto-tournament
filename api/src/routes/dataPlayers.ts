/** Data API: players (services/dataApi). */
import { Router } from 'express';
import { answer, requireDataToken } from '../middleware/dataApi';
import { emptyList } from '../services/dataApi/catalog';
import { eventsOfPlayer, tournamentView } from '../services/dataApi/competitions';
import {
  DataApiError,
  intParam,
  notFound,
  paged,
  pageOf,
  requiredText,
  textParam,
} from '../services/dataApi/format';
import { matchView } from '../services/dataApi/matchViews';
import {
  currentMatchOf,
  playerBans,
  playerByNickname,
  playerHistory,
  playerProfile,
  requirePlayer,
  teamIdsOf,
} from '../services/dataApi/players';
import { playerGameStats, playerLifetime } from '../services/dataApi/stats';
import { teamsById } from '../services/dataApi/teams';
import type { Untrusted } from '../utils/untrusted';

/** `from` and `to`, null when not given. */
function rangeOf(query: Record<string, Untrusted>) {
  const at = (name: 'from' | 'to') =>
    textParam(query[name]) === null ? null : intParam(query[name], name, 0);
  return { from: at('from'), to: at('to') };
}

const router = Router();
router.use(requireDataToken);

/**
 * @openapi
 * /api/data/v4/players:
 *   get:
 *     tags: [Data API]
 *     summary: Find a player by nickname or game account
 *     description: >-
 *       Give `nickname` or `game_player_id`. Names are not unique here: the same spelling wins, then
 *       whoever played the most.
 *     parameters:
 *       - { in: query, name: nickname, schema: { type: string } }
 *       - { in: query, name: game_player_id, schema: { type: string }, description: "Their Steam ID 64" }
 *       - { in: query, name: game, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 */
router.get(
  '/',
  answer(async (req, origin) => {
    const id = textParam(req.query.game_player_id);
    const nickname = textParam(req.query.nickname);
    if (id) return playerProfile(await requirePlayer(id), origin);
    if (nickname) return playerProfile(await playerByNickname(nickname), origin);
    throw new DataApiError(400, 'nickname or game_player_id is required');
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}:
 *   get:
 *     tags: [Data API]
 *     summary: One player
 *     description: >-
 *       `player_id` is the player's Steam ID 64. `faceit_elo` is this platform's own rating in that
 *       game and `skill_level` the level (1 to 10) it falls in; neither comes from FACEIT. Country,
 *       friends and memberships are not kept here and stay empty.
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId',
  answer(async (req, origin) => playerProfile(await requirePlayer(req.params.playerId), origin))
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/bans:
 *   get:
 *     tags: [Data API]
 *     summary: A player's bans
 *     description: >-
 *       The reason is for the admins and stays empty.
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/bans',
  answer(async (req) =>
    paged(playerBans(await requirePlayer(req.params.playerId)), pageOf(req.query))
  )
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/matches/current:
 *   get:
 *     tags: [Data API]
 *     summary: The match a player is in, or plays next
 *     description: >-
 *       Our own addition. The match they are on a server for, else the one whose map veto is running,
 *       else their next one. 404 when there is none.
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/matches/current',
  answer(async (req, origin) => {
    const player = await requirePlayer(req.params.playerId);
    const facts = await currentMatchOf(player.id);
    if (!facts) throw notFound('A current match for this player');
    return matchView(facts, origin);
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/history:
 *   get:
 *     tags: [Data API]
 *     summary: A player's finished matches, newest first
 *     description: >-
 *       `from` and `to` are unix seconds.
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: game, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: integer } }
 *       - { in: query, name: to, schema: { type: integer } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/history',
  answer(async (req, origin) => {
    const game = requiredText(req.query.game, 'game');
    const player = await requirePlayer(req.params.playerId);
    return playerHistory(player.id, game, rangeOf(req.query), pageOf(req.query), origin);
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/hubs:
 *   get:
 *     tags: [Data API]
 *     summary: A player's hubs (always empty; there are none here)
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/hubs',
  answer(async (req) => {
    await requirePlayer(req.params.playerId);
    return emptyList(pageOf(req.query, 50));
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/teams:
 *   get:
 *     tags: [Data API]
 *     summary: A player's teams
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/teams',
  answer(async (req, origin) => {
    const player = await requirePlayer(req.params.playerId);
    return paged(await teamsById(await teamIdsOf(player.id), origin), pageOf(req.query));
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/tournaments:
 *   get:
 *     tags: [Data API]
 *     summary: A player's tournaments, newest first
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/tournaments',
  answer(async (req, origin) => {
    const player = await requirePlayer(req.params.playerId);
    const events = await eventsOfPlayer(player.id);
    return paged(
      events.map((e) => tournamentView(e, origin)),
      pageOf(req.query)
    );
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/stats/{gameId}:
 *   get:
 *     tags: [Data API]
 *     summary: A player's totals in a game, and per map
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/stats/:gameId',
  answer(async (req) => {
    const player = await requirePlayer(req.params.playerId);
    return playerLifetime(player.id, req.params.gameId);
  })
);

/**
 * @openapi
 * /api/data/v4/players/{playerId}/games/{gameId}/stats:
 *   get:
 *     tags: [Data API]
 *     summary: A player's numbers map by map, newest first
 *     description: >-
 *       `from` and `to` are unix milliseconds here, as at FACEIT.
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *       - { in: path, name: gameId, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: integer } }
 *       - { in: query, name: to, schema: { type: integer } }
 *       - { in: query, name: offset, schema: { type: integer, default: 0 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: The answer }
 *       404: { description: Not found }
 */
router.get(
  '/:playerId/games/:gameId/stats',
  answer(async (req) => {
    const player = await requirePlayer(req.params.playerId);
    return playerGameStats(player, req.params.gameId, rangeOf(req.query), pageOf(req.query));
  })
);

export default router;
