/**
 * Matchmaking (docs/design/matchmaking.md). On by default for every signed-in
 * player; an admin can close it to admins only (`mm_open_to_players` = '0').
 *
 * Phase 1: parties, the queue, accept / decline and cooldowns. Writes are
 * same-site JSON, by the signed-in player; no player ids in bodies.
 */
import type { Request, Response, NextFunction } from 'express';
import { Router } from 'express';
import { requireAuth, requestActorId } from '../middleware/auth';
import { resolveViewerIdentity } from '../utils/viewerIdentity';
import { isSameSiteRequest } from '../utils/accountConnections';
import { db } from '../config/database';
import { log } from '../utils/logger';
import {
  matchmakingService,
  MatchmakingError,
  MM_ACCEPT_SECONDS,
  MM_DECLINE_COOLDOWN,
  MM_MATCH_RULES,
  MM_MODE_POOLS,
  MM_MODES,
  MM_RESERVED_SERVERS,
  MM_SEARCH_WINDOW,
} from '../services/matchmaking/matchmakingService';
import {
  isAcceptSeconds,
  isLeaderboardMinGames,
  MODES,
  parseDeclineCooldown,
  parseLeaderboardMinGames,
  parseModePools,
  parseReservedServers,
  parseSearchWindow,
  validateDeclineCooldown,
  validateSearchWindow,
  windowFactor,
} from '../services/matchmaking/rules';
import { RATING_SCALES, type RatingScale } from '../services/matchmaking/ratingScale';
import { hasIntegration, getIntegration } from '../integrations/registry';
import { progressionService, ProgressionError } from '../services/matchmaking/progressionService';
import type { Untrusted } from '../utils/untrusted';

const router = Router();

/** Setting: rated matches in 30 days for a place on the leaderboard (`rules.parseLeaderboardMinGames`). */
const MM_LEADERBOARD_MIN_GAMES = 'mm_leaderboard_min_games';

const cs2Rules = () => (hasIntegration('cs2') ? getIntegration('cs2').matchmakingRules : undefined);

/** The rating, leaderboard and match rule settings, as the admin reads and saves them. */
async function ratingAndRuleSettings() {
  return {
    ratingScale: await matchmakingService.ratingScale(),
    leaderboardMinGames: parseLeaderboardMinGames(
      await db.getAppSettingAsync(MM_LEADERBOARD_MIN_GAMES)
    ),
    matchRules: cs2Rules()?.parse(await db.getAppSettingAsync(MM_MATCH_RULES)) ?? null,
  };
}

/** The search window as the admin settings show it: display Elo, minutes (null = never). */
function searchWindowView(raw: string | null, scale: RatingScale) {
  const w = parseSearchWindow(raw, scale);
  return {
    start: w.start,
    step: w.step,
    cap: w.cap,
    uncappedAfterMinutes: Number.isFinite(w.uncappedAfterSeconds)
      ? w.uncappedAfterSeconds / 60
      : null,
  };
}

/** Setting: '0' limits matchmaking to admins. Unset means open to every signed-in player. */
export const MM_OPEN_TO_PLAYERS = 'mm_open_to_players';

const isOpenToPlayers = (raw: string | null | undefined): boolean => raw !== '0';

type PlayerRequest = Request & { mmPlayerId?: string };

/** A signed-in player (not an API token). Admins always; others once matchmaking is open to players. */
async function requirePlayer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const identity = await resolveViewerIdentity(req);
  if (!identity.realSteamId) {
    res.status(401).json({ success: false, error: 'Sign in to use matchmaking' });
    return;
  }
  if (identity.isImpersonating) {
    res.status(403).json({ success: false, error: 'Stop impersonating to use matchmaking' });
    return;
  }
  if (!identity.isRealAdmin && !isOpenToPlayers(await db.getAppSettingAsync(MM_OPEN_TO_PLAYERS))) {
    res.status(403).json({ success: false, error: 'Matchmaking is not open to players yet' });
    return;
  }
  (req as PlayerRequest).mmPlayerId = identity.realSteamId;
  next();
}

function sameSiteJson(req: Request, res: Response, next: NextFunction): void {
  if (!isSameSiteRequest(req)) {
    res.status(403).json({ success: false, error: 'Request refused' });
    return;
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'Send this request as JSON' });
    return;
  }
  next();
}

const me = (req: Request) => (req as PlayerRequest).mmPlayerId!;

/** Wrap a handler: MatchmakingError → its status, anything else → 500. */
function handle(what: string, fn: (req: Request, res: Response) => Promise<Response | void>) {
  return async (req: Request, res: Response) => {
    try {
      return await fn(req, res);
    } catch (error) {
      if (error instanceof MatchmakingError) {
        return res
          .status(error.status)
          .json({ success: false, code: error.code, error: error.message });
      }
      if (error instanceof ProgressionError) {
        return res.status(error.status).json({ success: false, error: error.message });
      }
      log.error(`[MATCHMAKING] ${what} failed`, error as Error);
      return res.status(500).json({ success: false, error: `Could not ${what}` });
    }
  };
}

/**
 * @openapi
 * /api/matchmaking/status:
 *   get:
 *     tags: [Matchmaking]
 *     summary: Matchmaking status
 *     description: |
 *       Which modes exist and whether players may use it (on unless an admin
 *       closed it).
 *     responses:
 *       200:
 *         description: Matchmaking status
 */
router.get(
  '/status',
  requireAuth,
  handle('read the status', async (_req, res) => {
    const open = isOpenToPlayers(await db.getAppSettingAsync(MM_OPEN_TO_PLAYERS));
    const board = (await db.getAppSettingAsync(MM_LEADERBOARD_PUBLIC)) === '1';
    return res.json({
      success: true,
      enabled: true,
      modes: await matchmakingService.enabledModes(),
      allModes: MODES,
      modePools: parseModePools(await db.getAppSettingAsync(MM_MODE_POOLS)),
      pools: hasIntegration('cs2')
        ? ((await getIntegration('cs2').matchmakingPools?.()) ?? [])
        : [],
      openToPlayers: open,
      leaderboardPublic: board,
      ...(await ratingAndRuleSettings()),
      searchWindow: searchWindowView(
        await db.getAppSettingAsync(MM_SEARCH_WINDOW),
        await matchmakingService.ratingScale()
      ),
      reservedServers: parseReservedServers(await db.getAppSettingAsync(MM_RESERVED_SERVERS)),
      acceptSeconds: await matchmakingService.acceptSeconds(),
      declineCooldown: parseDeclineCooldown(await db.getAppSettingAsync(MM_DECLINE_COOLDOWN)),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/queue:
 *   get:
 *     tags: [Matchmaking]
 *     summary: Queue counts per mode
 *     description: |
 *       Public, for bots and overlays ("3 more for a 2v2"). Per enabled mode:
 *       players and parties searching, players a match needs, how many are
 *       missing, the longest wait in seconds, and players in a lobby being
 *       accepted or playing. Counts only: no names or ids. Poll it (every
 *       30-60 s is plenty); 404 while matchmaking is closed to players.
 *     security: []
 *     responses:
 *       200:
 *         description: The counts
 *       404:
 *         description: Matchmaking is closed to players
 */
router.get(
  '/queue',
  handle('read the queue counts', async (_req, res) => {
    if (!isOpenToPlayers(await db.getAppSettingAsync(MM_OPEN_TO_PLAYERS))) {
      return res.status(404).json({ success: false, error: 'Matchmaking is not open to players' });
    }
    res.set('Cache-Control', 'public, max-age=10');
    return res.json({ success: true, ...(await matchmakingService.publicQueue()) });
  })
);

/**
 * @openapi
 * /api/matchmaking/me:
 *   get:
 *     tags: [Matchmaking]
 *     summary: My party, search, match and cooldown
 *     description: |
 *       404 unless matchmaking is on. A signed-in player; admins only until
 *       matchmaking is open to players.
 *     responses:
 *       200:
 *         description: The caller's matchmaking state
 *       401:
 *         description: Not signed in
 *       403:
 *         description: Not open to players yet, or impersonating
 */
router.get(
  '/me',
  requirePlayer,
  handle('read your matchmaking state', async (req, res) => {
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/party:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Create a party
 *     description: Same-site JSON. Returns the caller's party (a new one with them as leader, or the one they are in) and its invite code.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               mode: { type: string, example: 5v5 }
 *     responses:
 *       200:
 *         description: The party
 *       400:
 *         description: Unknown mode
 */
router.post(
  '/party',
  requirePlayer,
  sameSiteJson,
  handle('create the party', async (req, res) => {
    await matchmakingService.createParty(me(req), req.body?.mode ?? '5v5');
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/party/join:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Join a party by invite code
 *     description: Same-site JSON. Leaves the caller's current party first.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               code: { type: string }
 *     responses:
 *       200:
 *         description: Joined
 *       404:
 *         description: No party with that code
 *       409:
 *         description: The party is full or searching, or the caller is in a match being accepted
 */
router.post(
  '/party/join',
  requirePlayer,
  sameSiteJson,
  handle('join the party', async (req, res) => {
    await matchmakingService.joinParty(me(req), req.body?.code);
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/party/mode:
 *   put:
 *     tags: [Matchmaking]
 *     summary: Pick the party's mode
 *     description: Same-site JSON. Party leader only (a solo player gets a party of one). Not while searching.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               mode: { type: string, example: 2v2 }
 *     responses:
 *       200:
 *         description: The party, in its new mode
 *       400:
 *         description: Unknown mode
 *       403:
 *         description: Not the party leader
 *       409:
 *         description: Searching, the mode is off, or the party is too big for it
 */
router.put(
  '/party/mode',
  requirePlayer,
  sameSiteJson,
  handle('change the party mode', async (req, res) => {
    await matchmakingService.setPartyMode(me(req), req.body?.mode);
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/party/invites:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Invite a player to your party
 *     description: >-
 *       Same-site JSON. Any member may invite; a solo player gets a party of
 *       one. The invite shows in their bell and pops up on any page they have
 *       open. The party holds at most the biggest mode, counting open invites.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { playerId: { type: string } } }
 *     responses:
 *       200: { description: Invited; your matchmaking state }
 *       404: { description: No such player }
 *       409: { description: Already in the party, or the party is full }
 */
router.post(
  '/party/invites',
  requirePlayer,
  sameSiteJson,
  handle('send the invite', async (req, res) => {
    await matchmakingService.invite(me(req), req.body?.playerId);
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/party/invites/{playerId}:
 *   delete:
 *     tags: [Matchmaking]
 *     summary: Take back an invite to your party
 *     parameters:
 *       - { in: path, name: playerId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Taken back }
 */
router.delete(
  '/party/invites/:playerId',
  requirePlayer,
  sameSiteJson,
  handle('take back the invite', async (req, res) => {
    await matchmakingService.cancelInvite(me(req), req.params.playerId);
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/invites/{partyId}/accept:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Join the party that invited you
 *     description: Same-site JSON. Leaves your current party first.
 *     parameters:
 *       - { in: path, name: partyId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Joined; your matchmaking state }
 *       404: { description: The invite is gone }
 *       409: { description: "The party found a match or is full, or you are answering a match (a party still searching stops its search and takes you)" }
 */
router.post(
  '/invites/:partyId/accept',
  requirePlayer,
  sameSiteJson,
  handle('join the party', async (req, res) => {
    await matchmakingService.answerInvite(me(req), req.params.partyId, true);
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

/**
 * @openapi
 * /api/matchmaking/invites/{partyId}/decline:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Decline a party invite
 *     parameters:
 *       - { in: path, name: partyId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Declined }
 *       404: { description: The invite is gone }
 */
router.post(
  '/invites/:partyId/decline',
  requirePlayer,
  sameSiteJson,
  handle('decline the invite', async (req, res) => {
    await matchmakingService.answerInvite(me(req), req.params.partyId, false);
    return res.json({ success: true });
  })
);

/**
 * @openapi
 * /api/matchmaking/party/leave:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Leave the party
 *     description: Same-site JSON. The leader leaving disbands the party. Stops a search.
 *     responses:
 *       200:
 *         description: Left
 *       409:
 *         description: In a match being accepted
 */
router.post(
  '/party/leave',
  requirePlayer,
  sameSiteJson,
  handle('leave the party', async (req, res) => {
    await matchmakingService.leaveParty(me(req));
    return res.json({ success: true });
  })
);

/**
 * @openapi
 * /api/matchmaking/queue:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Start searching
 *     description: Same-site JSON. Party leader only (a solo player gets a party of one). Refused while a party member is on cooldown or in a match (found, in its veto or being played).
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               mode: { type: string, example: 5v5 }
 *               botFill: { type: boolean, description: 'Bots take the empty seats (2v2 and 5v5). The game is unrated: no rating, XP or drops.' }
 *     responses:
 *       200:
 *         description: Searching
 *       403:
 *         description: Not the party leader
 *       409:
 *         description: "Cooldown, a party member is already in a match (`code: in_match`), or the party is too big for the mode"
 *   delete:
 *     tags: [Matchmaking]
 *     summary: Stop searching
 *     description: Same-site JSON. Party leader only.
 *     responses:
 *       200:
 *         description: Stopped
 *       409:
 *         description: In a match being accepted
 */
router.post(
  '/queue',
  requirePlayer,
  sameSiteJson,
  handle('start the search', async (req, res) => {
    await matchmakingService.startSearch(me(req), req.body?.mode ?? '5v5', {
      botFill: req.body?.botFill,
    });
    return res.json({ success: true, ...(await matchmakingService.me(me(req))) });
  })
);

router.delete(
  '/queue',
  requirePlayer,
  sameSiteJson,
  handle('stop the search', async (req, res) => {
    await matchmakingService.stopSearch(me(req));
    return res.json({ success: true });
  })
);

/**
 * @openapi
 * /api/matchmaking/lobbies/{id}/accept:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Accept a found match
 *     description: Same-site JSON. Only a player in that match, before the deadline.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Accepted; `status` is `ready` once everyone has
 *       404:
 *         description: No such match for the caller
 *       409:
 *         description: The match is no longer waiting for answers
 */
router.post(
  '/lobbies/:id/accept',
  requirePlayer,
  sameSiteJson,
  handle('accept the match', async (req, res) => {
    const result = await matchmakingService.accept(me(req), req.params.id);
    return res.json({ success: true, ...result });
  })
);

/**
 * @openapi
 * /api/matchmaking/lobbies/{id}/decline:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Decline a found match
 *     description: |
 *       Same-site JSON. The caller gets a cooldown and their party leaves the
 *       queue; every other party goes back to the front of the queue.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Declined
 *       404:
 *         description: No such match for the caller
 *       409:
 *         description: The match is no longer waiting for answers
 */
router.post(
  '/lobbies/:id/decline',
  requirePlayer,
  sameSiteJson,
  handle('decline the match', async (req, res) => {
    await matchmakingService.decline(me(req), req.params.id);
    return res.json({ success: true });
  })
);

/**
 * @openapi
 * /api/matchmaking/lobbies/{id}/rematch:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Answer "rematch?" after the match ended
 *     description: |
 *       Same-site JSON `{ accept: boolean }`; counts for the caller's whole party. The first yes
 *       (within 2 minutes of the match's end) asks the other team, who have 30 s to answer. Each
 *       team decides by majority of all its players (a tie is a no; so is not answering in time).
 *       Both teams yes: the same teams get a new match (`status: ready`, `lobbyId` of the new
 *       room; 5v5 vetoes its map). Players who did not say yes have to accept it first, like a
 *       found match but without a cooldown; if one does not, the rematch is off. Either team no:
 *       `declined`.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "`status`: voting, declined or ready (with `lobbyId`)"
 *       404:
 *         description: No such match for the caller
 *       409:
 *         description: Too late for a rematch, or a player is in another match
 */
router.post(
  '/lobbies/:id/rematch',
  requirePlayer,
  sameSiteJson,
  handle('answer the rematch', async (req, res) => {
    const accept = (req.body as { accept?: Untrusted } | undefined)?.accept === true;
    const result = await matchmakingService.voteRematch(me(req), req.params.id, accept);
    return res.json({ success: true, ...result });
  })
);

/**
 * @openapi
 * /api/matchmaking/lobbies/{id}:
 *   get:
 *     tags: [Matchmaking]
 *     summary: The match room
 *     description: Only a player in that match. Teams with names and who accepted, the map, and the match once it exists.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The lobby
 *       404:
 *         description: No such match for the caller
 */
router.get(
  '/lobbies/:id',
  requirePlayer,
  handle('read the match', async (req, res) => {
    return res.json({
      success: true,
      lobby: await matchmakingService.lobbyView(me(req), req.params.id),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/matches/{slug}/result:
 *   get:
 *     tags: [Matchmaking]
 *     summary: The post-match screen
 *     description: Only a player of that match. Map scores, the scoreboard, the caller's rating change, XP breakdown and level, and the commends they gave.
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The result
 *       404:
 *         description: No such match for the caller
 */
router.get(
  '/matches/:slug/result',
  requirePlayer,
  handle('read the result', async (req, res) => {
    return res.json({
      success: true,
      result: await progressionService.result(me(req), req.params.slug),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/matches/{slug}/commends/{playerId}:
 *   put:
 *     tags: [Matchmaking]
 *     summary: Thumbs up or down for a player of the same match
 *     description: |
 *       Same-site JSON, within 24 hours of the match ending. Body `{ value: 1, tag? }`
 *       (tag: friendly, team_player, leader, good_comms) or `{ value: -1, tag }`
 *       (tag: toxic, griefing, afk, other). Sending again changes it.
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: playerId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: Bad value or tag, or yourself
 *       404:
 *         description: Not both in that match
 *       409:
 *         description: The match has not ended, or the 24 hours are over
 */
router.put(
  '/matches/:slug/commends/:playerId',
  requirePlayer,
  sameSiteJson,
  handle('save the commend', async (req, res) => {
    const saved = await progressionService.commend(
      me(req),
      req.params.slug,
      req.params.playerId,
      req.body
    );
    return res.json({ success: true, ...saved });
  })
);

/**
 * @openapi
 * /api/matchmaking/players/{id}/progress:
 *   get:
 *     tags: [Matchmaking]
 *     summary: A player's level, XP and commends
 *     description: 404 while matchmaking is off. Level, XP into the level, thumbs up, negative totals for the player and admins only, and the most given tags; never who gave them.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The progress
 */
router.get(
  '/players/:id/progress',
  handle('read the progress', async (req, res) => {
    const { effectiveSteamId, isRealAdmin } = await resolveViewerIdentity(req);
    const withNegatives = isRealAdmin || effectiveSteamId === req.params.id;
    return res.json({
      success: true,
      progress: await progressionService.progress(req.params.id, withNegatives),
    });
  })
);

/** Setting: '1' shows the leaderboard to visitors who are not signed in. */
export const MM_LEADERBOARD_PUBLIC = 'mm_leaderboard_public';

/**
 * @openapi
 * /api/matchmaking/leaderboard:
 *   get:
 *     tags: [Matchmaking]
 *     summary: The matchmaking leaderboard
 *     description: |
 *       Players with at least `minGames` rated matches in the last 30 days (10
 *       unless an admin changed it), best conservative rating first (top 100).
 *       `unplaced` lists players with fewer, most matches first. Signed-in
 *       players only, unless an admin made it public.
 *     parameters:
 *       - in: query
 *         name: mode
 *         schema: { type: string, default: 5v5 }
 *     responses:
 *       200:
 *         description: The leaderboard
 *       401:
 *         description: Not public and not signed in
 */
router.get(
  '/leaderboard',
  handle('read the leaderboard', async (req, res) => {
    if ((await db.getAppSettingAsync(MM_LEADERBOARD_PUBLIC)) !== '1') {
      const identity = await resolveViewerIdentity(req);
      if (!identity.realSteamId)
        return res.status(401).json({ success: false, error: 'Sign in to see the leaderboard' });
    }
    const mode =
      typeof req.query.mode === 'string' && MODES.includes(req.query.mode as never)
        ? req.query.mode
        : '5v5';
    const minGames = parseLeaderboardMinGames(
      await db.getAppSettingAsync(MM_LEADERBOARD_MIN_GAMES)
    );
    return res.json({
      success: true,
      mode,
      minGames,
      ...(await progressionService.leaderboard(mode, minGames)),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/players/{id}/ratings:
 *   get:
 *     tags: [Matchmaking]
 *     summary: A player's matchmaking ratings
 *     description: |
 *       Per mode the rating, matches and wins, or null where the player has none yet. `scale` is
 *       `standard` or `premier` (CS2 Premier numbers). The tournament rating is on the player.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The ratings
 */
router.get(
  '/players/:id/ratings',
  handle('read the ratings', async (req, res) => {
    return res.json({ success: true, ...(await matchmakingService.playerRatings(req.params.id)) });
  })
);

/**
 * @openapi
 * /api/matchmaking/players/{id}/history:
 *   get:
 *     tags: [Matchmaking]
 *     summary: A player's matchmaking matches
 *     description: Newest first, with map, score, result and the rating before and after.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *       - in: query
 *         name: mode
 *         description: Only this mode's matches
 *         schema: { type: string, enum: [5v5, 2v2, 1v1] }
 *     responses:
 *       200:
 *         description: The matches
 */
router.get(
  '/players/:id/history',
  handle('read the history', async (req, res) => {
    const limit = Number(req.query.limit) || 20;
    const mode = MODES.find((m) => m === req.query.mode) ?? null;
    return res.json({
      success: true,
      matches: await progressionService.history(req.params.id, limit, mode),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/admin/players/{id}/xp:
 *   post:
 *     tags: [Matchmaking]
 *     summary: Add or remove XP by hand
 *     description: Admin, same-site JSON. Body `{ amount, note }`; the total never goes below 0.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: amount is not a whole number other than 0
 */
router.post(
  '/admin/players/:id/xp',
  requireAuth,
  sameSiteJson,
  handle('adjust the XP', async (req, res) => {
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    await progressionService.adjustXp(req.params.id, Number(req.body?.amount), note);
    log.info(
      `[AUDIT] ${req.body?.amount} XP for ${req.params.id} by ${requestActorId(req) ?? 'unknown'}: ${note}`
    );
    return res.json({
      success: true,
      progress: await progressionService.progress(req.params.id, true),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/admin/settings:
 *   put:
 *     tags: [Matchmaking]
 *     summary: Matchmaking settings
 *     description: |
 *       Admin. Send only what changes. `openToPlayers` lets every signed-in player use
 *       matchmaking. `acceptSeconds` is how long players have to accept a found match.
 *       `declineCooldown` is the wait after a declined or missed accept: `steps` are seconds for
 *       the 1st, 2nd, … time in 24 hours (the last one repeats); with `enabled: false` nobody
 *       waits. It does not change the cooldown for leaving a match. `ratingScale` moves every
 *       stored matchmaking rating to that scale. `matchRules` replaces the rules for matches that
 *       start from now on; a server setting that cannot be used is refused (400, `lines`).
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               openToPlayers: { type: boolean }
 *               acceptSeconds: { type: integer, minimum: 5, maximum: 300, default: 20 }
 *               declineCooldown:
 *                 type: object
 *                 required: [enabled, steps]
 *                 properties:
 *                   enabled: { type: boolean, default: true }
 *                   steps:
 *                     type: array
 *                     minItems: 1
 *                     maxItems: 10
 *                     items: { type: integer, minimum: 1, maximum: 604800 }
 *                     default: [120, 600, 3600, 86400]
 *               ratingScale: { type: string, enum: [standard, premier], default: standard }
 *               leaderboardMinGames: { type: integer, minimum: 1, maximum: 100, default: 10 }
 *               matchRules:
 *                 type: object
 *                 properties:
 *                   halftimeSeconds: { type: integer, minimum: 0, maximum: 300, default: 15 }
 *                   teamDamage: { type: boolean, default: false, description: 'Fire, knives and the Zeus hurt teammates' }
 *                   serverSettings: { type: string, description: 'More server settings, one per line: name and value' }
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: A value is not valid
 */
router.put(
  '/admin/settings',
  requireAuth,
  sameSiteJson,
  handle('save the settings', async (req, res) => {
    const open = req.body?.openToPlayers;
    const board = req.body?.leaderboardPublic;
    const modesInput = req.body?.modes;
    if (
      modesInput !== undefined &&
      !(
        Array.isArray(modesInput) &&
        modesInput.length > 0 &&
        modesInput.every((m) => MODES.includes(m))
      )
    ) {
      return res
        .status(400)
        .json({ success: false, error: `modes must be a non-empty list of ${MODES.join(', ')}` });
    }
    const acceptInput = req.body?.acceptSeconds;
    if (acceptInput !== undefined && !isAcceptSeconds(acceptInput)) {
      return res
        .status(400)
        .json({ success: false, error: 'acceptSeconds must be a whole number from 5 to 300' });
    }
    const cooldownInput = req.body?.declineCooldown;
    const cooldown =
      cooldownInput === undefined ? undefined : validateDeclineCooldown(cooldownInput);
    if (cooldown === null) {
      return res.status(400).json({
        success: false,
        error:
          'declineCooldown needs enabled (boolean) and steps: 1 to 10 whole numbers of seconds, each 1-604800',
      });
    }
    const scaleInput = req.body?.ratingScale;
    if (scaleInput !== undefined && !RATING_SCALES.includes(scaleInput)) {
      return res
        .status(400)
        .json({ success: false, error: `ratingScale must be ${RATING_SCALES.join(' or ')}` });
    }
    const minGamesInput = req.body?.leaderboardMinGames;
    if (minGamesInput !== undefined && !isLeaderboardMinGames(minGamesInput)) {
      return res.status(400).json({
        success: false,
        error: 'leaderboardMinGames must be a whole number from 1 to 100',
      });
    }
    const rulesInput = req.body?.matchRules;
    const rules = rulesInput === undefined ? undefined : cs2Rules()?.validate(rulesInput);
    if (rulesInput !== undefined && !rules?.rules) {
      return res.status(400).json({
        success: false,
        error: rules?.error ?? 'matchRules needs the CS2 module',
        ...(rules?.lines ? { lines: rules.lines } : {}),
      });
    }
    const scale =
      (scaleInput as RatingScale | undefined) ?? (await matchmakingService.ratingScale());
    const poolsInput = req.body?.modePools;
    if (poolsInput !== undefined) {
      const ok =
        poolsInput !== null &&
        typeof poolsInput === 'object' &&
        !Array.isArray(poolsInput) &&
        Object.entries(poolsInput as Record<string, Untrusted>).every(
          ([m, id]) =>
            MODES.includes(m as never) &&
            (id === null || (Number.isInteger(id) && (id as number) > 0))
        );
      if (!ok)
        return res.status(400).json({
          success: false,
          error: 'modePools maps a mode to a pool id, or null for the default',
        });
      const next = { ...parseModePools(await db.getAppSettingAsync(MM_MODE_POOLS)) } as Record<
        string,
        number
      >;
      for (const [m, id] of Object.entries(poolsInput as Record<string, number | null>)) {
        if (id === null) delete next[m];
        else next[m] = id;
      }
      await db.setAppSettingAsync(
        MM_MODE_POOLS,
        Object.keys(next).length ? JSON.stringify(next) : null
      );
    }
    const reservedInput = req.body?.reservedServers;
    if (
      reservedInput !== undefined &&
      !(Number.isInteger(reservedInput) && reservedInput >= 0 && reservedInput <= 50)
    ) {
      return res
        .status(400)
        .json({ success: false, error: 'reservedServers must be a whole number from 0 to 50' });
    }
    const windowInput = req.body?.searchWindow;
    const window = windowInput === undefined ? undefined : validateSearchWindow(windowInput, scale);
    if (window === null) {
      return res.status(400).json({
        success: false,
        error: `searchWindow needs whole numbers: start 0-${2000 * windowFactor(scale)}, step 0-${1000 * windowFactor(scale)}, cap 0-${5000 * windowFactor(scale)} (at least start), uncappedAfterMinutes 1-120 or null`,
      });
    }
    if (open !== undefined && typeof open !== 'boolean') {
      return res.status(400).json({ success: false, error: 'openToPlayers must be a boolean' });
    }
    if (board !== undefined && typeof board !== 'boolean') {
      return res.status(400).json({ success: false, error: 'leaderboardPublic must be a boolean' });
    }
    if (modesInput !== undefined)
      await db.setAppSettingAsync(MM_MODES, JSON.stringify([...new Set(modesInput)]));
    if (
      open === undefined &&
      board === undefined &&
      window === undefined &&
      reservedInput === undefined &&
      acceptInput === undefined &&
      cooldown === undefined &&
      scaleInput === undefined &&
      minGamesInput === undefined &&
      rules === undefined &&
      modesInput === undefined &&
      poolsInput === undefined
    ) {
      return res.status(400).json({
        success: false,
        error:
          'Send openToPlayers, leaderboardPublic, modes, modePools, searchWindow, reservedServers, acceptSeconds, declineCooldown, ratingScale, leaderboardMinGames and/or matchRules',
      });
    }
    if (reservedInput !== undefined)
      await db.setAppSettingAsync(
        MM_RESERVED_SERVERS,
        reservedInput ? String(reservedInput) : null
      );
    if (acceptInput !== undefined)
      await db.setAppSettingAsync(MM_ACCEPT_SECONDS, String(acceptInput));
    if (cooldown !== undefined)
      await db.setAppSettingAsync(MM_DECLINE_COOLDOWN, JSON.stringify(cooldown));
    if (minGamesInput !== undefined)
      await db.setAppSettingAsync(MM_LEADERBOARD_MIN_GAMES, String(minGamesInput));
    if (rules?.rules) await db.setAppSettingAsync(MM_MATCH_RULES, JSON.stringify(rules.rules));
    // Before the window: the change rescales the stored one, and a new one is on the new scale.
    if (scaleInput !== undefined) await matchmakingService.setRatingScale(scaleInput);
    if (window !== undefined) await db.setAppSettingAsync(MM_SEARCH_WINDOW, JSON.stringify(window));
    if (open !== undefined) await db.setAppSettingAsync(MM_OPEN_TO_PLAYERS, open ? null : '0');
    if (board !== undefined) await db.setAppSettingAsync(MM_LEADERBOARD_PUBLIC, board ? '1' : null);
    log.info(`[AUDIT] Matchmaking settings changed by ${requestActorId(req) ?? 'unknown'}`, {
      openToPlayers: open,
      leaderboardPublic: board,
      acceptSeconds: acceptInput,
      declineCooldown: cooldown,
      ratingScale: scaleInput,
      leaderboardMinGames: minGamesInput,
      matchRules: rules?.rules,
    });
    return res.json({
      success: true,
      openToPlayers: isOpenToPlayers(await db.getAppSettingAsync(MM_OPEN_TO_PLAYERS)),
      leaderboardPublic: (await db.getAppSettingAsync(MM_LEADERBOARD_PUBLIC)) === '1',
      ...(await ratingAndRuleSettings()),
      searchWindow: searchWindowView(await db.getAppSettingAsync(MM_SEARCH_WINDOW), scale),
      reservedServers: parseReservedServers(await db.getAppSettingAsync(MM_RESERVED_SERVERS)),
      acceptSeconds: await matchmakingService.acceptSeconds(),
      declineCooldown: parseDeclineCooldown(await db.getAppSettingAsync(MM_DECLINE_COOLDOWN)),
      modes: await matchmakingService.enabledModes(),
      modePools: parseModePools(await db.getAppSettingAsync(MM_MODE_POOLS)),
    });
  })
);

/**
 * @openapi
 * /api/matchmaking/admin/queue:
 *   get:
 *     tags: [Matchmaking]
 *     summary: The live queue
 *     description: Admin. Parties searching (and how long), open lobbies, and penalties from the last 24 hours.
 *     responses:
 *       200:
 *         description: The queue
 */
router.get(
  '/admin/queue',
  requireAuth,
  handle('read the queue', async (_req, res) => {
    return res.json({ success: true, ...(await matchmakingService.adminQueue()) });
  })
);

/**
 * @openapi
 * /api/matchmaking/admin/commends/review:
 *   get:
 *     tags: [Matchmaking]
 *     summary: Players to review for thumbs down
 *     description: |
 *       Admin. Players with a thumbs down from 5 or more different voters in
 *       the last 30 days; voters in the same party in a match count as one.
 *       With the reasons given.
 *     responses:
 *       200:
 *         description: The list
 */
router.get(
  '/admin/commends/review',
  requireAuth,
  handle('read the review list', async (_req, res) => {
    return res.json({ success: true, players: await progressionService.reviewList() });
  })
);

/**
 * @openapi
 * /api/matchmaking/admin/players/{id}/cooldown:
 *   delete:
 *     tags: [Matchmaking]
 *     summary: Clear a player's matchmaking cooldown
 *     description: Admin, same-site JSON.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Cleared; `cleared` is how many penalties were lifted
 */
router.delete(
  '/admin/players/:id/cooldown',
  requireAuth,
  sameSiteJson,
  handle('clear the cooldown', async (req, res) => {
    const admin = requestActorId(req) ?? 'admin';
    const cleared = await matchmakingService.clearCooldown(req.params.id, admin);
    log.info(`[AUDIT] Matchmaking cooldown of ${req.params.id} cleared by ${admin} (${cleared})`);
    return res.json({ success: true, cleared });
  })
);

export default router;
