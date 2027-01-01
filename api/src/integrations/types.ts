/**
 * Game integration interface.
 *
 * A game integration ("game module") owns everything that is specific to one
 * game: how a match config is built, how matches get onto game servers (if the
 * game has servers at all), which events the game emits and which player stats
 * it records. The core owns tournaments, brackets, scheduling and results, and
 * talks to a game only through this interface.
 *
 * CS2 is the only production integration (`integrations/cs2`); test runs also
 * register a fake one (`integrations/fake`) that proves the core runs a
 * tournament without CS2. The core reaches them only through the registry
 * (eslint-rules/integration-boundaries.mjs enforces it). Some CS2 features still live in core files (the stats columns the
 * leaderboard and profile queries read); later PRs move them
 * behind this interface one seam at a time (see the TODOs).
 *
 * Two rules keep a future out-of-process (HTTP/webhook) integration possible:
 * - every value that crosses the boundary can be serialised to JSON;
 * - every hook is async and idempotent, keyed by match slug (plus an event id
 *   for events).
 *
 * The `Router` import below is type-only; `routes` and `legacyRoutes` are the
 * in-process-only members, and an HTTP integration would replace them with its
 * own server.
 */

import type { Request, Router } from 'express';
import type { DbMatchRow } from '../types/database.types';
import type { SqlValue } from '../config/database';
import type { TournamentResponse, TournamentSettings } from '../types/tournament.types';
import type { JsonObject } from '../utils/json';
import type { Untrusted } from '../utils/untrusted';
import type { ShareKind } from '../services/shareCards/types';

/**
 * Identifier stored in the `game` column: 'cs2', plus 'fake' in test runs
 * (integrations/fake); later e.g. 'manual-report'.
 */
/**
 * The shapes of one integration's own data. The core stores these and hands
 * them back without reading a field; the integration names them
 * (`GameIntegration<Cs2Data>`), so its own code works with typed values.
 */
export interface IntegrationData {
  /** `matches.config`. */
  config: object;
  /** A standalone match's admin settings (`SetupSchema.match`). */
  matchSettings: object;
  /** A stored game event (`match_events.event_data`), as `replayEvent` gets it. */
  event: object;
  /** A result report (`syncMatchState` with `report`). */
  report: object;
}

export type GameId = string;

/** The game every existing row belongs to; also the column default. */
export const DEFAULT_GAME: GameId = 'cs2';

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * What an integration can do. The core and the client use these flags to decide
 * which features to show and which lifecycle steps to run; they never check the
 * game id for that.
 */
export interface IntegrationCapabilities {
  /** Matches run on game servers that must be allocated (cs2: true; manual-report: false). */
  servers: boolean;
  /** Matches have a pre-match map veto / side pick phase (cs2: true). */
  veto: boolean;
  /** The game pushes live events (scores, phases, presence) while a match runs. */
  liveEvents: boolean;
  /** The game records demos that can be listed and downloaded. */
  demos: boolean;
  /** The game reports per-player stats (see `statsSchema`). */
  playerStats: boolean;
}

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

export type TeamSide = 'team1' | 'team2';

/** A player's account with an external provider, e.g. `{ provider: 'steam', externalId: '7656…' }`. */
export interface LinkedAccountRef {
  provider: 'steam' | 'discord' | string;
  externalId: string;
}

export interface ParticipantRef {
  /** `teams.id` */
  id: string;
  name?: string;
}

/**
 * The neutral view of a tournament an integration gets: its `settings`, and
 * the full response when the caller has it (`full`).
 *
 * CS2's own settings (maps, map sequence, max rounds, overtime) are its
 * object inside `settings` (`settings.cs2`, see `ModuleTournamentSettings`),
 * also spread onto the response's top level for 2.x clients; the veto order
 * is still `settings.customVetoOrder`.
 */
export interface IntegrationTournament {
  id: number;
  /** Format id: 'single_elimination' | 'double_elimination' | 'round_robin' | 'swiss' | 'shuffle' */
  type: string;
  /** Series format: 'bo1' | 'bo3' | 'bo5' */
  format: string;
  settings: TournamentSettings;
  /**
   * The tournament as the API returns it, when the caller has it (building a
   * bracket match's config reads its teams and rules).
   */
  full?: TournamentResponse;
}

/** Everything an integration needs to know about one match. */
export interface MatchContext<D extends IntegrationData = IntegrationData> {
  slug: string;
  matchId: number;
  game: GameId;
  /** `null` for standalone matches (no tournament). */
  tournament: IntegrationTournament | null;
  team1: ParticipantRef | null;
  team2: ParticipantRef | null;
  round: number;
  bracket?: string | null;
  /** Parsed `matches.config`: an integration-owned blob (for CS2, the MatchZy Enhanced config). */
  integrationConfig: D['config'] | null;
  /** The resource the match is assigned to (CS2: `matches.server_id`), when it has one. */
  resourceId?: string | null;
}

/**
 * Input to `buildMatchConfig`.
 *
 * Tournament matches (`tournament` set, `round >= 1`) are built from the
 * tournament's settings and the participants. Standalone matches
 * (`tournament: null`, or `round === 0`) have no tournament to build from:
 * - with `settings` (the admin's per-match settings, see `SetupSchema.match`)
 *   the integration returns the config to store for a new match;
 * - without, it returns the config to hand the game for the stored match.
 *
 * `matchId` is 0 while the match row does not exist yet (configs for new
 * bracket slots are built before the insert, as before).
 */
export type BuildMatchConfigContext<D extends IntegrationData = IntegrationData> = Omit<
  MatchContext<D>,
  'integrationConfig'
> & {
  settings?: D['matchSettings'];
  /**
   * Standalone creation only: the tournament whose rules a new standalone
   * match falls back to for settings the admin left out (CS2: the round
   * limit). Chosen by the caller; absent means no fallback.
   */
  defaultsFrom?: IntegrationTournament | null;
  /**
   * Standalone creation only: the tournament a hand-made match belongs to. All
   * of its match rules apply, as they do to the matches it generates.
   */
  rulesFrom?: IntegrationTournament | null;
};

/** Neutral description of a match config, so the core never parses the blob itself. */
export interface MatchDescription {
  seriesLength: number;
  /** Planned maps (or game-specific equivalent), empty when not decided yet. */
  maps: string[];
  /** Players per side the config expects, when it says. */
  playersPerTeam?: number;
  /**
   * The config opts out of the pre-match phase (CS2: a manual match created
   * with the veto disabled). Unset when the config does not say.
   */
  skipPreMatchPhase?: boolean;
  /**
   * A single game (map) can end level, so a series can end drawn (CS2: overtime
   * disabled). Unset when games always produce a winner.
   */
  gamesCanDraw?: boolean;
  team1: MatchDescriptionTeam;
  team2: MatchDescriptionTeam;
}

export interface MatchDescriptionTeam {
  id?: string;
  /** Empty when the config names no team. */
  name: string;
  tag?: string;
  /** Country code, when the config carries one. */
  flag?: string;
  players: MatchDescriptionPlayer[];
}

export interface MatchDescriptionPlayer {
  account: LinkedAccountRef;
  name: string;
  avatar?: string;
}

/** Where players join a match (`GameIntegration.connectInfo`). */
export interface MatchConnectInfo {
  host: string;
  port: number;
  password: string | null;
}

/**
 * Outcome of putting a match on a resource. `queued` means nothing is wrong,
 * the match just has to wait (no free resource yet). A `failed` attempt names
 * the resource it tried when there was one.
 */
export type AllocateResult =
  | { status: 'assigned'; resourceId?: string }
  | { status: 'queued'; reason: string }
  | { status: 'failed'; error: string; retryable: boolean; resourceId?: string };

/**
 * What a capacity or pool question is about. Resources may be shared across
 * tournaments (CS2: one server fleet), but the question is always asked for a
 * tournament (null for a standalone match) and, when there is one, a match.
 */
export interface CapacityScope {
  tournamentId: number | null;
  slug?: string;
}

/** Outcome of an admin action on a match's resource: load it, restart it, move it. */
export type ResourceActionResult =
  | {
      ok: true;
      /** One line for the admin. */
      message: string;
      /** The resource the match is on afterwards. */
      resourceId?: string;
      /** Integration-specific fields the route passes through (CS2: RCON replies). */
      details?: object;
    }
  | {
      ok: false;
      error: string;
      /** The action is not possible right now (no free resource), rather than broken. */
      conflict?: boolean;
      details?: object;
    };

/**
 * Snapshot of an integration's resources for the allocation status views
 * (start dialog, server availability).
 */
export interface ResourcePoolStatus {
  /** Resources that can take a match right now. */
  availableCount: number;
  /** How long a freed resource rests before it is handed out again. */
  gracePeriodSeconds: number;
  /** When every resource is resting: seconds until the first one is free. */
  nextAllocationInSeconds: number | null;
  /** One row per resource; fields beyond `id` and `online` are integration-specific. */
  resources: Array<{ id: string; online: boolean } & JsonObject>;
  offlineCount: number;
  busyCount: number;
  graceWindowCount: number;
  /**
   * Stopped resources the integration starts by itself once matches need them
   * (CS2: csm servers the autoscaler may start). Not available yet, but not
   * missing either: a start with only these is not short of servers.
   */
  startableCount?: number;
}

/**
 * Why the core ends a match on its resource. `force-cancel` is the admin
 * action on one match; the others end every loaded or live match of a
 * tournament before it is restarted, reset, deleted or (dev) wiped for a new
 * simulation run.
 */
export type CancelReason =
  | 'force-cancel'
  | 'tournament-restart'
  | 'tournament-reset'
  | 'tournament-delete'
  | 'tournament-cancel'
  | 'simulation-reset';

/**
 * Outcome of an integration's check before a tournament starts. A failed
 * check blocks the start; `errorCode`, `message` and `details` go to the
 * admin as they are (CS2: `cs2_outdated_servers` with the affected servers).
 */
export type StartCheckResult =
  { ok: true } | { ok: false; errorCode: string; message: string; details?: object };

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** What a tournament create or update asks its integration to validate. */
export interface TournamentSettingsInput {
  /** The request's `settings` object. */
  settings: Untrusted;
  /**
   * Map pool size a settings-only check (no `mode`) validates against. With
   * a `mode` the integration works it out from `body` and `stored`.
   */
  mapCount?: number;
  /**
   * - 'create': POST /api/tournament; required fields apply.
   * - 'create-shuffle': POST /api/tournament/shuffle.
   * - 'update': PUT /api/tournament; only what is sent is checked.
   * Omitted: only `settings`, against `mapCount`.
   */
  mode?: 'create' | 'create-shuffle' | 'update';
  /**
   * The request body. The integration reads its own object in
   * `body.settings` and any 2.x top-level fields it still accepts (CS2:
   * maps, mapSequence, maxRounds, overtimeMode, overtimeSegments).
   */
  body?: Record<string, Untrusted>;
  /**
   * Update: the stored tournament row (its `settings` as the stored JSON
   * text), for fields the request leaves alone.
   */
  stored?: { settings?: string | null } | null;
}

/**
 * Result of `validateTournamentSettings`. `valid` is false when any list is
 * non-empty. The core reports them in this order, around its own checks:
 * its required fields together with `missingFields` (one "Missing required
 * fields" message naming its own and `requiredFields`), then `fieldErrors`,
 * then its participant checks, then `errors` (the `settings`).
 */
export interface TournamentSettingsValidation extends ValidationResult {
  /** Required integration fields absent from the request. */
  missingFields?: string[];
  /** Errors in the integration's top-level fields (CS2: an empty map pool). */
  fieldErrors?: string[];
  /** The integration's required fields for this mode, missing or not, for the core's message. */
  requiredFields?: string[];
}

/** What a tournament settings object is attached to. */
export type ModuleSettingsTarget = 'tournament' | 'template';

/**
 * A module's own tournament settings: one object inside `tournament.settings`,
 * and inside a tournament template's `settings`, under the module's `key`
 * (CS2: `settings.cs2` holds the map pool, the shuffle map sequence, max
 * rounds and overtime). The core stores the object and hands it back; it
 * never reads a field of it. The module's client setup steps edit the same
 * object (`TournamentGameSettingsStepProps` on the client).
 *
 * Until 3.0 these were core columns (`tournament.maps`, `max_rounds`, ...,
 * `tournament_templates.map_pool_id`, `maps`); the schema migration
 * `2026-09-24-cs2-tournament-settings` folded them in.
 */
export interface ModuleTournamentSettings<T extends object = object> {
  /**
   * The key under `settings` this module owns. It must not be one of the
   * core's own settings keys (`matchFormat`, `description`, ...).
   */
  key: string;
  /**
   * The object to store for a create (`stored` undefined) or an update.
   * `body` is the request body: the module reads its object from
   * `body.settings[key]` and any 2.x top-level fields it still accepts (CS2:
   * `maps`, `mapSequence`, `maxRounds`, `overtimeMode`, `overtimeSegments`,
   * and on a template `mapPoolId`). Return `stored` (or undefined) when the
   * request changes nothing.
   */
  fromRequest(
    body: Record<string, Untrusted>,
    stored: T | undefined,
    target: ModuleSettingsTarget
  ): T | undefined;
  /**
   * The top-level fields the tournament and template responses keep for 2.x
   * clients, read from the stored object (CS2: `maps`, `mapSequence`,
   * `maxRounds`, `overtimeMode`, `overtimeSegments`, `mapPoolId`). Omitted:
   * none.
   */
  responseFields?(value: T | undefined, target: ModuleSettingsTarget): object;
  /**
   * Whether an update from `before` to `after` changes the bracket, so the
   * core regenerates it (CS2: the map pool changed size). Omitted: never.
   */
  changesBracket?(before: T | undefined, after: T | undefined): boolean;
}

/**
 * The connection a `seed` hook gets: the schema initialisation client, plain
 * SQL with `$n` placeholders.
 */
export interface SeedClient {
  query(sql: string, params?: SqlValue[]): Promise<{ rows: Array<Record<string, SqlValue>> }>;
}

/**
 * One step of a module's own schema (`GameIntegration.migrations`). `id` never
 * changes once shipped and `up` is never edited after that: the platform
 * records a checksum of it and refuses a module whose applied migration no
 * longer matches. See `config/moduleMigrations.ts` for the naming rules.
 */
export interface ModuleMigration {
  id: string;
  /** Plain SQL, run in its own transaction. */
  up: string;
}

/** JSON Schema document. Kept loose on purpose; the core only stores and forwards it. */
export type JSONSchema = JsonObject;

export interface SetupSchema {
  /**
   * Tournament-level settings (cs2: maps/map pool, map sequence, max rounds,
   * overtime, veto order, team size). Not declared yet: CS2 validates them
   * through `validateTournamentSettings`.
   */
  tournament?: JSONSchema;
  /** Per-match overrides, used for standalone matches. Not declared yet. */
  match?: JSONSchema;
  /**
   * Instance-wide settings: the `app_settings` keys the integration owns
   * (cs2: the `at_*` and simulation keys), one property per key. The
   * store and the settings API use `instanceSettings`; this is the
   * declarative view of the same keys.
   */
  instance: JSONSchema;
}

// ---------------------------------------------------------------------------
// Instance settings (app_settings)
// ---------------------------------------------------------------------------

/** What an `applyRequest` gets from `PUT /api/settings`. */
export interface SettingWriteContext {
  /** The tournament the request is scoped to (`resolveTournamentId`). */
  tournamentId: number;
  /** Store a value under this setting's key, through the settings store (so `normalize` runs). */
  set(value: string | null): Promise<void>;
  /**
   * Start the pre-match phases the tournament has waiting (the core calls
   * its integration's `startPendingPreMatchPhases`, in the background of the
   * request; failures are logged, never returned).
   */
  startPendingPreMatchPhases(): Promise<void>;
}

/**
 * One `app_settings` key. The core owns a few (webhook URL, ratings,
 * self-registration); an integration contributes the rest through
 * `GameIntegration.instanceSettings`. The settings store accepts exactly the
 * union, and key names never change, so stored rows stay valid.
 */
export interface SettingDefinition {
  /** The `app_settings` key. */
  key: string;
  /**
   * Store an empty (trimmed) value as is. Otherwise "" is stored as NULL,
   * which falls back to the default.
   */
  keepEmpty?: boolean;
  /**
   * Turn a trimmed, non-empty value (or "" with `keepEmpty`) into what is
   * stored, and the line logged on success. Throw to reject it; the message
   * reaches the client as a 400.
   */
  normalize(trimmed: string): { value: string; message: string };
  /** The `PUT /api/settings` body field, when the key is editable there. */
  field?: string;
  /**
   * Where the field is applied in a `PUT /api/settings`. Fields are applied
   * one at a time in this order and a rejected one stops the request, so the
   * order decides which earlier fields were already saved.
   */
  order?: number;
  /**
   * Apply the request value (never `undefined`). Return an error message for
   * a 400, or nothing once it is stored (through `ctx.set`).
   */
  applyRequest?(value: Untrusted, ctx: SettingWriteContext): Promise<string | void>;
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export interface StatsMetric {
  key: string;
  label: string;
  higherIsBetter: boolean;
  /** Whether an ELO template may weight this metric. */
  ratingWeightable: boolean;
  /**
   * The key an ELO template stores this metric's weight under, when it is not
   * `key` (CS2: the camelCase keys templates have always been saved with,
   * e.g. `flashAssists` for `flash_assists`). Only for `ratingWeightable`
   * metrics.
   */
  ratingWeightKey?: string;
}

/**
 * The metrics a game records per player. The rating stat adjustment sums the
 * weighted metrics in the order listed here, so an integration keeps the
 * order stable (floating-point sums depend on it).
 */
export interface StatsSchema {
  metrics: StatsMetric[];
}

/** One player's stats as the game reported them: `metrics` keyed by `statsSchema` keys. */
export interface ReportedStatLine {
  account: LinkedAccountRef;
  name: string;
  /** The side the game filed the player under (not always their roster side). */
  team: TeamSide;
  metrics: Record<string, number>;
}

export interface PlayerStatLine extends ReportedStatLine {
  won: boolean;
}

// ---------------------------------------------------------------------------
// Normalized events (integration -> core)
// ---------------------------------------------------------------------------

/**
 * What an integration turns its own events into. The core never sees
 * game-specific fields (no MatchZy Enhanced payloads past the adapter).
 *
 * `eventId` makes ingest idempotent: the core ignores an event it has already
 * applied for that slug.
 *
 * `mapNumber` is the 0-based position of the map in the series, the same
 * index `matches.map_number` and `match_map_results.map_number` store.
 *
 * CS2 produces these in `cs2/events/normalize.ts`; the core consumes them
 * through `MatchLifecycleApi.ingest` (`core/matchLifecycle.ts`). The core acts
 * on `map.result` and `series.ended` today; the others are still applied by the
 * integration's own adapter (live score, phase, presence) and ignored by ingest.
 *
 * There is no event-id dedupe yet: results are guarded by match state (a
 * finished series is not finished twice, a stale map is dropped by the
 * adapter), and a restarted match legitimately replays the same map ids.
 */
export type NormalizedEvent =
  | { type: 'series.started'; slug: string; eventId: string; seriesLength: number }
  | { type: 'map.started'; slug: string; eventId: string; mapNumber: number; mapName?: string }
  | {
      type: 'score.updated';
      slug: string;
      eventId: string;
      mapNumber: number;
      team1: number;
      team2: number;
      phase?: string;
    }
  | {
      type: 'map.result';
      slug: string;
      eventId: string;
      mapNumber: number;
      mapName?: string;
      team1Score: number;
      team2Score: number;
      winner: TeamSide | 'draw';
      /**
       * The series score the game reports after this map. When absent the
       * series is not treated as won on this map (a separate `series.ended`
       * finishes it).
       */
      seriesScore?: { team1: number; team2: number };
    }
  | {
      type: 'series.ended';
      slug: string;
      eventId: string;
      team1SeriesScore: number;
      team2SeriesScore: number;
      /** 'none' feeds the exhausted-series / needs-decision path. */
      winner: TeamSide | 'none';
      /** How long the resource (server) stays busy before `release`. */
      releaseAfterSeconds?: number;
    }
  | {
      type: 'player.stats';
      slug: string;
      eventId: string;
      scope: 'map' | 'series';
      mapNumber?: number;
      lines: PlayerStatLine[];
    }
  | { type: 'phase.changed'; slug: string; eventId: string; phase: string }
  | {
      type: 'presence.changed';
      slug: string;
      eventId: string;
      account: LinkedAccountRef;
      team?: TeamSide;
      state: 'connected' | 'disconnected' | 'ready' | 'unready';
    };

export type NormalizedEventType = NormalizedEvent['type'];

// ---------------------------------------------------------------------------
// Core-facing API (core -> used by integrations and admin/report routes)
// ---------------------------------------------------------------------------

/** Result of one game (map) within a series. */
export interface GameResult {
  /** 1-based position in the series. */
  gameNumber: number;
  /** Map or game-specific label, when the game has one. */
  mapName?: string;
  team1Score: number;
  team2Score: number;
  winner: TeamSide | 'draw';
}

export interface SeriesResult {
  games: GameResult[];
  /** Series score (games won). */
  team1Score: number;
  team2Score: number;
  winner: TeamSide | 'none';
}

/** Who produced a result: the game itself, an admin, or a team report. */
export type ResultSource = 'integration' | 'admin' | 'report';

export interface ResultMeta {
  source: ResultSource;
  /** Player / admin id that caused it; null for automatic results. */
  actorId: string | null;
}

export interface ApplySeriesResultOutcome {
  applied: boolean;
  /**
   * Set when `applied` is false: 'match_not_found', 'already_completed' (the
   * match already has a winner), 'in_progress' (another result for the match
   * is being applied right now) or 'no_winner' (a decisive result named a
   * side the match has no team for).
   */
  reason?: string;
}

/**
 * The game-neutral result path the core offers (`core/matchLifecycle.ts`).
 * Every way a series can end (the game's `series.ended`, the admin "set
 * winner" action, later a manual-report submission) goes through
 * `applySeriesResult`, so bracket progression, ratings and stats run the same
 * way regardless of source.
 *
 * `applySeriesResult` contract:
 * - takes the match by slug, whatever its status (`ready`, `loaded`, `live`,
 *   `needs_decision`, or `completed` without a winner); the tournament comes
 *   from the match row;
 * - idempotent: a match that already has a winner is left alone
 *   (`already_completed`), so applying the same result twice changes nothing;
 * - `games` are written to `match_map_results` (game N is map N-1), skipping
 *   games already stored with the same result;
 * - player stats come from the integration (`seriesPlayerStats`); without
 *   them each rostered player still gets a `player_match_stats` row carrying
 *   only `won_match`;
 * - `meta.source` other than 'integration' is recorded with its `actorId` as
 *   a `series_result` row in `match_events`.
 */
export interface MatchLifecycleApi {
  applySeriesResult(
    slug: string,
    result: SeriesResult,
    meta: ResultMeta
  ): Promise<ApplySeriesResultOutcome>;
  ingest(events: NormalizedEvent[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// Client slots (types only; the client registry arrives in PR 12)
// ---------------------------------------------------------------------------

/**
 * Named places in the client UI an integration can fill with its own
 * component. The API only declares which slots an integration fills; the
 * components live in `client/src/integrations/<id>/`.
 */
export type ClientSlotName = 'MatchPanel' | 'SetupStep' | 'StatsPanel';

// ---------------------------------------------------------------------------
// The integration
// ---------------------------------------------------------------------------

/**
 * How an integration's game appears in the player-facing game catalogue
 * ("What do you play?"). `slug` matches the historic IGDB slug, so a
 * Wikidata search result and the built-in entry for an installed module are
 * the same `games` row.
 */
export interface GameCatalogEntry {
  slug: string;
  /**
   * The catalogue row's name. Defaults to the integration's `displayName`,
   * which is right for a module that is one game (CS2) and wrong for one that
   * ships several (see `catalogEntries`), where the module's name is not any
   * of the games' names.
   */
  name?: string;
  /** Extra search terms, e.g. 'cs2'. */
  aliases?: string[];
  /**
   * The game's numeric IGDB id (242408 for Counter-Strike 2), kept so a
   * `games` row stored while IGDB search still existed is linked to this
   * entry by it first — its pill then draws `appIcon` whatever slug IGDB
   * gave the row.
   */
  igdbId?: number;
  /**
   * The module's own square tile for this game, as a path the client serves
   * (`/games/rocket-league.svg`). It ships with the module rather than coming
   * from the games catalogue, because the setup wizard lists what this
   * instance can run: the art is ours, so every card reads the same — one
   * square, one palette, its own background, nothing cropped or recoloured.
   *
   * The catalogue's Wikidata logo stays where a player is
   * recognising their own game ("What do you play?", a profile). That is a
   * different question — it covers every game, not only the ones a module
   * runs — and it keeps its own answer.
   *
   * Omit it and the wizard falls back to the game's text mark, which is the
   * honest answer for a title no module ships a tile for. Nothing is
   * stretched or borrowed to fill the box.
   */
  icon?: string;
  /**
   * The game's own square app icon — the one on a player's desktop or
   * launcher — as a path the client serves (`/games/counter-strike-2-app-icon.webp`).
   * What the small game pills draw so a player spots their game at a glance.
   * Omit it and the pill falls back to the game's monogram.
   */
  appIcon?: string;
}

/** One hit a game adds to the site search (`siteSearch`). */
export interface SiteSearchHit {
  /** The result group: 'highlights' | 'maps' | 'servers' | 'recorders' (the client labels these). */
  group: string;
  /** Unique within the group. */
  key: string;
  label: string;
  /** A second line: what or where it is (a host name, a GPU). */
  detail?: string;
  /** Highlights: how many clips (the client words it). */
  count?: number;
  /** The site path it opens. */
  to: string;
  /** The fuzzy score (`rank`). */
  score: number;
}

export interface GameIntegration<D extends IntegrationData = IntegrationData> {
  id: GameId;
  displayName: string;
  capabilities: IntegrationCapabilities;
  /**
   * Catalogue entry; defaults to a slug of `displayName`. `null` keeps the
   * integration out of the player-facing catalogue (the test-only fake).
   */
  catalog?: GameCatalogEntry | null;
  /**
   * More catalogue entries the same module ships, for a module that is not one
   * game. Each entry becomes a `games` row the module is the integration for,
   * so those games read as supported and a tournament can be created for
   * them. `catalog` (one entry, named after the module) and `catalogEntries`
   * are independent; a module with only `catalogEntries` sets `catalog: null`.
   *
   * No module uses this today. Manual reporting did until 3.0 — eighteen
   * titles in its source — and they are game packs now: data installed on the
   * instance, naming the module as their `engine`, so adding a game no longer
   * takes a release. Prefer a pack. This stays for a module whose games
   * genuinely are code.
   *
   * An entry whose slug another integration already claims is skipped, so a
   * module that ships a CS2 entry never takes CS2's rows.
   */
  catalogEntries?: ReadonlyArray<GameCatalogEntry>;
  /**
   * This module runs any catalogue game, not just its own entries: the
   * manual-report module (3.0 phase D), where the result is typed in and the
   * game only decides the labels. `integrationForGameRef` falls back to it for
   * a `game` value no other module claims, so a tournament row can carry a
   * catalogue id ('rocket-league', 'chess') and still find its module. At most
   * one integration may set it.
   */
  runsAnyCatalogGame?: boolean;
  /**
   * Set only on the registry's placeholder (`core/missingModule`): the `game`
   * value this instance has no module for. `integrationForMatch` answers with
   * the placeholder rather than throwing or pretending the row is CS2's, so a
   * caller that needs to say why nothing happens reads this. A real module
   * never sets it.
   */
  notInstalled?: GameId;
  /**
   * The account a player needs for this game, by sign-in provider id (CS2:
   * 'steam', the Steam ID matches identify players by). Drives the "Game
   * accounts" list on /me/connections. Omit when the game needs none.
   */
  accountProvider?: LinkedAccountRef['provider'];

  /**
   * The stats this game records. A function so it can depend on tournament
   * settings (e.g. a mode that records fewer metrics); `null` for standalone
   * matches.
   */
  statsSchema(tournament: IntegrationTournament | null): StatsSchema;

  /** The settings this game declares (CS2: `instance`, its `app_settings` keys). */
  setupSchema?: SetupSchema;
  /**
   * The `app_settings` keys this game owns, with how each is stored and
   * edited through `/api/settings`. Keys must not clash with the core's or
   * another integration's.
   */
  instanceSettings?: ReadonlyArray<SettingDefinition>;
  /**
   * This game's fields of the `GET /api/settings` response (the stored
   * values with their defaults applied), keyed by `SettingDefinition.field`.
   */
  readInstanceSettings?(): Promise<object>;
  /**
   * Validate a tournament create or update: the integration's top-level
   * fields and its part of `settings`. CS2: the map pool (`maps`), the shuffle
   * map sequence and max rounds, and the custom veto order against the pool
   * size.
   */
  validateTournamentSettings?(input: TournamentSettingsInput): TournamentSettingsValidation;
  /**
   * The module's own object inside `tournament.settings` and a template's
   * `settings`: how a request sets it and which 2.x response fields it still
   * fills. See `ModuleTournamentSettings`.
   */
  tournamentSettings?: ModuleTournamentSettings;
  /**
   * Insert the integration's default data. Called after the core schema is
   * created or migrated: on every API start and after a database reset. Must
   * be idempotent; a rejection fails schema initialisation. CS2: the map
   * catalogue when the `cs2_maps` table is empty, then the default map pools.
   */
  seed?(db: SeedClient): Promise<void>;
  /**
   * The module's own tables, in the order they run. Applied after the core
   * schema, before `seed`, on every API start and after a database reset;
   * each once per database (`module_migrations`). Every object a migration
   * creates or changes is named `<id>_…` (hyphens as underscores); core
   * tables are off limits. Append only.
   */
  migrations?: ReadonlyArray<ModuleMigration>;

  // --- setup ---------------------------------------------------------------

  /** Build the integration-owned `matches.config` for a match. */
  buildMatchConfig(ctx: BuildMatchConfigContext<D>): Promise<D['config']>;
  /** Neutral view of a stored config: roster, maps, series length. */
  describeMatch(config: D['config']): MatchDescription;

  // --- lifecycle -----------------------------------------------------------

  /**
   * Whether the core may ready and allocate a match that has just got both
   * participants (`makeMatchReady` in bracket progression). `false` hands the
   * match to `onMatchReady` instead, and the integration readies it itself.
   * Omitted means `true`.
   *
   * CS2: `false` for a BO match whose veto is not done yet (the veto readies
   * it). The players' veto is also gated tournament-wide in
   * `Scheduler.startTournament` (`capabilities.veto` and usesPreMatchPhase).
   */
  isReadyToAllocate?(ctx: MatchContext): Promise<boolean>;
  /**
   * Whether this tournament runs the pre-match phase at all (CS2: the map
   * veto; `settings.cs2.veto: false` turns it off and each match plays maps
   * drawn from the pool). Omitted means `capabilities.veto`.
   */
  usesPreMatchPhase?(tournament: { settings?: TournamentSettings }): boolean;
  /**
   * Whether the game fills a short team with bots in this tournament (CS2:
   * `settings.cs2.fillTeamsWithBots`). A shuffle round then gives every
   * player a team instead of sitting some out. Omitted means `false`.
   */
  fillsShortTeams?(tournament: { settings?: TournamentSettings }): boolean;
  /**
   * The match's pre-match phase has not opened because no resource is free
   * for it yet (CS2: more vetoes than servers, so the veto waits). Players are
   * told the match waits for a server. Omitted means `false`.
   */
  preMatchWaitsForResource?(slug: string): boolean;
  /**
   * A match got both participants and `isReadyToAllocate` returned `false`:
   * run the integration's pre-match phase. The integration readies and
   * allocates the match when the phase ends (CS2 simulation: the automated
   * veto, then `scheduler.allocateReadyMatch`). Awaited. Must be safe to call
   * twice.
   */
  onMatchReady?(ctx: MatchContext): Promise<void>;
  /**
   * How far behind live this viewer sees the match (seconds), or 'off'. The match page holds
   * back results newer than that, so a delayed stream isn't spoiled. Absent: no delay.
   */
  spectatorDelay?(req: Request, matchSlug: string): Promise<number | 'off'>;
  /**
   * Start the pre-match phase, in the background, for every match of the
   * tournament that is waiting on one, and return the slugs started. Called
   * when a tournament starts, when a Swiss round is paired and when
   * simulation mode is switched on mid-tournament.
   *
   * CS2: the automated veto for every match with both teams, no server and
   * no finished veto (an unfinished one is resumed). `[]` outside simulation
   * mode, for shuffle tournaments and for formats without a veto.
   */
  startPendingPreMatchPhases?(tournamentId: number): Promise<string[]>;
  /**
   * Whose move it is in the match's pre-match phase (CS2: the map veto), or
   * `null` when there is none or it is done. Drives the player's "your turn"
   * prompt (`GET /api/players/me/match-status`).
   */
  preMatchTurn?(match: DbMatchRow): Promise<'team1' | 'team2' | null>;
  /**
   * Check the integration's resources before a tournament starts (CS2: every
   * enabled server runs an up-to-date CS2 build). Omit when there is nothing
   * to check.
   */
  checkStart?(scope: CapacityScope): Promise<StartCheckResult>;
  /**
   * Get the resources ready for a tournament start (CS2: the persistent
   * webhook config on every enabled server). Idempotent; a rejection is
   * logged and the start carries on.
   */
  prepareStart?(scope: CapacityScope): Promise<void>;
  /**
   * The URL the integration's resources reach this platform on. It is the
   * `baseUrl` the core hands to `allocate`, `load` and `restart` (CS2: the
   * webhook URL from Settings, which MatchZy Enhanced posts its events to).
   *
   * Rejects when the integration needs one and it is not configured; that
   * rejection blocks a tournament start. An integration with no resources to
   * reach back has nothing to resolve and omits this: the core then passes
   * `''`, and a tournament for that game starts without a webhook URL.
   */
  resolveBaseUrl?(scope: CapacityScope): Promise<string>;
  /**
   * Idle resources that can take a match now; `null` means unlimited (no
   * servers). The core asks before it hands out a queue turn.
   */
  capacity(scope: CapacityScope): Promise<number | null>;
  /**
   * Select a resource and load the match on it. The core has already checked
   * that the match is ready and that it is its turn in the queue.
   */
  allocate(ctx: MatchContext, opts: { baseUrl: string }): Promise<AllocateResult>;
  /**
   * Allocate a wave of matches at once (tournament start, a new round): one
   * result per match, in the order given. The integration pairs matches with
   * the resources free at that moment, in order; the rest come back `queued`.
   * Without it the core calls `allocate` for each.
   */
  allocateBatch?(ctxs: MatchContext[], opts: { baseUrl: string }): Promise<AllocateResult[]>;
  /**
   * Restart a loaded or live match on its resource, or with `moveResource`
   * move a match that has not gone live to another free resource.
   */
  restart(
    ctx: MatchContext,
    opts: { baseUrl: string; moveResource?: boolean }
  ): Promise<ResourceActionResult>;
  /** Load the match on the resource it is assigned to (the admin "load" action). */
  load?(
    ctx: MatchContext,
    opts: { baseUrl: string; skipWebhook?: boolean }
  ): Promise<ResourceActionResult>;
  /**
   * Best-effort end of the match on its resource (force-cancel, or a
   * tournament restart, reset or delete: see `CancelReason`). Rejects when the
   * resource could not be told; the core records the cancel regardless.
   */
  cancel?(ctx: MatchContext, reason: CancelReason): Promise<void>;
  /**
   * The series is over (finished, drawn, or parked for an admin decision):
   * free the match's resource for the next match. CS2: mark the server idle
   * and try to allocate waiting matches. Called by the core; safe to call twice.
   */
  release?(ctx: MatchContext): Promise<void>;
  /** Resource snapshot for the allocation status views. */
  poolStatus?(scope: CapacityScope): Promise<ResourcePoolStatus>;
  /**
   * How many game servers are set up (CS2: enabled rows in `cs2_servers`),
   * without contacting any of them. The license status compares the sum over
   * the integrations with the license's `max_servers`; a warning only.
   */
  configuredResourceCount?(): Promise<number>;
  /**
   * The maps matchmaking picks from for a mode (docs/design/matchmaking.md:
   * random from the pool), with what the map roulette shows. `poolId`: the
   * pool an admin chose for that mode (`matchmakingPools`), else the game's
   * default (CS2: Active Duty; all wingman maps for 2v2). Omitted or empty:
   * no matchmaking maps for that mode.
   */
  matchmakingMapPool?(
    mode: string,
    poolId?: number | null
  ): Promise<Array<{ id: string; name: string; imageUrl: string | null }>>;
  /** The map pools an admin can pick per matchmaking mode (CS2: the enabled map pools). */
  matchmakingPools?(): Promise<Array<{ id: number; name: string; maps: number }>>;
  /**
   * The match rules an admin sets for matchmaking, in the game's own shape (CS2: halftime, team
   * damage, server settings). The core stores them and shows the game's errors.
   */
  matchmakingRules?: {
    /** The rules to store, or why they are not valid (`lines`: the lines of text at fault). */
    validate(input: Untrusted): {
      rules?: object;
      error?: string;
      lines?: Array<{ line: number; name: string; reason: string }>;
    };
    /** Stored rules, for the settings page. */
    parse(stored: string | null): object;
    /** Stored rules as cvars for a match config. */
    cvars(stored: string | null): Record<string, string | number>;
  };
  /**
   * How long a freed resource rests before the next match (CS2: the server
   * grace period). The core waits this long between shuffle rounds; 0 when
   * omitted.
   */
  turnoverSeconds?(): Promise<number>;
  /**
   * After an API restart, make sure the match's resource still reports to us
   * (CS2: the server's persistent webhook and demo upload config). Idempotent;
   * rejects when it could not be checked.
   */
  reattach?(ctx: MatchContext): Promise<void>;
  /**
   * The live state of one resource for the player and team match views, with
   * how to show it; null when it is unknown or the resource is offline.
   */
  resourceStatus?(resourceId: string): Promise<{
    status: string;
    description: {
      label: string;
      description: string;
      color: 'success' | 'warning' | 'error' | 'info' | 'default';
    };
  } | null>;

  // --- results -------------------------------------------------------------

  /**
   * Per-player stats for a finished series, one line per player the game
   * reported, team1's side first. The core matches lines to the roster by
   * account id (a later line for the same account wins), so `team` is only
   * where the game filed the player. Without it, or when it has nothing, the
   * core records rows with the result only.
   */
  seriesPlayerStats?(slug: string): Promise<ReportedStatLine[]>;
  /**
   * Per-player numbers of finished maps, one line per player per map: of these
   * matches, or of these players over every match they played. The Data API
   * reads them (services/dataApi). Optional and additive: without it, or for a
   * match it has nothing for, the core shows the series totals it stored.
   *
   * Metric keys the core knows by name: the ones of `player_match_stats` (kills,
   * deaths, assists, headshots, damage, utility_damage, mvps, rounds_played),
   * `kast_rounds`, `entry_kills`, `entry_deaths`, `clutches_won`,
   * `enemies_flashed`, `multi_2k` to `multi_5k` and `rating`.
   */
  playerMapStats?(of: PlayerMapStatsQuery): Promise<PlayerMapStats[]>;
  /**
   * Extra per-player numbers for a tournament's results, by player id (CS2:
   * a rating, clutches won, teammates flashed). The core adds them to the
   * leaderboard rows; the results page gives awards for them.
   */
  tournamentPlayerExtras?(tournamentId: number): Promise<Record<string, TournamentPlayerExtras>>;
  /**
   * The integration's columns of a `player_match_stats` row for one player's
   * metrics (CS2: adr, total_damage, kills, …). The core writes them next to
   * its own columns (player, match, team, won_match, created_at). A player the
   * game reported nothing for gets `{}` as metrics.
   *
   * Transitional: a later PR adds a `metrics` JSONB column and a `game`
   * column; until then the metrics live in the CS2 columns.
   */
  playerStatsColumns?(metrics: Record<string, number>): Record<string, SqlValue>;
  /**
   * The reverse of `playerStatsColumns`: the metrics of a stored
   * `player_match_stats` row, as the rating stat adjustment reads them.
   * Without it a stored row has no metrics (no stat adjustment).
   */
  playerStatsMetrics?(row: Record<string, SqlValue>): Record<string, number>;
  /**
   * Account ids (`externalId`) per side of a standalone match, whose teams
   * exist only in its config; null when the config cannot be parsed. Without
   * it the core uses `describeMatch`.
   */
  standaloneRoster?(config: D['config']): { team1: string[]; team2: string[] } | null;
  /**
   * Apply one stored game event again (`match_events.event_data`), as when it
   * arrived but without the webhook's side effects. Used by event replay after
   * downtime.
   */
  replayEvent?(event: D['event']): Promise<void>;

  // --- results -------------------------------------------------------------

  /**
   * A matchmaking or tournament match this game owns finished: the winners'
   * and everyone else's Steam IDs (a draw has no winners), only those with a
   * player record, and the map. CS2: virtual skin drops. Must not reject.
   */
  onMatchmakingResult?(ctx: {
    matchSlug: string;
    winners: string[];
    others: string[];
    map?: string;
    /** Where the match came from (server API 0.1.1; older platforms: matchmaking only). */
    source?: 'matchmaking' | 'tournament';
    /** Players per side on the rosters (server API 0.1.1). */
    teamSize?: number;
  }): Promise<void>;
  /**
   * A player reached a new matchmaking level (one call per level gained), in
   * a match this game owns. CS2: a skin drop to pick from. Must not reject.
   * Server API 0.1.1.
   */
  onLevelUp?(ctx: { playerId: string; level: number; matchSlug: string }): Promise<void>;

  // --- site search -----------------------------------------------------------

  /**
   * What this game adds to the search box (GET /api/search): its content
   * (CS2: highlights by player and team, maps; for admins its servers and
   * recorders). `rank` is core's fuzzy matcher (typos, word order, diacritics);
   * the hits keep its score so core can merge them with its own. Admin-only
   * hits only when `admin`. Must not reject.
   */
  siteSearch?(ctx: {
    q: string;
    admin: boolean;
    rank: <T>(
      items: readonly T[],
      fieldsOf: (item: T) => ReadonlyArray<string | { text: string; weight?: number }>,
      limit?: number
    ) => Array<{ item: T; score: number }>;
  }): Promise<SiteSearchHit[]>;
  /**
   * An elimination tournament this game owns finished: its top three, each
   * with the players who played for it (the lineup when the team signed up
   * with one). CS2: tournament skin rewards. Must not reject.
   */
  onTournamentPlacements?(ctx: {
    tournamentId: number;
    tournamentName: string;
    /** The tournament's settings object (CS2 reads `skinRewards`). */
    settings: TournamentSettings;
    placements: Array<{ place: 1 | 2 | 3 | 4; steamIds: string[] }>;
  }): Promise<void>;

  /**
   * These matches are gone (their tournament was deleted or reset): drop what
   * the game keeps under their slugs (clips, stats, demos, live state). A
   * reset or a deleted tournament's id gives the same slugs (t5-r1m1) to new
   * matches, which would otherwise show the old ones' data as theirs.
   */
  forgetMatches?(slugs: string[]): Promise<void>;

  // --- plumbing ------------------------------------------------------------

  /** Module routes, mounted at `/api/game/<id>`. */
  routes?: Router;
  /**
   * Built-in routes that must keep their existing URL (MatchZy Enhanced and existing
   * API clients are configured with them), mounted at `prefix`, in the order
   * returned. `routes/routeTable.ts` reads them from the registry, so the
   * server and the API reference generator both see them.
   *
   * A function so that loading the registry does not load the routers (and
   * everything they import) until something actually mounts them.
   */
  legacyRoutes?(): LegacyRouteMount[];
  /** Client slots this integration fills (see `ClientSlotName`). */
  clientSlots?: ClientSlotName[];

  /**
   * Share cards for the module's own pages (link previews; CS2: clips and
   * reels): which page paths they cover, their tags and their card. Optional
   * and additive: a platform that predates it ignores it.
   * See services/shareCards/types.ts.
   */
  shareCards?: ShareKind[];
  /**
   * Background jobs (monitors, fleet checks) and one-off startup work. Called
   * once the database is ready and the HTTP server is listening, alongside the
   * core startup tasks; must not reject (log and carry on instead).
   */
  start?(): Promise<void>;
  /** Stop what `start` started. Called on SIGINT / SIGTERM. */
  stop?(): Promise<void>;
  /**
   * Fields this integration adds to `GET /api/health/fleet`, merged after
   * `status` and `timestamp` (CS2: `cs2Fleet` and `servers`).
   */
  healthContributions?(): Promise<object>;
  /**
   * How players join a match right now: the address of the resource it is
   * loaded on and its join password (CS2: the server's host and port, and a
   * Ready Up server's per-assignment sv_password; null for RCON servers).
   * Null when the match is not joinable. Only the integrator webhooks read it
   * (services/webhooks), and only signed deliveries carry it.
   */
  connectInfo?(match: DbMatchRow): Promise<MatchConnectInfo | null>;

  // --- live state ----------------------------------------------------------

  /**
   * Refresh who is connected to a match, when the game can be asked (CS2: the
   * plugin's match report over RCON, at most every few seconds unless
   * `force`). Never rejects.
   */
  refreshPresence?(slug: string, opts?: { force?: boolean }): Promise<void>;
  /**
   * Pull the game's own view of a running match (score, phase, connections)
   * and apply it, e.g. after an API restart. `resourceId` asks the resource
   * the match runs on; `report` applies a report the caller already has (test
   * helpers). Returns a short summary for logs, or null when there was
   * nothing to apply.
   */
  syncMatchState?(
    slug: string,
    source: { resourceId: string } | { report: D['report'] }
  ): Promise<object | null>;
  /**
   * The match was held or released, or its tournament paused or resumed
   * (services/matchHolds.ts): stop or restart whatever counts down to a
   * walkover on the resource (CS2: Ready Up's absent-team forfeit). A match on
   * no resource needs nothing.
   */
  onHoldChanged?(ctx: MatchContext, change?: { earlyRelease?: boolean }): Promise<void>;

  // --- lineups (services/matchLineups.ts) -----------------------------------

  /**
   * Players per side in a tournament's matches, when the game fixes it
   * whatever the team size says (CS2 wingman: 2). Absent or null: the
   * tournament's team size.
   */
  lineupSize?(tournament: IntegrationTournament, teamSize: number): number | null;
  /**
   * A running series is between maps: the last map is over and the next one
   * is not live yet, so a team may change its lineup. Absent: never (a live
   * match keeps its lineup).
   */
  betweenMaps?(ctx: MatchContext): Promise<boolean>;
  /**
   * A team's lineup for the match changed: bring the resource running it in
   * line (CS2: `match.update` to the Ready Up server). Rejects when the
   * resource did not take it; the lineup stays saved.
   */
  onLineupChanged?(ctx: MatchContext): Promise<void>;
  /**
   * A player saved a new site language: tell the resources running their
   * open matches (CS2: `match.update` set_language to the Ready Up server).
   * Must not reject.
   */
  onPlayerLanguageChanged?(playerId: string): Promise<void>;
}

/** A router mounted at a fixed prefix, plus its heading in the API reference. */
export interface LegacyRouteMount {
  /** Path prefix the router is mounted under, e.g. `/api/servers`. */
  prefix: string;
  router: Router;
  /** Group heading in the generated reference. */
  title: string;
  /** One line on what this group is for. */
  description: string;
  /**
   * Test-only routes: mounted as usual, but left out of the API reference and
   * the OpenAPI spec. An integration that is only registered in test runs
   * would otherwise make the generated docs depend on the environment they
   * were generated in.
   */
  testOnly?: boolean;
}

/** Whose maps `playerMapStats` is asked for: these matches', or these players'. */
export type PlayerMapStatsQuery = { slugs: string[] } | { playerIds: string[] };

/** One player's numbers on one finished map. */
export interface PlayerMapStats {
  matchSlug: string;
  /** 0-based, as `match_map_results`. */
  mapNumber: number;
  mapName: string | null;
  playerId: string;
  team: 'team1' | 'team2';
  metrics: Record<string, number>;
}

/** See `GameIntegration.tournamentPlayerExtras`. */
export interface TournamentPlayerExtras {
  /** A per-tournament player rating, 1.00 average (CS2: HLTV 1.0). */
  rating?: number | null;
  clutchesWon?: number;
  /** Times the player flashed a teammate. */
  teamFlashes?: number;
  /** Money spent over the tournament's maps (CS2: $). */
  moneySpent?: number;
}
