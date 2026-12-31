/** Play's side column: your matchmaking rating in each mode. */
import { useEffect, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { Panel } from '../common/ui';
import { textSize, tokens } from '../../theme/tokens';
import { fmtNum } from '../../utils/number';
import { fetchMatchmakingRatings, type MatchmakingRatings } from './matchmakingRatings';

const { color } = tokens;

/** `version` changes when a match has been counted: the card reads again. */
export function MatchmakingRatingCard({
  playerId,
  modes,
  version,
}: {
  playerId: string;
  modes: string[];
  version: string;
}) {
  const { t } = useTranslation();
  const [ratings, setRatings] = useState<MatchmakingRatings | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchMatchmakingRatings(playerId).then((r) => {
      if (!cancelled && r) setRatings(r);
    });
    return () => {
      cancelled = true;
    };
  }, [playerId, version]);

  if (!ratings) return null;
  return (
    <Panel
      component="section"
      aria-labelledby="mm-rating-title"
      data-testid="mm-rating"
      sx={{ p: 2.5 }}
    >
      <Typography
        id="mm-rating-title"
        component="h2"
        sx={{ m: 0, fontSize: textSize.md, fontWeight: 600 }}
      >
        {t('matchmaking.rating.title')}
      </Typography>
      <Typography sx={{ fontSize: textSize.sm, color: color.muted, mb: 1.75 }}>
        {t('matchmaking.rating.playHint')}
      </Typography>
      <Box component="dl" sx={{ m: 0 }}>
        {modes.map((mode) => {
          const rating = ratings.ratings[mode];
          return (
            <Box
              key={mode}
              data-testid={`mm-rating-${mode}`}
              sx={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 1.5,
                py: 1.25,
                borderTop: `1px solid ${color.rule}`,
              }}
            >
              <Box component="dt" sx={{ color: color.ink2 }}>
                {mode}
              </Box>
              <Box
                component="dd"
                sx={{ m: 0, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
              >
                {rating ? fmtNum(rating.elo) : t('matchmaking.rating.noMatches')}
              </Box>
            </Box>
          );
        })}
      </Box>
    </Panel>
  );
}
