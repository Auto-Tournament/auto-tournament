import { useEffect, useState } from 'react';
import { Box, Checkbox, FormControlLabel, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import {
  fetchMatchmakingRatings,
  MATCHMAKING_MODES,
  type MatchmakingRatings,
} from '../matchmaking/matchmakingRatings';
import { fmtList } from '../../utils/list';
import { fmtNum } from '../../utils/number';

/** "Also use for matchmaking": the typed tournament rating, in every mode too. Nothing while matchmaking is off. */
export function MatchmakingRatingCheckbox({
  playerId,
  rating,
  checked,
  onChange,
}: {
  playerId: string;
  /** The rating typed in the field above. */
  rating: number | '';
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const [ratings, setRatings] = useState<MatchmakingRatings | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchMatchmakingRatings(playerId).then((r) => {
      if (!cancelled) setRatings(r);
    });
    return () => {
      cancelled = true;
    };
  }, [playerId]);
  if (!ratings) return null;

  const now = MATCHMAKING_MODES.map((mode) => {
    const current = ratings.ratings[mode];
    return current
      ? t('playerModal.matchmaking.inMode', { rating: fmtNum(current.elo), mode })
      : t('playerModal.matchmaking.noneIn', { mode });
  });
  return (
    <FormControlLabel
      sx={{ alignItems: 'flex-start', mr: 0 }}
      data-testid="player-matchmaking-rating"
      control={
        <Checkbox checked={checked} onChange={(e) => onChange(e.target.checked)} sx={{ mt: -1 }} />
      }
      label={
        <>
          <Box component="span" sx={{ display: 'block' }}>
            {t('playerModal.matchmaking.label')}
          </Box>
          <Typography component="span" variant="body2" color="text.secondary">
            {t('playerModal.matchmaking.now', { list: fmtList(now) })}{' '}
            {rating !== '' && t('playerModal.matchmaking.after', { rating: fmtNum(rating) })}
          </Typography>
        </>
      }
    />
  );
}
