import { FormControl, FormControlLabel, FormLabel, Radio, RadioGroup } from '@mui/material';
import { MatchRulesFields, useModuleTranslation } from '../../../module-sdk';
import type { Cs2TournamentSettings } from './cs2TournamentSettings';
import { Section } from './MatchSettingsParts';

/** Halftime, team damage and more server settings: matchmaking's, or this tournament's own. */
export function OwnMatchRules({
  value,
  update,
  disabled,
}: {
  value: Cs2TournamentSettings;
  update: (patch: Partial<Cs2TournamentSettings>) => void;
  disabled: boolean;
}) {
  const { t } = useModuleTranslation('cs2');
  const rules = value.matchRules ?? null;
  return (
    <Section title={t('tournament.ownRules.title')} help={t('tournament.ownRules.help')}>
      <FormControl disabled={disabled}>
        <FormLabel id="tournament-own-rules">{t('tournament.ownRules.use')}</FormLabel>
        <RadioGroup
          aria-labelledby="tournament-own-rules"
          value={rules ? 'own' : 'same'}
          onChange={(_e, choice) => update({ matchRules: choice === 'own' ? {} : null })}
        >
          <FormControlLabel
            value="same"
            control={<Radio />}
            label={t('tournament.ownRules.same')}
            data-testid="tournament-rules-same"
          />
          <FormControlLabel
            value="own"
            control={<Radio />}
            label={t('tournament.ownRules.own')}
            data-testid="tournament-rules-own"
          />
        </RadioGroup>
      </FormControl>
      {rules && (
        <MatchRulesFields
          value={rules}
          onChange={(matchRules) => update({ matchRules })}
          disabled={disabled}
          testId="tournament-rules"
        />
      )}
    </Section>
  );
}
