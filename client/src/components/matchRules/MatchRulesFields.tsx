/**
 * Halftime, team damage and more server settings: the same fields for all
 * matchmaking matches (Settings) and for one tournament (its setup).
 */
import { Box, Switch, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { SettingsRow } from '../settings/SettingsRow';
import { fontMono, tokens } from '../../theme/tokens';
import { UnitInput } from './UnitInput';
import {
  DEFAULT_HALFTIME_SECONDS,
  MAX_HALFTIME_SECONDS,
  serverSettingErrors,
  type MatchRules,
} from './serverSettings';

export function MatchRulesFields({
  value,
  onChange,
  disabled = false,
  testId = 'match-rules',
}: {
  value: MatchRules;
  onChange: (next: MatchRules) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  const errors = serverSettingErrors(value.serverSettings ?? '');
  const half = value.halftimeSeconds;
  const damageInput = {
    'aria-label': t('matchRuleFields.teamDamage'),
    'data-testid': `${testId}-team-damage`,
  };
  const messages = errors.map((e) =>
    e.reason === 'blocked'
      ? t('matchRuleFields.blocked', { name: e.name })
      : t('matchRuleFields.format', { line: e.line })
  );
  return (
    <Box data-testid={testId}>
      <SettingsRow
        title={t('matchRuleFields.halftime')}
        sub={t('matchRuleFields.halftimeHelp', { count: DEFAULT_HALFTIME_SECONDS })}
        control={
          <UnitInput
            label={t('matchRuleFields.halftime')}
            unit={t('matchRuleFields.seconds')}
            value={half === undefined ? '' : String(half)}
            placeholder={String(DEFAULT_HALFTIME_SECONDS)}
            min={0}
            max={MAX_HALFTIME_SECONDS}
            disabled={disabled}
            onChange={(raw) =>
              onChange({ ...value, halftimeSeconds: raw === '' ? undefined : Number(raw) })
            }
            testId={`${testId}-halftime`}
          />
        }
      />
      <SettingsRow
        title={t('matchRuleFields.teamDamage')}
        sub={t('matchRuleFields.teamDamageHelp')}
        control={
          <Switch
            checked={value.teamDamage === true}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, teamDamage: e.target.checked || undefined })}
            slotProps={{ input: damageInput }}
          />
        }
      />
      <Box sx={{ borderTop: `1px solid ${tokens.color.rule}`, py: 1.5 }}>
        <Typography
          component="label"
          htmlFor={`${testId}-more`}
          sx={{ display: 'block', fontWeight: 500 }}
        >
          {t('matchRuleFields.more')}
        </Typography>
        <Typography
          id={`${testId}-more-help`}
          variant="body2"
          color="text.secondary"
          sx={{ mb: 1 }}
        >
          {t('matchRuleFields.moreHelp')}
        </Typography>
        <TextField
          id={`${testId}-more`}
          multiline
          minRows={3}
          maxRows={12}
          fullWidth
          value={value.serverSettings ?? ''}
          disabled={disabled}
          error={errors.length > 0}
          onChange={(e) => onChange({ ...value, serverSettings: e.target.value || undefined })}
          slotProps={{
            htmlInput: {
              spellCheck: false,
              autoCapitalize: 'off',
              'aria-describedby': `${testId}-more-help`,
              'data-testid': `${testId}-more`,
              style: { fontFamily: fontMono, fontSize: 14 },
            },
          }}
        />
        {messages.length > 0 && (
          <Box
            role="alert"
            data-testid={`${testId}-more-error`}
            sx={{ mt: 1, color: 'error.main' }}
          >
            {messages.map((message, i) => (
              <Typography key={i} variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                {message}
              </Typography>
            ))}
            <Typography variant="body2">{t('matchRuleFields.othersFine')}</Typography>
          </Box>
        )}
      </Box>
    </Box>
  );
}
