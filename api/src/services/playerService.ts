/**
 * Player Service
 * Handles player CRUD operations and bulk import
 */

import { db } from '../config/database';
import { log } from '../utils/logger';
import { settingsService } from './settingsService';
import {
  MAIN_RATING_SQL,
  getGameRating,
  getPlayerGameRatings,
  ratingGame,
  setGameRating,
} from './gameRatings';
import { eloToOpenSkill } from './ratingService';
import { playerIdentity } from './playerIdentity';
import { authIdentityService } from './authIdentityService';
import { notifyAdminListMaybeChanged } from './adminListEvents';
import {
  abbreviateId,
  describePlayer,
  normalisePlayerDiscordIds,
  parseDiscordIdEdit,
  type ImportedDiscordId,
  type ImportedOidcSubject,
} from '../utils/discordId';
import type { SqlValue } from '../config/database';
import type { Untrusted } from '../utils/untrusted';

function isAdminRow(row: Untrusted): boolean {
  const flag = (row as { is_admin?: number | boolean } | null)?.is_admin;
  return flag === 1 || flag === true;
}

export interface PlayerRecord {
  id: string; // Steam ID
  name: string;
  avatar_url?: string;
  current_elo: number;
  starting_elo: number;
  openskill_mu: number;
  openskill_sigma: number;
  match_count: number;
  /** The rating in the game the player has played most (MAIN_RATING_SQL); null while unrated. */
  main_elo?: number | null;
  main_game?: string | null;
  created_at: number;
  updated_at: number;
  /**
   * Discord user ID, admin-only contact data. Optional in the type because most
   * reads never select it; see `PlayerAdminResponse`.
   */
  discord_id?: string | null;
  /**
   * When a person last set or cleared `discord_id` by hand (epoch seconds);
   * null when only an import ever wrote it. Internal: it decides whether an
   * import may fill the ID, and never leaves the service.
   */
  discord_id_edited_at?: number | null;
  /** services/playerModeration.ts: a tombstone ("Deleted player"), or banned. */
  deleted_at?: number | null;
  banned_at?: number | null;
  ban_reason?: string | null;
  /** Epoch seconds of the last sign-in; null when never recorded. Admin-only. */
  last_sign_in_at?: number | null;
  /** 1 for a platform admin (SELECT * reads it; most typed reads don't). */
  is_admin?: number | boolean;
}

export interface CreatePlayerInput {
  id: string; // Steam ID
  name: string;
  avatar?: string;
  elo?: number; // Optional - defaults to 1500 Skill Rating (OpenSkill baseline)
  isAdmin?: boolean;
  /**
   * Raw, unvalidated: it comes straight from a request body. `createPlayer`
   * validates it (and throws `InvalidDiscordIdError`); `bulkImportPlayers`
   * applies the import rule instead.
   */
  discordId?: Untrusted;
  /** Imports only: an OpenID Connect login's `sub` (see applyImportedOidcSubjects). */
  oidcSubject?: Untrusted;
  /** Imports only: the integrator checked `discordId` (see linkImportedDiscordIds). */
  discordVerified?: boolean;
}

export interface UpdatePlayerInput {
  name?: string;
  avatar?: string;
  elo?: number;
  /** The game `elo` is for; the default game when absent. */
  game?: string;
  isAdmin?: boolean;
  /** Raw, unvalidated. A string sets it, `null`/`""` clears it, absent leaves it. */
  discordId?: Untrusted;
}

export interface PlayerResponse {
  id: string;
  name: string;
  avatar?: string;
  /** The rating in `ratingGame`, the game the player has played most; their seed while unrated. */
  currentElo: number;
  ratingGame?: string | null;
  /** Every game the player is rated in, most-played first (single-player reads only). */
  ratings?: Array<{ game: string; elo: number; matchCount: number }>;
  startingElo: number;
  matchCount: number;
  createdAt: number;
  updatedAt: number;
  isAdmin?: boolean;
  /** Deleted: a tombstone named "Deleted player"; only set when true. */
  deleted?: true;
  /** Banned: public pages show only the name; only set when true. */
  banned?: true;
}

/**
 * A player as an admin sees them: everything public plus the Discord ID.
 *
 * This is a separate type and a separate mapping on purpose. `toResponse` feeds
 * public endpoints (`/find`, `/:playerId/summary`, public `GET /:playerId`) by
 * spreading, so a field added there leaks everywhere at once. Some players are
 * children; their Discord ID must only come out of admin-guarded routes, and it
 * should take a deliberate call to `toAdminResponse` to put it anywhere.
 */
export interface PlayerAdminResponse extends PlayerResponse {
  discordId: string | null;
  /** Epoch seconds of the player's last sign-in; null when never recorded. */
  lastSignInAt: number | null;
  /** When they were banned and why (admins only). */
  bannedAt: number | null;
  banReason: string | null;
}

/** Thrown by explicit edits when `discordId` fails validation; routes map it to 400. */
/** `createPlayer` for a Steam ID that already has a player (the route answers 409). */
export class PlayerExistsError extends Error {
  constructor(
    public readonly playerId: string,
    public readonly existingName: string
  ) {
    super(
      `A player with Steam ID ${playerId} already exists${existingName ? ` (${existingName})` : ''}. ` +
        'Edit that player instead.'
    );
    this.name = 'PlayerExistsError';
  }
}

export class InvalidDiscordIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDiscordIdError';
  }
}

/**
 * Remove `discord_id` (and its edit stamp) and `last_sign_in_at` from a raw
 * row before it leaves the service.
 *
 * `SELECT *` rows are handed to callers that return them unmapped (admin
 * `GET /api/tournament/:id/players` via `getRegisteredPlayers`), and to code
 * that may be public tomorrow. Stripping here keeps the columns opt-in. The
 * stamp goes too: "this child's Discord ID was removed by hand" is itself
 * something about the ID. When someone last signed in is admin-only as well.
 */
function withoutDiscordId<
  T extends { discord_id?: SqlValue; discord_id_edited_at?: SqlValue; last_sign_in_at?: SqlValue },
>(row: T): Omit<T, 'discord_id' | 'discord_id_edited_at' | 'last_sign_in_at'> {
  const rest: Partial<T> = { ...row };
  delete rest.discord_id;
  delete rest.discord_id_edited_at;
  delete rest.last_sign_in_at;
  return rest as Omit<T, 'discord_id' | 'discord_id_edited_at' | 'last_sign_in_at'>;
}

class PlayerService {
  /**
   * Convert database row to response format
   */
  private toResponse(player: PlayerRecord): PlayerResponse {
    // A banned player keeps only their name in public: the placeholder, not their picture.
    const customAvatar = (player.banned_at == null && player.avatar_url) || undefined;
    const dynamicAvatar = `/api/players/${player.id}/avatar.svg`;

    return {
      id: player.id,
      name: player.name,
      // Prefer a stored/custom avatar (e.g. from Steam or admin override),
      // otherwise fall back to a deterministic placeholder SVG endpoint.
      avatar: customAvatar ?? dynamicAvatar,
      // Ratings are per game: the one shown with a player, outside any game,
      // is from the game they have played most; their seed until rated.
      currentElo: player.main_elo != null ? Number(player.main_elo) : player.starting_elo,
      ratingGame: player.main_game ?? null,
      startingElo: player.starting_elo,
      matchCount: player.match_count,
      createdAt: player.created_at,
      updatedAt: player.updated_at,
      isAdmin: player.is_admin === 1,
      ...(player.deleted_at != null ? { deleted: true as const } : {}),
      ...(player.banned_at != null ? { banned: true as const } : {}),
    };
  }

  private toAdminResponse(player: PlayerRecord): PlayerAdminResponse {
    return {
      ...this.toResponse(player),
      discordId: player.discord_id ? player.discord_id : null,
      lastSignInAt: player.last_sign_in_at ?? null,
      bannedAt: player.banned_at ?? null,
      banReason: player.ban_reason ?? null,
    };
  }

  /**
   * Stamp a sign-in (Steam or SSO) on the player's row, for the admin home's
   * "Signed in this week". A player with no row yet is left alone.
   */
  async recordSignIn(playerId: string): Promise<void> {
    await db.runAsync('UPDATE players SET last_sign_in_at = ? WHERE id = ?', [
      Math.floor(Date.now() / 1000),
      playerId,
    ]);
  }

  /**
   * Get visible match count for a player based on distinct matches in the
   * stats table, so duplicated rating rows or book‑keeping cannot inflate the
   * user-facing "matches played" number.
   */
  private async getVisibleMatchCount(playerId: string): Promise<number> {
    const row = await db.queryOneAsync<{ count: number | string }>(
      'SELECT COUNT(DISTINCT match_slug) as count FROM player_match_stats WHERE player_id = ?',
      [playerId]
    );
    return Number(row?.count ?? 0);
  }

  /**
   * Convert database row to response format
   */
  private async toVisibleResponse(player: PlayerRecord): Promise<PlayerResponse> {
    const base = this.toResponse(player);
    const visibleMatchCount = await this.getVisibleMatchCount(player.id);
    return {
      ...base,
      matchCount: visibleMatchCount,
      ratings: await getPlayerGameRatings(player.id),
    };
  }

  /**
   * Get all players
   */
  async getAllPlayers(): Promise<PlayerResponse[]> {
    return this.getAllPlayersMapped((p) => this.toResponse(p));
  }

  /**
   * Get all players with admin-only fields (Discord ID). Admin routes only.
   */
  async getAllPlayersForAdmin(): Promise<PlayerAdminResponse[]> {
    return this.getAllPlayersMapped((p) => this.toAdminResponse(p));
  }

  private async getAllPlayersMapped<R extends PlayerResponse>(
    map: (player: PlayerRecord) => R
  ): Promise<R[]> {
    // A Discord account linked as a sign-in method wins over a typed-in ID.
    const players = await db.queryAsync<PlayerRecord>(
      // Deleted players are tombstones kept for match history: never listed.
      `SELECT p.*, COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id, ${MAIN_RATING_SQL} FROM players p WHERE p.deleted_at IS NULL`,
      []
    );

    // Pre-compute distinct match counts for all players to avoid one query per
    // row when rendering the admin Players table.
    const matchRows = await db.queryAsync<{ player_id: string; count: number | string }>(
      'SELECT player_id, COUNT(DISTINCT match_slug) as count FROM player_match_stats GROUP BY player_id',
      []
    );
    const matchCountMap = new Map<string, number>(
      matchRows.map((row) => [row.player_id, Number(row.count ?? 0)])
    );

    return players.map((p) => {
      const base = map(p);
      const visible = matchCountMap.get(p.id);
      return {
        ...base,
        matchCount: visible ?? base.matchCount,
      };
    });
  }

  /**
   * Get player by Steam ID
   */
  async getPlayerById(playerId: string): Promise<PlayerResponse | null> {
    const player = await db.queryOneAsync<PlayerRecord>(
      `SELECT p.*, COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id, ${MAIN_RATING_SQL} FROM players p WHERE p.id = ?`,
      [playerId]
    );
    if (!player) {
      return null;
    }
    return this.toVisibleResponse(player);
  }

  /**
   * Get player by Steam ID with admin-only fields (Discord ID). Admin routes only.
   */
  async getPlayerByIdForAdmin(playerId: string): Promise<PlayerAdminResponse | null> {
    const player = await db.queryOneAsync<PlayerRecord>(
      `SELECT p.*, COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id, ${MAIN_RATING_SQL} FROM players p WHERE p.id = ?`,
      [playerId]
    );
    if (!player) {
      return null;
    }
    const visible = await this.toVisibleResponse(player);
    return {
      ...visible,
      discordId: player.discord_id ? player.discord_id : null,
      lastSignInAt: player.last_sign_in_at ?? null,
      bannedAt: player.banned_at ?? null,
      banReason: player.ban_reason ?? null,
    };
  }

  /**
   * Every player whose Discord ID is exactly `discordId`, for the Discord bot.
   *
   * An array, never a single player: the column is deliberately not unique,
   * because a parent may put their own Discord ID on several children. An
   * equality lookup so `idx_players_discord_id` serves it. The caller validates
   * the ID first; an invalid one would simply match nothing.
   */
  async getPlayersByDiscordId(discordId: string): Promise<PlayerAdminResponse[]> {
    const players = await db.queryAsync<PlayerRecord>(
      `SELECT p.*, COALESCE(a.provider_user_id, p.discord_id) AS discord_id
         FROM players p
         LEFT JOIN auth_identities a ON a.steam_id = p.id AND a.provider = 'discord'
        WHERE (p.discord_id = ? OR a.provider_user_id = ?) AND p.deleted_at IS NULL
        ORDER BY p.name`,
      [discordId, discordId]
    );
    return Promise.all(
      players.map(async (p) => ({
        ...(await this.toVisibleResponse(p)),
        discordId: p.discord_id ? p.discord_id : null,
        lastSignInAt: p.last_sign_in_at ?? null,
        bannedAt: p.banned_at ?? null,
        banReason: p.ban_reason ?? null,
      }))
    );
  }

  /**
   * The stored Discord ID of one player: `undefined` when there is no such
   * player, `null` when they have none. Used by player self-service.
   */
  async getDiscordId(playerId: string): Promise<string | null | undefined> {
    const row = await db.queryOneAsync<{ discord_id: string | null }>(
      // A Discord account linked as a sign-in method wins over a typed-in ID.
      `SELECT COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id FROM players p WHERE p.id = ?`,
      [playerId]
    );
    if (!row) return undefined;
    return row.discord_id ? row.discord_id : null;
  }

  /** Whether the player has linked their Discord account as a sign-in method. */
  async hasLinkedDiscord(playerId: string): Promise<boolean> {
    const row = await db.queryOneAsync<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM auth_identities WHERE steam_id = ? AND provider = 'discord'",
      [playerId]
    );
    return Number(row?.n ?? 0) > 0;
  }

  /**
   * Discord IDs for a set of Steam IDs, in one query — used to enrich team
   * rosters for admins without a lookup per player.
   */
  async getDiscordIdsBySteamIds(steamIds: string[]): Promise<Map<string, string | null>> {
    const unique = [...new Set(steamIds.filter((id) => typeof id === 'string' && id.length > 0))];
    const result = new Map<string, string | null>();
    if (unique.length === 0) return result;

    const placeholders = unique.map(() => '?').join(',');
    const rows = await db.queryAsync<{ id: string; discord_id: string | null }>(
      `SELECT p.id, COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id FROM players p WHERE p.id IN (${placeholders})`,
      unique
    );
    for (const row of rows) {
      result.set(row.id, row.discord_id ? row.discord_id : null);
    }
    return result;
  }

  /**
   * What an import needs to know about each player's Discord ID: the stored
   * value, and whether a person ever set or cleared it by hand. One query.
   */
  private async getImportDiscordIdState(
    steamIds: string[]
  ): Promise<Map<string, { discordId: string | null; editedByHand: boolean }>> {
    const unique = [...new Set(steamIds.filter((id) => typeof id === 'string' && id.length > 0))];
    const result = new Map<string, { discordId: string | null; editedByHand: boolean }>();
    if (unique.length === 0) return result;

    const placeholders = unique.map(() => '?').join(',');
    const rows = await db.queryAsync<{
      id: string;
      discord_id: string | null;
      discord_id_edited_at: number | null;
    }>(
      `SELECT id, discord_id, discord_id_edited_at FROM players WHERE id IN (${placeholders})`,
      unique
    );
    for (const row of rows) {
      result.set(row.id, {
        discordId: row.discord_id ? row.discord_id : null,
        editedByHand: row.discord_id_edited_at !== null && row.discord_id_edited_at !== undefined,
      });
    }
    return result;
  }

  /**
   * Apply Discord IDs that arrived with an IMPORT (team roster, bulk import).
   *
   * The import rule: an import only ever fills a blank that nobody has touched.
   * It never overwrites a stored value, never clears one, and never refills one
   * a person removed. Explicit edits — the admin form, and the player's own
   * self-service page — are the only way to change an ID once it is set.
   * Rosters are re-imported over and over from signup sheets that the player
   * (or a parent) may have filled in months ago; if the import won, the
   * correction a player made themselves would be quietly undone by the next
   * upload.
   *
   * "Empty" alone is not enough to fill: a parent who removes a child's ID
   * leaves the column NULL, exactly like a player who never had one. So every
   * explicit edit stamps `discord_id_edited_at`, and a stamped row is off
   * limits to imports whatever its value.
   *
   * - stored value equal → nothing to say;
   * - edited by hand (set or cleared) → keep it, and warn without saying what
   *   the stored value is (or that there is none — that is the player's call);
   * - stored value different, from an earlier import → keep it, and warn;
   * - stored value empty, never edited → fill it;
   * - no players row (its creation failed earlier) → skip; that failure was
   *   already logged by the caller.
   *
   * The fill is a conditional UPDATE carrying both conditions, so a
   * self-service edit racing the import still wins. Never throws for a single
   * player: a Discord ID must not fail an import. Returns warnings for the
   * caller to merge into its response.
   */
  /**
   * `discordVerified` imports: the integrator proved the Discord account, so it
   * is linked like a Discord sign-in. Only when it is the player's stored ID; never taken from another player.
   */
  async linkImportedDiscordIds(entries: ImportedDiscordId[]): Promise<string[]> {
    const warnings: string[] = [];
    for (const entry of entries) {
      try {
        const state = (await this.getImportDiscordIdState([entry.steamId])).get(entry.steamId);
        if (state?.discordId !== entry.discordId) continue;
        const outcome = await authIdentityService.linkIdentityIfUnowned(
          'discord',
          entry.discordId,
          entry.steamId
        );
        if (outcome === 'taken') {
          warnings.push(
            `${describePlayer(entry)}: that Discord account is linked to another player; not linked.`
          );
        } else if (outcome === 'provider_in_use') {
          warnings.push(
            `${describePlayer(entry)}: already has another Discord account linked; kept it.`
          );
        }
      } catch (error) {
        log.warn(`Failed to link imported Discord ID for player ${entry.steamId}`, { error });
        warnings.push(`${describePlayer(entry)}: Discord account could not be linked.`);
      }
    }
    return warnings;
  }

  /**
   * Imported OpenID Connect subjects (an integrator's login `sub`): stored on
   * a player who has none. Never overwritten, and never given to a second
   * player; both are warnings, not errors.
   */
  async applyImportedOidcSubjects(entries: ImportedOidcSubject[]): Promise<string[]> {
    const warnings: string[] = [];
    for (const entry of entries) {
      const row = await db.queryOneAsync<{ oidc_subject: string | null }>(
        'SELECT oidc_subject FROM players WHERE id = ?',
        [entry.steamId]
      );
      if (!row || row.oidc_subject === entry.oidcSubject) continue;
      if (row.oidc_subject) {
        warnings.push(
          `${describePlayer(entry)}: already has an OpenID Connect login on file; kept it.`
        );
        continue;
      }
      const other = await db.queryOneAsync<{ id: string }>(
        'SELECT id FROM players WHERE oidc_subject = ? AND id <> ?',
        [entry.oidcSubject, entry.steamId]
      );
      if (other) {
        warnings.push(
          `${describePlayer(entry)}: that OpenID Connect login belongs to player ${other.id}; not stored.`
        );
        continue;
      }
      await db.runAsync(
        'UPDATE players SET oidc_subject = ?, updated_at = ? WHERE id = ? AND oidc_subject IS NULL',
        [entry.oidcSubject, Math.floor(Date.now() / 1000), entry.steamId]
      );
    }
    return warnings;
  }

  /**
   * An import names a player who already exists: take the new display name,
   * and a picture if they have none. Nothing else (rating, stats, history).
   */
  async refreshImportedPlayer(steamId: string, name: string, avatar?: string): Promise<void> {
    const trimmed = typeof name === 'string' ? name.trim().slice(0, 100) : '';
    if (!trimmed) return;
    // A name the player chose themselves stays while players choose their names.
    const keepChosen = await settingsService.canPlayersChooseName();
    await db.runAsync(
      `UPDATE players SET name = CASE WHEN ? AND name_confirmed_at IS NOT NULL THEN name ELSE ?::text END,
          avatar_url = COALESCE(avatar_url, ?::text), updated_at = ?
        WHERE id = ? AND deleted_at IS NULL AND (name IS DISTINCT FROM ?::text OR (avatar_url IS NULL AND ?::text IS NOT NULL))`,
      [
        keepChosen,
        trimmed,
        avatar ?? null,
        Math.floor(Date.now() / 1000),
        steamId,
        trimmed,
        avatar ?? null,
      ]
    );
  }

  /** The player an OpenID Connect sign-in's subject was imported for, if any. */
  async findByOidcSubject(subject: string): Promise<string | null> {
    const row = await db.queryOneAsync<{ id: string }>(
      'SELECT id FROM players WHERE oidc_subject = ? AND deleted_at IS NULL AND banned_at IS NULL',
      [subject]
    );
    return row?.id ?? null;
  }

  async applyImportedDiscordIds(entries: ImportedDiscordId[]): Promise<string[]> {
    const warnings: string[] = [];
    if (entries.length === 0) return warnings;

    let stored: Map<string, { discordId: string | null; editedByHand: boolean }>;
    try {
      stored = await this.getImportDiscordIdState(entries.map((e) => e.steamId));
    } catch (error) {
      log.warn('Could not read stored Discord IDs; imported Discord IDs were not applied', {
        error,
      });
      return [`Discord IDs from this import were not saved: ${(error as Error).message}`];
    }

    // The warning for a value that is kept, or null when there is nothing to say.
    const conflictWarning = (
      entry: ImportedDiscordId,
      state: { discordId: string | null; editedByHand: boolean }
    ): string | null => {
      if (state.discordId === entry.discordId) return null;
      if (state.editedByHand) {
        return (
          `${describePlayer(entry)}: Discord ID was set or removed by hand, so it was kept; ` +
          `the import's value was not applied.`
        );
      }
      if (state.discordId) {
        return (
          `${describePlayer(entry)}: has Discord ID ${abbreviateId(state.discordId)} on file; ` +
          `import had ${abbreviateId(entry.discordId)}, kept the existing one.`
        );
      }
      return null;
    };

    for (const entry of entries) {
      const state = stored.get(entry.steamId);
      if (!state) continue;

      if (state.discordId === entry.discordId) continue;
      if (state.editedByHand || state.discordId) {
        const warning = conflictWarning(entry, state);
        if (warning) warnings.push(warning);
        continue;
      }

      try {
        const result = await db.runAsync(
          "UPDATE players SET discord_id = ?, updated_at = ? WHERE id = ? AND (discord_id IS NULL OR discord_id = '') AND discord_id_edited_at IS NULL",
          [entry.discordId, Math.floor(Date.now() / 1000), entry.steamId]
        );
        if (result.changes > 0) {
          // Fill so a later entry for the same player in this import (a player
          // on two teams of one upload) is compared against what we just wrote.
          stored.set(entry.steamId, { discordId: entry.discordId, editedByHand: false });
          log.info(
            `Imported Discord ID ${abbreviateId(entry.discordId)} for player ${entry.steamId}`
          );
        } else {
          // Someone set or cleared it between our read and this write; theirs
          // stands. Re-read so the warning matches what actually happened.
          const now = (await this.getImportDiscordIdState([entry.steamId])).get(entry.steamId);
          if (now) {
            const warning = conflictWarning(entry, now);
            if (warning) warnings.push(warning);
            stored.set(entry.steamId, now);
          }
        }
      } catch (error) {
        log.warn(`Failed to save imported Discord ID for player ${entry.steamId}`, { error });
        warnings.push(`${describePlayer(entry)}: Discord ID could not be saved.`);
      }
    }

    return warnings;
  }

  /**
   * Create a new player
   * If no rating is provided, uses the OpenSkill default mapped to our Skill Rating scale.
   */
  async createPlayer(input: CreatePlayerInput): Promise<PlayerResponse> {
    // Validate before writing anything: an explicit edit with a bad Discord ID
    // is refused whole, not half-applied.
    const discordIdEdit = parseDiscordIdEdit(input.discordId);
    if (discordIdEdit.kind === 'invalid') {
      throw new InvalidDiscordIdError(discordIdEdit.error);
    }

    const elo = input.elo !== undefined ? input.elo : 1500;
    const now = Math.floor(Date.now() / 1000);

    // Convert Skill Rating to OpenSkill rating
    const openskillRating = eloToOpenSkill(elo, 0); // New player, 0 matches

    const playerData: Omit<PlayerRecord, 'id'> = {
      name: input.name,
      avatar_url: input.avatar || undefined,
      current_elo: elo,
      starting_elo: elo,
      openskill_mu: openskillRating.mu,
      openskill_sigma: openskillRating.sigma,
      match_count: 0,
      created_at: now,
      updated_at: now,
    };

    if (typeof input.isAdmin === 'boolean') {
      playerData.is_admin = input.isAdmin ? 1 : 0;
    }

    if (discordIdEdit.kind === 'set') {
      playerData.discord_id = discordIdEdit.value;
    }
    // Any explicit value, including an explicit "none", is a decision a later
    // import must respect (see applyImportedDiscordIds).
    if (discordIdEdit.kind === 'set' || discordIdEdit.kind === 'clear') {
      playerData.discord_id_edited_at = now;
    }

    // One player per Steam ID. Say so plainly instead of the database's
    // "duplicate key value violates unique constraint players_pkey"; the player
    // may exist without being in the list the admin looked at (created by a
    // Steam sign-in or a team import).
    const existing = await db.queryOneAsync<Pick<PlayerRecord, 'id' | 'name'>>(
      'SELECT id, name FROM players WHERE id = ?',
      [input.id]
    );
    if (existing) {
      throw new PlayerExistsError(input.id, existing.name);
    }

    try {
      await db.insertAsync('players', {
        id: input.id,
        ...playerData,
      });
    } catch (error) {
      // Created by someone else between the check and the insert.
      if ((error as { code?: string }).code === '23505') {
        throw new PlayerExistsError(input.id, '');
      }
      throw error;
    }
    await playerIdentity.mirrorPlayerCreated(input.id);
    if (playerData.is_admin === 1) notifyAdminListMaybeChanged();

    const player = await this.getPlayerById(input.id);
    if (!player) {
      throw new Error('Failed to create player');
    }

    log.success(`Created player: ${input.name} (${input.id}) with ELO ${elo}`);
    return player;
  }

  /**
   * Update a player
   */
  async updatePlayer(playerId: string, input: UpdatePlayerInput): Promise<PlayerResponse | null> {
    const discordIdEdit = parseDiscordIdEdit(input.discordId);
    if (discordIdEdit.kind === 'invalid') {
      throw new InvalidDiscordIdError(discordIdEdit.error);
    }

    const existing = await db.getOneAsync<PlayerRecord>('players', 'id = ?', [playerId]);
    if (!existing) {
      return null;
    }

    const updates: Partial<PlayerRecord> & { is_admin?: number } = {
      updated_at: Math.floor(Date.now() / 1000),
    };

    if (input.name !== undefined) {
      updates.name = input.name;
    }

    if (input.avatar !== undefined) {
      updates.avatar_url = input.avatar || undefined;
    }

    if (input.elo !== undefined) {
      // A rating is per game: this sets the one in `game` (the default game
      // when absent). The seed, the player's rating where they have none, stays.
      const current = await getGameRating(playerId, input.game);
      const matchCount = current?.matchCount ?? 0;
      const skill = eloToOpenSkill(input.elo, matchCount);
      await setGameRating(playerId, input.game, {
        elo: input.elo,
        mu: skill.mu,
        sigma: skill.sigma,
        matchCount,
      });
      if (current && current.elo !== Math.round(input.elo)) {
        await db.runAsync(
          'INSERT INTO player_rating_changes (player_id, game, elo_before, elo_after, created_at) VALUES (?, ?, ?, ?, ?)',
          [
            playerId,
            ratingGame(input.game),
            current.elo,
            Math.round(input.elo),
            Math.floor(Date.now() / 1000),
          ]
        );
      }
    }

    if (input.isAdmin !== undefined) {
      updates.is_admin = input.isAdmin ? 1 : 0;
    }

    // An explicit edit overwrites, unlike an import (see applyImportedDiscordIds),
    // and stamps the row so no later import refills or replaces it. Clearing
    // stamps too: that is how a removed ID stays removed.
    if (discordIdEdit.kind === 'set') {
      updates.discord_id = discordIdEdit.value;
      updates.discord_id_edited_at = updates.updated_at;
    } else if (discordIdEdit.kind === 'clear') {
      updates.discord_id = null;
      updates.discord_id_edited_at = updates.updated_at;
    }

    await db.updateAsync('players', updates, 'id = ?', [playerId]);
    // The in-game admin list (CS2 fleet admins.set) carries admins' names too.
    if (input.isAdmin !== undefined || (input.name !== undefined && isAdminRow(existing))) {
      notifyAdminListMaybeChanged();
    }

    return await this.getPlayerById(playerId);
  }

  /**
   * Delete a player
   */
  async deletePlayer(playerId: string): Promise<boolean> {
    const result = await db.deleteAsync('players', 'id = ?', [playerId]);
    if (result.changes > 0) notifyAdminListMaybeChanged();
    return result.changes > 0;
  }

  /**
   * Bulk import players from array
   * Creates players if they don't exist, updates if they do
   */
  /**
   * Starting ratings from an import (an event site's own estimate). Applied
   * only to a player with no rated matches on this site: their starting and
   * current rating, and any per-game rating row still at 0 matches is dropped
   * so it falls back to it. Players who have played keep what they earned.
   */
  async seedRatings(
    seeds: Array<{ id: string; rating: number }>
  ): Promise<{ set: number; kept: string[] }> {
    let set = 0;
    const kept: string[] = [];
    for (const { id, rating } of seeds) {
      const played = await db.queryOneAsync<{ n: number }>(
        'SELECT COALESCE(SUM(match_count), 0)::INTEGER AS n FROM player_game_ratings WHERE player_id = ?',
        [id]
      );
      if (Number(played?.n ?? 0) > 0) {
        kept.push(id);
        continue;
      }
      const res = await db.runAsync(
        'UPDATE players SET starting_elo = ?, current_elo = ?, updated_at = ? WHERE id = ?',
        [rating, rating, Math.floor(Date.now() / 1000), id]
      );
      await db.runAsync('DELETE FROM player_game_ratings WHERE player_id = ? AND match_count = 0', [
        id,
      ]);
      if (res.changes > 0) set += 1;
    }
    return { set, kept };
  }

  async bulkImportPlayers(players: CreatePlayerInput[]): Promise<{
    created: number;
    updated: number;
    errors: Array<{ player: CreatePlayerInput; error: string }>;
    warnings: string[];
  }> {
    let created = 0;
    let updated = 0;
    const errors: Array<{ player: CreatePlayerInput; error: string }> = [];

    // An import, so Discord IDs follow the import rule rather than the edit
    // rule: pull them out here (bad ones become warnings, not errors) and apply
    // them once the rows exist. The inputs passed on carry no discordId, so
    // createPlayer's strict validation never fails a row over one.
    const verifiedDiscord = new Set(
      players.filter((p) => p.discordVerified === true).map((p) => p.id)
    );
    const normalised = normalisePlayerDiscordIds(
      players.map(({ discordVerified: _verified, ...p }) => ({ ...p, steamId: p.id }))
    );
    const warnings = [...normalised.warnings];
    const succeeded = new Set<string>();

    // `steamId` is the same value as `id`; it was only added so the Discord ID
    // normaliser could name the player. Keeping it out of playerInput keeps it out
    // of the created record and of the error payload returned to the client.
    for (const { steamId, ...playerInput } of normalised.players) {
      try {
        const existing = await this.getPlayerById(steamId);
        if (existing) {
          // An existing player keeps their rating, stats and history: only
          // the display name (and a picture if they have none) changes.
          await this.refreshImportedPlayer(steamId, playerInput.name, playerInput.avatar);
          updated++;
        } else {
          // Create new player
          await this.createPlayer(playerInput);
          created++;
        }
        succeeded.add(steamId);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        errors.push({ player: playerInput, error: errorMessage });
        log.error(`Error importing player ${steamId}`, { error: errorMessage });
      }
    }

    warnings.push(
      ...(await this.applyImportedDiscordIds(
        normalised.discordIds.filter((entry) => succeeded.has(entry.steamId))
      ))
    );
    warnings.push(
      ...(await this.linkImportedDiscordIds(
        normalised.discordIds.filter(
          (entry) => succeeded.has(entry.steamId) && verifiedDiscord.has(entry.steamId)
        )
      ))
    );
    warnings.push(
      ...(await this.applyImportedOidcSubjects(
        normalised.oidcSubjects.filter((entry) => succeeded.has(entry.steamId))
      ))
    );

    log.success(
      `Bulk import complete: ${created} created, ${updated} updated, ${errors.length} errors`
    );
    return { created, updated, errors, warnings };
  }

  /**
   * Get or create player (useful for team import)
   * Returns existing player or creates new one with specified or default ELO
   */
  async getOrCreatePlayer(
    steamId: string,
    name: string,
    avatar?: string,
    elo?: number
  ): Promise<PlayerRecord> {
    const existing = await db.getOneAsync<PlayerRecord>('players', 'id = ?', [steamId]);
    if (existing) {
      return withoutDiscordId(existing);
    }

    // Create with specified Skill Rating or default 1500
    const playerElo = elo !== undefined ? elo : 1500;
    const now = Math.floor(Date.now() / 1000);
    const openskillRating = eloToOpenSkill(playerElo, 0);

    await db.insertAsync('players', {
      id: steamId,
      name,
      avatar_url: avatar || null,
      current_elo: playerElo,
      starting_elo: playerElo,
      openskill_mu: openskillRating.mu,
      openskill_sigma: openskillRating.sigma,
      match_count: 0,
      created_at: now,
      updated_at: now,
    });
    await playerIdentity.mirrorPlayerCreated(steamId);

    const player = await db.getOneAsync<PlayerRecord>('players', 'id = ?', [steamId]);
    if (!player) {
      throw new Error(`Failed to create player ${steamId}`);
    }

    return withoutDiscordId(player);
  }

  /**
   * Get players by Steam IDs
   */
  async getPlayersByIds(steamIds: string[]): Promise<PlayerRecord[]> {
    // Returned unmapped by some callers, so the admin-only Discord ID is
    // stripped here rather than trusted to every caller (see withoutDiscordId).
    if (steamIds.length === 0) {
      return [];
    }

    const placeholders = steamIds.map(() => '?').join(',');
    const players = await db.queryAsync<PlayerRecord>(
      `SELECT p.*, COALESCE((SELECT a.provider_user_id FROM auth_identities a WHERE a.steam_id = p.id AND a.provider = 'discord' ORDER BY a.created_at, a.id LIMIT 1), p.discord_id) AS discord_id, ${MAIN_RATING_SQL} FROM players p WHERE p.id IN (${placeholders})`,
      steamIds
    );

    return players.map(withoutDiscordId);
  }

  /** How many admins there are. */
  async countAdmins(): Promise<number> {
    const row = await db.queryOneAsync<{ count: number | string }>(
      'SELECT COUNT(1) as count FROM players WHERE is_admin = 1',
      []
    );
    return Number(row?.count ?? 0);
  }

  /**
   * Returns true if there is at least one admin player in the system.
   */
  async hasAnyAdmin(): Promise<boolean> {
    const existingAdmin = await db.queryOneAsync<{ id: string }>(
      'SELECT id FROM players WHERE is_admin = 1 LIMIT 1',
      []
    );
    return Boolean(existingAdmin);
  }

  /**
   * Search players by name
   */
  async searchPlayers(query: string, limit: number = 50): Promise<PlayerResponse[]> {
    const players = await db.queryAsync<PlayerRecord>(
      `SELECT p.*, ${MAIN_RATING_SQL} FROM players p WHERE p.name ILIKE ? ORDER BY p.name LIMIT ?`,
      [`%${query}%`, limit]
    );

    return players.map((p) => this.toResponse(p));
  }
}

export const playerService = new PlayerService();
