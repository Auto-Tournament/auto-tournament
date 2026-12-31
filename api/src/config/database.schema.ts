/**
 * Database schema definitions for PostgreSQL
 */

/**
 * Get PostgreSQL schema SQL
 */
export function getSchemaSQL(): string {
  return `
    -- CS2's tables (cs2_servers, cs2_maps, cs2_map_pools) are not here: CS2
    -- creates them with its own migrations (integrations/cs2/migrations.ts),
    -- and an install upgraded from 2.x has them renamed from servers, maps and
    -- map_pools (config/cs2TableHandover.ts).

    -- Application settings table
    -- Music under highlight reels: the tracks an admin uploads, for every
    -- game's highlights (services/highlights/music.ts). Was CS2's
    -- cs2_music_tracks (moved by the 2026-10-09 schema migration).
    CREATE TABLE IF NOT EXISTS highlight_music_tracks (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT,
      genre TEXT,
      source TEXT, -- where it came from, for credit
      content_id INTEGER NOT NULL DEFAULT 0, -- registered with YouTube Content ID
      file TEXT NOT NULL, -- under DATA_DIR/highlights/music
      seconds INTEGER,
      gain_db REAL, -- evens its loudness out with the others
      hf_lufs REAL, -- loudness above 200 Hz (what gain_db is from)
      flux REAL, -- spectral flux, centroid and loudness range: its energy
      centroid REAL,
      lra REAL,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- Each new team takes the next of the 16 team colours (client theme: teamColors);
    -- a counter, not the team count, so a deleted team never makes two teams match.
    CREATE SEQUENCE IF NOT EXISTS team_color_seq;

    -- Teams table (must be created before matches due to foreign key)
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tag TEXT,
      discord_role_id TEXT,
      players TEXT NOT NULL,
      owner_uid UUID, -- players.uid of the player who made the team; at most MAX_OWNED_TEAMS per account
      invite_code TEXT, -- the team's join link code; anyone with it can ask to join
      logo BYTEA, -- the team's logo (PNG, JPEG or WEBP, at most 256 KB)
      logo_type TEXT, -- its media type
      logo_updated_at INTEGER, -- for the logo URL, so a new logo is not served from cache
      banner BYTEA, -- the team's banner, a wide picture behind its card (PNG, JPEG or WEBP, at most 1 MB)
      banner_type TEXT, -- its media type
      banner_updated_at INTEGER, -- for the banner URL, like the logo's
      game TEXT, -- the game the team mainly plays (an integration id), for the team list; it still enters any game's tournament
      color_index INTEGER DEFAULT ((nextval('team_color_seq') - 1) % 16), -- the team's colour, 0-15 of the 16 team colours; the owner can pick another
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_teams_name ON teams(name);
    CREATE INDEX IF NOT EXISTS idx_teams_owner ON teams(owner_uid) WHERE owner_uid IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_invite_code ON teams(invite_code) WHERE invite_code IS NOT NULL;

    -- Players the owner or a captain asked onto the team by name; the player
    -- accepts or declines from the Teams page.
    CREATE TABLE IF NOT EXISTS team_invites (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      account_uid UUID NOT NULL, -- players.uid of the invited player
      invited_by UUID, -- players.uid of who asked
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (team_id, account_uid)
    );

    CREATE INDEX IF NOT EXISTS idx_team_invites_account ON team_invites(account_uid);

    -- Players asking to join a team through its invite link; the owner or a
    -- captain accepts or declines.
    CREATE TABLE IF NOT EXISTS team_join_requests (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      account_uid UUID NOT NULL, -- players.uid
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (team_id, account_uid)
    );

    -- Tournament settings table
    CREATE TABLE IF NOT EXISTS tournament (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      format TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'setup',
      team_ids TEXT NOT NULL,
      -- JSON object. The game module's own settings are one key in it (CS2:
      -- cs2, holding the map pool, map sequence, max rounds and overtime that
      -- 2.x kept in columns here); the core stores them without reading them.
      settings TEXT,
      game TEXT NOT NULL DEFAULT 'cs2', -- Game integration that owns this row (integrations/registry)
      team_size INTEGER DEFAULT 5, -- Number of players per team (default: 5 for 5v5)
      elo_template_id TEXT, -- Reference to elo_calculation_templates table (nullable)
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      started_at INTEGER,
      completed_at INTEGER,
      banner_updated_at INTEGER, -- set when a banner is stored in tournament_banner; it versions the banner URL
      archived_at INTEGER, -- set when a finished tournament made way for a new one; it keeps its matches and results
      -- An admin paused the bracket (services/matchHolds.ts): matches being
      -- played finish, no new one is loaded or auto-started until resumed (or
      -- resume_at).
      paused_at INTEGER,
      pause_reason TEXT,
      resume_at INTEGER
    );

    -- The tournament page's banner image, kept apart so reading the tournament row
    -- never pulls the image bytes.
    CREATE TABLE IF NOT EXISTS tournament_banner (
      tournament_id INTEGER PRIMARY KEY REFERENCES tournament(id) ON DELETE CASCADE,
      data BYTEA NOT NULL, -- PNG, JPEG or WEBP, at most 2 MB
      media_type TEXT NOT NULL
    );

    -- Teams that signed themselves up (tournament sign-up), and who did it.
    CREATE TABLE IF NOT EXISTS tournament_registrations (
      tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      registered_by_uid UUID, -- players.uid of the owner or captain who signed up
      rules_accepted_at INTEGER, -- when they confirmed every player read the rules
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (tournament_id, team_id)
    );

    -- Who plays for a signed-up team in this tournament: starters and subs.
    CREATE TABLE IF NOT EXISTS tournament_lineups (
      tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      player_id TEXT NOT NULL, -- Steam ID (players.id), from the team's roster
      role TEXT NOT NULL DEFAULT 'starter', -- 'starter' | 'sub'
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (tournament_id, team_id, player_id)
    );

    CREATE INDEX IF NOT EXISTS idx_tournament_lineups_player ON tournament_lineups(tournament_id, player_id);

    -- A starter who left a lineup mid-tournament (banned or deleted): the
    -- team's open matches are held until the deadline while the captain picks a
    -- sub; then the first sub moves in, or the team plays short-handed.
    CREATE TABLE IF NOT EXISTS tournament_lineup_gaps (
      tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
      team_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      deadline INTEGER NOT NULL,
      resolved_at INTEGER,
      resolution TEXT, -- 'picked' | 'first_sub' | 'short_handed'
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (tournament_id, team_id, player_id)
    );

    -- Lineup players who said "I'm here" in the check-in window.
    -- A team short on the server when settings.fullTeamMinutes ran out: the complete
    -- team chooses walkover or play (integrations/cs2/fleet/fullTeam.ts).
    CREATE TABLE IF NOT EXISTS match_walkover_offers (
      match_slug TEXT PRIMARY KEY,
      short_side TEXT NOT NULL, -- 'team1' | 'team2' | 'both'
      expires_at INTEGER NOT NULL,
      loaded_at INTEGER, -- the match load it is for: a restart gets a new timer
      decided TEXT -- 'walkover' | 'play' | 'admin' (both short) | NULL while open
    );

    -- Check-in before each match (settings.checkInEachMatch, services/matchCheckIns.ts).
    CREATE TABLE IF NOT EXISTS match_checkins (
      match_slug TEXT NOT NULL,
      player_id TEXT NOT NULL,
      checked_in_by TEXT,
      checked_in_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (match_slug, player_id)
    );

    CREATE TABLE IF NOT EXISTS tournament_checkins (
      tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
      team_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      checked_in_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      -- A captain checked this player in (captainCheckIn): their uid. NULL: the player did.
      checked_in_by TEXT,
      PRIMARY KEY (tournament_id, player_id)
    );

    -- Matches table
    CREATE TABLE IF NOT EXISTS matches (
      id SERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      tournament_id INTEGER DEFAULT 1,
      played_in TEXT, -- the tournament's name, kept when the tournament is deleted and the played match stays (tournament_id NULL)
      played_in_id INTEGER, -- that tournament's id: its slugs carry it, so no new tournament gets it while the match stays
      round INTEGER NOT NULL,
      match_number INTEGER NOT NULL,
      -- Optional logical bracket grouping for visualization / wiring:
      -- 'WB' (winners), 'LB' (losers), 'GF' (grand final), 'GF_RESET' (optional reset)
      bracket TEXT,
      team1_id TEXT,
      team2_id TEXT,
      winner_id TEXT,
      server_id TEXT,
      config TEXT NOT NULL,
      game TEXT NOT NULL DEFAULT 'cs2', -- Game integration that owns this row (integrations/registry)
      source TEXT, -- 'matchmaking' for a matchmaking match; NULL = tournament or manual
      status TEXT NOT NULL DEFAULT 'pending',
      -- Optional explicit slot wiring: where the inputs for this match come from.
      -- When populated, runtime progression can be driven entirely by these
      -- fields instead of inferring from slug/round patterns.
      team1_from_match_id INTEGER,
      team1_from_outcome TEXT, -- 'winner' | 'loser'
      team2_from_match_id INTEGER,
      team2_from_outcome TEXT, -- 'winner' | 'loser'
      team1_seed INTEGER, -- Groups, then playoffs: the qualifier seed (1…N) this playoff slot takes once the groups end (services/groupsTournament.ts)
      team2_seed INTEGER,
      next_match_id INTEGER,
      demo_file_path TEXT,
      -- Integration-owned: the CS2 map veto's progress (integrations/cs2/veto).
      -- Only CS2 writes it; core match views still read it for display.
      -- Moving it into an integration_state JSONB column is later work.
      veto_state TEXT,
      current_map TEXT,
      map_number INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      loaded_at INTEGER,
      completed_at INTEGER,
      -- An admin's hold (services/matchHolds.ts): not loaded, not auto-started
      -- and no walkover clock until this time (HOLD_FOREVER: until released).
      held_until INTEGER,
      hold_reason TEXT,
      on_stage INTEGER NOT NULL DEFAULT 0, -- 1: the stage match (casters, the stream): every GOTV seat (cs2 gotv.ts)
      starts_at INTEGER, -- This match's own start time (unix s), set in Manage › Schedule; NULL: its round's time, if any (services/matchTimes.ts)
      -- When the auto-start countdown runs from, if not loaded_at: a hold ended
      -- or an admin restarted the countdown.
      countdown_from INTEGER,
      -- server_id references cs2_servers(id) ON DELETE SET NULL. That table is
      -- CS2's and does not exist yet when this runs on a fresh database, so the
      -- key is added in database.ts once CS2's migrations have created it.
      FOREIGN KEY (tournament_id) REFERENCES tournament(id) ON DELETE CASCADE,
      FOREIGN KEY (team1_id) REFERENCES teams(id) ON DELETE SET NULL,
      FOREIGN KEY (team2_id) REFERENCES teams(id) ON DELETE SET NULL,
      FOREIGN KEY (winner_id) REFERENCES teams(id) ON DELETE SET NULL,
      FOREIGN KEY (team1_from_match_id) REFERENCES matches(id) ON DELETE SET NULL,
      FOREIGN KEY (team2_from_match_id) REFERENCES matches(id) ON DELETE SET NULL,
      FOREIGN KEY (next_match_id) REFERENCES matches(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_matches_slug ON matches(slug);
    CREATE INDEX IF NOT EXISTS idx_matches_server_id ON matches(server_id);
    CREATE INDEX IF NOT EXISTS idx_matches_tournament ON matches(tournament_id);
    CREATE INDEX IF NOT EXISTS idx_matches_round ON matches(round);
    CREATE INDEX IF NOT EXISTS idx_matches_status ON matches(status);
    CREATE INDEX IF NOT EXISTS idx_matches_team_from_match1 ON matches(team1_from_match_id);
    CREATE INDEX IF NOT EXISTS idx_matches_team_from_match2 ON matches(team2_from_match_id);

    -- Who plays a match for a team whose roster is bigger than the team size
    -- (services/matchLineups.ts). No row: the team's last lineup in the
    -- tournament, else the first players of its roster.
    CREATE TABLE IF NOT EXISTS match_lineups (
      match_slug TEXT NOT NULL REFERENCES matches(slug) ON DELETE CASCADE,
      team_id TEXT NOT NULL,
      players TEXT NOT NULL, -- JSON array of Steam IDs (players.id), in order
      set_by TEXT, -- players.id of whoever set it; NULL = an admin token
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (match_slug, team_id)
    );

    CREATE INDEX IF NOT EXISTS idx_match_lineups_team ON match_lineups(team_id, updated_at);

    -- Match events table
    CREATE TABLE IF NOT EXISTS match_events (
      id SERIAL PRIMARY KEY,
      match_slug TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_data TEXT NOT NULL,
      received_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      FOREIGN KEY (match_slug) REFERENCES matches(slug) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_match_events_slug ON match_events(match_slug);
    CREATE INDEX IF NOT EXISTS idx_match_events_type ON match_events(event_type);

    -- Match map results table
    CREATE TABLE IF NOT EXISTS match_map_results (
      id SERIAL PRIMARY KEY,
      match_slug TEXT NOT NULL,
      map_number INTEGER NOT NULL,
      map_name TEXT,
      team1_score INTEGER NOT NULL DEFAULT 0,
      team2_score INTEGER NOT NULL DEFAULT 0,
      winner_team TEXT,
      demo_file_path TEXT,
      completed_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      UNIQUE(match_slug, map_number),
      FOREIGN KEY (match_slug) REFERENCES matches(slug) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_match_map_results_slug ON match_map_results(match_slug);
    CREATE INDEX IF NOT EXISTS idx_match_map_results_map ON match_map_results(map_number);

    -- Tournament templates table
    CREATE TABLE IF NOT EXISTS tournament_templates (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT NOT NULL,
      format TEXT NOT NULL,
      team_ids TEXT,
      settings TEXT NOT NULL, -- JSON; the game module's object under its key (CS2: cs2, with the map pool id and maps)
      game TEXT NOT NULL DEFAULT 'cs2', -- Game integration that owns this row (integrations/registry)
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_tournament_templates_name ON tournament_templates(name);
    CREATE INDEX IF NOT EXISTS idx_tournament_templates_type ON tournament_templates(type);

    -- Manual match templates table (for standalone/manual matches)
    CREATE TABLE IF NOT EXISTS manual_match_templates (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      best_of TEXT NOT NULL, -- 'bo1' | 'bo3' | 'bo5'
      use_veto INTEGER NOT NULL DEFAULT 0,
      starting_side TEXT NOT NULL, -- 'knife' | 'team1_ct' | 'team2_ct'
      knife_mode TEXT NOT NULL, -- 'default' | 'enabled' | 'disabled'
      players_per_team INTEGER NOT NULL DEFAULT 5,
      max_rounds INTEGER NOT NULL DEFAULT 24,
      overtime_enabled INTEGER NOT NULL DEFAULT 1,
      overtime_max_rounds INTEGER,
      map_pool_id INTEGER,
      maps TEXT, -- JSON array of map IDs
      game TEXT NOT NULL DEFAULT 'cs2', -- Game integration that owns this row (integrations/registry)
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
      -- map_pool_id references cs2_map_pools(id) ON DELETE SET NULL, added in
      -- database.ts once CS2's migrations have created that table.
    );

    CREATE INDEX IF NOT EXISTS idx_manual_match_templates_name ON manual_match_templates(name);

    -- Players table
    CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY, -- Steam ID
      name TEXT NOT NULL,
      avatar_url TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0, -- 1 = can reach the admin dashboard
      -- Admin-facing Skill Rating (for compatibility and display)
      current_elo INTEGER NOT NULL DEFAULT 1500, -- Skill Rating (ordinal * 200 + 1500)
      starting_elo INTEGER NOT NULL DEFAULT 1500, -- Initial Skill Rating seed
      -- OpenSkill internal values
      openskill_mu REAL NOT NULL DEFAULT 25.0,
      openskill_sigma REAL NOT NULL DEFAULT 8.333,
      match_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      shown_team_id TEXT, -- the team the player chose to show under their name on their profile (one they are on)
      discord_id TEXT, -- Discord user ID (17-20 digit string). Contact data only, admin-only, not unique (a parent may list theirs on several children)
      discord_id_edited_at INTEGER, -- Epoch of the last explicit edit (admin or the player) that set OR cleared discord_id; NULL = only ever filled by an import. Imports never touch a row where this is set. Internal, never in a response
      oidc_subject TEXT, -- An integrator's OpenID Connect login (its sub, e.g. NTLAN's Keycloak) for this player, from a team or player import: an OpenID Connect sign-in with it lands on this player. Only ever filled by an import, never overwritten. Admin-only
      uid UUID NOT NULL DEFAULT gen_random_uuid(), -- Stable account id, never regenerated. Player-owned data (player_games, ...) keys on this rather than the Steam ID, so 3.1 can have accounts without Steam
      name_confirmed_at INTEGER, -- Epoch the player last saved their own display name (/api/me/name); NULL = never, so they are asked while players_choose_name is on. Imports leave a confirmed name alone while it is on
      name_changed_at INTEGER, -- Epoch the player last changed their own display name; one change a day
      games_prompt_dismissed_at INTEGER, -- Epoch when the player skipped or answered the "What do you play?" dialog; NULL = show it while they have no games
      last_sign_in_at INTEGER, -- Epoch of the player's last sign-in (Steam or SSO); NULL = never since this column exists. Admin-only, never in a public response
      last_seen_at INTEGER, -- Epoch the player last closed the site (their last socket left); shown to their friends only
      party_invites_from TEXT NOT NULL DEFAULT 'everyone', -- Who may invite them to a matchmaking party: 'everyone' | 'friends' | 'nobody'
      teammate_color TEXT, -- The player's teammate colour in CS2 (account page): 'blue' | 'green' | 'yellow' | 'orange' | 'purple', sent per player in match.assign; NULL = CS2 picks
      ingame_hud BOOLEAN NOT NULL DEFAULT TRUE, -- The in-game HUD on Ready Up servers (account page): FALSE = chat only, sent as hud:false per player in match.assign
      language TEXT, -- The site language the player last used (a code from the language menu, e.g. 'nb'); sent per player to Ready Up in match.assign. NULL = not known yet
      notification_settings TEXT, -- JSON: per kind of notice, 'off' | 'bell' | 'sound' (services/notificationService); NULL = the defaults
      deleted_at INTEGER, -- Epoch an admin deleted the player: a tombstone named "Deleted player" that keeps their match rows; nothing else of theirs is left (services/playerModeration.ts)
      banned_at INTEGER, -- Epoch an admin banned the player: no sign-in, public pages show only their name and "Banned"
      ban_reason TEXT, -- Why, for admins only; never in a public response
      banned_by TEXT -- Who banned them (players.id or a token label)
    );

    -- Players reporting another player to the admins (services/playerReports.ts).
    -- status: 'open' | 'dismissed' | 'actioned' (the player was banned).
    CREATE TABLE IF NOT EXISTS player_reports (
      id SERIAL PRIMARY KEY,
      reported_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      reporter_id TEXT REFERENCES players(id) ON DELETE SET NULL,
      reason TEXT NOT NULL, -- 'cheating' | 'toxic' | 'griefing' | 'name' | 'other'
      details TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      handled_at INTEGER,
      handled_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_player_reports_status ON player_reports(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_player_reports_reporter ON player_reports(reporter_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_players_name ON players(name);
    CREATE INDEX IF NOT EXISTS idx_players_elo ON players(current_elo);

    -- The tournament rating per player per game (services/gameRatings). A
    -- player without a row for a game stands at players.starting_elo there.
    -- players.current_elo, openskill_mu, openskill_sigma and match_count are
    -- what 2.x and early 3.0 kept for every game at once; they are no longer
    -- read or written (2026-10-07-per-game-rating moved them here).
    CREATE TABLE IF NOT EXISTS player_game_ratings (
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      game TEXT NOT NULL, -- the match's game, lowercased (services/gameRatings.ratingGame)
      current_elo INTEGER NOT NULL,
      openskill_mu REAL NOT NULL,
      openskill_sigma REAL NOT NULL,
      match_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (player_id, game)
    );

    CREATE INDEX IF NOT EXISTS idx_player_game_ratings_game ON player_game_ratings(game, current_elo);
    CREATE INDEX IF NOT EXISTS idx_players_discord_id ON players(discord_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_players_uid ON players(uid);

    -- Game catalogue: games players can say they play. Rows come from
    -- Wikidata search results (the keyless default, needing no API key) and
    -- from the built-in list (installed game modules + popular esports).
    -- External results are upserted so repeat queries and chips render from
    -- here.
    --
    -- IGDB was an earlier, credentialed source for this catalogue and has
    -- been removed. igdb_id and igdb_checked_at are no longer written, but
    -- stay on rows created back then: igdb_id is still how such a row links
    -- to a module's or pack's own catalogue entry
    -- (gameCatalogService.linkBuiltin), so the columns are kept rather than
    -- dropped.
    CREATE TABLE IF NOT EXISTS games (
      id SERIAL PRIMARY KEY,
      igdb_id INTEGER UNIQUE,
      wikidata_id TEXT UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      cover_url TEXT,
      logo_url TEXT,
      release_year INTEGER,
      genres TEXT, -- JSON array of up to 3 genre names, e.g. '["Shooter","Tactical"]' (matches the maps/team_ids convention: JSON text, not a native array)
      source TEXT NOT NULL DEFAULT 'builtin', -- 'igdb' (historic only) | 'wikidata' | 'builtin'
      enriched_at INTEGER, -- epoch of the last successful built-in enrichment (image/genres/year from Wikidata); NULL = never enriched
      igdb_checked_at INTEGER, -- historic: epoch of the last IGDB re-resolve of a row, back when that ran; NULL = never tried
      steam_app_id INTEGER, -- the game's Steam app id, from Wikidata P1733 (or, on a historic row, IGDB's external games); NULL = not known / not on Steam
      icon_url TEXT, -- the game's square app icon cached under DATA_DIR/game-icons (gameIconService), e.g. /api/games/icons/<hash>.png; NULL = none, the pill draws a monogram
      icon_source TEXT, -- where icon_url came from: 'steam' (the Steam client icon)
      icon_checked_at INTEGER, -- epoch of the last icon lookup for this row; NULL = never tried
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_games_name ON games(LOWER(name));

    -- Game packs: a game this instance can run because an admin imported a
    -- file describing it, rather than because a module shipped it. A pack is
    -- data only — no code — and runs on the engine named in \`engine\`, which
    -- must be an installed module that runs any catalogue game (manual-report).
    -- See api/src/services/gamePackService.ts.
    CREATE TABLE IF NOT EXISTS game_packs (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      engine TEXT NOT NULL, -- integration id that runs it, e.g. 'manual-report'
      version TEXT, -- the pack's own version string, for "update available"
      source TEXT NOT NULL DEFAULT 'uploaded', -- 'uploaded' | 'index'
      origin TEXT, -- where an 'index' pack came from, for updates
      definition TEXT NOT NULL, -- the validated pack JSON, as stored
      icon TEXT, -- the pack's square tile (SVG markup), already sanitised
      app_icon TEXT, -- the game's square app icon (PNG or WebP), base64; checked on import
      app_icon_type TEXT, -- 'image/png' | 'image/webp'
      installed_by TEXT, -- admin account uid, best effort
      installed_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- Games a player plays, keyed on players.uid (not the Steam ID). The
    -- foreign key to players(uid) is added in database.ts once the column is
    -- guaranteed to exist on upgraded instances.
    CREATE TABLE IF NOT EXISTS player_games (
      player_uid UUID NOT NULL,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (player_uid, game_id)
    );

    CREATE INDEX IF NOT EXISTS idx_player_games_game ON player_games(game_id);

    -- Auth identities table: links external auth providers (Discord, GitHub, OpenID Connect, etc.)
    -- to a Steam player ID so that once a user has linked Steam, future logins via
    -- the same provider automatically resolve their Steam identity.
    CREATE TABLE IF NOT EXISTS auth_identities (
      id SERIAL PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      steam_id TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      -- What the provider said about the account at the last sign-in or link,
      -- shown to its owner on /me/connections only. email: verified ones only.
      display_name TEXT,
      avatar_url TEXT,
      email TEXT,
      UNIQUE (provider, provider_user_id),
      FOREIGN KEY (steam_id) REFERENCES players(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_auth_identities_provider_user
      ON auth_identities(provider, provider_user_id);

    -- Accounts a player holds with an external provider (Steam, Discord, and
    -- later Epic, Riot, ...), prepared for the identity step. No login or
    -- roster path reads it yet: players.id (Steam) and auth_identities stay
    -- the source of truth, and services/playerIdentity.ts mirrors their writes
    -- here. Backfilled once (the linked_accounts_backfill migration in
    -- database.ts) from players (steam) and auth_identities (discord only).
    -- players.discord_id is never copied: it is unverified contact data and
    -- not unique.
    CREATE TABLE IF NOT EXISTS linked_accounts (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, -- 'steam' | 'discord' | ...
      external_id TEXT NOT NULL, -- The provider's account id (Steam ID64, Discord user id)
      verified BOOLEAN NOT NULL DEFAULT FALSE, -- TRUE = the holder proved it by signing in with the provider
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      UNIQUE (provider, external_id)
    );

    CREATE INDEX IF NOT EXISTS idx_linked_accounts_player ON linked_accounts(player_id);

    -- One row per hand-written migration in database.ts (backfills, data
    -- rewrites) once it has been applied, so it never runs twice. Column
    -- additions need no row: the auto-migrator (getSchemaColumns) detects them.
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- One row per migration a game module brought with it
    -- (GameIntegration.migrations), once applied. The checksum is of the
    -- migration's SQL as it ran: a module that later ships a different body
    -- under the same id is refused rather than run again. See
    -- config/moduleMigrations.ts.
    CREATE TABLE IF NOT EXISTS module_migrations (
      module_id TEXT NOT NULL,
      migration_id TEXT NOT NULL,
      checksum TEXT NOT NULL, -- sha256 hex of the migration's SQL
      applied_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (module_id, migration_id)
    );

    -- Who belongs to a team, and who may act for it (3.0 phase D).
    --
    -- Keyed on players.uid, never a Steam ID: a 3.1 account without Steam can
    -- captain a team. The foreign key to players(uid) is added in database.ts
    -- once the column and its unique index are guaranteed to exist on an
    -- upgraded instance (the same reason as player_games).
    --
    -- teams.players (JSON) stays the roster of record that match configs are
    -- built from; this table mirrors it (services/teamMembers.ts) and adds the
    -- role. Nothing reads it yet: the manual-report module (phase D2 onwards)
    -- authorises a report by it.
    CREATE TABLE IF NOT EXISTS team_members (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      account_uid UUID NOT NULL, -- players.uid
      role TEXT NOT NULL DEFAULT 'member', -- 'captain' | 'member'
      position TEXT, -- the player's job in the team's game (CS2: 'awper', 'igl', ...), or NULL
      lineup TEXT NOT NULL DEFAULT 'starter', -- 'starter' | 'sub'
      color TEXT, -- the teammate colour the owner or a captain set for this player in this team's matches (overrides players.teammate_color), or NULL
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (team_id, account_uid)
    );

    CREATE INDEX IF NOT EXISTS idx_team_members_account ON team_members(account_uid);
    CREATE INDEX IF NOT EXISTS idx_team_members_role ON team_members(team_id, role);

    -- Reported match results (3.0 phase D), one row per revision.
    --
    -- A report is the raw claim; nothing is final until it is confirmed or an
    -- admin resolves it, at which point the module turns it into normalized
    -- map_result / series_end events. At most one row per match is open
    -- ('submitted' or 'disputed') - idx_match_reports_open. A newer report
    -- supersedes the open one instead of replacing it, so the history stays.
    --
    -- The *_uid columns are players.uid values with no foreign key on purpose:
    -- deleting an account must not erase who reported what.
    CREATE TABLE IF NOT EXISTS match_reports (
      id SERIAL PRIMARY KEY,
      match_slug TEXT NOT NULL REFERENCES matches(slug) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1, -- 1, 2, ... within the match
      status TEXT NOT NULL DEFAULT 'submitted', -- 'submitted' | 'confirmed' | 'disputed' | 'superseded' | 'withdrawn'
      source TEXT NOT NULL DEFAULT 'report', -- 'report' (a team) | 'admin' (an override)
      submitted_by_uid UUID, -- players.uid of the reporter; NULL = the system
      submitted_by_team TEXT, -- 'team1' | 'team2'; NULL for an admin report
      result TEXT NOT NULL, -- JSON: the reported per-map scores and the series result
      confirmation TEXT NOT NULL DEFAULT 'opponent', -- 'opponent' | 'none', from the tournament's setup at submit time
      confirm_deadline INTEGER, -- Epoch the timeout action fires at; NULL = no timeout
      timeout_action TEXT, -- 'auto_confirm' | 'escalate'; NULL = no timeout
      confirmed_by_uid UUID, -- players.uid of the opponent who confirmed it
      confirmed_at INTEGER,
      disputed_by_uid UUID,
      disputed_at INTEGER,
      dispute_reason TEXT,
      resolved_by_uid UUID, -- The admin who resolved, overrode or reopened it
      resolved_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      UNIQUE (match_slug, revision)
    );

    CREATE INDEX IF NOT EXISTS idx_match_reports_match ON match_reports(match_slug);
    CREATE INDEX IF NOT EXISTS idx_match_reports_status ON match_reports(status);
    -- The timeout sweeper's query: open reports whose deadline has passed.
    CREATE INDEX IF NOT EXISTS idx_match_reports_deadline ON match_reports(confirm_deadline);
    -- At most one open report per match.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_match_reports_open
      ON match_reports(match_slug) WHERE status IN ('submitted', 'disputed');

    -- Audit trail for match_reports (3.0 phase D): every state change, who made
    -- it and why. Append only, and kept for as long as the match exists.
    CREATE TABLE IF NOT EXISTS match_report_actions (
      id SERIAL PRIMARY KEY,
      report_id INTEGER REFERENCES match_reports(id) ON DELETE CASCADE,
      match_slug TEXT NOT NULL REFERENCES matches(slug) ON DELETE CASCADE,
      action TEXT NOT NULL, -- 'submit' | 'confirm' | 'dispute' | 'withdraw' | 'supersede' | 'resolve' | 'override' | 'reopen' | 'timeout_auto_confirm' | 'timeout_escalate'
      actor_uid UUID, -- players.uid; NULL = the system (the timeout sweeper)
      actor_role TEXT NOT NULL DEFAULT 'system', -- 'captain' | 'admin' | 'system'
      detail TEXT, -- JSON: the reason, the values that changed
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_match_report_actions_match ON match_report_actions(match_slug);
    CREATE INDEX IF NOT EXISTS idx_match_report_actions_report ON match_report_actions(report_id);

    -- Extra stats a tournament asks reporters for (3.0 phase D), e.g. goals in
    -- Rocket League. A game with no live events records what people type in, so
    -- the fields belong to the tournament rather than to the game.
    CREATE TABLE IF NOT EXISTS custom_stat_fields (
      id SERIAL PRIMARY KEY,
      tournament_id INTEGER NOT NULL DEFAULT 1 REFERENCES tournament(id) ON DELETE CASCADE,
      key TEXT NOT NULL, -- Stable id within the tournament, e.g. 'goals'
      label TEXT NOT NULL,
      value_type TEXT NOT NULL DEFAULT 'number', -- 'number' | 'text'
      scope TEXT NOT NULL DEFAULT 'player', -- 'player' | 'team'
      required INTEGER NOT NULL DEFAULT 0,
      display_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      UNIQUE (tournament_id, key)
    );

    CREATE INDEX IF NOT EXISTS idx_custom_stat_fields_tournament ON custom_stat_fields(tournament_id);

    -- The values reported for those fields (3.0 phase D). One row per field per
    -- player (or per team, for a team-scoped field) per map, with map_number 0
    -- for a series total. player_uid is players.uid; its foreign key is added
    -- in database.ts, like team_members.
    CREATE TABLE IF NOT EXISTS match_stat_values (
      id SERIAL PRIMARY KEY,
      match_slug TEXT NOT NULL REFERENCES matches(slug) ON DELETE CASCADE,
      map_number INTEGER NOT NULL DEFAULT 0, -- 0 = the series total, 1.. = that map
      field_id INTEGER NOT NULL REFERENCES custom_stat_fields(id) ON DELETE CASCADE,
      player_uid UUID, -- players.uid for a player value; NULL for a team value
      team TEXT, -- 'team1' | 'team2'
      value_number REAL,
      value_text TEXT,
      report_id INTEGER REFERENCES match_reports(id) ON DELETE SET NULL, -- The report that carried this value
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- One value per field per player, and one per field per team. Two partial
    -- indexes rather than one UNIQUE: Postgres counts NULLs as distinct, so a
    -- table constraint over (..., player_uid, team) would not hold for the team
    -- rows, where player_uid is NULL.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_match_stat_values_player
      ON match_stat_values(match_slug, map_number, field_id, player_uid) WHERE player_uid IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_match_stat_values_team
      ON match_stat_values(match_slug, map_number, field_id, team) WHERE player_uid IS NULL;
    CREATE INDEX IF NOT EXISTS idx_match_stat_values_match ON match_stat_values(match_slug);
    CREATE INDEX IF NOT EXISTS idx_match_stat_values_field ON match_stat_values(field_id);

    -- Player rating history table
    CREATE TABLE IF NOT EXISTS player_rating_history (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL,
      -- NULL once the match is gone: deleting a tournament keeps its history
      -- (reset removes it instead), so the row carries its own labels.
      match_slug TEXT,
      match_label TEXT,
      tournament_name TEXT,
      game TEXT, -- The match's game (integration id or catalogue slug), so a deleted match still counts under it on the profile
      -- Display values (for admin/UI)
      elo_before INTEGER NOT NULL,
      elo_after INTEGER NOT NULL,
      elo_change INTEGER NOT NULL,
      -- OpenSkill values
      mu_before REAL NOT NULL,
      mu_after REAL NOT NULL,
      sigma_before REAL NOT NULL,
      sigma_after REAL NOT NULL,
      -- Stat-based adjustments (if template enabled)
      base_elo_after INTEGER, -- Base ELO from OpenSkill (before adjustments)
      stat_adjustment INTEGER, -- ELO adjustment from stats (can be negative)
      template_id TEXT, -- Reference to elo_calculation_templates table
      match_result TEXT NOT NULL, -- 'win' or 'loss'
      performance_data TEXT, -- JSON with ADR, damage, etc. (future)
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
      FOREIGN KEY (match_slug) REFERENCES matches(slug) ON DELETE SET NULL
    );

    -- Ratings an admin set by hand, so the profile can mark them in the chart
    -- and leave them out of what the player won or lost.
    CREATE TABLE IF NOT EXISTS player_rating_changes (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      game TEXT NOT NULL,
      elo_before INTEGER NOT NULL,
      elo_after INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_player_rating_changes_player ON player_rating_changes(player_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_player_rating_history_player ON player_rating_history(player_id);
    CREATE INDEX IF NOT EXISTS idx_player_rating_history_match ON player_rating_history(match_slug);
    CREATE INDEX IF NOT EXISTS idx_player_rating_history_created ON player_rating_history(created_at);

    -- ELO calculation templates table
    CREATE TABLE IF NOT EXISTS elo_calculation_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      enabled BOOLEAN NOT NULL DEFAULT false,
      -- Stat weights (JSON object)
      weights TEXT NOT NULL DEFAULT '{}',
      -- Optional caps
      max_adjustment INTEGER,
      min_adjustment INTEGER,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_elo_templates_name ON elo_calculation_templates(name);
    CREATE INDEX IF NOT EXISTS idx_elo_templates_enabled ON elo_calculation_templates(enabled);

    -- Player match stats table (for tracking individual player performance)
    CREATE TABLE IF NOT EXISTS player_match_stats (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL,
      match_slug TEXT NOT NULL,
      team TEXT NOT NULL, -- 'team1' or 'team2'
      won_match BOOLEAN NOT NULL,
      adr REAL, -- Average Damage per Round
      total_damage INTEGER,
      kills INTEGER,
      deaths INTEGER,
      assists INTEGER,
      headshots INTEGER,
      flash_assists INTEGER,
      utility_damage INTEGER,
      kast REAL, -- KAST percentage (0-100)
      mvps INTEGER,
      score INTEGER,
      rounds_played INTEGER,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
      FOREIGN KEY (match_slug) REFERENCES matches(slug) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_player_match_stats_player ON player_match_stats(player_id);
    CREATE INDEX IF NOT EXISTS idx_player_match_stats_match ON player_match_stats(match_slug);
    CREATE INDEX IF NOT EXISTS idx_player_match_stats_team ON player_match_stats(team);

    -- Shuffle tournament players registration table
    CREATE TABLE IF NOT EXISTS shuffle_tournament_players (
      tournament_id INTEGER NOT NULL DEFAULT 1,
      player_id TEXT NOT NULL,
      registered_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      left_at INTEGER,
      left_reason TEXT,
      PRIMARY KEY (tournament_id, player_id),
      FOREIGN KEY (tournament_id) REFERENCES tournament(id) ON DELETE CASCADE,
      FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_shuffle_tournament_players_tournament ON shuffle_tournament_players(tournament_id);
    CREATE INDEX IF NOT EXISTS idx_shuffle_tournament_players_player ON shuffle_tournament_players(player_id);

    -- Ready Up compatibility runs (services/compatService.ts): one row per
    -- run of the Ready Up CI, upserted by its run id as the run moves through
    -- its stages. Core's, not CS2's: the public page must work on an instance
    -- whether or not the CS2 module is installed. Only the newest 200 are kept.
    CREATE TABLE IF NOT EXISTS compat_runs (
      id SERIAL PRIMARY KEY,
      run_id TEXT NOT NULL UNIQUE, -- run.id from the document
      cs2_buildid TEXT NOT NULL,
      cs2_patch TEXT NOT NULL,
      readyup_version TEXT NOT NULL,
      readyup_commit TEXT NOT NULL,
      run_url TEXT NOT NULL,
      run_trigger TEXT NOT NULL, -- build_change | surface_change | code_change | nightly | release | manual
      stage TEXT NOT NULL, -- static | selftest | live
      state TEXT NOT NULL, -- queued | checking | pass | warn | fail | no_verdict
      overall TEXT NOT NULL, -- pass | warn | fail | checking | no_verdict
      started_at TEXT NOT NULL, -- ISO 8601, UTC (sorts as text)
      finished_at TEXT,
      checked_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'push', -- push (POST /api/compat/events) | pull (COMPAT_FEED_URL)
      received_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_compat_runs_started ON compat_runs(started_at DESC, id DESC);

    -- One row per component of a run, in the document's order.
    CREATE TABLE IF NOT EXISTS compat_components (
      run_pk INTEGER NOT NULL REFERENCES compat_runs(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      component_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL, -- pass | warn | fail | pending | checking
      checks TEXT NOT NULL DEFAULT '[]', -- JSON array of { kind, status, passed, total, failures }
      PRIMARY KEY (run_pk, component_id)
    );

    -- Players calling for an admin from a game server (services/adminCallService.ts).
    -- Core's, not a game's: any game module can feed it (CS2's Ready Up sends
    -- the admin_called event through /api/events). One row per call, keyed by
    -- the game server's own call_id so a retried delivery is stored once.
    -- match_slug has no foreign key on purpose: the call is history and must
    -- outlive a tournament reset.
    CREATE TABLE IF NOT EXISTS admin_calls (
      id SERIAL PRIMARY KEY,
      call_id TEXT NOT NULL UNIQUE, -- The game server's id for the call (idempotency key)
      game TEXT NOT NULL DEFAULT 'cs2', -- Game integration that sent it
      server_id TEXT, -- Game server that sent it; NULL = not known
      server_name TEXT, -- Its name when the call arrived
      match_id INTEGER, -- matches.id when the call names a known match
      match_slug TEXT, -- matches.slug when the call names a known match
      map_number INTEGER,
      player_steamid TEXT,
      player_name TEXT,
      player_team TEXT, -- 'team1' | 'team2' | 'spectator'; NULL = not known
      player_side TEXT, -- The game's side, e.g. CS2 'ct' | 't'; NULL = not known
      message TEXT NOT NULL DEFAULT '', -- What the player typed; may be empty
      called_at INTEGER NOT NULL, -- Epoch seconds, as the game server reported it
      received_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      resolved_at INTEGER, -- NULL while open
      resolved_by TEXT, -- The admin's Steam ID, or token:<label> for an API token
      resolution_note TEXT,
      claimed_at INTEGER, -- An admin took it on (the others see who); NULL = nobody yet
      claimed_by TEXT -- That admin's Steam ID, or token:<label>
    );

    CREATE INDEX IF NOT EXISTS idx_admin_calls_open ON admin_calls(received_at) WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_admin_calls_resolved ON admin_calls(resolved_at);

    -- Integrator webhooks (services/webhooks): endpoints an admin registered,
    -- one row per delivery of an event to an endpoint (the persisted retry
    -- queue and the delivery log), each attempt, and the last state the
    -- platform announced per match (so a restart neither repeats nor misses
    -- an event). Core's: the events are game-neutral.
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY, -- whk_...
      url TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      event_types TEXT NOT NULL DEFAULT '["*"]', -- JSON array of event type ids; "*" = all
      active BOOLEAN NOT NULL DEFAULT TRUE,
      source TEXT, -- Teams API source (token label) whose externalId the payloads carry as external_id
      format TEXT NOT NULL DEFAULT 'signed', -- 'signed' (the signed JSON envelope) or 'discord' (a Discord webhook: an embed message)
      secret TEXT NOT NULL, -- whsec_...; needed in clear to sign, never returned after create/rotate
      previous_secret TEXT, -- The secret before the last rotation, still signed with until previous_secret_expires_at
      previous_secret_expires_at BIGINT, -- Epoch ms
      disabled_reason TEXT, -- Set when the platform disabled it (persistent failure); cleared on re-enable
      disabled_at BIGINT, -- Epoch ms
      last_success_at BIGINT, -- Epoch ms of the last 2xx
      last_failure_at BIGINT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY, -- dlv_...; the X-AT-Delivery header
      endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, -- evt_...; the payload's id, the same on a resend
      event_type TEXT NOT NULL,
      match_slug TEXT, -- No foreign key: the log outlives a deleted match
      body TEXT NOT NULL, -- Exactly what is sent. Holds connect details: never returned unredacted
      test BOOLEAN NOT NULL DEFAULT FALSE,
      resend_of TEXT, -- The delivery this one re-sends
      status TEXT NOT NULL DEFAULT 'pending', -- pending | delivering | succeeded | failed | cancelled
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at BIGINT, -- Epoch ms; NULL once it is final
      locked_until BIGINT, -- Epoch ms; a 'delivering' row past it is picked up again
      last_status_code INTEGER,
      last_error TEXT,
      last_response TEXT, -- First 2 KB of the receiver's answer, secrets scrubbed
      last_duration_ms INTEGER,
      created_at BIGINT NOT NULL,
      completed_at BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
      id SERIAL PRIMARY KEY,
      delivery_id TEXT NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      attempted_at BIGINT NOT NULL,
      status_code INTEGER, -- NULL when no response (timeout, refused, blocked)
      error TEXT,
      duration_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_delivery ON webhook_delivery_attempts(delivery_id);

    CREATE TABLE IF NOT EXISTS webhook_match_state (
      match_slug TEXT PRIMARY KEY, -- No foreign key: a deleted match still owes its match.cancelled
      state TEXT NOT NULL, -- JSON (services/webhooks/reconciler.ts)
      updated_at BIGINT NOT NULL
    );

    -- The integrator's own id for a team (teams API, routes/integrationTeams.ts),
    -- one per source. The source is the API token's label, so two integrators
    -- can use the same external id without meeting.
    CREATE TABLE IF NOT EXISTS team_external_ids (
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (source, external_id),
      UNIQUE (source, team_id)
    );

    CREATE INDEX IF NOT EXISTS idx_team_external_ids_team ON team_external_ids(team_id);

    -- Sign-in providers set up from Settings -> Sign-in
    -- (services/authProviderSettingsService.ts). The secret is AES-256-GCM
    -- encrypted (utils/secretBox.ts) and never leaves the server. Environment
    -- variables win over a row, field by field.
    CREATE TABLE IF NOT EXISTS auth_provider_settings (
      provider TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      client_id TEXT,
      client_secret_enc TEXT,
      -- OpenID Connect: the issuer and the login button's name.
      issuer_url TEXT,
      label TEXT,
      -- OpenID Connect: the button's logo (a data: URL, PNG/JPEG/WebP/SVG) and colour (#rrggbb).
      logo TEXT,
      button_color TEXT,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_by TEXT
    );

    -- Local admin accounts (username + password, optional TOTP): the first
    -- admin on a fresh install and the recovery path (services/localAdminService.ts).
    -- player_id is the players row it signs in as ('local-<username>').
    CREATE TABLE IF NOT EXISTS local_admins (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE, -- lower case
      player_id TEXT NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL, -- scrypt$N$r$p$salt$hash (utils/localAdminCrypto.ts)
      totp_secret_enc TEXT, -- secretBox-encrypted base32 secret; NULL = no TOTP
      totp_pending_enc TEXT, -- enrolment started, not confirmed yet
      totp_last_step BIGINT, -- last accepted TOTP time step (no replay)
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      last_login_at INTEGER,
      -- 1: an admin chose this password; its owner picks their own at the
      -- next sign-in (the first-sign-in setup, /login/welcome).
      must_change_password INTEGER NOT NULL DEFAULT 0
    );

    -- Passkeys of local admin accounts (services/localAdminPasskeys.ts): a
    -- passkey signs its account in instead of the password and TOTP.
    CREATE TABLE IF NOT EXISTS local_admin_passkeys (
      id TEXT PRIMARY KEY, -- the credential id, base64url
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL, -- base64url COSE key
      counter BIGINT NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]', -- JSON array
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_local_admin_passkeys_player ON local_admin_passkeys(player_id);

    -- Sending email (services/emailService.ts): one row, set on Settings ->
    -- Email. The SMTP password is encrypted with utils/secretBox.
    CREATE TABLE IF NOT EXISTS email_settings (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      host TEXT,
      port INTEGER,
      security TEXT NOT NULL DEFAULT 'starttls', -- 'tls' | 'starttls' | 'none'
      username TEXT,
      password_enc TEXT,
      from_address TEXT,
      from_name TEXT,
      site_url TEXT, -- links in emails start here; empty = FRONTEND_BASE_URL
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_by TEXT
    );

    -- A player's own email address (services/playerEmailService.ts): for
    -- password recovery and, when they ask for it, news of tournaments.
    -- verified_at is set once they open the link sent to it.
    CREATE TABLE IF NOT EXISTS player_emails (
      player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      verified_at INTEGER,
      notify_tournaments INTEGER NOT NULL DEFAULT 0,
      unsubscribe_token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );
    CREATE INDEX IF NOT EXISTS player_emails_email_idx ON player_emails (LOWER(email));

    -- One-time links sent by email: only the SHA-256 of the token is stored.
    -- purpose 'verify' (the address, 24 h) or 'reset' (a password, 1 h).
    CREATE TABLE IF NOT EXISTS email_tokens (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      email TEXT,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- Tournaments whose "sign-up is open" email has gone out (once each).
    CREATE TABLE IF NOT EXISTS tournament_signup_notices (
      tournament_id INTEGER PRIMARY KEY,
      sent_at INTEGER NOT NULL,
      recipients INTEGER NOT NULL DEFAULT 0
    );

    -- One-time setup codes: only the SHA-256 of the code is stored.
    -- purpose 'setup' = fresh install (24 h), 'reset' = reset-admin CLI (1 h).
    CREATE TABLE IF NOT EXISTS setup_codes (
      id SERIAL PRIMARY KEY,
      code_hash TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- Matchmaking (docs/design/matchmaking.md, experimental). Core, not the
    -- CS2 module: "find opponents" will reuse it for other games. A solo
    -- player is a party of one. Times are epoch seconds.
    CREATE TABLE IF NOT EXISTS mm_parties (
      id TEXT PRIMARY KEY,
      leader_player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      game TEXT NOT NULL DEFAULT 'cs2',
      mode TEXT NOT NULL DEFAULT '5v5',
      invite_code TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER
    );

    -- A player is in at most one party (UNIQUE player_id).
    CREATE TABLE IF NOT EXISTS mm_party_members (
      party_id TEXT NOT NULL REFERENCES mm_parties(id) ON DELETE CASCADE,
      player_id TEXT NOT NULL UNIQUE REFERENCES players(id) ON DELETE CASCADE,
      joined_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (party_id, player_id)
    );

    -- Friends (services/socialService.ts). A friendship is two rows, one per
    -- side, so "my friends" is one index lookup. A request is one row until
    -- it is accepted (both friendship rows) or declined (deleted).
    CREATE TABLE IF NOT EXISTS friendships (
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      friend_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (player_id, friend_id)
    );

    CREATE TABLE IF NOT EXISTS friend_requests (
      from_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      to_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (from_id, to_id)
    );

    CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_id);

    -- An invite to a matchmaking party, until it is answered or the party ends.
    CREATE TABLE IF NOT EXISTS mm_party_invites (
      party_id TEXT NOT NULL REFERENCES mm_parties(id) ON DELETE CASCADE,
      to_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      from_id TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      PRIMARY KEY (party_id, to_id)
    );

    CREATE INDEX IF NOT EXISTS idx_mm_party_invites_to ON mm_party_invites(to_id);

    -- The bell (services/notificationService.ts): one row per notice per
    -- player. kind = 'party_invite' | 'friend_request' | 'friend_accepted' |
    -- 'skin' | 'highlight' | 'tournament' | 'news'; data = its JSON. A
    -- dedupe_key keeps a notice from being sent twice (a sweep that reruns).
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      dedupe_key TEXT,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      read_at INTEGER,
      UNIQUE (player_id, dedupe_key)
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_player ON notifications(player_id, id);

    -- The admins' bell (services/adminNoticeService.ts): what needs an admin
    -- (a stuck match, a crashed server, a failing recorder). One feed for
    -- every admin; a repeat of an open notice (same dedupe_key) counts up
    -- instead of adding a row. resolved_at: it fixed itself or was dismissed.
    -- API tokens an admin made in Settings (services/apiTokenService): only the
    -- SHA-256 of the secret is kept. scope: 'admin' | 'readonly'.
    -- Notifications outside the site (services/notifyChannels.ts): a player's
    -- switch per event and channel (a missing row is the event's default),
    -- and what was sent, once per player, event key and channel.
    CREATE TABLE IF NOT EXISTS player_notify_channels (
      player_id TEXT NOT NULL,
      event TEXT NOT NULL, -- match_ready | veto_turn | checkin_open | new_tournament
      channel TEXT NOT NULL, -- discord | email | push
      enabled INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (player_id, event, channel)
    );

    CREATE TABLE IF NOT EXISTS notify_deliveries (
      player_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (player_id, dedupe_key, channel)
    );

    -- Which sides of a match were moved into their team's voice channel (addons/discord/matchVoice.ts).
    -- ended_at: when the match stopped being on a server.
    CREATE TABLE IF NOT EXISTS discord_match_channels (
      match_slug TEXT NOT NULL,
      side TEXT NOT NULL, -- 'team1' | 'team2'
      channel_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      PRIMARY KEY (match_slug, side)
    );

    -- The Discord bot's match posts (addons/discord/announce.ts): each once per match.
    CREATE TABLE IF NOT EXISTS discord_announcements (
      match_slug TEXT NOT NULL,
      event TEXT NOT NULL, -- 'ready' | 'live' | 'result'
      sent_at INTEGER NOT NULL,
      message_id TEXT, -- the live card is edited as the score moves
      PRIMARY KEY (match_slug, event)
    );

    -- The Discord bot's team channels (addons/discord/teamChannels.ts): one per team while its tournament runs.
    -- A tournament's own category on the Discord server (addons/discord/tournamentSpace.ts).
    CREATE TABLE IF NOT EXISTS discord_tournament_spaces (
      tournament_id INTEGER PRIMARY KEY,
      category_id TEXT NOT NULL,
      role_id TEXT, -- "<tournament> players", given to its players on the server
      channel_id TEXT, -- #chat
      lobby_id TEXT -- a Stage (a voice channel where Discord has no Stages)
    );

    CREATE TABLE IF NOT EXISTS discord_team_channels (
      tournament_id INTEGER NOT NULL,
      team_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      role_id TEXT, -- the team's role (its colour), given to its players on the server
      voice_id TEXT, -- the team's voice channel; its players are moved in when a match is ready
      PRIMARY KEY (tournament_id, team_id)
    );

    -- Browser and phone notifications (Web Push): one row per browser a player turned them on in.
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      player_id TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      last_sent_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_player ON push_subscriptions(player_id);

    CREATE TABLE IF NOT EXISTS api_tokens (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL,
      scope TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      fingerprint TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS admin_notices (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warn', -- 'error' | 'warn' | 'info'
      data TEXT NOT NULL DEFAULT '{}',
      dedupe_key TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      updated_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      resolved_at INTEGER,
      dismissed_at INTEGER -- an admin dismissed it: a sweep that still sees the problem stays quiet until it clears
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_notices_open ON admin_notices(dedupe_key) WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_admin_notices_updated ON admin_notices(updated_at);

    -- What each admin has seen of the admins' bell: everything up to last_seen_at.
    CREATE TABLE IF NOT EXISTS admin_notice_reads (
      admin_key TEXT PRIMARY KEY,
      last_seen_at INTEGER NOT NULL
    );

    -- Chat (services/chatService.ts): a match's both teams and the admins,
    -- a team, a matchmaking party. channel = 'match:<slug>', 'team:<id>',
    -- 'party:<id>'. No foreign keys: the history outlives what it was about.
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      channel TEXT NOT NULL,
      sender_id TEXT, -- players.id (Steam ID); NULL for a system line or an admin without one
      sender_name TEXT NOT NULL,
      sender_kind TEXT NOT NULL, -- 'player' | 'admin' | 'system'
      sender_team TEXT, -- match channels: the sender's team id, to colour friend and enemy
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      -- Typed on the match's game server (CS2: Ready Up's event.chat), not on the site.
      from_game BOOLEAN NOT NULL DEFAULT FALSE,
      -- Chat from the game: '' = the admins only. (Older rows: a team id = that team and the admins.)
      only_team TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_channel ON chat_messages(channel, id);

    -- How far each player has read each channel, for unread counts.
    CREATE TABLE IF NOT EXISTS chat_reads (
      player_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      last_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (player_id, channel)
    );

    -- One entry per searching party. queued_at is kept when a party that
    -- accepted is put back at the front.
    CREATE TABLE IF NOT EXISTS mm_queue_entries (
      id TEXT PRIMARY KEY,
      party_id TEXT NOT NULL UNIQUE REFERENCES mm_parties(id) ON DELETE CASCADE,
      game TEXT NOT NULL DEFAULT 'cs2',
      mode TEXT NOT NULL,
      queued_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'searching', -- 'searching' | 'found'
      lobby_id TEXT,
      bot_fill BOOLEAN NOT NULL DEFAULT FALSE -- bots take the empty seats (2v2 / 5v5); unrated
    );

    CREATE TABLE IF NOT EXISTS mm_lobbies (
      id TEXT PRIMARY KEY,
      game TEXT NOT NULL DEFAULT 'cs2',
      mode TEXT NOT NULL,
      status TEXT NOT NULL, -- 'accepting' | 'ready' | 'finished' | 'cancelled'
      accept_deadline INTEGER NOT NULL,
      cancel_reason TEXT, -- 'declined' | 'timeout' | 'restart'
      map TEXT,
      map_pool TEXT, -- JSON [{ id, name, imageUrl }]: the maps the roulette shows, the chosen one among them
      match_slug TEXT,
      bot_fill BOOLEAN NOT NULL DEFAULT FALSE, -- a bot-filled game: unrated, no XP or drops
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      rematch_lobby_id TEXT, -- the rematch's lobby, once both teams said yes
      rematch_offer_at INTEGER, -- the first yes to a rematch: the other team has REMATCH_ANSWER_SECONDS
      rematch_offer_team INTEGER, -- the team of that first yes
      rematch_outcome TEXT -- 'declined' once the rematch is off
    );

    CREATE TABLE IF NOT EXISTS mm_lobby_players (
      lobby_id TEXT NOT NULL REFERENCES mm_lobbies(id) ON DELETE CASCADE,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      party_id TEXT NOT NULL,
      team INTEGER NOT NULL, -- 1 or 2
      queued_at INTEGER, -- when the player's party started searching, for the wait estimate
      accepted_at INTEGER,
      declined_at INTEGER,
      rematch_at INTEGER, -- said yes to a rematch after the match
      rematch_declined_at INTEGER, -- said no to a rematch
      PRIMARY KEY (lobby_id, player_id)
    );

    -- Declines and no-shows. cooldown_until is when the player may queue
    -- again; an admin clearing it sets cleared_by.
    CREATE TABLE IF NOT EXISTS mm_penalties (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, -- 'decline' | 'no_show' | 'abandon'
      lobby_id TEXT,
      created_at INTEGER NOT NULL,
      cooldown_until INTEGER NOT NULL,
      cleared_by TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_mm_penalties_player ON mm_penalties(player_id, created_at);

    -- Matchmaking rating per game and mode, apart from the tournament rating
    -- (seeded from it with a high sigma on a player's first matchmaking game).
    CREATE TABLE IF NOT EXISTS mm_ratings (
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      game TEXT NOT NULL DEFAULT 'cs2',
      mode TEXT NOT NULL,
      mu DOUBLE PRECISION NOT NULL,
      sigma DOUBLE PRECISION NOT NULL,
      games INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (player_id, game, mode)
    );

    -- One row per player per rated matchmaking match. UNIQUE keeps a result
    -- that arrives twice from being rated twice.
    CREATE TABLE IF NOT EXISTS mm_rating_history (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      game TEXT NOT NULL DEFAULT 'cs2',
      mode TEXT NOT NULL,
      match_slug TEXT NOT NULL,
      mu_before DOUBLE PRECISION NOT NULL,
      sigma_before DOUBLE PRECISION NOT NULL,
      mu_after DOUBLE PRECISION NOT NULL,
      sigma_after DOUBLE PRECISION NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (player_id, match_slug)
    );

    -- XP (matchmaking only, decided 2026-10-05) as a ledger, so where it came
    -- from can be seen and corrected. reason: 'completed' | 'win' | 'draw' |
    -- 'performance' | 'first_win' | 'admin'.
    CREATE TABLE IF NOT EXISTS xp_events (
      id SERIAL PRIMARY KEY,
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      match_slug TEXT,
      amount INTEGER NOT NULL,
      reason TEXT NOT NULL,
      note TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_xp_events_player ON xp_events(player_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_xp_events_match_reason ON xp_events(player_id, match_slug, reason) WHERE match_slug IS NOT NULL;

    -- Cache of SUM(xp_events.amount) per player; the level is derived from it.
    CREATE TABLE IF NOT EXISTS player_progress (
      player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
      total_xp INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    -- Thumbs up / down between players of one matchmaking match, and commends
    -- after a tournament match (value 1 with a tag; services/commends.ts).
    -- Totals are shown; who voted never is.
    CREATE TABLE IF NOT EXISTS commends (
      match_slug TEXT NOT NULL,
      from_player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      to_player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      value INTEGER NOT NULL, -- 1 or -1
      tag TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (match_slug, from_player_id, to_player_id)
    );

    CREATE INDEX IF NOT EXISTS idx_commends_to ON commends(to_player_id, created_at);

    -- Sign-up invite links: while self-registration is off, someone who opens one can
    -- still make an account. Only the token's SHA-256 is kept; max_uses / expires_at
    -- NULL = no limit.
    CREATE TABLE IF NOT EXISTS signup_invites (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      max_uses INTEGER,
      uses INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::INTEGER,
      revoked_at INTEGER
    );

    -- Session table for connect-pg-simple (express-session PostgreSQL store)
    -- This table is required for session persistence across API restarts
    CREATE TABLE IF NOT EXISTS session (
      sid VARCHAR NOT NULL PRIMARY KEY,
      sess JSON NOT NULL,
      expire TIMESTAMP WITH TIME ZONE NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_expire ON session(expire);
  `;
}

/**
 * A column that `getSchemaSQL()` declares, in a form that can be handed to
 * `ALTER TABLE ... ADD COLUMN`.
 */
export interface SchemaColumn {
  table: string;
  column: string;
  /** Column definition with anything that cannot be added retroactively removed. */
  type: string;
}

/**
 * Every column declared by `getSchemaSQL()`, derived from the schema itself.
 *
 * Core's tables only. A module's tables (CS2's `cs2_servers`, `cs2_maps`,
 * `cs2_map_pools`) are not in core's schema, so this pass never adds a column
 * to them: a module changes its own columns with a new migration of its own
 * (`GameIntegration.migrations`, see integrations/cs2/migrations.ts).
 *
 * `CREATE TABLE IF NOT EXISTS` only ever creates missing *tables* — it never adds
 * a column to a table that already exists. Instances that were created before a
 * column was introduced therefore need an explicit `ALTER TABLE ADD COLUMN`.
 * That list used to be maintained by hand and drifted from the schema, which is
 * how upgraded instances ended up without `servers.status` (now CS2's
 * `cs2_servers.status`) and crashed the health monitor with `column "status"
 * does not exist`. Deriving it here means adding a column to the schema is
 * enough — there is no second list to forget.
 *
 * The definition is sanitised so it is legal on a table that already has rows:
 * - `PRIMARY KEY` / `UNIQUE` / `REFERENCES` are dropped (constraints belong to
 *   the create statement; re-adding them here would fail or lock).
 * - `NOT NULL` is dropped unless the column also has a `DEFAULT`, because
 *   Postgres cannot add a NOT NULL column to a non-empty table without one.
 */
export function getSchemaColumns(): SchemaColumn[] {
  return parseSchemaColumns(getSchemaSQL());
}

/**
 * The columns of every `CREATE TABLE IF NOT EXISTS` in `sql`, sanitised as
 * described on `getSchemaColumns`. Each column must sit on its own line.
 * Also used by config/cs2TableHandover.ts on CS2's first migration, to bring
 * a renamed 2.x table to the columns that migration declares.
 */
export function parseSchemaColumns(sql: string): SchemaColumn[] {
  const columns: SchemaColumn[] = [];

  const tableRe = /CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\s*\);/g;
  let table: RegExpExecArray | null;

  while ((table = tableRe.exec(sql)) !== null) {
    const [, tableName, body] = table;

    for (const rawLine of body.split('\n')) {
      const line = rawLine.split('--')[0].trim().replace(/,$/, '');
      if (!line) continue;
      // Table-level constraints, not columns.
      if (/^(PRIMARY KEY|FOREIGN KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line)) continue;

      const match = /^(\w+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const [, column, rawType] = match;

      // SERIAL columns are identity columns of a table we would never be adding to.
      if (/\bSERIAL\b/i.test(rawType)) continue;

      let type = rawType
        .replace(/\s+PRIMARY KEY\b/gi, '')
        .replace(/\s+UNIQUE\b/gi, '')
        .replace(/\s+REFERENCES\s+\w+\s*\([^)]*\)(\s+ON\s+(DELETE|UPDATE)\s+[A-Z ]+)*/gi, '')
        .trim();

      if (!/\bDEFAULT\b/i.test(type)) {
        type = type.replace(/\s*\bNOT NULL\b/gi, '').trim();
      }

      if (!type) continue;
      columns.push({ table: tableName, column, type });
    }
  }

  return columns;
}
