/**
 * The client API version this platform provides to game modules loaded at
 * runtime (DESIGN-module-client-api.md, decision 1 and §4.3).
 *
 * A code module declares the range it works with in `module.json`
 * (`"clientApi": "^0.1.0"`), and the loader refuses one whose range this
 * version does not satisfy, before fetching any of its code.
 *
 * It stays `0.x` in lockstep with the platform until a module that is not
 * ours depends on it. Under semver a `0.x` minor may break, so a module's
 * `^0.1.0` already means "0.1 only". Bump the patch for an added slot, prop,
 * SDK export or shared package, which `^0.1.0` still matches, and the minor
 * for any removal or narrowing, which is a break.
 *
 * 0.1.1: `links`, `openMatchDetails`, `useSocket`, `SegmentedControl`, and
 * `useAuth().playerUid`.
 *
 * 0.2.0 (breaking, item 8b: "ids in, the module fetches its own"):
 * - `dashboardWidgets.adminHomeResources` takes no props (was `fleet`,
 *   `pluginVersions`).
 * - `dashboardWidgets.manageResources` takes `{ tournamentId }` (was
 *   `servers`, `matches`).
 * - `matchPanels.adminView` takes `{ tournamentId }` (was `servers`,
 *   `gracePeriodSeconds`, `requiredServerCount`) and renders nothing when it
 *   has nothing to show.
 * - `preMatchHistory` takes `{ matchSlug }` (was `actions`, `team1Name`,
 *   `team2Name`) and renders nothing when there is no record.
 * - `preMatchView`'s `onComplete()` takes no argument (was the veto state).
 * - The six queue slots' `availability` is `ResourceAvailability`: the
 *   module's own answer, of which core reads only `nextAllocationInSeconds`.
 * - `resourceDialogs.add` / `.batchAdd` take `{ open, onClose, onSaved }`
 *   (were `server`, `servers` / `existingServers`, `onSave(createdIds)`).
 * - `standaloneMatchSteps.rules` / `.content` (21 + 16 props of core-held
 *   state) are gone; one optional slot, `standaloneMatch`, takes
 *   `{ open, onClose, onCreated(matchSlug) }` and owns the whole form.
 * - `matchPanels.teamView` takes `{ matchSlug, viewerCanJoin, matchStatus? }`
 *   (was `server`, `currentMapData`, `currentMapNumber`, `connected`,
 *   `copied`, `onConnect`, `onCopy`); CS2 reads
 *   `GET /api/game/cs2/matches/:slug/connect`.
 * - `tournamentSetupSteps.rules` / `.content` take `TournamentSettingsStepProps`
 *   `{ settings, onChange, game, type, format, disabled }`, the tournament's
 *   settings object in which the module edits its own key (were the round
 *   rules as `value` / `maxRoundsTestId`, and 14 props of map pools, maps and
 *   callbacks); `.settings` gets `type` as well. Added: the optional
 *   `tournamentSetupSteps.review` slot and the `tournamentSetup` model.
 * - Core reads only `nextAllocationInSeconds` from the availability answer.
 *   Three optional callbacks (added; not a break) let a module read the rest
 *   for it: `summarizeAvailability(availability)` → `{ waitingMatches,
 *   resourceCount }` (the match list's "N in queue", Manage's QUEUED and
 *   "Announce"), `manageNeedsYou({ availability, matches, t })` → rows for
 *   Manage's "needs you" queue, and `adminHomeSetup()` → rows for the admin
 *   home's "Finish setting up" card (CS2: its server row; core no longer
 *   fetches `/api/servers` for it). New contract types:
 *   `ResourceQueueSummary`, `ManageNeedsYouInput`, `ManageNeedsYouItem`,
 *   `ManageNeedsYouAction`, `ManageMatchRef`, `AdminHomeSetupItem`. No SDK
 *   exports were added.
 *
 * 0.2.1 (additive): the 3.0 drafts' page patterns, `PageHead`,
 * `SectionHead`, `Panel`, `RowList`, `Row` and `FactGrid` (with their
 * prop types), and `radii`, the radius tokens as CSS lengths for `sx`.
 *
 * 0.2.2 (added, not a break; audit chunk 9, "module ownership"): two optional
 * slots for the instance-wide admin pages, shown for every installed module
 * whatever game the tournament is.
 * - `adminToolsSection` (no props): the module's section of Admin tools.
 *   CS2: its RCON console and server events monitor, which were core's.
 * - `instanceSettings: { labelKey, section }` (no props): the module's tab on
 *   Settings. CS2: the webhook URL and the map sync, which were core's.
 * - `links.settings(moduleId?)` opens Settings, on that module's tab.
 *
 * 0.2.3 (additive): `pageTitle(name)`, "Name · Auto Tournament" for
 * `document.title`. The shell prints no page title any more (design audit
 * chunk 1): a page renders its own `PageHead`, with its buttons as `actions`.
 * `usePageHeader` is deprecated but still works: buttons a module hands it
 * show in a plain row above the page. Drop it at the next breaking bump.
 *
 * 0.2.4 (added, not a break): `useIsDevelopment()`, whether the host's
 * development tools are on. A module built on its own cannot read the host's
 * build flags; CS2 uses it for its simulation settings, which moved from
 * core's Settings to its own tab with the rest of its server defaults.
 *
 * 0.2.5 (additive): `LiveChip`, the quiet mono chip with a green dot for
 * anything running right now, and `textSize`, the drafts' type sizes.
 *
 * 0.2.6 (additive): the optional `rosterMemberStatus` slot
 * (`RosterMemberStatusProps` `{ playerId }`): the team page roster's
 * per-member account status for the game (CS2: Steam linked).
 *
 * 0.2.7 (additive): `ExternalLink` (and `ExternalLinkProps`), the shared
 * component for a link that leaves the app — icon, `rel`, and the hidden
 * "opens in a new tab" text a module would otherwise have to hand-roll.
 *
 * 0.2.8 (additive): Phosphor (`@phosphor-icons/react`) is the platform's icon
 * set. `IntegrationNavItem.icon` is optional and typed as a Phosphor-shaped
 * component (`IntegrationNavIconProps`: `size`, `weight`, `aria-hidden`),
 * which the admin rail now shows beside the item's label; an MUI icon still
 * type-checks and renders. `ICON_SIZE` (16/20/24 px) is exported. Phosphor is
 * not a shared package: a module bundles the icons it uses.
 *
 * 0.2.9 (additive): the optional `matchPanels.adminMatchView` slot
 * (`MatchAdminPanelProps` `{ matchSlug, matchStatus?, onSuccess?, onError? }`):
 * the module's own controls in the match details' admin section (CS2: round
 * backups and "restore to round N").
 *
 * 0.2.10 (additive): what CS2's virtual skins needed to leave core.
 * - Route scope `site`: a page for signed-in players under the site's top bar.
 * - `accountMenuItems()`: links for the player's account menu.
 * - `globalOverlay`: a component above every page.
 * - `playerProfileSection` (`{ playerId, isOwn }`): a section on profiles.
 * - `instanceSettings.pages`: a module's settings as several pages; the
 *   section gets the open page's key as `page`.
 * - SDK export `fontDisplay`, the display font stack.
 *
 * 0.2.11 (additive): `playerProfileTab` (`{ labelKey, Component }`): a tab
 * of its own on profiles. The component gets `PlayerProfileTabProps`; with
 * `probe` it renders nothing and calls `onAvailability`.
 *
 * 0.2.12 (additive): `matchMapAction` (`MatchMapActionProps`): a control
 * beside each map's demo download (CS2: the map's analysis).
 *
 * 0.2.13 (additive): `tournamentTab` (`{ path, labelKey, Component }`, the
 * component gets `TournamentTabProps` and probes like `playerProfileTab`): a
 * tab of its own on the tournament page; `tournamentResultsSection`
 * (`{ tournamentId }`): a section at the top of a finished tournament's
 * results (CS2: highlights and the tournament reel); `links.playerProfile`
 * and `links.tournament`.
 *
 * 0.2.14 (additive): `PlayerProfileViewProps.isOwn`, whether the viewer is
 * the player; `usePlayerHighlights`, a game's highlight videos for core's
 * Highlights section on the profile; and the SDK's highlight pieces
 * (`HighlightPlayer`, `HighlightCard`, `VideoThumb`, `RecordingCard`,
 * `RecordingDot`, `FavouriteChip`, `thumbAt`, `clock`).
 *
 * 0.2.15 (additive): `HighlightPlayerProps.music` (a track played beside the
 * video, mixed in only on download), the `MusicTrack` / `PlayerMusic` types
 * `PLAYER_VOLUME_KEY` / `PLAYER_VOLUME_DEFAULT` (the viewer's saved level)
 * and `MUSIC_GAIN` (the music's level under the game).
 *
 * 0.2.16 (additive): `HighlightPlayerProps.crowd` (a reel's crowd track, played
 * beside it) and `chapterInfo` with the `ChapterInfo` type (what the scrubber
 * shows when hovered).
 *
 * 0.2.17 (additive): `matchPanels.publicView` (the game's part of a finished
 * match's public page: its reels, scoreboard and highlights) with the
 * `MatchPublicPanelProps` / `PublicMatch` types.
 *
 * 0.2.18 (additive): `highlightsAdmin` (the game's tab on core's Highlights
 * page) and `links.highlights()`.
 *
 * 0.2.19 (additive): `links.match(slug)`, a match's own page (where a match
 * opens everywhere, instead of the match details dialog).
 *
 * 0.2.22 (additive): `useTopic` (re-read on the server's page topics and
 * socket events, and after a reconnect, instead of polling).
 *
 * 0.2.23 (additive): `adminPlayerAction` (a module's action on each row of
 * Manage → Players, opening its own dialog) with `AdminPlayerActionProps`.
 *
 * 0.2.24 (additive): `matchPanels.seriesMapsView` with `MatchSeriesMapsProps`
 * (the series' maps on a match's page), and `PublicMatch.maps`, `mapNumber`,
 * `team1LogoUrl`, `team2LogoUrl`.
 *
 * 0.2.25 (additive): `playNotificationSound()`, the site's notification sound
 * (the player's own volume), for a module's alerts.
 *
 * 0.2.26 (additive): `tournamentPrizesView` with `TournamentPrizesViewProps`
 * ("What you can win" on the tournament overview).
 * 0.2.27 (additive): `tournamentPrizesManage` with `TournamentPrizesManageProps`
 *   (Manage's Prizes tab), `placementPrizeLine` (a line under What's next) and
 *   `spectatorWatch` (Watch match for spectators) and `tournamentResultsFooter`.
 * 0.2.28 (additive): `pinnedNotices` (rows pinned to the top of the bell) with
 *   `setPinnedNotices`, and `prizePickRow` (pick a prize where it was earned).
 * 0.2.29 (additive): `partyView` with `PartyViewProps` (the game's view of a
 *   matchmaking party on the Play page).
 * 0.2.30 (additive): `links.team(teamId)`, a team's public page.
 * 0.2.31 (additive): `helpMenuItems` with `HelpMenuItemProps` (entries in the
 *   navbar's ? menu, each opening the module's dialog), and `links.matchNow()`.
 * 0.2.32 (additive): add-ons' client halves (`kind: "addon"`), with the match
 *   page's `matchStage` and `matchSide` slots.
 * 0.2.33 (additive): add-ons' `routes` and `navItems`, the shapes game modules use.
 * 0.2.34 (additive): `matchStage` gets `layout` and `setLayout` (wide, theatre, side).
 * 0.2.35 (additive): `MatchRulesFields` and `matchRulesValid` (halftime, team
 *   damage and more server settings, as in Settings › Matchmaking) with `MatchRules`.
 */
export const CLIENT_API_VERSION = '0.2.35';
