import type { ReactNode } from 'react';
import { Panel } from '../common/ui';
import { tokens } from '../../theme/tokens';

/** One card of an open section on the Settings page (`settings-<key>`). */
export function SettingsCard({ cardKey, children }: { cardKey: string; children: ReactNode }) {
  return (
    <Panel
      component="section"
      id={`settings-${cardKey}`}
      data-testid={`settings-card-${cardKey}`}
      sx={{
        p: { xs: 2, md: 3 },
        minWidth: 0,
        borderColor: tokens.color.rule,
      }}
    >
      {children}
    </Panel>
  );
}
