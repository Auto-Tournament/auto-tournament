import { matchRulesValid } from '../../../module-sdk';
import type { TournamentSetupModel } from '../../types';
import { cs2SettingsOf, cs2TournamentSetup } from './cs2TournamentSettings';

/** CS2's tournament setup, with the match rules checked by the platform's own check. */
export const tournamentSetup: TournamentSetupModel = {
  ...cs2TournamentSetup,
  stepError(step, settings, ctx, t) {
    const error = cs2TournamentSetup.stepError?.(step, settings, ctx, t) ?? null;
    if (error || step !== 'rules' || matchRulesValid(cs2SettingsOf(settings).matchRules))
      return error;
    return t('tournament.ownRules.invalid', { ns: 'cs2' });
  },
};
