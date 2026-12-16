import { SignInNeedsWarning } from '../../modules/SignInNeedsWarning';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Box, Button, TextField, Typography } from '@mui/material';
import { ArrowLeftIcon, ArrowRightIcon } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { estimateMatchCount, type GrandFinalMode } from '../../../utils/tournamentMatchCount';
import { estimateDurationMinutes } from '../../../utils/tournamentDuration';
import { requiresVeto } from '../../../utils/tournamentVerification';
import { validateTeamCountForType } from '../../../utils/tournamentValidation';
import type { Team } from '../../../types';
import type { EloCalculationTemplate } from '../../../types/elo.types';
import type { TournamentSettings, TournamentTemplate } from '../../../types/tournament.types';
import TeamModal from '../../modals/TeamModal';
import { TeamImportModal } from '../../modals/TeamImportModal';
import { type ShuffleTournamentSettings } from '../ShuffleTournamentConfigStep';
import { EventPageSettingsCard, type EventPageFields } from '../EventPageSettingsCard';
import { type SignupFields } from './SignupSettings';
import { useTournamentFormData } from '../useTournamentFormData';
import { useSetupSignup, useSetupTemplates, useSiteRules } from './useSetupData';
import { FormatStep } from './FormatStep';
import { TeamsStep } from './TeamsStep';
import { SetupColumn } from './SetupColumn';
import { SetupSummary, type ChecklistItem, type SummaryRow } from './SetupSummary';
import { getIntegration } from '../../../integrations/registry';
import { BELOW_NAV_STICKY_TOP } from '../../../constants/navBar';
import { useModuleState } from '../../../module-loader/useModuleState';
import type { TournamentSetupContext } from '../../../integrations/types';
import {
  gameSettingsError,
  gameSettingsMinutesPerMap,
  gameSettingsRoundCount,
  gameSettingsSummary,
} from './gameSettings';
import { EloTemplateSelect } from './EloTemplateSelect';
import { ReviewStep, type ReviewTournament } from './ReviewStep';
import { GamePicker } from './GamePicker';
import { EventDaysField } from './EventDaysField';
import { StartFromTemplates } from './StartFromTemplates';
import { DEFAULT_SETUP_GAME, gameMark, useSetupGames, type SetupGame } from './games';
import { MEDIUM } from './layout';
import { useShellColumn } from '../../../contexts/ShellColumnContext';
import { setupStepsFor, stepError, type SetupStepId } from './setupSteps';
import { type GroupsForm } from './GroupsFields';
import { ScheduleStep, type MatchTimesForm } from './ScheduleStep';
import { FormField } from '../../common/ui';
import type { Untrusted } from '../../../utils/untrusted';
import { HAS_FINAL, type SeriesFormat } from '../../../utils/finalSeries';

export interface SetupFormValues {
  name: string;
  /**
   * The game to run, as `tournament.game` stores it: an installed module's id
   * ('cs2') or a catalogue slug ('rocket-league'). It decides which steps the
   * wizard asks and which module runs the tournament (3.0 phase D, PR D9).
   */
  game: string;
  /**
   * The game module's own object(s) inside `tournament.settings`: CS2's
   * `cs2` (map pool, round rules), manual reporting's `manualReport`. The
   * core never reads them; the module's steps and setup model
   * (`tournamentSetup`) are the only things that know the shape (item 8b).
   */
  gameSettings: Record<string, Untrusted>;
  type: string;
  format: string;
  selectedTeams: string[];
  grandFinalMode: GrandFinalMode;
  /** The final's own series length; '' plays it like the rest (issue #103). */
  finalFormat: '' | SeriesFormat;
  shuffleSettings: ShuffleTournamentSettings;
  eloTemplateId: string;
  /** Team count planned on the Format step, used until teams are picked. */
  plannedTeams: number;
  /** Event page fields held until the tournament is created. */
  eventPage: EventPageFields;
  /** The template that filled the rules and rulebook link (orange, with Clear all). */
  eventPageFrom?: { name: string; rules: string[]; rulebookUrl: string } | null;
  /** How teams get in (sign-up), held until the tournament is created. */
  signup: SignupFields;
  /** Groups, then playoffs: groups, who goes through, the playoffs. */
  groups: GroupsForm;
  /** When matches start (settings.matchTimes). */
  matchTimes: MatchTimesForm;
}

export interface SetupFormHandlers {
  onNameChange: (name: string) => void;
  onGameChange: (game: string) => void;
  onGameSettingsChange: (patch: Record<string, Untrusted>) => void;
  onTypeChange: (type: string) => void;
  onFormatChange: (format: string) => void;
  onTeamsChange: (teamIds: string[]) => void;
  onGrandFinalModeChange: (mode: GrandFinalMode) => void;
  onFinalFormatChange: (format: '' | SeriesFormat) => void;
  onShuffleSettingsChange: (settings: ShuffleTournamentSettings) => void;
  onEloTemplateChange: (templateId: string) => void;
  onPlannedTeamsChange: (count: number) => void;
  onEventPageChange: (fields: EventPageFields) => void;
  onSignupChange: (fields: SignupFields) => void;
  onGroupsChange: (groups: GroupsForm) => void;
  onMatchTimesChange: (times: MatchTimesForm) => void;
}

export interface SetupTournament extends ReviewTournament {
  status: string;
  /** Game integration (API `game`); new tournaments use the setup's game. */
  game?: string;
  settings?: TournamentSettings;
  /** The page banner's URL, once one is uploaded. */
  bannerUrl?: string | null;
}

interface TournamentSetupProps {
  tournament: SetupTournament | null;
  form: SetupFormValues;
  handlers: SetupFormHandlers;
  teams: Team[];
  eloTemplates: EloCalculationTemplate[];
  canEdit: boolean;
  saving: boolean;
  starting: boolean;
  hasChanges: boolean;
  hasBracket: boolean;
  registeredPlayerCount?: number;
  activeStep: number;
  /** Furthest step reached; steps up to it that validate show as done. */
  furthestStep: number;
  onStepChange: (index: number) => void;
  /** A new tournament's form is kept in sessionStorage. */
  draftSaved: boolean;
  onLoadTemplate: (template: TournamentTemplate | null) => void;
  onDiscardDraft: () => void;
  onSave: () => void;
  onDiscardChanges: () => void;
  onDelete: () => void;
  onSaveTemplate: () => void;
  onRefreshTeams: () => void | Promise<void>;
  onStart: () => void;
  onRegenerate: () => void;
  onBulkCreateShuffleMatches: () => void;
  onPlayersUpdated: () => void;
  onSaveEventPage: (patch: Record<string, Untrusted>) => Promise<Untrusted>;
}

/**
 * Create / edit a tournament: steps on the left, one question at a time in the
 * middle, and a live summary on the right. Used both before the tournament
 * exists and while it is in setup; the last step creates or starts it.
 *
 * The setup takes the page over (layout "C"): the steps, under a "← Manage"
 * link, go in the admin shell's left column in place of the Manage rail, and
 * the form gets the width the rail's page would have had.
 */
export function TournamentSetup(props: TournamentSetupProps) {
  const { t } = useTranslation();
  // The steps come from the game's module: re-render when a code module arrives.
  useModuleState();
  const { tournament, form, handlers, canEdit, saving } = props;
  const shellColumn = useShellColumn();
  const isShuffle = form.type === 'shuffle';
  const locked = !canEdit || saving;

  // ---- The game, and the steps it brings ------------------------------------
  // A saved tournament's own `game` wins: its matches were built for it, so
  // the wizard shows that game's steps whatever the draft form still holds.
  const game = tournament?.game || form.game || DEFAULT_SETUP_GAME.id;
  const { games: setupGames, loading: loadingGames } = useSetupGames();
  const steps = setupStepsFor(game);
  const reviewStepIndex = steps.length - 1;
  const stepId = steps[props.activeStep] ?? 'game';
  // The site's match rules the Schedule and Extras steps mention.
  const siteRules = useSiteRules();
  // A saved tournament can name a game the playable list does not — one found
  // through game search, which manual reporting runs too. It is named by its
  // catalogue id and gets a text mark, never another game's icon.
  const pickedGame: SetupGame = setupGames.find((entry) => entry.id === game) ?? {
    id: game,
    name: game,
    mark: gameMark(game.replace(/-/g, ' ')),
    integrationId: getIntegration(game).id,
  };

  // ---- Data the steps need (servers) ---------------------------------------
  // The game's own data (CS2: map pools and maps) is its steps' to load.
  const { serverCount, loadingServers, refreshServers } = useTournamentFormData();

  // Game-specific steps and dialogs (CS2: rounds/overtime, map pool, servers).
  const integration = getIntegration(game);
  const RulesStep = integration.tournamentSetupSteps.rules;
  const ContentStep = integration.tournamentSetupSteps.content;
  const GameSettingsStep = integration.tournamentSetupSteps.settings;
  const GameReview = integration.tournamentSetupSteps.review;
  // A module with its own settings step asks for the series length there, so
  // the core does not ask a second time (see TournamentGameSettingsStepProps).
  const coreOwnsSeriesLength = !GameSettingsStep;
  const needsServers = integration.capabilities.servers;
  // What every one of the module's steps and its setup model get: the game's
  // settings object, which only the module reads (item 8b).
  const settingsCtx: TournamentSetupContext = { game, type: form.type, format: form.format };
  const settingsStepProps = {
    settings: form.gameSettings,
    onChange: handlers.onGameSettingsChange,
    game,
    type: form.type,
    format: form.format,
    disabled: locked,
  };
  const gameSummary = gameSettingsSummary(form.gameSettings, settingsCtx, t);
  const AddResourceDialog = integration.resourceDialogs.add;
  const BatchResourceDialog = integration.resourceDialogs.batchAdd;

  const [teamModalOpen, setTeamModalOpen] = useState(false);
  const [teamImportModalOpen, setTeamImportModalOpen] = useState(false);
  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [batchServerModalOpen, setBatchServerModalOpen] = useState(false);

  // ---- Teams and sign-up ---------------------------------------------------
  // A saved tournament's sign-up settings save on their own; its teams are
  // added and removed one at a time, so a team signing up meanwhile is never
  // dropped by a save that still held the old list.
  const signupState = useSetupSignup({
    tournament,
    form,
    handlers,
    onRefreshTeams: props.onRefreshTeams,
  });
  const { signup } = signupState;

  // ---- Templates ("Start from a template") ---------------------------------
  const { templates } = useSetupTemplates(tournament);

  // ---- Validation and navigation ------------------------------------------
  const validationInput = {
    name: form.name,
    type: form.type,
    format: form.format,
    teamCount: form.selectedTeams.length,
    teamSize: form.shuffleSettings.teamSize,
    signupOpen: tournament
      ? tournament.settings?.registrationOpen === true
      : form.signup.registrationOpen,
    // Only a step the game has: a game without match rules has nothing to check.
    moduleError: (step: 'rules' | 'content') =>
      (step === 'rules' ? RulesStep : ContentStep)
        ? gameSettingsError(step, form.gameSettings, settingsCtx, t)
        : null,
  };
  const errorFor = (step: SetupStepId) => stepError(step, validationInput, t);
  const currentError = errorFor(stepId);
  // The step where Continue was refused; its message shows until the step changes.
  const [refusedStep, setRefusedStep] = useState<number | null>(null);
  const showError = refusedStep === props.activeStep;

  const headingRef = useRef<HTMLElement | null>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    // Move focus to the new question so keyboard and screen reader users land on it.
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [props.activeStep]);

  const goTo = (index: number) => {
    if (index < 0 || index >= steps.length) return;
    setRefusedStep(null);
    props.onStepChange(index);
  };

  const handleContinue = () => {
    if (currentError) {
      setRefusedStep(props.activeStep);
      return;
    }
    goTo(props.activeStep + 1);
  };

  const isDone = (step: SetupStepId, index: number) =>
    index <= props.furthestStep && step !== 'review' && errorFor(step) === null;

  const stepColumn = (
    <SetupColumn steps={steps} activeStep={props.activeStep} isDone={isDone} onSelect={goTo} />
  );

  // ---- Summary ---------------------------------------------------------------
  const selectedCount = form.selectedTeams.length;
  const teamCountForMath = selectedCount > 0 ? selectedCount : form.plannedTeams;
  const estimate = estimateMatchCount({
    type: form.type,
    teamCount: teamCountForMath,
    grandFinalMode: form.grandFinalMode,
    // Shuffle: one round per unit of the game's content (CS2: per map).
    mapCount: gameSettingsRoundCount(form.gameSettings, settingsCtx) ?? 0,
    playerCount: tournament ? props.registeredPlayerCount : undefined,
    teamSize: form.shuffleSettings.teamSize,
  });
  const seriesLabel = form.format.replace(/^bo/, 'Bo');
  // A final with its own series length (issue #103): "Bo3 · Bo5 final".
  const finalLabel =
    HAS_FINAL.has(form.type) &&
    form.finalFormat &&
    form.finalFormat !== (form.type === 'groups' ? form.groups.playoffFormat : form.format)
      ? form.finalFormat.replace(/^bo/, 'Bo')
      : null;
  const minutesPerMap = gameSettingsMinutesPerMap(form.gameSettings, settingsCtx);
  const duration =
    estimate.matches !== null && minutesPerMap !== null
      ? estimateDurationMinutes({
          matches: estimate.matches,
          // Double elimination: the losers' bracket about doubles the rounds, plus the grand final.
          rounds:
            estimate.rounds ??
            (form.type === 'double_elimination'
              ? 2 * Math.ceil(Math.log2(teamCountForMath)) + 1
              : null),
          servers: needsServers ? serverCount : 0,
          format: isShuffle ? 'bo1' : form.format,
          minutesPerMap,
          breakMinutes: siteRules?.matchBreakMinutes ?? 5,
        })
      : null;

  const summaryRows: SummaryRow[] = [
    {
      key: 'format',
      label: t('tournament.setup.summary.format'),
      value: t(`tournament.setup.format.names.${form.type}`),
    },
    {
      key: 'series',
      label: t('tournament.setup.summary.series'),
      value: isShuffle
        ? t('tournament.setup.summary.seriesShuffle')
        : finalLabel
          ? t('tournament.setup.summary.seriesWithFinal', {
              format: seriesLabel,
              final: finalLabel,
            })
          : form.type === 'double_elimination'
            ? t(`tournament.setup.summary.seriesFinal.${form.grandFinalMode}`, {
                format: seriesLabel,
              })
            : seriesLabel,
    },
    isShuffle
      ? {
          key: 'teams',
          label: t('tournament.setup.summary.teams'),
          value: t('tournament.setup.summary.teamSize', { size: form.shuffleSettings.teamSize }),
        }
      : selectedCount > 0
        ? {
            key: 'teams',
            label: t('tournament.setup.summary.teams'),
            value: String(selectedCount),
          }
        : {
            key: 'teams',
            label: t('tournament.setup.summary.teams'),
            value: t('tournament.setup.summary.teamsPlanned', { count: form.plannedTeams }),
            pending: true,
          },
    {
      key: 'matches',
      label: t('tournament.setup.summary.matches'),
      value:
        estimate.matches !== null
          ? String(estimate.matches)
          : isShuffle && estimate.rounds !== null
            ? t('tournament.setup.summary.matchesAfterSignUp')
            : t('tournament.setup.summary.notSet'),
      pending: estimate.matches === null,
    },
    ...(duration !== null
      ? [
          {
            key: 'duration',
            label: t('tournament.setup.summary.duration'),
            value: t('tournament.setup.summary.durationValue', {
              hours: Math.floor(duration / 60),
              minutes: duration % 60,
            }),
          },
        ]
      : []),
    isShuffle
      ? tournament
        ? {
            key: 'signup',
            label: t('tournament.setup.summary.signUp'),
            value: t('tournament.setup.summary.players', {
              count: props.registeredPlayerCount ?? 0,
            }),
          }
        : {
            key: 'signup',
            label: t('tournament.setup.summary.signUp'),
            value: t('tournament.setup.summary.signUpAfterCreate'),
            pending: true,
          }
      : {
          key: 'signup',
          label: t('tournament.setup.summary.signUp'),
          value: signup.registrationOpen
            ? t('tournament.setup.summary.signUpOpen', { size: signup.teamSize })
            : t('tournament.setup.summary.signUpOrganizer'),
        },
    // The game's own rows (CS2: the map pool).
    ...gameSummary.rows,
  ];

  // Only real preconditions for Start.
  const minPlayers = form.shuffleSettings.teamSize * 2;
  const teamRule = validateTeamCountForType(form.type, selectedCount, t);
  const checklist: ChecklistItem[] = [
    { key: 'name', label: t('tournament.setup.checklist.name'), met: form.name.trim().length > 0 },
    {
      key: 'format',
      label: t('tournament.setup.checklist.format'),
      met: errorFor('format') === null,
    },
    isShuffle
      ? {
          key: 'players',
          label: t('tournament.setup.checklist.players', { count: minPlayers }),
          met: !!tournament && (props.registeredPlayerCount ?? 0) >= minPlayers,
        }
      : {
          key: 'teams',
          label: t('tournament.setup.checklist.teams'),
          met: selectedCount >= 2 && teamRule.isValid,
        },
    // The game's own conditions (CS2: a valid map pool).
    ...gameSummary.checklist,
    { key: 'created', label: t('tournament.setup.checklist.created'), met: !!tournament },
  ];
  if (tournament && canEdit) {
    checklist.push({
      key: 'saved',
      label: t('tournament.setup.checklist.saved'),
      met: !props.hasChanges,
    });
  }

  // ---- Step content ----------------------------------------------------------
  const nextStepId = steps[props.activeStep + 1];
  const lede = (() => {
    if (stepId === 'teams' && isShuffle) return t('tournament.setup.questions.teams.ledeShuffle');
    if (stepId === 'maps' && isShuffle) return t('tournament.setup.questions.maps.ledeShuffle');
    if (stepId === 'review' && tournament)
      return t('tournament.setup.questions.review.ledeExisting');
    return t(`tournament.setup.questions.${stepId}.lede`);
  })();

  const eventPageCard = tournament ? (
    <EventPageSettingsCard
      key={`event-page-${tournament.id}`}
      variant="embedded"
      settings={tournament.settings}
      bannerUrl={tournament.bannerUrl}
      saving={saving}
      onSave={props.onSaveEventPage}
      hideStart
    />
  ) : (
    <>
      <Typography variant="body2" color="text.secondary">
        {t('tournament.setup.eventPage.draftNote')}
      </Typography>
      <EventPageSettingsCard
        variant="embedded"
        settings={form.eventPage}
        saving={saving}
        onDraftChange={handlers.onEventPageChange}
        hideStart
        fromTemplate={form.eventPageFrom ?? null}
      />
    </>
  );

  // Rounds to give times to: the bracket's, else the format's estimate.
  const scheduleRounds = Math.max(
    1,
    estimateMatchCount({
      type: form.type,
      teamCount: form.selectedTeams.length >= 2 ? form.selectedTeams.length : form.plannedTeams,
      grandFinalMode: form.grandFinalMode,
      groupCount: form.groups.groupCount,
      advancePerGroup: form.groups.advancePerGroup,
      playoffType: form.groups.playoffType,
    }).rounds ??
      // Double elimination: upper rounds, lower rounds and the grand final.
      Math.ceil(Math.log2(Math.max(2, form.plannedTeams))) * 3 - 1
  );

  const renderStep = () => {
    switch (stepId) {
      case 'game':
        return (
          <>
            <FormField
              label={t('tournament.setup.game.label')}
              help={
                tournament
                  ? t('tournament.setup.game.lockedHelp')
                  : loadingGames
                    ? t('tournament.setup.game.loading')
                    : undefined
              }
            >
              <GamePicker
                games={setupGames}
                value={game}
                onChange={handlers.onGameChange}
                // The game is fixed once the tournament exists: its matches were
                // built by that module, and nothing moves them to another one.
                disabled={locked || !!tournament}
                label={t('tournament.setup.game.label')}
              />
              <Box sx={{ mt: 2 }}>
                <SignInNeedsWarning
                  // While the catalogue loads, the default game (CS2) is the one picked.
                  moduleId={
                    setupGames.find((g) => g.id === game)?.integrationId ??
                    (game === DEFAULT_SETUP_GAME.id ? DEFAULT_SETUP_GAME.integrationId : null)
                  }
                />
              </Box>
            </FormField>
            {!tournament && (
              <StartFromTemplates templates={templates} onPick={props.onLoadTemplate} />
            )}
          </>
        );

      case 'basics':
        return (
          <>
            <TextField
              label={t('tournament.nameLabel', 'Tournament Name')}
              value={form.name}
              onChange={(e) => handlers.onNameChange(e.target.value)}
              disabled={locked}
              fullWidth
              required
              placeholder={t(
                'tournament.namePlaceholder',
                'Auto Tournament 2025 Spring Tournament'
              )}
              slotProps={{ htmlInput: { 'data-testid': 'tournament-name-input' } }}
            />
            {/* The day (or days); the start time is on Schedule. */}
            <EventDaysField
              value={form.matchTimes.start}
              onChange={(start) => handlers.onMatchTimesChange({ ...form.matchTimes, start })}
              disabled={locked}
              tournamentId={tournament?.id}
            />
            {/* Where, rules, about: the event page (the draft's "Name and day"). */}
            {eventPageCard}
          </>
        );

      case 'format':
        return (
          <FormatStep
            form={form}
            handlers={handlers}
            locked={locked}
            canEdit={canEdit}
            saving={saving}
            teams={props.teams}
            askSeriesLength={coreOwnsSeriesLength}
            gameSettings={
              GameSettingsStep ? (
                <GameSettingsStep
                  {...settingsStepProps}
                  gameName={pickedGame.name}
                  onFormatChange={handlers.onFormatChange}
                />
              ) : null
            }
          />
        );

      case 'teams':
        return (
          <TeamsStep
            tournament={tournament}
            form={form}
            handlers={handlers}
            locked={locked}
            canEdit={canEdit}
            saving={saving}
            teams={props.teams}
            registeredPlayerCount={props.registeredPlayerCount}
            onPlayersUpdated={props.onPlayersUpdated}
            onRefreshTeams={props.onRefreshTeams}
            signupState={signupState}
            servers={{ needed: needsServers, count: serverCount, loading: loadingServers }}
            onCreateTeam={() => setTeamModalOpen(true)}
            onImportTeams={() => setTeamImportModalOpen(true)}
            onAddServer={AddResourceDialog ? () => setServerModalOpen(true) : undefined}
            onBatchAddServers={
              BatchResourceDialog ? () => setBatchServerModalOpen(true) : undefined
            }
          />
        );

      case 'maps': {
        const customVeto = (
          tournament?.settings?.customVetoOrder as Record<string, Untrusted> | undefined
        )?.[form.format];
        return (
          <>
            {ContentStep && <ContentStep {...settingsStepProps} />}
            {integration.capabilities.veto && (
              <FormField label={t('tournament.setup.maps.vetoTitle')}>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  data-testid="tournament-veto-summary"
                >
                  {isShuffle
                    ? t('tournament.setup.maps.vetoShuffle')
                    : customVeto
                      ? t('tournament.setup.maps.vetoCustom', { format: seriesLabel })
                      : requiresVeto(form.type, form.format) &&
                          (form.gameSettings?.cs2 as { veto?: boolean } | undefined)?.veto !== false
                        ? t('tournament.setup.maps.vetoStandard', { format: seriesLabel })
                        : t('tournament.setup.maps.vetoNone')}
                </Typography>
              </FormField>
            )}
          </>
        );
      }

      case 'schedule':
        return (
          <ScheduleStep
            value={form.matchTimes}
            onChange={handlers.onMatchTimesChange}
            rounds={scheduleRounds}
            elimination={/elimination/.test(form.type)}
            breakMinutes={siteRules?.matchBreakMinutes ?? null}
            disabled={locked}
            roundBreaks={isShuffle}
            tournamentId={tournament?.id}
          />
        );

      case 'extras':
        return (
          <>
            {/* The game's round rules and prizes (CS2: rounds, overtime, the skins for a placing). */}
            {RulesStep && <RulesStep {...settingsStepProps} />}
            <FormField
              label={t('tournament.setup.basics.ratingLabel')}
              help={t('tournament.setup.basics.ratingHelp')}
            >
              <EloTemplateSelect
                value={form.eloTemplateId}
                templates={props.eloTemplates}
                onChange={handlers.onEloTemplateChange}
                disabled={locked}
              />
            </FormField>
            {siteRules?.gotvSpectators !== undefined && (
              <FormField label={t('tournament.setup.extras.gotvLabel')}>
                <Typography variant="body2" color="text.secondary" data-testid="setup-gotv-summary">
                  {siteRules.gotvSpectators === 1
                    ? t('tournament.setup.extras.gotvOn', { count: siteRules.gotvDelay ?? 105 })
                    : t('tournament.setup.extras.gotvOff')}
                </Typography>
              </FormField>
            )}
          </>
        );

      case 'review':
        return (
          <ReviewStep
            tournament={tournament}
            game={game}
            canEdit={canEdit}
            saving={saving}
            starting={props.starting}
            hasChanges={props.hasChanges}
            hasBracket={props.hasBracket}
            registeredPlayerCount={props.registeredPlayerCount}
            form={{
              name: form.name,
              type: form.type,
              format: form.format,
              selectedTeams: form.selectedTeams,
              teamSize: form.shuffleSettings.teamSize,
            }}
            gameReviewRows={gameSummary.review}
            gameReview={GameReview ? <GameReview {...settingsStepProps} /> : null}
            gameSettingsError={
              ContentStep ? gameSettingsError('content', form.gameSettings, settingsCtx, t) : null
            }
            roundCount={gameSettingsRoundCount(form.gameSettings, settingsCtx)}
            teams={props.teams}
            serverCount={serverCount}
            onSave={props.onSave}
            onDiscardChanges={props.onDiscardChanges}
            onDelete={props.onDelete}
            onSaveTemplate={props.onSaveTemplate}
            onEdit={() => goTo(steps.indexOf('basics'))}
            onStart={props.onStart}
            onRegenerate={props.onRegenerate}
            onBulkCreateShuffleMatches={props.onBulkCreateShuffleMatches}
            onPlayersUpdated={props.onPlayersUpdated}
          />
        );
      default:
        return null;
    }
  };

  return (
    <Box data-testid="tournament-setup" sx={{ minWidth: 0 }}>
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 2,
          flexWrap: 'wrap',
          mb: 3,
        }}
      >
        <Typography variant="body2" color="text.secondary" data-testid="tournament-setup-status">
          {tournament
            ? t('tournament.setup.editing')
            : props.draftSaved
              ? `${t('tournament.setup.newTournament')} · ${t('tournament.setup.draftSaved')}`
              : t('tournament.setup.newTournament')}
        </Typography>
        {!tournament && (
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            {props.draftSaved && (
              <Button
                size="small"
                onClick={props.onDiscardDraft}
                data-testid="tournament-discard-draft"
              >
                {t('tournament.setup.discardDraft')}
              </Button>
            )}
          </Box>
        )}
      </Box>

      {/* The steps: in the shell's column where the rail was, or inline
          above the form outside the admin shell. */}
      {shellColumn.inShell ? (
        // In a fragment: MUI's prop-types don't count a bare portal as a node.
        <>{shellColumn.column && createPortal(stepColumn, shellColumn.column)}</>
      ) : (
        <Box sx={{ mb: 3 }}>{stepColumn}</Box>
      )}

      <Box
        sx={{
          display: 'grid',
          // The form takes what the rail left; the summary about a quarter.
          gridTemplateColumns: 'minmax(0, 1fr) minmax(17rem, 26%)',
          gap: 4,
          alignItems: 'start',
          [MEDIUM]: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 },
        }}
      >
        <Box
          component="form"
          noValidate
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();
            // Submits from forms inside dialogs bubble here through the portal.
            if (e.target !== e.currentTarget) return;
            if (stepId !== 'review') handleContinue();
          }}
          sx={{ display: 'grid', gap: 4, minWidth: 0 }}
          data-testid={`tournament-setup-question-${stepId}`}
        >
          <div>
            <Typography
              data-testid="tournament-setup-step-count"
              sx={{
                fontSize: '0.8125rem',
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: 'text.secondary',
                mb: 0.5,
              }}
            >
              {t('tournament.setup.stepOf', { n: props.activeStep + 1, total: steps.length })}
            </Typography>
            <Typography
              variant="h4"
              component="h1"
              ref={(el: HTMLElement | null) => {
                headingRef.current = el;
              }}
              tabIndex={-1}
              sx={{ outline: 'none' }}
            >
              {t(`tournament.setup.questions.${stepId}.title`)}
            </Typography>
            <Typography color="text.secondary" sx={{ mt: 1 }}>
              {lede}
            </Typography>
          </div>

          {renderStep()}

          {showError && currentError && (
            <Alert severity="error" role="alert" data-testid="tournament-step-error">
              {currentError}
            </Alert>
          )}

          <Box
            sx={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: 1.5,
              flexWrap: 'wrap',
              pt: 3,
              borderTop: 1,
              borderColor: 'divider',
            }}
          >
            <Button
              type="button"
              onClick={() => goTo(props.activeStep - 1)}
              disabled={props.activeStep === 0 || saving}
              startIcon={<ArrowLeftIcon />}
              data-testid="tournament-back-button"
            >
              {t('tournament.formSteps.back')}
            </Button>
            {props.activeStep < reviewStepIndex && nextStepId && (
              <Button
                type="submit"
                variant="contained"
                disabled={saving}
                endIcon={<ArrowRightIcon />}
                data-testid="tournament-next-button"
              >
                {t('tournament.setup.continueTo', {
                  step: t(`tournament.setup.steps.${nextStepId}`),
                })}
              </Button>
            )}
          </Box>
        </Box>

        <Box
          sx={{
            position: 'sticky',
            top: BELOW_NAV_STICKY_TOP,
            [MEDIUM]: { position: 'static' },
          }}
        >
          <SetupSummary
            gameName={pickedGame.name}
            gameMark={pickedGame.mark}
            gameIcon={pickedGame.icon}
            name={form.name.trim()}
            rows={summaryRows}
            checklist={checklist}
          />
        </Box>
      </Box>

      <TeamModal
        open={teamModalOpen}
        team={null}
        onClose={() => setTeamModalOpen(false)}
        onSave={(newTeamId) => {
          setTeamModalOpen(false);
          void props.onRefreshTeams();
          // Add the new team to the selection.
          if (newTeamId && !form.selectedTeams.includes(newTeamId)) {
            handlers.onTeamsChange([...form.selectedTeams, newTeamId]);
          }
        }}
      />

      <TeamImportModal
        open={teamImportModalOpen}
        onClose={() => setTeamImportModalOpen(false)}
        onImport={async () => {
          await props.onRefreshTeams();
          setTeamImportModalOpen(false);
        }}
      />

      {AddResourceDialog && (
        <AddResourceDialog
          open={serverModalOpen}
          onClose={() => setServerModalOpen(false)}
          onSaved={async () => {
            await refreshServers();
            setServerModalOpen(false);
          }}
        />
      )}

      {BatchResourceDialog && (
        <BatchResourceDialog
          open={batchServerModalOpen}
          onClose={() => setBatchServerModalOpen(false)}
          onSaved={async () => {
            await refreshServers();
            setBatchServerModalOpen(false);
          }}
        />
      )}
    </Box>
  );
}
