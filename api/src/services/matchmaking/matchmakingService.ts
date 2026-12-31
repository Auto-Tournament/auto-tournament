/**
 * Matchmaking phase 1 (docs/design/matchmaking.md): parties, the queue, the
 * matching loop and accept / decline with cooldowns. A lobby whose players
 * all accepted becomes a standalone match (`matches.source = 'matchmaking'`,
 * one random map from the game's matchmaking pool) that the scheduler
 * allocates like a manual match; Ready Up then whitelists the ten players.
 *
 * The queue lives in the database, so a restart loses nothing; lobbies that
 * were still accepting are cancelled without penalty and their parties go
 * back to searching. Every change runs through one in-process lock, so the
 * loop and the API never interleave.
 */
import { playedMapOf } from './playedMap';
import { getGameRatings } from '../gameRatings';
import { randomInt, randomUUID } from 'crypto';
import { db } from '../../config/database';
import { log } from '../../utils/logger';
import { hasIntegration, getIntegration } from '../../integrations/registry';
import { matchService } from '../matchService';
import { configuredPublicOrigin } from '../../utils/publicOrigin';
import { rating as osRating, rate as osRate } from 'openskill';
import {
  convertSkill,
  displayRating,
  isTypedRating,
  parseRatingScale,
  seedSkill,
  skillAt,
  typedSigma,
  type RatingScale,
} from './ratingScale';
import { matchLiveStatsService } from '../matchLiveStatsService';
import type { DbMatchRow } from '../../types/database.types';
import { progressionService } from './progressionService';
import { playerConnectionService } from '../playerConnectionService';
import {
  emitMatchmakingChanged,
  emitSocialChanged,
  emitTopic,
  onlinePlayerCount,
} from '../socketService';
import { notificationService } from '../notificationService';
import { canInvite, gameName, gameRowId, missingForGame } from '../gameReadiness';
import { settingsService } from '../settingsService';
import {
  ABANDON_WINDOW_SECONDS,
  abandonCooldownSeconds,
  isAbandon,
  everyoneGone,
  cooldownSeconds,
  findGroup,
  inviteCode,
  isMode,
  MODES,
  parseAcceptSeconds,
  parseDeclineCooldown,
  parseEnabledModes,
  parseModePools,
  OFFENCE_WINDOW_SECONDS,
  partyRating,
  pickCaptain,
  parseReservedServers,
  parseSearchWindow,
  searchWindow,
  splitTeams,
  TEAM_SIZE,
  type MatchmakingMode,
  type QueuedParty,
  BOT_FILL_MODES,
  findBotFillGroup,
  splitBotFill,
  rematchOpen,
  rematchOutcome,
  rescaleSearchWindow,
  REMATCH_ANSWER_SECONDS,
  REMATCH_SECONDS,
} from './rules';
import type { Untrusted } from '../../utils/untrusted';

export class MatchmakingError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

interface PartyRow {
  id: string;
  leader_player_id: string;
  mode: string;
  invite_code: string;
}

interface EntryRow {
  id: string;
  party_id: string;
  mode: string;
  queued_at: number;
  status: string;
  lobby_id: string | null;
  bot_fill?: boolean | null;
}

interface LobbyRow {
  id: string;
  mode: string;
  status: string;
  accept_deadline: number;
  cancel_reason: string | null;
  bot_fill?: boolean | null;
  rematch_lobby_id?: string | null;
  rematch_offer_at?: number | null;
  rematch_offer_team?: number | null;
  rematch_outcome?: string | null;
}

interface LobbyPlayerRow {
  player_id: string;
  party_id: string;
  team: number;
  queued_at?: number | null;
  accepted_at: number | null;
  declined_at: number | null;
  rematch_at?: number | null;
  rematch_declined_at?: number | null;
}

/** A lobby's rematch as one of its players sees it (MatchmakingService.rematchView). */
export interface RematchView {
  /** Votes are still taken (until `deadline`, epoch seconds). */
  open: boolean;
  deadline: number | null;
  /** The team whose player asked first; null until someone said yes. */
  offerTeam: number | null;
  /** The caller's team. */
  team: number;
  teams: Array<{ team: number; yes: number; no: number; total: number }>;
  yes: number;
  total: number;
  you: 'yes' | 'no' | null;
  declined: boolean;
  /** The new match's room once both teams said yes. */
  lobbyId: string | null;
}

/** The notice of an invite to a party (one per party per player). */
const inviteKey = (partyId: string) => `party_invite:${partyId}`;

/** A ready lobby's match, for "Back to your match" on every page. */
export interface LobbyMatchState {
  /** `vote`: the map vote runs. `server`: it waits for a server. `join`: players can connect. */
  phase: 'vote' | 'server' | 'join' | 'live';
  /** In the vote: whether it is the caller's team's turn, and to do what. */
  yourTurn: boolean | null;
  action: 'ban' | 'pick' | 'side_pick' | null;
  /** Live: rounds won by the caller's team and the other one. */
  own: number | null;
  other: number | null;
}

export interface MatchmakingMe {
  party: {
    id: string;
    leader: string;
    mode: string;
    inviteCode: string;
    members: string[];
    /** The members with their names and avatars, in `members` order. */
    people: Array<{ id: string; name: string; avatarUrl: string | null }>;
    /** Players invited who have not answered yet. */
    invited: Array<{ id: string; name: string; avatarUrl: string | null }>;
  } | null;
  /** Party members (or the caller alone) playing in a running tournament: nobody in it can search. */
  inTournament: Array<{ id: string; name: string; tournament: string }>;
  /** Party members (or the caller alone) not set up for the game yet: the game on their profile, or its account. Searching waits for them. */
  notReady: Array<{ id: string; name: string; missing: 'game' | 'account' }>;
  /** Open invites to the caller from other parties, newest first. */
  invites: Array<{
    partyId: string;
    from: { id: string; name: string; avatarUrl: string | null };
    mode: string;
    size: number;
  }>;
  /** botFill: the party asked for bots in the empty seats (an unrated game). */
  queue: { mode: string; queuedAt: number; status: string; botFill: boolean } | null;
  /** Players searching right now, per mode (the Play page's "in the queue"). */
  queueCounts: Record<string, number>;
  /** Players in a matchmaking match that has not finished, per mode (the Play page's "in a match"). */
  matchCounts: Record<string, number>;
  lobby: {
    id: string;
    mode: string;
    status: string;
    acceptDeadline: number;
    /** Set once the lobby's match exists. */
    matchSlug: string | null;
    map: string | null;
    accepted: number;
    total: number;
    youAccepted: boolean;
    team: number;
    /** Where the match is, once every player accepted; null before that. */
    match: LobbyMatchState | null;
  } | null;
  cooldownUntil: number | null;
  /** The caller's matchmaking rating in their party's mode (5v5 by default), once they have played (display Elo). */
  rating: { elo: number; games: number; wins: number } | null;
  /** The modes players can search on this site. */
  modes: string[];
  /** Seconds players have to accept a found match. */
  acceptSeconds: number;
  /**
   * A rematch someone asked for after the caller's last match (`room` = that match's room),
   * while it is answered and 15 s after; null when there is none.
   */
  rematch: (RematchView & { room: string }) | null;
  /** Signed-in players with the site open. */
  online: number;
  /** Typical seconds from searching to a match found, per mode; null with too few recent games. */
  waitSeconds: Record<string, number | null>;
  /** Each mode's rules for its card: rounds per half (MR) and the map pool's name (null = the default pool). */
  modeRules: Record<string, { maxRounds: number; pool: string | null }>;
  /**
   * The rating window a search widens through (display Elo): `start`, plus
   * `step` every `everySeconds`, up to `cap`; any rating after
   * `uncappedAfterSeconds` (null = never). The queue screen shows it live.
   */
  searchWindow: {
    start: number;
    step: number;
    everySeconds: number;
    cap: number;
    uncappedAfterSeconds: number | null;
  };
}

/**
 * mp_maxrounds per mode: CS2's competitive defaults, MR24 for 5v5 and MR16 for wingman (it was
 * 12 and 8, which players at NTLAN found too short, 2026-10-16). 1v1 has no competitive default
 * and stays at 12.
 */
const MODE_MAX_ROUNDS: Record<MatchmakingMode, number> = { '5v5': 24, '2v2': 16, '1v1': 12 };

/**
 * Sides and objective per mode. 5v5 keeps the knife round. 1v1 and 2v2 draw
 * the starting sides (a knife duel for sides is no fun with one or two
 * players); 1v1 is an aim duel with no bomb, elimination only.
 */
export function matchmakingSides(mode: MatchmakingMode): {
  map_sides?: string[];
  cvars?: Record<string, number>;
} {
  if (mode === '5v5') return {};
  const sides = { map_sides: [randomInt(2) === 0 ? 'team1_ct' : 'team2_ct'] };
  return mode === '1v1' ? { ...sides, cvars: { mp_give_player_c4: 0 } } : sides;
}

/** Run `fn` in one database transaction: all of it, or nothing. */
async function inTransaction(
  fn: (client: Parameters<Parameters<typeof db.withClient>[0]>[0]) => Promise<void>
): Promise<void> {
  await db.withClient(async (client) => {
    await client.query('BEGIN');
    try {
      await fn(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
}

/** Whether a match picks its map by veto and that is not done. */
function vetoOpen(match: DbMatchRow): boolean {
  try {
    const config = JSON.parse(match.config || '{}') as { vetoDisabled?: boolean };
    const veto = JSON.parse(match.veto_state || '{}') as { status?: string };
    return config.vetoDisabled === false && veto.status !== 'completed';
  } catch {
    return false;
  }
}

/** What the team whose turn it is does; every veto opens with a ban. */
function vetoAction(match: DbMatchRow): LobbyMatchState['action'] {
  try {
    const veto = JSON.parse(match.veto_state || '{}') as { currentAction?: string };
    if (veto.currentAction === 'pick' || veto.currentAction === 'side_pick')
      return veto.currentAction;
  } catch {
    // An unreadable state: the veto starts over.
  }
  return 'ban';
}

/** Fewer found matches than this in the last week says nothing about the wait. */
const MIN_WAIT_SAMPLES = 3;

const LOOP_MS = 2000;

/** Setting: the admin's search window (JSON, `rules.parseSearchWindow`). */
export const MM_SEARCH_WINDOW = 'mm_search_window';

/** Setting: the modes players can search (JSON array, `rules.parseEnabledModes`). */
export const MM_MODES = 'mm_modes';

/** Setting: the map pool per mode (JSON `{ mode: poolId }`, `rules.parseModePools`). */
export const MM_MODE_POOLS = 'mm_mode_pools';

/** Setting: servers tournament matches leave free while matchmaking has players waiting. */
export const MM_RESERVED_SERVERS = 'mm_reserved_servers';

/** Setting: seconds to accept a found match (`rules.parseAcceptSeconds`). */
export const MM_ACCEPT_SECONDS = 'mm_accept_seconds';

/** Setting: the cooldown for a decline or no-show (JSON, `rules.parseDeclineCooldown`). */
export const MM_DECLINE_COOLDOWN = 'mm_decline_cooldown';

/** Setting: the scale matchmaking ratings are shown on ('premier', else standard; `ratingScale`). */
export const MM_RATING_SCALE = 'mm_rating_scale';

/** Setting: the game's own rules for matchmaking matches (JSON; `matchmakingRules` of the module). */
export const MM_MATCH_RULES = 'mm_match_rules';

interface RatingRow {
  player_id: string;
  mu: number;
  sigma: number;
  games: number;
  wins: number;
}

export class MatchmakingService {
  private chain: Promise<void> = Promise.resolve();
  /** Presence of each live matchmaking match: since when it is watched, and who was last seen when. */
  private presence = new Map<string, { since: number; lastSeen: Map<string, number> }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly clock: () => number = () => Math.floor(Date.now() / 1000)) {}

  /** Players whose state the running change touched; told (`mm:changed`) when it ends. */
  private touched = new Set<string>();

  private touch(...playerIds: string[]): void {
    for (const id of playerIds) this.touched.add(id);
  }

  /** Run `fn` after every change before it: the loop and the API never interleave. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const wrapped = async () => {
      try {
        return await fn();
      } finally {
        if (this.touched.size > 0) {
          emitMatchmakingChanged(this.touched);
          // The admins' queue panel too (the `matchmaking` topic).
          emitTopic('matchmaking', { admin: true });
          this.touched = new Set();
        }
      }
    };
    const run = this.chain.then(wrapped, wrapped);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  // --- parties ---------------------------------------------------------

  private async partyOf(playerId: string): Promise<PartyRow | undefined> {
    return db.queryOneAsync<PartyRow>(
      `SELECT p.id, p.leader_player_id, p.mode, p.invite_code
         FROM mm_parties p JOIN mm_party_members m ON m.party_id = p.id
        WHERE m.player_id = ?`,
      [playerId]
    );
  }

  /** The game a party plays (matchmaking is CS2 today; the column is ready for more). */
  private async partyGame(partyId: string): Promise<string> {
    const row = await db.queryOneAsync<{ game: string | null }>(
      'SELECT game FROM mm_parties WHERE id = ?',
      [partyId]
    );
    return row?.game || 'cs2';
  }

  private async members(partyId: string): Promise<string[]> {
    const rows = await db.queryAsync<{ player_id: string }>(
      'SELECT player_id FROM mm_party_members WHERE party_id = ? ORDER BY joined_at, player_id',
      [partyId]
    );
    return rows.map((r) => r.player_id);
  }

  /** Mark everyone in a party as changed. */
  private async touchParty(partyId: string): Promise<void> {
    this.touch(...(await this.members(partyId)));
  }

  private async entryOf(partyId: string): Promise<EntryRow | undefined> {
    return db.queryOneAsync<EntryRow>('SELECT * FROM mm_queue_entries WHERE party_id = ?', [
      partyId,
    ]);
  }

  private async newParty(playerId: string, mode: MatchmakingMode): Promise<PartyRow> {
    const party: PartyRow = {
      id: randomUUID(),
      leader_player_id: playerId,
      mode,
      invite_code: inviteCode(),
    };
    await db.runAsync(
      'INSERT INTO mm_parties (id, leader_player_id, mode, invite_code, created_at) VALUES (?, ?, ?, ?, ?)',
      [party.id, playerId, mode, party.invite_code, this.clock()]
    );
    await db.runAsync(
      'INSERT INTO mm_party_members (party_id, player_id, joined_at) VALUES (?, ?, ?)',
      [party.id, playerId, this.clock()]
    );
    return party;
  }

  /** The caller's party, created (as its leader) when they have none. */
  createParty(playerId: string, mode: Untrusted = '5v5'): Promise<PartyRow> {
    return this.locked(async () => {
      if (!isMode(mode)) throw new MatchmakingError(400, 'invalid_mode', 'Unknown mode');
      return (await this.partyOf(playerId)) ?? this.newParty(playerId, mode);
    });
  }

  joinParty(playerId: string, code: Untrusted): Promise<PartyRow> {
    return this.locked(async () => {
      if (typeof code !== 'string' || !/^[A-Z0-9]{6,16}$/.test(code.trim().toUpperCase())) {
        throw new MatchmakingError(400, 'invalid_code', 'That invite code is not valid');
      }
      const party = await db.queryOneAsync<PartyRow>(
        'SELECT id, leader_player_id, mode, invite_code FROM mm_parties WHERE invite_code = ?',
        [code.trim().toUpperCase()]
      );
      if (!party)
        throw new MatchmakingError(404, 'party_not_found', 'No party with that invite code');
      return this.enter(playerId, party);
    });
  }

  /** Put the player in this party (leaving theirs): the shared half of joining by code and by invite. */
  private async enter(playerId: string, party: PartyRow): Promise<PartyRow> {
    const current = await this.partyOf(playerId);
    if (current?.id === party.id) return party;
    const entry = await this.entryOf(party.id);
    if (entry && (entry.status !== 'searching' || entry.lobby_id)) {
      throw new MatchmakingError(
        409,
        'party_searching',
        'That party has found a match; join after it'
      );
    }
    // A party still searching stops when someone joins it: they invited the player while
    // queued, so the search goes on with them once the leader starts it again.
    if (entry) {
      await db.runAsync('DELETE FROM mm_queue_entries WHERE party_id = ?', [party.id]);
      this.touch(...(await this.members(party.id)));
    }
    // A party can grow to the biggest mode on the site; when it outgrows its
    // mode, it moves to the smallest one it fits.
    const modes = await this.enabledModes();
    const members = await this.members(party.id);
    if (members.length >= Math.max(...modes.map((m) => TEAM_SIZE[m]))) {
      throw new MatchmakingError(409, 'party_full', 'That party is full');
    }
    if (current) await this.leave(playerId, current);
    await db.runAsync(
      'INSERT INTO mm_party_members (party_id, player_id, joined_at) VALUES (?, ?, ?)',
      [party.id, playerId, this.clock()]
    );
    const size = members.length + 1;
    if (size > TEAM_SIZE[party.mode as MatchmakingMode]) {
      const fits = modes
        .filter((m) => TEAM_SIZE[m] >= size)
        .sort((a, b) => TEAM_SIZE[a] - TEAM_SIZE[b]);
      if (fits[0]) {
        party.mode = fits[0];
        await db.runAsync('UPDATE mm_parties SET mode = ? WHERE id = ?', [party.mode, party.id]);
      }
    }
    // An invite to this party is answered by being in it.
    const invited = await db.queryAsync(
      'DELETE FROM mm_party_invites WHERE party_id = ? AND to_id = ? RETURNING to_id',
      [party.id, playerId]
    );
    if (invited.length > 0)
      await notificationService.answer(playerId, inviteKey(party.id), 'joined');
    await this.touchParty(party.id);
    emitSocialChanged([playerId]);
    return party;
  }

  /**
   * Invite a player to the caller's party (made, with the caller as leader,
   * when they have none). Any member may invite; the party can grow to the
   * biggest mode on the site, counting invites still open.
   */
  invite(playerId: string, targetId: Untrusted): Promise<void> {
    return this.locked(async () => {
      if (typeof targetId !== 'string' || !/^\d{1,20}$/.test(targetId)) {
        throw new MatchmakingError(400, 'invalid_player', 'That is not a player');
      }
      if (targetId === playerId)
        throw new MatchmakingError(400, 'self', 'You are already in your party');
      const target = await db.queryOneAsync<{ id: string; name: string }>(
        'SELECT id, name FROM players WHERE id = ?',
        [targetId]
      );
      if (!target) throw new MatchmakingError(404, 'not_found', 'No player with that id');
      const modes = await this.enabledModes();
      const current = await this.partyOf(playerId);
      const game = current ? await this.partyGame(current.id) : 'cs2';
      const allowed = await canInvite(playerId, targetId, game);
      if (allowed === 'nobody')
        throw new MatchmakingError(
          403,
          'invites_off',
          `${target.name} does not take party invites`
        );
      if (allowed === 'friends')
        throw new MatchmakingError(
          403,
          'friends_only',
          `${target.name} takes party invites from friends only`
        );
      if (allowed === 'no_game') {
        throw new MatchmakingError(
          409,
          'no_game',
          `${target.name} has not added ${gameName(game)} to their profile`
        );
      }
      const party = current ?? (await this.newParty(playerId, modes[0] ?? '5v5'));
      const members = await this.members(party.id);
      if (members.includes(targetId))
        throw new MatchmakingError(409, 'already_member', 'They are already in your party');
      const open = await db.queryAsync<{ to_id: string }>(
        'SELECT to_id FROM mm_party_invites WHERE party_id = ?',
        [party.id]
      );
      if (open.some((r) => r.to_id === targetId)) return;
      if (members.length + open.length >= Math.max(...modes.map((m) => TEAM_SIZE[m]))) {
        throw new MatchmakingError(
          409,
          'party_full',
          'Your party is full, counting the invites still open'
        );
      }
      await db.runAsync(
        'INSERT INTO mm_party_invites (party_id, to_id, from_id, created_at) VALUES (?, ?, ?, ?)',
        [party.id, targetId, playerId, this.clock()]
      );
      const [from] = await this.people([playerId]);
      await notificationService.notify(
        targetId,
        'party_invite',
        { partyId: party.id, from, mode: party.mode, size: members.length },
        inviteKey(party.id)
      );
      await this.touchParty(party.id);
      this.touch(targetId);
      emitSocialChanged([targetId]);
    });
  }

  /** Take back an invite (any member of the party). */
  cancelInvite(playerId: string, targetId: Untrusted): Promise<void> {
    return this.locked(async () => {
      const party = await this.partyOf(playerId);
      if (!party || typeof targetId !== 'string') return;
      await db.runAsync('DELETE FROM mm_party_invites WHERE party_id = ? AND to_id = ?', [
        party.id,
        targetId,
      ]);
      await notificationService.withdraw(targetId, inviteKey(party.id));
      await this.touchParty(party.id);
      this.touch(targetId);
      emitSocialChanged([targetId]);
    });
  }

  /** Answer an invite: join that party (leaving your own), or decline it. */
  answerInvite(playerId: string, partyId: Untrusted, accept: boolean): Promise<void> {
    return this.locked(async () => {
      if (typeof partyId !== 'string')
        throw new MatchmakingError(400, 'invalid_party', 'That is not a party');
      const invite = await db.queryOneAsync(
        'SELECT 1 FROM mm_party_invites WHERE party_id = ? AND to_id = ?',
        [partyId, playerId]
      );
      if (!invite)
        throw new MatchmakingError(
          404,
          'invite_gone',
          'That invite is gone: the party ended or took it back'
        );
      if (!accept) {
        await db.runAsync('DELETE FROM mm_party_invites WHERE party_id = ? AND to_id = ?', [
          partyId,
          playerId,
        ]);
        await notificationService.answer(playerId, inviteKey(partyId), 'declined');
        await this.touchParty(partyId);
        this.touch(playerId);
        emitSocialChanged([playerId]);
        return;
      }
      const party = await db.queryOneAsync<PartyRow>(
        'SELECT id, leader_player_id, mode, invite_code FROM mm_parties WHERE id = ?',
        [partyId]
      );
      if (!party) throw new MatchmakingError(404, 'invite_gone', 'That party has ended');
      await this.enter(playerId, party);
    });
  }

  /**
   * Who of `ids` plays in a running tournament (a starter or sub in its
   * lineup, on a team in it, or a shuffle player who has not left). They
   * cannot queue until it ends.
   */
  private async inTournament(ids: string[]): Promise<MatchmakingMe['inTournament']> {
    if (ids.length === 0) return [];
    const rows = await db.queryAsync<{ id: string; name: string; tournament: string }>(
      `SELECT DISTINCT ON (p.id) p.id, p.name, t.name AS tournament
         FROM players p
         JOIN tournament t ON t.status = 'in_progress'
        WHERE p.id = ANY(?::text[])
          AND (
            EXISTS (SELECT 1 FROM tournament_lineups l WHERE l.tournament_id = t.id AND l.player_id = p.id)
            OR EXISTS (
              SELECT 1 FROM team_members tm
               WHERE tm.account_uid::text = p.uid::text
                 AND (t.team_ids::jsonb @> to_jsonb(tm.team_id)
                      OR EXISTS (SELECT 1 FROM tournament_registrations r WHERE r.tournament_id = t.id AND r.team_id = tm.team_id))
            )
            OR EXISTS (
              SELECT 1 FROM shuffle_tournament_players sp
               WHERE sp.tournament_id = t.id AND sp.player_id = p.id AND sp.left_at IS NULL
            )
          )
        ORDER BY p.id, t.id`,
      [ids]
    );
    return rows;
  }

  /**
   * Who of `ids` is in a match that is found, in its veto or being played (`except`: not this
   * lobby). A lobby whose match was deleted holds nobody.
   */
  private async inMatch(ids: string[], except = ''): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await db.queryAsync<{ player_id: string }>(
      `SELECT DISTINCT lp.player_id FROM mm_lobby_players lp
         JOIN mm_lobbies l ON l.id = lp.lobby_id
         LEFT JOIN matches m ON m.slug = l.match_slug
        WHERE lp.player_id = ANY(?::text[]) AND l.id <> ?
          AND (l.status = 'accepting'
               OR (l.status = 'ready' AND m.status NOT IN ('completed', 'cancelled')))`,
      [ids, except]
    );
    return rows.map((r) => r.player_id);
  }

  private async notReady(ids: string[], game: string): Promise<MatchmakingMe['notReady']> {
    const missing = await missingForGame(ids, game);
    if (missing.size === 0) return [];
    const people = await this.people([...missing.keys()]);
    return people.map((p) => ({ id: p.id, name: p.name, missing: missing.get(p.id)! }));
  }

  /** Open invites to the player, newest first (the Play page shows them). */
  private async invitesTo(playerId: string): Promise<
    Array<{
      partyId: string;
      from: { id: string; name: string; avatarUrl: string | null };
      mode: string;
      size: number;
    }>
  > {
    const rows = await db.queryAsync<{
      party_id: string;
      from_id: string;
      mode: string;
      size: number | string;
    }>(
      `SELECT i.party_id, i.from_id, p.mode, (SELECT COUNT(*) FROM mm_party_members m WHERE m.party_id = p.id) AS size
         FROM mm_party_invites i JOIN mm_parties p ON p.id = i.party_id
        WHERE i.to_id = ? ORDER BY i.created_at DESC`,
      [playerId]
    );
    const people = await this.people(rows.map((r) => r.from_id));
    return rows.map((r, i) => ({
      partyId: r.party_id,
      from: people[i],
      mode: r.mode,
      size: Number(r.size),
    }));
  }

  /** The leader picks the party's mode. Not while searching, and only a mode the party fits. */
  setPartyMode(playerId: string, mode: Untrusted): Promise<PartyRow> {
    return this.locked(async () => {
      if (!isMode(mode)) throw new MatchmakingError(400, 'invalid_mode', 'Unknown mode');
      if (!(await this.enabledModes()).includes(mode)) {
        throw new MatchmakingError(409, 'mode_off', `${mode} is not available on this site`);
      }
      const party = (await this.partyOf(playerId)) ?? (await this.newParty(playerId, mode));
      if (party.leader_player_id !== playerId) {
        throw new MatchmakingError(403, 'not_leader', 'Only the party leader can pick the mode');
      }
      if (party.mode === mode) return party;
      if (await this.entryOf(party.id)) {
        throw new MatchmakingError(
          409,
          'party_searching',
          'Stop the search before changing the mode'
        );
      }
      if ((await this.members(party.id)).length > TEAM_SIZE[mode]) {
        throw new MatchmakingError(
          409,
          'party_too_big',
          `A ${mode} party has at most ${TEAM_SIZE[mode]} players`
        );
      }
      party.mode = mode;
      await db.runAsync('UPDATE mm_parties SET mode = ? WHERE id = ?', [mode, party.id]);
      await this.touchParty(party.id);
      return party;
    });
  }

  leaveParty(playerId: string): Promise<void> {
    return this.locked(async () => {
      const party = await this.partyOf(playerId);
      if (party) await this.leave(playerId, party);
    });
  }

  /** The leader leaving disbands the party. Leaving stops a search. Refused while in a lobby. */
  private async leave(playerId: string, party: PartyRow): Promise<void> {
    const entry = await this.entryOf(party.id);
    if (entry?.status === 'found') {
      throw new MatchmakingError(409, 'in_lobby', 'Answer the match first (accept or decline)');
    }
    await this.touchParty(party.id);
    if (party.leader_player_id === playerId) {
      // Players invited to a party that ends see the invite go.
      const invited = await db.queryAsync<{ to_id: string }>(
        'SELECT to_id FROM mm_party_invites WHERE party_id = ?',
        [party.id]
      );
      this.touch(...invited.map((r) => r.to_id));
      await db.runAsync('DELETE FROM mm_parties WHERE id = ?', [party.id]);
    } else {
      await db.runAsync('DELETE FROM mm_queue_entries WHERE party_id = ?', [party.id]);
      await db.runAsync('DELETE FROM mm_party_members WHERE party_id = ? AND player_id = ?', [
        party.id,
        playerId,
      ]);
    }
  }

  // --- queue -----------------------------------------------------------

  /** When the player may queue again, or null. */
  async cooldownUntil(playerId: string): Promise<number | null> {
    const row = await db.queryOneAsync<{ until: number | null }>(
      'SELECT MAX(cooldown_until) AS until FROM mm_penalties WHERE player_id = ? AND cleared_by IS NULL',
      [playerId]
    );
    const until = row?.until ? Number(row.until) : null;
    return until && until > this.clock() ? until : null;
  }

  /** `botFill`: bots take the seats nobody fills (2v2 / 5v5), and the game is unrated. */
  startSearch(
    playerId: string,
    mode: Untrusted = '5v5',
    options: { botFill?: Untrusted } = {}
  ): Promise<EntryRow> {
    return this.locked(async () => {
      if (!isMode(mode)) throw new MatchmakingError(400, 'invalid_mode', 'Unknown mode');
      const botFill = options.botFill === true;
      if (botFill && !BOT_FILL_MODES.includes(mode)) {
        throw new MatchmakingError(400, 'bot_fill_mode', `${mode} cannot be filled with bots`);
      }
      if (!(await this.enabledModes()).includes(mode)) {
        throw new MatchmakingError(409, 'mode_off', `${mode} is not available on this site`);
      }
      const party = (await this.partyOf(playerId)) ?? (await this.newParty(playerId, mode));
      if (party.leader_player_id !== playerId) {
        throw new MatchmakingError(403, 'not_leader', 'Only the party leader can start the search');
      }
      const existing = await this.entryOf(party.id);
      if (existing) return existing;
      const members = await this.members(party.id);
      if (members.length > TEAM_SIZE[mode]) {
        throw new MatchmakingError(
          409,
          'party_too_big',
          `A ${mode} party has at most ${TEAM_SIZE[mode]} players`
        );
      }
      // Nobody playing in a running tournament searches: their tournament match comes first.
      const busy = await this.inTournament(members);
      if (busy.length > 0) {
        throw new MatchmakingError(
          409,
          'in_tournament',
          busy.length === 1 && busy[0].id === playerId
            ? "You are in an active tournament, you can't queue for matchmaking right now"
            : `In an active tournament, so the party can't queue right now: ${busy.map((b) => b.name).join(', ')}`
        );
      }
      // One match at a time: also while its map is being vetoed.
      const playing = await this.inMatch(members);
      if (playing.length > 0) {
        const names = (await this.people(playing)).map((p) => p.name).join(', ');
        throw new MatchmakingError(
          409,
          'in_match',
          playing.length === 1 && playing[0] === playerId
            ? 'You are already in a match. Finish it before you search again'
            : `Already in a match, so the party can't search right now: ${names}`
        );
      }
      // Everyone must be set up for the game: it on their profile, and its account linked.
      const game = await this.partyGame(party.id);
      let missing = await missingForGame(members, game);
      // Searching for a game says you play it: the leader's own profile gets it
      // (the others in the party still add it themselves).
      if (missing.get(playerId) === 'game') {
        const gameId = await gameRowId(game);
        if (gameId !== null) {
          await db.runAsync(
            `INSERT INTO player_games (player_uid, game_id, created_at)
             SELECT uid, ?, ? FROM players WHERE id = ?
             ON CONFLICT (player_uid, game_id) DO NOTHING`,
            [gameId, this.clock(), playerId]
          );
          missing = await missingForGame(members, game);
        }
      }
      if (missing.size > 0) {
        const names = (await this.people([...missing.keys()])).map((p) => p.name).join(', ');
        throw new MatchmakingError(409, 'profile_incomplete', `Finish setting up first: ${names}`);
      }
      for (const member of members) {
        const until = await this.cooldownUntil(member);
        if (until) {
          throw new MatchmakingError(
            409,
            'cooldown',
            `A party member can search again at ${new Date(until * 1000).toISOString()}`
          );
        }
      }
      const entry: EntryRow = {
        id: randomUUID(),
        party_id: party.id,
        mode,
        queued_at: this.clock(),
        status: 'searching',
        lobby_id: null,
        bot_fill: botFill,
      };
      await db.runAsync('UPDATE mm_parties SET mode = ? WHERE id = ?', [mode, party.id]);
      await db.runAsync(
        'INSERT INTO mm_queue_entries (id, party_id, mode, queued_at, status, bot_fill) VALUES (?, ?, ?, ?, ?, ?)',
        [entry.id, party.id, mode, entry.queued_at, 'searching', botFill]
      );
      await this.touchParty(party.id);
      return entry;
    });
  }

  stopSearch(playerId: string): Promise<void> {
    return this.locked(async () => {
      const party = await this.partyOf(playerId);
      if (!party) return;
      if (party.leader_player_id !== playerId) {
        throw new MatchmakingError(403, 'not_leader', 'Only the party leader can stop the search');
      }
      const entry = await this.entryOf(party.id);
      if (entry?.status === 'found') {
        throw new MatchmakingError(409, 'in_lobby', 'Answer the match first (accept or decline)');
      }
      await db.runAsync('DELETE FROM mm_queue_entries WHERE party_id = ?', [party.id]);
      await this.touchParty(party.id);
    });
  }

  /** The modes players can search now. */
  async enabledModes(): Promise<MatchmakingMode[]> {
    return parseEnabledModes(await db.getAppSettingAsync(MM_MODES));
  }

  /** The scale matchmaking ratings are shown on. */
  async ratingScale(): Promise<RatingScale> {
    return parseRatingScale(await db.getAppSettingAsync(MM_RATING_SCALE));
  }

  /** Seconds players have to accept a found match. */
  async acceptSeconds(): Promise<number> {
    return parseAcceptSeconds(await db.getAppSettingAsync(MM_ACCEPT_SECONDS));
  }

  // --- the loop --------------------------------------------------------

  /** One pass: end lobbies whose accept time ran out, then form new ones. */
  tick(): Promise<string[]> {
    return this.locked(async () => {
      const expired = await db.queryAsync<LobbyRow>(
        "SELECT * FROM mm_lobbies WHERE status = 'accepting' AND accept_deadline <= ?",
        [this.clock()]
      );
      for (const lobby of expired) await this.resolveTimeout(lobby);
      await this.settleExpiredRematches();
      await this.closeOrphanedLobbies();

      await this.watchPresence();

      const created: string[] = [];
      for (const mode of MODES) {
        for (;;) {
          const lobbyId = await this.formLobby(mode);
          if (!lobbyId) break;
          created.push(lobbyId);
        }
      }
      return created;
    });
  }

  private async searchingParties(mode: MatchmakingMode): Promise<QueuedParty[]> {
    const entries = await db.queryAsync<EntryRow>(
      "SELECT * FROM mm_queue_entries WHERE mode = ? AND status = 'searching' ORDER BY queued_at, id",
      [mode]
    );
    const parties: QueuedParty[] = [];
    const now = this.clock();
    const window = parseSearchWindow(
      await db.getAppSettingAsync(MM_SEARCH_WINDOW),
      await this.ratingScale()
    );
    for (const e of entries) {
      const players = await this.members(e.party_id);
      // Never put anyone in a second match, however they got into the first.
      if ((await this.inMatch(players)).length > 0) continue;
      const ratings = await this.ratingsFor(players, mode);
      const mus = players.map((p) => ratings.get(p)!.mu);
      const queuedAt = Number(e.queued_at);
      // Its lowest member: friends with good standing don't hide someone.
      const scores = [...(await progressionService.trustScores(players)).values()];
      parties.push({
        entryId: e.id,
        partyId: e.party_id,
        players,
        queuedAt,
        mus,
        rating: partyRating(mus),
        window: searchWindow(now - queuedAt, window),
        botFill: e.bot_fill === true,
        ...(scores.length ? { trust: Math.min(...scores) } : {}),
      });
    }
    return parties;
  }

  private async formLobby(mode: MatchmakingMode): Promise<string | null> {
    const queue = await this.searchingParties(mode);
    // A full match first; parties that asked for bots get a bot-filled game
    // only when none formed.
    let group = findGroup(queue, TEAM_SIZE[mode]);
    let teams = group ? splitTeams(group, TEAM_SIZE[mode]) : null;
    let botFill = false;
    if (!group && BOT_FILL_MODES.includes(mode)) {
      group = findBotFillGroup(queue, TEAM_SIZE[mode]);
      teams = group ? splitBotFill(group, TEAM_SIZE[mode]) : null;
      botFill = true;
    }
    if (!group || !teams) return null;
    const lobbyId = randomUUID();
    const now = this.clock();
    await db.runAsync(
      "INSERT INTO mm_lobbies (id, mode, status, accept_deadline, created_at, bot_fill) VALUES (?, ?, 'accepting', ?, ?, ?)",
      [lobbyId, mode, now + (await this.acceptSeconds()), now, botFill]
    );
    for (const [index, team] of teams.entries()) {
      for (const party of team) {
        for (const player of party.players) {
          await db.runAsync(
            'INSERT INTO mm_lobby_players (lobby_id, player_id, party_id, team, queued_at) VALUES (?, ?, ?, ?, ?)',
            [lobbyId, player, party.partyId, index + 1, party.queuedAt]
          );
        }
        await db.runAsync(
          "UPDATE mm_queue_entries SET status = 'found', lobby_id = ? WHERE id = ?",
          [lobbyId, party.entryId]
        );
      }
    }
    this.touch(...group.flatMap((p) => p.players));
    log.info(
      `[MATCHMAKING] lobby ${lobbyId} (${mode}${botFill ? ', bot fill' : ''}): ${group.length} parties, waiting for accepts`
    );
    return lobbyId;
  }

  // --- accept / decline ------------------------------------------------

  private async lobbyFor(
    playerId: string,
    lobbyId: string
  ): Promise<{ lobby: LobbyRow; players: LobbyPlayerRow[] }> {
    const lobby = await db.queryOneAsync<LobbyRow>('SELECT * FROM mm_lobbies WHERE id = ?', [
      lobbyId,
    ]);
    const players = lobby
      ? await db.queryAsync<LobbyPlayerRow>('SELECT * FROM mm_lobby_players WHERE lobby_id = ?', [
          lobbyId,
        ])
      : [];
    if (!lobby || !players.some((p) => p.player_id === playerId)) {
      throw new MatchmakingError(404, 'lobby_not_found', 'No such match for you');
    }
    return { lobby, players };
  }

  accept(playerId: string, lobbyId: string): Promise<{ status: string }> {
    return this.locked(async () => {
      const { lobby, players } = await this.lobbyFor(playerId, lobbyId);
      if (lobby.status !== 'accepting' || lobby.accept_deadline <= this.clock()) {
        throw new MatchmakingError(
          409,
          'not_accepting',
          'This match is no longer waiting for answers'
        );
      }
      await db.runAsync(
        'UPDATE mm_lobby_players SET accepted_at = ? WHERE lobby_id = ? AND player_id = ? AND accepted_at IS NULL',
        [this.clock(), lobbyId, playerId]
      );
      this.touch(...players.map((p) => p.player_id));
      const others = players.filter((p) => p.player_id !== playerId);
      if (others.every((p) => p.accepted_at !== null)) {
        log.info(`[MATCHMAKING] lobby ${lobbyId}: everyone accepted`);
        try {
          await this.startMatch(lobby, [...others, players.find((p) => p.player_id === playerId)!]);
        } catch (error) {
          // No map pool, no CS2 module, a failed insert: nobody did anything
          // wrong, so no cooldowns; everyone goes back to the front.
          log.error(`[MATCHMAKING] lobby ${lobbyId}: could not create the match`, error as Error);
          await this.cancel(lobbyId, 'match_failed');
          return { status: 'cancelled' };
        }
        await db.runAsync("UPDATE mm_lobbies SET status = 'ready' WHERE id = ?", [lobbyId]);
        await db.runAsync('DELETE FROM mm_queue_entries WHERE lobby_id = ?', [lobbyId]);
        return { status: 'ready' };
      }
      return { status: 'accepting' };
    });
  }

  decline(playerId: string, lobbyId: string): Promise<void> {
    return this.locked(async () => {
      const { lobby, players } = await this.lobbyFor(playerId, lobbyId);
      if (lobby.status !== 'accepting') {
        throw new MatchmakingError(
          409,
          'not_accepting',
          'This match is no longer waiting for answers'
        );
      }
      const now = this.clock();
      await db.runAsync(
        'UPDATE mm_lobby_players SET declined_at = ? WHERE lobby_id = ? AND player_id = ?',
        [now, lobbyId, playerId]
      );
      if (await this.endRematch(lobbyId, 'declined')) return;
      const party = players.find((p) => p.player_id === playerId)!.party_id;
      await this.penalize(playerId, 'decline', lobbyId);
      // The decliner's party leaves the queue; every other party goes back
      // to the front (queued_at is kept), answered or not.
      await db.runAsync('DELETE FROM mm_queue_entries WHERE party_id = ?', [party]);
      await this.cancel(lobbyId, 'declined');
    });
  }

  /**
   * Create the lobby's match: a standalone Bo1 on a random map from the
   * game's matchmaking pool (5v5: the map veto picks it), teams as split,
   * then ask the scheduler to give it a server (5v5: once the veto is done).
   */
  private async startMatch(lobby: LobbyRow, players: LobbyPlayerRow[]): Promise<void> {
    if (!hasIntegration('cs2')) throw new Error('The CS2 module is not installed');
    const poolId =
      parseModePools(await db.getAppSettingAsync(MM_MODE_POOLS))[lobby.mode as MatchmakingMode] ??
      null;
    const pool = (await getIntegration('cs2').matchmakingMapPool?.(lobby.mode, poolId)) ?? [];
    if (pool.length === 0) throw new Error(`No CS2 maps for ${lobby.mode} matchmaking`);
    // 5v5 vetoes its map (Bo1, the tournaments' veto: bans in turn, last map left, side pick);
    // 2v2, 1v1 and a bot-filled game (nobody on the bots' side to ban) draw one.
    const veto = lobby.mode === '5v5' && !lobby.bot_fill && pool.length > 1;
    const map = veto ? null : pool[randomInt(pool.length)].id;

    const names = new Map(
      (
        await db.queryAsync<{ id: string; name: string | null }>(
          `SELECT id, name FROM players WHERE id IN (${players.map(() => '?').join(', ')})`,
          players.map((p) => p.player_id)
        )
      ).map((r) => [r.id, r.name || r.id])
    );
    const partyLeaders = new Map(
      (
        await db.queryAsync<{ id: string; leader_player_id: string }>(
          `SELECT id, leader_player_id FROM mm_parties WHERE id IN (${players.map(() => '?').join(', ')})`,
          players.map((p) => p.party_id)
        )
      ).map((r) => [r.id, r.leader_player_id])
    );
    const ratings = await this.ratingsFor(
      players.map((p) => p.player_id),
      lobby.mode
    );
    const mus = new Map([...ratings].map(([id, r]) => [id, r.mu]));
    const team = (n: number) => {
      const roster = players
        .filter((p) => p.team === n)
        .map((p) => p.player_id)
        .sort();
      // A bot-filled game can leave one side without a human.
      if (roster.length === 0) return { name: 'Bots', players: {} };
      const captain = pickCaptain(
        players
          .filter((p) => p.team === n)
          .map((p) => ({
            playerId: p.player_id,
            partyId: p.party_id,
            queuedAt: p.queued_at ?? null,
          })),
        partyLeaders,
        mus
      );
      return {
        name: `Team ${names.get(captain!) ?? n}`,
        captainSteamId: captain,
        players: Object.fromEntries(roster.map((id) => [id, names.get(id) ?? id])),
      };
    };

    const slug = `mm-${lobby.id.slice(0, 8)}`;
    const mode = lobby.mode as MatchmakingMode;
    const teamSize = TEAM_SIZE[mode];
    const sides = matchmakingSides(mode);
    await matchService.createMatch(
      {
        slug,
        config: {
          matchid: 0,
          players_per_team: teamSize,
          team1: team(1),
          team2: team(2),
          num_maps: 1,
          maplist: veto ? pool.map((m) => m.id) : [map!],
          // The veto runs before the match gets a server (status 'pending' until it is done).
          ...(veto ? { vetoDisabled: false } : {}),
          wingman: mode === '2v2',
          // The mode's own rules, never a tournament's: a 1v1 played the
          // running tournament's MR6 (2026-10-12).
          maxRounds: MODE_MAX_ROUNDS[mode],
          ...sides,
          // The admin's match rules; the mode's own settings win.
          cvars: {
            ...getIntegration('cs2').matchmakingRules?.cvars(
              await db.getAppSettingAsync(MM_MATCH_RULES)
            ),
            ...sides.cvars,
          },
          ...(lobby.bot_fill ? { bot_fill: true } : {}),
        },
      },
      configuredPublicOrigin() ?? '',
      null
    );
    await db.runAsync("UPDATE matches SET source = 'matchmaking' WHERE slug = ?", [slug]);
    // The pool as it was, for the map roulette the players see: at most 30
    // maps, the chosen one always among them.
    const chosen = pool.find((m) => m.id === map);
    const shown =
      pool.length <= 30 || !chosen
        ? pool.slice(0, 30)
        : [...pool.filter((m) => m.id !== map).slice(0, 29), chosen];
    await db.runAsync('UPDATE mm_lobbies SET match_slug = ?, map = ?, map_pool = ? WHERE id = ?', [
      slug,
      map,
      JSON.stringify(shown),
      lobby.id,
    ]);
    log.info(
      `[MATCHMAKING] lobby ${lobby.id}: match ${slug} ${veto ? 'vetoes its map' : `on ${map}`}`
    );

    // Allocation is the scheduler's (manual matches go the same way); it keeps
    // retrying while no server is free.
    const { scheduler } = await import('../../core/scheduler');
    setImmediate(() => {
      void scheduler.tryImmediateAllocation();
    });
  }

  // --- rematch ---------------------------------------------------------

  /**
   * A player's answer to "rematch?" after their matchmaking match ended. The answer counts for
   * their whole party (one click for a 5-stack) and cannot be changed. The first yes (within
   * REMATCH_SECONDS of the end) asks the other team, who get REMATCH_ANSWER_SECONDS to answer.
   * Each team decides by majority (rules.teamRematchAnswer); both yes = the same teams get a new
   * match (5v5 vetoes its map, 2v2 and 1v1 draw one), at once or, when some did not say yes, as
   * soon as they accept it. Either no = declined.
   */
  voteRematch(
    playerId: string,
    lobbyId: string,
    yes: boolean
  ): Promise<{ status: 'voting' | 'declined' | 'ready'; lobbyId?: string }> {
    return this.locked(async () => {
      const { lobby, players } = await this.lobbyFor(playerId, lobbyId);
      const row = lobby as LobbyRow & { match_slug: string | null };
      if (row.rematch_lobby_id) return { status: 'ready', lobbyId: row.rematch_lobby_id };
      if (row.rematch_outcome === 'declined') return { status: 'declined' };
      const now = this.clock();
      const offerAt = row.rematch_offer_at == null ? null : Number(row.rematch_offer_at);
      if (offerAt !== null && now >= offerAt + REMATCH_ANSWER_SECONDS) {
        // Time is up (the loop settles it within 2 s).
        return this.settleRematch(lobbyId);
      }
      if (offerAt === null) {
        const match = row.match_slug
          ? await db.queryOneAsync<{ status: string; completed_at: number | null }>(
              'SELECT status, completed_at FROM matches WHERE slug = ?',
              [row.match_slug]
            )
          : undefined;
        if (!rematchOpen(match ?? null, now)) {
          throw new MatchmakingError(409, 'rematch_closed', 'A rematch is no longer possible');
        }
      }
      // The caller's whole party answers with them; an answer is not changed.
      const me = players.find((p) => p.player_id === playerId)!;
      await db.runAsync(
        `UPDATE mm_lobby_players SET ${yes ? 'rematch_at' : 'rematch_declined_at'} = ?
          WHERE lobby_id = ? AND party_id = ? AND rematch_at IS NULL AND rematch_declined_at IS NULL`,
        [now, lobbyId, me.party_id]
      );
      if (yes && offerAt === null) {
        await db.runAsync(
          'UPDATE mm_lobbies SET rematch_offer_at = ?, rematch_offer_team = ? WHERE id = ? AND rematch_offer_at IS NULL',
          [now, me.team, lobbyId]
        );
      }
      this.touch(...players.map((p) => p.player_id));
      return this.settleRematch(lobbyId);
    });
  }

  /**
   * Decide a lobby's rematch from the votes so far: open the new lobby when both teams said
   * yes, end it when either said no (or time ran out without both yes). Only a yes counts as
   * accepted: whoever was outvoted or did not answer gets the accept step like any found match,
   * and the match is made once they all accept. Inside `locked`.
   */
  private async settleRematch(
    lobbyId: string
  ): Promise<{ status: 'voting' | 'declined' | 'ready'; lobbyId?: string }> {
    const lobby = (await db.queryOneAsync<LobbyRow>('SELECT * FROM mm_lobbies WHERE id = ?', [
      lobbyId,
    ]))!;
    if (lobby.rematch_lobby_id) return { status: 'ready', lobbyId: lobby.rematch_lobby_id };
    if (lobby.rematch_outcome === 'declined') return { status: 'declined' };
    const players = await db.queryAsync<LobbyPlayerRow>(
      'SELECT * FROM mm_lobby_players WHERE lobby_id = ?',
      [lobbyId]
    );
    const all = players.map((p) => p.player_id);
    const now = this.clock();
    const expired =
      lobby.rematch_offer_at != null &&
      now >= Number(lobby.rematch_offer_at) + REMATCH_ANSWER_SECONDS;
    const outcome = rematchOutcome(
      players.map((p) => ({
        team: Number(p.team),
        vote: p.rematch_at ? true : p.rematch_declined_at ? false : null,
      })),
      expired
    );
    const decline = async () => {
      await db.runAsync("UPDATE mm_lobbies SET rematch_outcome = 'declined' WHERE id = ?", [
        lobbyId,
      ]);
      this.touch(...all);
      log.info(`[MATCHMAKING] lobby ${lobbyId}: rematch declined`);
      return { status: 'declined' as const };
    };
    if (outcome === 'declined') return decline();
    if (outcome === 'voting') return { status: 'voting' };

    // Both teams said yes. Nobody may be in another game or lobby by now.
    if ((await this.inMatch(all, lobbyId)).length > 0) {
      await decline();
      throw new MatchmakingError(409, 'rematch_busy', 'Someone is already in another match');
    }
    const next = randomUUID();
    const deadline = now + (await this.acceptSeconds());
    await db.runAsync(
      "INSERT INTO mm_lobbies (id, mode, status, accept_deadline, created_at, bot_fill) VALUES (?, ?, 'accepting', ?, ?, ?)",
      [next, lobby.mode, deadline, now, lobby.bot_fill === true]
    );
    for (const p of players) {
      await db.runAsync(
        'INSERT INTO mm_lobby_players (lobby_id, player_id, party_id, team, accepted_at) VALUES (?, ?, ?, ?, ?)',
        [next, p.player_id, p.party_id, p.team, p.rematch_at ? now : null]
      );
    }
    // A party that started searching again stops while the rematch is on.
    const parties = [...new Set(players.map((p) => p.party_id))];
    await db.runAsync(
      `UPDATE mm_queue_entries SET status = 'found', lobby_id = ? WHERE party_id IN (${parties.map(() => '?').join(', ')})`,
      [next, ...parties]
    );
    if (players.some((p) => !p.rematch_at)) {
      await db.runAsync('UPDATE mm_lobbies SET rematch_lobby_id = ? WHERE id = ?', [next, lobbyId]);
      this.touch(...all);
      log.info(`[MATCHMAKING] lobby ${lobbyId}: rematch agreed, lobby ${next} waits for accepts`);
      return { status: 'ready', lobbyId: next };
    }
    const nextLobby: LobbyRow = {
      id: next,
      mode: lobby.mode,
      status: 'accepting',
      accept_deadline: deadline,
      cancel_reason: null,
      bot_fill: lobby.bot_fill === true,
    };
    try {
      await this.startMatch(
        nextLobby,
        players.map((p) => ({ ...p, accepted_at: now, declined_at: null }))
      );
    } catch (error) {
      log.error(`[MATCHMAKING] rematch of ${lobbyId}: could not create the match`, error as Error);
      await this.cancel(next, 'match_failed');
      await decline();
      throw new MatchmakingError(409, 'rematch_failed', 'The rematch could not be created');
    }
    await db.runAsync("UPDATE mm_lobbies SET status = 'ready' WHERE id = ?", [next]);
    await db.runAsync('DELETE FROM mm_queue_entries WHERE lobby_id = ?', [next]);
    await db.runAsync('UPDATE mm_lobbies SET rematch_lobby_id = ? WHERE id = ?', [next, lobbyId]);
    this.touch(...all);
    log.info(`[MATCHMAKING] lobby ${lobbyId}: rematch agreed, lobby ${next}`);
    return { status: 'ready', lobbyId: next };
  }

  /**
   * A rematch not everyone accepted is off: no cooldowns, they never asked for this match, and a
   * party that was searching goes on searching. False when the lobby is not a rematch.
   */
  private async endRematch(lobbyId: string, reason: string): Promise<boolean> {
    const from = await db.queryAsync<{ id: string }>(
      `UPDATE mm_lobbies SET rematch_lobby_id = NULL, rematch_outcome = 'declined'
        WHERE rematch_lobby_id = ? RETURNING id`,
      [lobbyId]
    );
    if (from.length === 0) return false;
    await this.cancel(lobbyId, reason);
    return true;
  }

  /** Rematch offers whose answer time ran out: no answer counts as no. Inside `locked`. */
  private async settleExpiredRematches(): Promise<void> {
    const rows = await db.queryAsync<{ id: string }>(
      `SELECT id FROM mm_lobbies WHERE rematch_offer_at IS NOT NULL AND rematch_offer_at <= ?
          AND rematch_lobby_id IS NULL AND rematch_outcome IS NULL`,
      [this.clock() - REMATCH_ANSWER_SECONDS]
    );
    for (const r of rows) {
      try {
        await this.settleRematch(r.id);
      } catch (error) {
        log.warn(`[MATCHMAKING] lobby ${r.id}: rematch not started: ${(error as Error).message}`);
      }
    }
  }

  /**
   * The rematch as one player of the lobby sees it: open while votes are taken (until
   * `deadline`: the other team's answer time once someone asked, else REMATCH_SECONDS after
   * the end), who asked (`offerTeam`), each team's votes, the caller's answer, and the new room.
   */
  private rematchView(
    lobby: LobbyRow,
    players: LobbyPlayerRow[],
    playerId: string,
    match: { status: string; completed_at: number | null } | null
  ): RematchView {
    const now = this.clock();
    const mine = players.find((p) => p.player_id === playerId);
    const next = lobby.rematch_lobby_id ?? null;
    const offerAt = lobby.rematch_offer_at == null ? null : Number(lobby.rematch_offer_at);
    const deadline =
      offerAt !== null
        ? offerAt + REMATCH_ANSWER_SECONDS
        : match?.completed_at
          ? Number(match.completed_at) + REMATCH_SECONDS
          : null;
    const declined = lobby.rematch_outcome === 'declined';
    const open =
      !next &&
      !declined &&
      (offerAt !== null ? now < offerAt + REMATCH_ANSWER_SECONDS : rematchOpen(match, now));
    return {
      open,
      deadline,
      offerTeam: lobby.rematch_offer_team == null ? null : Number(lobby.rematch_offer_team),
      team: Number(mine?.team ?? 0),
      teams: [1, 2].map((team) => {
        const on = players.filter((p) => Number(p.team) === team);
        return {
          team,
          yes: on.filter((p) => p.rematch_at).length,
          no: on.filter((p) => p.rematch_declined_at).length,
          total: on.length,
        };
      }),
      yes: players.filter((p) => p.rematch_at).length,
      total: players.length,
      you: mine?.rematch_declined_at ? 'no' : mine?.rematch_at ? 'yes' : null,
      declined,
      lobbyId: next,
    };
  }

  /**
   * The caller's open rematch offer (or one that ended less than 15 s ago), for the dialog
   * every page shows: null when there is none.
   */
  private async rematchFor(playerId: string): Promise<MatchmakingMe['rematch']> {
    const lobby = await db.queryOneAsync<LobbyRow & { match_slug: string | null }>(
      `SELECT l.* FROM mm_lobbies l JOIN mm_lobby_players lp ON lp.lobby_id = l.id
        WHERE lp.player_id = ? AND l.rematch_offer_at IS NOT NULL AND l.rematch_offer_at > ?
        ORDER BY l.rematch_offer_at DESC LIMIT 1`,
      [playerId, this.clock() - REMATCH_ANSWER_SECONDS - 15]
    );
    if (!lobby) return null;
    const players = await db.queryAsync<LobbyPlayerRow>(
      'SELECT * FROM mm_lobby_players WHERE lobby_id = ?',
      [lobby.id]
    );
    return { room: lobby.id, ...this.rematchView(lobby, players, playerId, null) };
  }

  // --- abandons --------------------------------------------------------

  /**
   * Who is missing from a loaded or live matchmaking match. A player who has
   * not been connected for 5 minutes since the server was ready (or since this
   * process started watching) gets an abandon: a cooldown, no XP, and a full
   * loss. One per player per match.
   */
  private async watchPresence(): Promise<void> {
    const rows = await db.queryAsync<{
      lobby_id: string;
      match_slug: string;
      status: string;
      loaded_at: number | null;
    }>(
      `SELECT l.id AS lobby_id, l.match_slug, m.status, m.loaded_at
         FROM mm_lobbies l JOIN matches m ON m.slug = l.match_slug
        WHERE l.status = 'ready'`
    );
    const now = this.clock();
    const live = new Set<string>();
    for (const row of rows) {
      if (row.status !== 'loaded' && row.status !== 'live') continue;
      live.add(row.match_slug);
      let watch = this.presence.get(row.match_slug);
      if (!watch) {
        watch = { since: now, lastSeen: new Map() };
        this.presence.set(row.match_slug, watch);
      }
      for (const p of playerConnectionService.getStatus(row.match_slug)?.connectedPlayers ?? []) {
        watch.lastSeen.set(p.steamId, now);
      }
      const players = await db.queryAsync<{ player_id: string }>(
        'SELECT player_id FROM mm_lobby_players WHERE lobby_id = ?',
        [row.lobby_id]
      );
      const flagged = new Set(
        (
          await db.queryAsync<{ player_id: string }>(
            "SELECT player_id FROM mm_penalties WHERE lobby_id = ? AND kind = 'abandon'",
            [row.lobby_id]
          )
        ).map((r) => r.player_id)
      );
      const gone = players
        .map((p) => p.player_id)
        .filter(
          (id) =>
            !flagged.has(id) &&
            isAbandon({
              now,
              serverReadyAt: Number(row.loaded_at ?? now),
              watchingSince: watch.since,
              lastSeen: watch.lastSeen.get(id) ?? null,
            })
        );
      // A player leaves a match the others are still in; everyone gone at once is the server.
      if (gone.length > 0 && everyoneGone(players.length, gone.length, flagged.size)) {
        log.warn(
          `[MATCHMAKING] all ${players.length} players of ${row.match_slug} are gone: no abandon penalties (server-side drop)`
        );
      } else {
        for (const id of gone) {
          await this.penalizeAbandon(id, row.lobby_id);
          log.info(`[MATCHMAKING] ${id} abandoned ${row.match_slug}`);
        }
      }
    }
    for (const slug of [...this.presence.keys()]) if (!live.has(slug)) this.presence.delete(slug);
  }

  private async penalizeAbandon(playerId: string, lobbyId: string): Promise<void> {
    this.touch(playerId);
    const now = this.clock();
    const row = await db.queryOneAsync<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM mm_penalties WHERE player_id = ? AND kind = 'abandon' AND created_at > ? AND cleared_by IS NULL",
      [playerId, now - ABANDON_WINDOW_SECONDS]
    );
    await db.runAsync(
      "INSERT INTO mm_penalties (player_id, kind, lobby_id, created_at, cooldown_until) VALUES (?, 'abandon', ?, ?, ?)",
      [playerId, lobbyId, now, now + abandonCooldownSeconds(Number(row?.n ?? 0))]
    );
  }

  // --- ratings (phase 2) -----------------------------------------------

  /**
   * Each player's matchmaking rating for `mode`. A player without one gets a
   * seed (not stored until their first rated match) from their tournament
   * rating (ratingScale.seedSkill).
   */
  private async ratingsFor(
    players: string[],
    mode: string
  ): Promise<Map<string, { mu: number; sigma: number; games: number; wins: number }>> {
    const out = new Map<string, { mu: number; sigma: number; games: number; wins: number }>();
    if (players.length === 0) return out;
    const marks = players.map(() => '?').join(', ');
    const stored = await db.queryAsync<RatingRow>(
      `SELECT player_id, mu, sigma, games, wins FROM mm_ratings WHERE game = 'cs2' AND mode = ? AND player_id IN (${marks})`,
      [mode, ...players]
    );
    for (const r of stored)
      out.set(r.player_id, {
        mu: Number(r.mu),
        sigma: Number(r.sigma),
        games: Number(r.games),
        wins: Number(r.wins),
      });
    const missing = players.filter((p) => !out.has(p));
    if (missing.length > 0) {
      // Seeded from the player's CS2 tournament rating.
      const byId = await getGameRatings(missing, 'cs2');
      const scale = await this.ratingScale();
      for (const p of missing) out.set(p, { ...seedSkill(byId.get(p), scale), games: 0, wins: 0 });
    }
    return out;
  }

  /**
   * A matchmaking match ended (core/matchLifecycle, manual-match branch):
   * rate both teams with OpenSkill (a draw is a draw), and close the lobby.
   * A result that arrives twice is rated once.
   */
  applyMatchResult(matchSlug: string, winner: 'team1' | 'team2' | 'none'): Promise<boolean> {
    return this.locked(async () => {
      const lobby = await db.queryOneAsync<LobbyRow>(
        'SELECT * FROM mm_lobbies WHERE match_slug = ?',
        [matchSlug]
      );
      if (!lobby) return false;
      const already = await db.queryOneAsync<{ id: number }>(
        'SELECT id FROM mm_rating_history WHERE match_slug = ? LIMIT 1',
        [matchSlug]
      );
      if (already) return false;
      const players = await db.queryAsync<LobbyPlayerRow>(
        'SELECT * FROM mm_lobby_players WHERE lobby_id = ?',
        [lobby.id]
      );
      if (lobby.bot_fill) {
        // Against bots: unrated, and no XP (it would be free to farm).
        if (lobby.status === 'finished') return false;
        await db.runAsync("UPDATE mm_lobbies SET status = 'finished' WHERE id = ?", [lobby.id]);
        this.touch(...players.map((p) => p.player_id));
        log.info(`[MATCHMAKING] ${matchSlug} finished (bot fill, unrated)`);
        return true;
      }
      const team1 = players
        .filter((p) => p.team === 1)
        .map((p) => p.player_id)
        .sort();
      const team2 = players
        .filter((p) => p.team === 2)
        .map((p) => p.player_id)
        .sort();
      const before = await this.ratingsFor([...team1, ...team2], lobby.mode);
      const ranks = winner === 'team1' ? [1, 2] : winner === 'team2' ? [2, 1] : [1, 1];
      const [after1, after2] = osRate(
        [team1.map((p) => osRating(before.get(p)!)), team2.map((p) => osRating(before.get(p)!))],
        { rank: ranks }
      );
      const now = this.clock();
      // Who abandoned: their team's loss is theirs in full, and teammates who
      // stayed lose less (scaled by how many were there).
      const abandoned = new Set(
        (
          await db.queryAsync<{ player_id: string }>(
            "SELECT player_id FROM mm_penalties WHERE lobby_id = ? AND kind = 'abandon'",
            [lobby.id]
          )
        ).map((r) => r.player_id)
      );
      const write = async (
        ids: string[],
        after: Array<{ mu: number; sigma: number }>,
        won: boolean
      ) => {
        const present = ids.filter((id) => !abandoned.has(id)).length;
        for (const [i, id] of ids.entries()) {
          const b = before.get(id)!;
          if (!won && !abandoned.has(id) && present < ids.length && after[i].mu < b.mu) {
            after[i] = { ...after[i], mu: b.mu + (after[i].mu - b.mu) * (present / ids.length) };
          }
          await db.runAsync(
            `INSERT INTO mm_ratings (player_id, game, mode, mu, sigma, games, wins, updated_at)
             VALUES (?, 'cs2', ?, ?, ?, ?, ?, ?)
             ON CONFLICT (player_id, game, mode) DO UPDATE SET mu = EXCLUDED.mu, sigma = EXCLUDED.sigma,
               games = EXCLUDED.games, wins = EXCLUDED.wins, updated_at = EXCLUDED.updated_at`,
            [id, lobby.mode, after[i].mu, after[i].sigma, b.games + 1, b.wins + (won ? 1 : 0), now]
          );
          await db.runAsync(
            `INSERT INTO mm_rating_history (player_id, game, mode, match_slug, mu_before, sigma_before, mu_after, sigma_after, created_at)
             VALUES (?, 'cs2', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (player_id, match_slug) DO NOTHING`,
            [id, lobby.mode, matchSlug, b.mu, b.sigma, after[i].mu, after[i].sigma, now]
          );
        }
      };
      await write(team1, after1, winner === 'team1');
      await write(team2, after2, winner === 'team2');
      await db.runAsync("UPDATE mm_lobbies SET status = 'finished' WHERE id = ?", [lobby.id]);
      this.touch(...players.map((p) => p.player_id));
      await progressionService.awardMatchXp(matchSlug, winner, abandoned);
      log.info(
        `[MATCHMAKING] ${matchSlug} rated (${winner === 'none' ? 'draw' : `${winner} won`})`
      );
      return true;
    });
  }

  /** Time ran out: who did not answer gets a no-show; parties that all accepted go back to the front. */
  private async resolveTimeout(lobby: LobbyRow): Promise<void> {
    if (await this.endRematch(lobby.id, 'timeout')) return;
    const players = await db.queryAsync<LobbyPlayerRow>(
      'SELECT * FROM mm_lobby_players WHERE lobby_id = ?',
      [lobby.id]
    );
    const silentParties = new Set<string>();
    for (const p of players) {
      if (p.accepted_at === null) {
        silentParties.add(p.party_id);
        await this.penalize(p.player_id, 'no_show', lobby.id);
      }
    }
    for (const party of silentParties)
      await db.runAsync('DELETE FROM mm_queue_entries WHERE party_id = ?', [party]);
    await this.cancel(lobby.id, 'timeout');
  }

  /** A ready lobby whose match was deleted or cancelled is over; left open, its room kept opening. */
  private async closeOrphanedLobbies(): Promise<void> {
    const orphans = await db.queryAsync<{ id: string }>(
      `SELECT l.id FROM mm_lobbies l LEFT JOIN matches m ON m.slug = l.match_slug
        WHERE l.status = 'ready' AND (m.slug IS NULL OR m.status = 'cancelled')`
    );
    for (const { id } of orphans) await this.cancel(id, 'match_gone');
  }

  private async cancel(lobbyId: string, reason: string): Promise<void> {
    const affected = await db.queryAsync<{ player_id: string }>(
      'SELECT player_id FROM mm_lobby_players WHERE lobby_id = ?',
      [lobbyId]
    );
    this.touch(...affected.map((p) => p.player_id));
    await db.runAsync(
      "UPDATE mm_lobbies SET status = 'cancelled', cancel_reason = ? WHERE id = ?",
      [reason, lobbyId]
    );
    await db.runAsync(
      "UPDATE mm_queue_entries SET status = 'searching', lobby_id = NULL WHERE lobby_id = ?",
      [lobbyId]
    );
    log.info(`[MATCHMAKING] lobby ${lobbyId} cancelled (${reason})`);
  }

  private async penalize(
    playerId: string,
    kind: 'decline' | 'no_show',
    lobbyId: string
  ): Promise<void> {
    this.touch(playerId);
    const now = this.clock();
    const row = await db.queryOneAsync<{ n: number | string }>(
      'SELECT COUNT(*) AS n FROM mm_penalties WHERE player_id = ? AND created_at > ? AND cleared_by IS NULL',
      [playerId, now - OFFENCE_WINDOW_SECONDS]
    );
    const cooldown = parseDeclineCooldown(await db.getAppSettingAsync(MM_DECLINE_COOLDOWN));
    const until = now + cooldownSeconds(Number(row?.n ?? 0), cooldown);
    await db.runAsync(
      'INSERT INTO mm_penalties (player_id, kind, lobby_id, created_at, cooldown_until) VALUES (?, ?, ?, ?, ?)',
      [playerId, kind, lobbyId, now, until]
    );
  }

  /** Admin: lift a player's cooldowns. */
  clearCooldown(playerId: string, admin: string): Promise<number> {
    return this.locked(async () => {
      this.touch(playerId);
      const res = await db.runAsync(
        'UPDATE mm_penalties SET cleared_by = ? WHERE player_id = ? AND cleared_by IS NULL',
        [admin, playerId]
      );
      return res.changes ?? 0;
    });
  }

  // --- reading ---------------------------------------------------------

  async me(playerId: string): Promise<MatchmakingMe> {
    const party = await this.partyOf(playerId);
    const members = party ? await this.members(party.id) : [];
    const entry = party ? await this.entryOf(party.id) : undefined;
    let lobby: MatchmakingMe['lobby'] = null;
    const lobbyRow = await db.queryOneAsync<
      LobbyRow & { team: number; accepted_at: number | null }
    >(
      `SELECT l.*, lp.team, lp.accepted_at FROM mm_lobbies l
         JOIN mm_lobby_players lp ON lp.lobby_id = l.id
        WHERE lp.player_id = ? AND l.status IN ('accepting', 'ready')
        ORDER BY l.created_at DESC LIMIT 1`,
      [playerId]
    );
    if (lobbyRow) {
      const counts = await db.queryOneAsync<{ total: number | string; accepted: number | string }>(
        'SELECT COUNT(*) AS total, COUNT(accepted_at) AS accepted FROM mm_lobby_players WHERE lobby_id = ?',
        [lobbyRow.id]
      );
      lobby = {
        id: lobbyRow.id,
        mode: lobbyRow.mode,
        status: lobbyRow.status,
        acceptDeadline: Number(lobbyRow.accept_deadline),
        matchSlug: (lobbyRow as LobbyRow & { match_slug?: string | null }).match_slug ?? null,
        map:
          (lobbyRow as LobbyRow & { map?: string | null }).map ??
          (await playedMapOf((lobbyRow as LobbyRow & { match_slug?: string | null }).match_slug)),
        accepted: Number(counts?.accepted ?? 0),
        total: Number(counts?.total ?? 0),
        youAccepted: lobbyRow.accepted_at !== null,
        team: Number(lobbyRow.team),
        match: await this.matchState(lobbyRow, Number(lobbyRow.team)),
      };
    }
    return {
      party: party
        ? {
            id: party.id,
            leader: party.leader_player_id,
            mode: party.mode,
            inviteCode: party.invite_code,
            members,
            people: await this.people(members),
            invited: await this.people(
              (
                await db.queryAsync<{ to_id: string }>(
                  'SELECT to_id FROM mm_party_invites WHERE party_id = ? ORDER BY created_at',
                  [party.id]
                )
              ).map((r) => r.to_id)
            ),
          }
        : null,
      inTournament: await this.inTournament(party ? members : [playerId]),
      notReady: await this.notReady(
        party ? members : [playerId],
        party ? await this.partyGame(party.id) : 'cs2'
      ),
      invites: await this.invitesTo(playerId),
      queueCounts: await this.queueCounts(),
      matchCounts: await this.matchCounts(),
      queue: entry
        ? {
            mode: entry.mode,
            queuedAt: Number(entry.queued_at),
            status: entry.status,
            botFill: entry.bot_fill === true,
          }
        : null,
      lobby,
      cooldownUntil: await this.cooldownUntil(playerId),
      rating: await this.ratingSummary(playerId, entry?.mode ?? party?.mode ?? '5v5'),
      modes: await this.enabledModes(),
      acceptSeconds: await this.acceptSeconds(),
      rematch: await this.rematchFor(playerId),
      online: onlinePlayerCount(),
      waitSeconds: await this.waitEstimates(),
      modeRules: await this.modeRules(),
      searchWindow: await this.searchWindowSettings(),
    };
  }

  /** Where a ready lobby's match is: the map vote, a server on its way, joining, or live. */
  private async matchState(
    lobby: LobbyRow & { match_slug?: string | null },
    team: number
  ): Promise<LobbyMatchState | null> {
    if (lobby.status !== 'ready') return null;
    const state: LobbyMatchState = {
      phase: 'server',
      yourTurn: null,
      action: null,
      own: null,
      other: null,
    };
    const match = lobby.match_slug
      ? await db.queryOneAsync<DbMatchRow>('SELECT * FROM matches WHERE slug = ?', [
          lobby.match_slug,
        ])
      : undefined;
    if (!match) return state;
    const status: string = match.status;
    if (status === 'live') {
      const live = matchLiveStatsService.getStats(match.slug);
      const rounds = live && live.status !== 'warmup' && live.status !== 'knife' ? live : null;
      return {
        ...state,
        phase: 'live',
        own: rounds ? (team === 1 ? rounds.team1Score : rounds.team2Score) : null,
        other: rounds ? (team === 1 ? rounds.team2Score : rounds.team1Score) : null,
      };
    }
    if (status === 'loaded') return { ...state, phase: 'join' };
    if (!vetoOpen(match)) return state;
    const turn = (await getIntegration('cs2').preMatchTurn?.(match)) ?? null;
    if (!turn) return state;
    return {
      ...state,
      phase: 'vote',
      yourTurn: turn === `team${team}`,
      action: vetoAction(match),
    };
  }

  /** The admin's search window, for the queue screen (Infinity sent as null). */
  private async searchWindowSettings(): Promise<MatchmakingMe['searchWindow']> {
    const w = parseSearchWindow(
      await db.getAppSettingAsync(MM_SEARCH_WINDOW),
      await this.ratingScale()
    );
    return {
      start: w.start,
      step: w.step,
      everySeconds: w.everySeconds,
      cap: w.cap,
      uncappedAfterSeconds: Number.isFinite(w.uncappedAfterSeconds) ? w.uncappedAfterSeconds : null,
    };
  }

  /**
   * The median wait from searching to a match found, per mode, over the last
   * week's lobbies. One sample per party, so a full party counts once.
   */
  private async waitEstimates(): Promise<Record<string, number | null>> {
    const since = this.clock() - 7 * 24 * 3600;
    const rows = await db.queryAsync<{ mode: string; waited: number | string }>(
      `SELECT DISTINCT ON (l.id, p.party_id) l.mode, (l.created_at - p.queued_at) AS waited
         FROM mm_lobbies l JOIN mm_lobby_players p ON p.lobby_id = l.id
        WHERE l.created_at >= ? AND p.queued_at IS NOT NULL`,
      [since]
    );
    const byMode = new Map<string, number[]>();
    for (const r of rows) {
      byMode.set(r.mode, [...(byMode.get(r.mode) ?? []), Math.max(0, Number(r.waited))]);
    }
    const out: Record<string, number | null> = {};
    for (const mode of MODES) {
      const waits = (byMode.get(mode) ?? []).sort((x, y) => x - y);
      out[mode] = waits.length >= MIN_WAIT_SAMPLES ? waits[Math.floor(waits.length / 2)] : null;
    }
    return out;
  }

  /** Rounds per half and the map pool's name per mode, for the mode cards. */
  private async modeRules(): Promise<Record<string, { maxRounds: number; pool: string | null }>> {
    const chosen = parseModePools(await db.getAppSettingAsync(MM_MODE_POOLS));
    const pools = hasIntegration('cs2')
      ? ((await getIntegration('cs2').matchmakingPools?.()) ?? [])
      : [];
    const name = (id: number | undefined) =>
      id ? (pools.find((p) => p.id === id)?.name ?? null) : null;
    return Object.fromEntries(
      MODES.map((mode) => [mode, { maxRounds: MODE_MAX_ROUNDS[mode], pool: name(chosen[mode]) }])
    );
  }

  private async people(
    ids: string[]
  ): Promise<Array<{ id: string; name: string; avatarUrl: string | null }>> {
    if (ids.length === 0) return [];
    const rows = await db.queryAsync<{
      id: string;
      name: string | null;
      avatar_url: string | null;
    }>(
      `SELECT id, name, avatar_url FROM players WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => ({
      id,
      name: byId.get(id)?.name || id,
      avatarUrl: byId.get(id)?.avatar_url ?? null,
    }));
  }

  private async matchCounts(): Promise<Record<string, number>> {
    const rows = await db.queryAsync<{ mode: string; n: number | string }>(
      `SELECT l.mode, COUNT(lp.player_id) AS n FROM mm_lobbies l
         JOIN mm_lobby_players lp ON lp.lobby_id = l.id
         JOIN matches m ON m.slug = l.match_slug
        WHERE m.status NOT IN ('completed', 'cancelled') GROUP BY l.mode`
    );
    return Object.fromEntries(rows.map((r) => [r.mode, Number(r.n)]));
  }

  private async queueCounts(): Promise<Record<string, number>> {
    const rows = await db.queryAsync<{ mode: string; n: number | string }>(
      `SELECT e.mode, COUNT(m.player_id) AS n FROM mm_queue_entries e
         JOIN mm_party_members m ON m.party_id = e.party_id
        WHERE e.status = 'searching' GROUP BY e.mode`
    );
    return Object.fromEntries(rows.map((r) => [r.mode, Number(r.n)]));
  }

  private async ratingSummary(playerId: string, mode: string): Promise<MatchmakingMe['rating']> {
    return (await this.playerRatings(playerId)).ratings[mode as MatchmakingMode] ?? null;
  }

  /** A player's matchmaking rating in every mode; null where they have none yet. */
  async playerRatings(playerId: string): Promise<{
    game: 'cs2';
    scale: RatingScale;
    ratings: Record<MatchmakingMode, { elo: number; games: number; wins: number } | null>;
  }> {
    const scale = await this.ratingScale();
    const rows = await db.queryAsync<RatingRow & { mode: string }>(
      "SELECT mode, mu, sigma, games, wins FROM mm_ratings WHERE player_id = ? AND game = 'cs2'",
      [playerId]
    );
    const of = (mode: MatchmakingMode) => {
      const row = rows.find((r) => r.mode === mode);
      if (!row) return null;
      return {
        elo: displayRating({ mu: Number(row.mu), sigma: Number(row.sigma) }, scale),
        games: Number(row.games),
        wins: Number(row.wins),
      };
    };
    return {
      game: 'cs2',
      scale,
      ratings: { '5v5': of('5v5'), '2v2': of('2v2'), '1v1': of('1v1') },
    };
  }

  /** An admin sets a player's matchmaking rating, the same number in every mode. */
  setPlayerRating(playerId: string, elo: number): Promise<void> {
    return this.locked(async () => {
      const scale = await this.ratingScale();
      const { mu, sigma } = skillAt(elo, scale, typedSigma(scale));
      for (const mode of MODES) {
        await db.runAsync(
          `INSERT INTO mm_ratings (player_id, game, mode, mu, sigma, games, wins, updated_at)
           VALUES (?, 'cs2', ?, ?, ?, 0, 0, ?)
           ON CONFLICT (player_id, game, mode) DO UPDATE SET mu = EXCLUDED.mu,
             sigma = EXCLUDED.sigma, updated_at = EXCLUDED.updated_at`,
          [playerId, mode, mu, sigma, this.clock()]
        );
      }
      this.touch(playerId);
    });
  }

  /**
   * Change the rating scale: every stored rating, its history and the search window move with it
   * (ratingScale.convertSkill). Players whose rating is a number an admin gave them keep it.
   */
  setRatingScale(to: RatingScale): Promise<boolean> {
    return this.locked(async () => {
      const from = await this.ratingScale();
      if (from === to) return false;
      const ratings = await db.queryAsync<RatingRow & { mode: string }>(
        "SELECT player_id, mode, mu, sigma, games, wins FROM mm_ratings WHERE game = 'cs2'"
      );
      const history = await db.queryAsync<{
        id: number;
        player_id: string;
        mu_before: number;
        sigma_before: number;
        mu_after: number;
        sigma_after: number;
      }>(
        "SELECT id, player_id, mu_before, sigma_before, mu_after, sigma_after FROM mm_rating_history WHERE game = 'cs2'"
      );
      const window = await db.getAppSettingAsync(MM_SEARCH_WINDOW);
      const ids = [...new Set([...ratings, ...history].map((r) => r.player_id))];
      const tournament = await getGameRatings(ids, 'cs2');
      const typed = new Set(
        ids.filter((id) => {
          const t = tournament.get(id);
          return t !== undefined && isTypedRating(t);
        })
      );
      const convert = (id: string, mu: number, sigma: number) =>
        convertSkill({ mu: Number(mu), sigma: Number(sigma) }, from, to, typed.has(id));
      const setting =
        'INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at';
      // The setting in the same transaction: ratings are never on another scale than it says.
      await inTransaction(async (client) => {
        for (const r of ratings) {
          const s = convert(r.player_id, r.mu, r.sigma);
          await client.query(
            "UPDATE mm_ratings SET mu = $1, sigma = $2 WHERE player_id = $3 AND game = 'cs2' AND mode = $4",
            [s.mu, s.sigma, r.player_id, r.mode]
          );
        }
        for (const h of history) {
          const before = convert(h.player_id, h.mu_before, h.sigma_before);
          const after = convert(h.player_id, h.mu_after, h.sigma_after);
          await client.query(
            'UPDATE mm_rating_history SET mu_before = $1, sigma_before = $2, mu_after = $3, sigma_after = $4 WHERE id = $5',
            [before.mu, before.sigma, after.mu, after.sigma, h.id]
          );
        }
        const rescaled = rescaleSearchWindow(window, from, to);
        if (rescaled) await client.query(setting, [MM_SEARCH_WINDOW, rescaled, this.clock()]);
        await client.query(setting, [MM_RATING_SCALE, to, this.clock()]);
      });
      return true;
    });
  }

  /** The match room: teams with names, map and the match, for a player in the lobby. */
  async lobbyView(
    playerId: string,
    lobbyId: string
  ): Promise<{
    id: string;
    status: string;
    mode: string;
    map: string | null;
    matchSlug: string | null;
    matchStatus: string | null;
    /** The maps the roulette rolls over; `map` is one of them. */
    mapPool: Array<{ id: string; name: string; imageUrl: string | null }>;
    /** The map comes from a veto (5v5), not the roulette; `map` is null until it is done. */
    veto: boolean;
    teams: Array<{
      team: number;
      /** The side this team starts on, from the match config; null for a knife round or before the match exists. */
      startSide: 'CT' | 'T' | null;
      players: Array<{
        id: string;
        name: string;
        avatarUrl: string | null;
        accepted: boolean;
        inServer: boolean;
      }>;
    }>;
    /** Players on the server right now, of `total`. */
    inServer: number;
    total: number;
    /** Minutes a loaded match waits in warmup before it starts anyway (0 = until everyone is in). */
    autostartMinutes: number;
    /** "Rematch?" after the match ended. */
    rematch: RematchView;
  }> {
    const { lobby, players } = await this.lobbyFor(playerId, lobbyId);
    const row = lobby as LobbyRow & {
      map: string | null;
      match_slug: string | null;
      map_pool: string | null;
    };
    let mapPool: Array<{ id: string; name: string; imageUrl: string | null }> = [];
    try {
      mapPool = row.map_pool ? JSON.parse(row.map_pool) : [];
    } catch {
      mapPool = [];
    }
    const names = await db.queryAsync<{
      id: string;
      name: string | null;
      avatar_url: string | null;
    }>(
      `SELECT id, name, avatar_url FROM players WHERE id IN (${players.map(() => '?').join(', ')})`,
      players.map((p) => p.player_id)
    );
    const nameOf = new Map(names.map((n) => [n.id, n.name || n.id]));
    const avatarOf = new Map(names.map((n) => [n.id, n.avatar_url]));
    const match = row.match_slug
      ? await db.queryOneAsync<{
          status: string;
          config: string | null;
          completed_at: number | null;
          veto_state: string | null;
        }>('SELECT status, config, completed_at, veto_state FROM matches WHERE slug = ?', [
          row.match_slug,
        ])
      : undefined;
    // A vetoed match (5v5): the map is the veto's once it is done.
    let veto = false;
    let vetoedMap: string | null = null;
    try {
      const cfg = match?.config ? (JSON.parse(match.config) as { vetoDisabled?: boolean }) : {};
      veto = cfg.vetoDisabled === false;
      const state = match?.veto_state
        ? (JSON.parse(match.veto_state) as {
            status?: string;
            pickedMaps?: Array<{ mapName?: string }>;
          })
        : null;
      if (veto && state?.status === 'completed') vetoedMap = state.pickedMaps?.[0]?.mapName ?? null;
    } catch {
      veto = false;
    }
    // Who is on the server (the game reports joins), and the sides from the match config.
    const connected = new Set(
      (row.match_slug
        ? (playerConnectionService.getStatus(row.match_slug)?.connectedPlayers ?? [])
        : []
      ).map((c) => c.steamId)
    );
    let team1Side: 'CT' | 'T' | null = null;
    try {
      const sides = match?.config
        ? (JSON.parse(match.config) as { map_sides?: string[] }).map_sides
        : undefined;
      team1Side = sides?.[0] === 'team1_ct' ? 'CT' : sides?.[0] === 'team2_ct' ? 'T' : null;
    } catch {
      team1Side = null;
    }
    const sideOf = (team: number): 'CT' | 'T' | null =>
      team1Side === null ? null : team === 1 ? team1Side : team1Side === 'CT' ? 'T' : 'CT';
    const autostartRaw = Number(
      await settingsService.getSetting('at_autostart_after_minutes').catch(() => null)
    );
    const autostartMinutes =
      Number.isInteger(autostartRaw) && autostartRaw > 0 ? Math.min(autostartRaw, 120) : 0;
    return {
      id: lobby.id,
      status: lobby.status,
      mode: lobby.mode,
      map: row.map ?? vetoedMap,
      matchSlug: row.match_slug ?? null,
      matchStatus: match?.status ?? null,
      mapPool,
      veto,
      teams: [1, 2].map((team) => ({
        team,
        startSide: sideOf(team),
        players: players
          .filter((p) => p.team === team)
          .map((p) => ({
            id: p.player_id,
            name: nameOf.get(p.player_id) ?? p.player_id,
            avatarUrl: avatarOf.get(p.player_id) ?? null,
            accepted: p.accepted_at !== null,
            inServer: connected.has(p.player_id),
          })),
      })),
      inServer: players.filter((p) => connected.has(p.player_id)).length,
      total: players.length,
      autostartMinutes,
      rematch: this.rematchView(lobby, players, playerId, match ?? null),
    };
  }

  /**
   * The queue as counts per enabled mode, for anyone (a Discord bot saying
   * "3 more for a 2v2"): players and parties searching, how many a match
   * needs and how many are missing, the longest wait, and players in a
   * lobby being accepted or playing. No names or ids.
   */
  async publicQueue(): Promise<{
    at: number;
    modes: Array<{
      mode: MatchmakingMode;
      playersPerMatch: number;
      searching: number;
      parties: number;
      missing: number;
      longestWaitSeconds: number | null;
      accepting: number;
      playing: number;
    }>;
  }> {
    const now = this.clock();
    const searchRows = await db.queryAsync<{
      mode: string;
      parties: number | string;
      players: number | string;
      oldest: number | string | null;
    }>(
      `SELECT e.mode, COUNT(DISTINCT e.party_id) AS parties, COUNT(pm.player_id) AS players, MIN(e.queued_at) AS oldest
         FROM mm_queue_entries e LEFT JOIN mm_party_members pm ON pm.party_id = e.party_id
        WHERE e.status = 'searching' GROUP BY e.mode`
    );
    const lobbyRows = await db.queryAsync<{
      mode: string;
      status: string;
      players: number | string;
    }>(
      `SELECT l.mode, l.status, COUNT(lp.player_id) AS players
         FROM mm_lobbies l JOIN mm_lobby_players lp ON lp.lobby_id = l.id
        WHERE l.status IN ('accepting', 'ready') GROUP BY l.mode, l.status`
    );
    const modes = (await this.enabledModes()).map((mode) => {
      const row = searchRows.find((r) => r.mode === mode);
      const searching = Number(row?.players ?? 0);
      const playersPerMatch = TEAM_SIZE[mode] * 2;
      const lobby = (status: string) =>
        Number(lobbyRows.find((r) => r.mode === mode && r.status === status)?.players ?? 0);
      return {
        mode,
        playersPerMatch,
        searching,
        parties: Number(row?.parties ?? 0),
        missing: Math.max(0, playersPerMatch - searching),
        longestWaitSeconds:
          row?.oldest === null || row?.oldest === undefined
            ? null
            : Math.max(0, now - Number(row.oldest)),
        accepting: lobby('accepting'),
        playing: lobby('ready'),
      };
    });
    return { at: now, modes };
  }

  /** Admin: who is searching, open lobbies, and penalties of the last 24 h. */
  async adminQueue(): Promise<{
    searching: Array<{
      partyId: string;
      mode: string;
      waited: number;
      players: Array<{ id: string; name: string }>;
    }>;
    lobbies: Array<{
      id: string;
      mode: string;
      status: string;
      matchSlug: string | null;
      map: string | null;
      accepted: number;
      total: number;
      createdAt: number;
    }>;
    penalties: Array<{
      id: number;
      playerId: string;
      name: string;
      kind: string;
      cooldownUntil: number;
      createdAt: number;
      cleared: boolean;
    }>;
  }> {
    const now = this.clock();
    const nameOf = async (ids: string[]) => {
      if (ids.length === 0) return new Map<string, string>();
      const rows = await db.queryAsync<{ id: string; name: string | null }>(
        `SELECT id, name FROM players WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids
      );
      return new Map(rows.map((r) => [r.id, r.name || r.id]));
    };
    const entries = await db.queryAsync<EntryRow>(
      "SELECT * FROM mm_queue_entries WHERE status = 'searching' ORDER BY queued_at"
    );
    const searching = [];
    for (const e of entries) {
      const ids = await this.members(e.party_id);
      const names = await nameOf(ids);
      searching.push({
        partyId: e.party_id,
        mode: e.mode,
        waited: now - Number(e.queued_at),
        players: ids.map((id) => ({ id, name: names.get(id) ?? id })),
      });
    }
    const lobbyRows = await db.queryAsync<
      LobbyRow & { match_slug: string | null; map: string | null; created_at: number }
    >(
      "SELECT * FROM mm_lobbies WHERE status IN ('accepting', 'ready') ORDER BY created_at DESC LIMIT 50"
    );
    const lobbies = [];
    for (const l of lobbyRows) {
      const c = await db.queryOneAsync<{ total: number | string; accepted: number | string }>(
        'SELECT COUNT(*) AS total, COUNT(accepted_at) AS accepted FROM mm_lobby_players WHERE lobby_id = ?',
        [l.id]
      );
      lobbies.push({
        id: l.id,
        mode: l.mode,
        status: l.status,
        matchSlug: l.match_slug,
        map: l.map ?? (await playedMapOf(l.match_slug)),
        accepted: Number(c?.accepted ?? 0),
        total: Number(c?.total ?? 0),
        createdAt: Number(l.created_at),
      });
    }
    const pen = await db.queryAsync<{
      id: number;
      player_id: string;
      kind: string;
      cooldown_until: number;
      created_at: number;
      cleared_by: string | null;
    }>(
      'SELECT id, player_id, kind, cooldown_until, created_at, cleared_by FROM mm_penalties WHERE created_at > ? ORDER BY created_at DESC LIMIT 100',
      [now - 86400]
    );
    const penNames = await nameOf([...new Set(pen.map((p) => p.player_id))]);
    return {
      searching,
      lobbies,
      penalties: pen.map((p) => ({
        id: Number(p.id),
        playerId: p.player_id,
        name: penNames.get(p.player_id) ?? p.player_id,
        kind: p.kind,
        cooldownUntil: Number(p.cooldown_until),
        createdAt: Number(p.created_at),
        cleared: p.cleared_by !== null,
      })),
    };
  }

  /**
   * How many free servers a tournament match must leave for matchmaking right
   * now: the admin's number while someone is searching,
   * answering or waiting for a server; else 0.
   */
  async serversReservedForMatchmaking(): Promise<number> {
    const reserved = parseReservedServers(await db.getAppSettingAsync(MM_RESERVED_SERVERS));
    if (reserved === 0) return 0;
    const waiting = await db.queryOneAsync<{ n: number | string }>(
      `SELECT (SELECT COUNT(*) FROM mm_queue_entries)
            + (SELECT COUNT(*) FROM mm_lobbies l JOIN matches m ON m.slug = l.match_slug
                WHERE l.status = 'ready' AND m.status = 'ready' AND (m.server_id IS NULL OR m.server_id = '')) AS n`
    );
    return Number(waiting?.n ?? 0) > 0 ? reserved : 0;
  }

  // --- lifecycle -------------------------------------------------------

  /** Boot: lobbies left accepting by a restart are cancelled without penalty; then the loop starts. */
  async start(): Promise<void> {
    await this.locked(async () => {
      const open = await db.queryAsync<{ id: string }>(
        "SELECT id FROM mm_lobbies WHERE status = 'accepting'"
      );
      for (const lobby of open) await this.cancel(lobby.id, 'restart');
    });
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error) =>
        log.warn('[MATCHMAKING] loop failed', { error: (error as Error).message })
      );
    }, LOOP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const matchmakingService = new MatchmakingService();
