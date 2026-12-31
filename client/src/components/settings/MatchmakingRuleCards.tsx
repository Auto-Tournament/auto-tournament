/**
 * Settings → Matchmaking, the cards under the main one: accepting a match,
 * the rating and its leaderboard, and the match rules
 * (`PUT /api/matchmaking/admin/settings`).
 */
import { useState } from 'react';
import { Box, Button, IconButton, MenuItem, Select, Switch, Typography } from '@mui/material';
import { XIcon } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { MatchRulesFields } from '../matchRules/MatchRulesFields';
import { UnitInput } from '../matchRules/UnitInput';
import { matchRulesValid, type MatchRules } from '../matchRules/serverSettings';
import { SettingsCardHead, SettingsRow } from './SettingsRow';

export interface DeclineCooldown {
  enabled: boolean;
  /** Seconds for the 1st, 2nd, … time in 24 hours; the last one repeats. */
  steps: number[];
}

export interface MatchmakingRuleSettings {
  acceptSeconds: number;
  declineCooldown: DeclineCooldown;
  ratingScale: 'standard' | 'premier';
  leaderboardMinGames: number;
  /** Null: the game has no rules to set. */
  matchRules: MatchRules | null;
}

/** Resolves to whether it was saved. */
type Save = (patch: Partial<MatchmakingRuleSettings>) => Promise<boolean>;
interface CardProps {
  settings: MatchmakingRuleSettings;
  saving: boolean;
  save: Save;
}

const HOUR = 3600;
const MAX_STEPS = 10;
const MAX_WAIT_SECONDS = 7 * 24 * HOUR;

type Unit = 'minutes' | 'hours';
const unitSeconds = (unit: Unit) => (unit === 'hours' ? HOUR : 60);
const unitOf = (seconds: number): Unit => (seconds % HOUR === 0 ? 'hours' : 'minutes');
const inUnit = (seconds: number, unit: Unit) =>
  String(Math.round((seconds / unitSeconds(unit)) * 100) / 100);

/** A number that saves when you leave the field; anything out of range goes back. */
function SavedNumber({
  value,
  min,
  max,
  label,
  unit,
  disabled,
  testId,
  onSave,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  unit: string;
  disabled: boolean;
  testId: string;
  onSave: (n: number) => void;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    if (typed === null) return;
    const n = Number(typed);
    setTyped(null);
    if (typed.trim() !== '' && Number.isInteger(n) && n >= min && n <= max && n !== value)
      onSave(n);
  };
  return (
    <UnitInput
      label={label}
      unit={unit}
      value={typed ?? String(value)}
      onChange={setTyped}
      onCommit={commit}
      min={min}
      max={max}
      disabled={disabled}
      testId={testId}
    />
  );
}

/** One wait of the cooldown: a number and its unit, saved when you leave the number. */
function StepRow({
  index,
  last,
  seconds,
  removable,
  disabled,
  onSave,
  onRemove,
}: {
  index: number;
  last: boolean;
  seconds: number;
  removable: boolean;
  disabled: boolean;
  onSave: (seconds: number) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState<string | null>(null);
  const [picked, setPicked] = useState<Unit | null>(null);
  const unit = picked ?? unitOf(seconds);
  const name = t(`settingsPage.matchmaking.accept.${last ? 'stepLast' : 'step'}`, {
    count: index + 1,
    ordinal: true,
  });
  const commit = (raw: string, in_: Unit) => {
    const total = Math.round(Number(raw) * unitSeconds(in_));
    setTyped(null);
    if (raw.trim() === '' || !Number.isFinite(total)) return;
    if (total < 1 || total > MAX_WAIT_SECONDS || total === seconds) return;
    onSave(total);
  };
  const shown = typed ?? inUnit(seconds, unit);
  return (
    <Box
      component="li"
      data-testid={`settings-mm-step-${index + 1}`}
      sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, py: 0.75 }}
    >
      <Typography component="span" sx={{ flex: '1 1 140px', minWidth: 0 }}>
        {name}
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, ml: 'auto' }}>
        <UnitInput
          label={t('settingsPage.matchmaking.accept.stepWait', { step: name })}
          value={shown}
          onChange={setTyped}
          onCommit={() => typed !== null && commit(typed, unit)}
          min={0}
          max={MAX_WAIT_SECONDS / unitSeconds(unit)}
          step="any"
          disabled={disabled}
          testId={`settings-mm-step-${index + 1}-value`}
        />
        <Select
          size="small"
          value={unit}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value as Unit;
            setPicked(next);
            commit(shown, next);
          }}
          inputProps={{
            'aria-label': t('settingsPage.matchmaking.accept.stepUnit', { step: name }),
          }}
          sx={{ minWidth: 116 }}
        >
          <MenuItem value="minutes">{t('settingsPage.matchmaking.accept.minutes')}</MenuItem>
          <MenuItem value="hours">{t('settingsPage.matchmaking.accept.hours')}</MenuItem>
        </Select>
        <IconButton
          size="small"
          onClick={onRemove}
          disabled={disabled || !removable}
          aria-label={t('settingsPage.matchmaking.accept.stepRemove', { step: name })}
          data-testid={`settings-mm-step-${index + 1}-remove`}
        >
          <XIcon size={16} />
        </IconButton>
      </Box>
    </Box>
  );
}

/** Time to accept, and the wait after a missed or declined match. */
export function AcceptCard({ settings, saving, save }: CardProps) {
  const { t } = useTranslation();
  const { enabled, steps } = settings.declineCooldown;
  const cooldownInput = {
    'aria-label': t('settingsPage.matchmaking.accept.cooldown'),
    'data-testid': 'settings-mm-cooldown',
  };
  const saveSteps = (next: number[]) =>
    void save({ declineCooldown: { enabled: true, steps: next } });
  return (
    <>
      <SettingsCardHead
        title={t('settingsPage.matchmaking.accept.title')}
        hint={t('settingsPage.matchmaking.accept.hint')}
      />
      <SettingsRow
        title={t('settingsPage.matchmaking.accept.time')}
        sub={t('settingsPage.matchmaking.accept.timeHelp', { min: 5, max: 300 })}
        control={
          <SavedNumber
            value={settings.acceptSeconds}
            min={5}
            max={300}
            label={t('settingsPage.matchmaking.accept.time')}
            unit={t('matchRuleFields.seconds')}
            disabled={saving}
            testId="settings-mm-accept-seconds"
            onSave={(n) => void save({ acceptSeconds: n })}
          />
        }
      />
      <SettingsRow
        title={t('settingsPage.matchmaking.accept.cooldown')}
        sub={t('settingsPage.matchmaking.accept.cooldownHelp')}
        control={
          <Switch
            checked={enabled}
            disabled={saving}
            onChange={(e) => void save({ declineCooldown: { enabled: e.target.checked, steps } })}
            slotProps={{ input: cooldownInput }}
          />
        }
      />
      {enabled && (
        <Box>
          <Box
            component="ol"
            sx={{ listStyle: 'none', m: 0, p: 0 }}
            data-testid="settings-mm-steps"
          >
            {steps.map((seconds, i) => (
              <StepRow
                key={`${i}-${seconds}-${steps.length}`}
                index={i}
                last={i === steps.length - 1}
                seconds={seconds}
                removable={steps.length > 1}
                disabled={saving}
                onSave={(n) => saveSteps(steps.map((s, j) => (j === i ? n : s)))}
                onRemove={() => saveSteps(steps.filter((_, j) => j !== i))}
              />
            ))}
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5, mt: 1 }}>
            <Button
              variant="outlined"
              color="inherit"
              disabled={saving || steps.length >= MAX_STEPS}
              onClick={() => saveSteps([...steps, steps[steps.length - 1]])}
              data-testid="settings-mm-step-add"
            >
              {t('settingsPage.matchmaking.accept.stepAdd')}
            </Button>
            <Typography variant="body2" color="text.secondary" sx={{ flex: '1 1 240px' }}>
              {t('settingsPage.matchmaking.accept.stepsHelp')}
            </Typography>
          </Box>
        </Box>
      )}
    </>
  );
}

/** The rating scale, and the matches a player needs for a place. */
export function RatingCard({ settings, saving, save }: CardProps) {
  const { t } = useTranslation();
  return (
    <>
      <SettingsCardHead
        title={t('settingsPage.matchmaking.rating.title')}
        hint={t('settingsPage.matchmaking.rating.hint')}
      />
      <SettingsRow
        title={t('settingsPage.matchmaking.rating.scale')}
        sub={t('settingsPage.matchmaking.rating.scaleHelp')}
        control={
          <Select
            size="small"
            value={settings.ratingScale}
            disabled={saving}
            onChange={(e) =>
              void save({ ratingScale: e.target.value as MatchmakingRuleSettings['ratingScale'] })
            }
            inputProps={{
              'aria-label': t('settingsPage.matchmaking.rating.scale'),
              'data-testid': 'settings-mm-rating-scale',
            }}
            sx={{ maxWidth: { xs: 150, sm: 'none' } }}
          >
            <MenuItem value="standard">{t('settingsPage.matchmaking.rating.standard')}</MenuItem>
            <MenuItem value="premier">{t('settingsPage.matchmaking.rating.premier')}</MenuItem>
          </Select>
        }
      />
      <SettingsRow
        title={t('settingsPage.matchmaking.rating.minGames')}
        sub={t('settingsPage.matchmaking.rating.minGamesHelp')}
        control={
          <SavedNumber
            value={settings.leaderboardMinGames}
            min={1}
            max={100}
            label={t('settingsPage.matchmaking.rating.minGames')}
            unit={t('settingsPage.matchmaking.rating.matches', {
              count: settings.leaderboardMinGames,
            })}
            disabled={saving}
            testId="settings-mm-min-games"
            onSave={(n) => void save({ leaderboardMinGames: n })}
          />
        }
      />
    </>
  );
}

/** Halftime, team damage and more server settings, for every matchmaking match. */
export function MatchRulesCard({ settings, saving, save }: CardProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<MatchRules | null>(null);
  const rules = draft ?? settings.matchRules ?? {};
  return (
    <>
      <SettingsCardHead
        title={t('matchRuleFields.title')}
        hint={t('settingsPage.matchmaking.rulesHint')}
      />
      <MatchRulesFields
        value={rules}
        onChange={setDraft}
        disabled={saving}
        testId="settings-mm-rules"
      />
      <Button
        variant="contained"
        disabled={saving || draft === null || !matchRulesValid(rules)}
        onClick={() => void save({ matchRules: rules }).then((ok) => ok && setDraft(null))}
        data-testid="settings-mm-rules-save"
      >
        {t('settingsPage.matchmaking.save')}
      </Button>
    </>
  );
}
