/**
 * The profile's matchmaking rating: one per mode, apart from the tournament
 * rating beside it, with the last matches that moved it. Nothing while
 * matchmaking is off for the viewer.
 */
import { useEffect, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { SegmentedControl } from '../../common/SegmentedControl';
import { Panel } from '../../common/ui';
import {
  fetchMatchmakingRatings,
  MATCHMAKING_MODES,
  type MatchmakingRatings,
} from '../../matchmaking/matchmakingRatings';
import { getMapDisplayName } from '../../../constants/maps';
import { matchPagePath } from '../../../paths';
import { fontDisplay, textSize, tokens } from '../../../theme/tokens';
import { fmtNum } from '../../../utils/number';
import { RatingChart } from './RatingChart';

const { color } = tokens;
const CHART_MATCHES = 20;
const LISTED_MATCHES = 5;

interface HistoryRow {
  matchSlug: string;
  at: number;
  map: string | null;
  own: number | null;
  other: number | null;
  result: 'win' | 'loss' | 'draw' | null;
  eloBefore: number;
  eloAfter: number;
}

/** Green up, red down. */
function changeColor(n: number): string {
  if (n === 0) return 'inherit';
  return n > 0 ? color.live : color.ban;
}

const signed = (n: number) => (n > 0 ? `+${fmtNum(n)}` : fmtNum(n));

export function MatchmakingRatingSection({
  playerId,
  game,
}: {
  playerId: string;
  /** The game open on the profile; null when the player has only one. */
  game: string | null;
}) {
  const { t } = useTranslation();
  const [ratings, setRatings] = useState<MatchmakingRatings | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [history, setHistory] = useState<{ mode: string; matches: HistoryRow[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchMatchmakingRatings(playerId).then((r) => {
      if (!cancelled) setRatings(r);
    });
    return () => {
      cancelled = true;
    };
  }, [playerId]);

  // The mode with the most matches first; 5v5 when there is none.
  const mode =
    picked ??
    MATCHMAKING_MODES.reduce((best, m) =>
      (ratings?.ratings[m]?.games ?? 0) > (ratings?.ratings[best]?.games ?? 0) ? m : best
    );
  const known = ratings !== null;
  useEffect(() => {
    if (!known) return undefined;
    let cancelled = false;
    const query = `limit=100&mode=${encodeURIComponent(mode)}`;
    void fetch(`/api/matchmaking/players/${encodeURIComponent(playerId)}/history?${query}`, {
      credentials: 'same-origin',
    })
      .then((res) => (res.ok ? (res.json() as Promise<{ matches: HistoryRow[] }>) : null))
      .then((body) => {
        if (!cancelled) setHistory({ mode, matches: body?.matches ?? [] });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [known, mode, playerId]);

  if (!ratings || (game && game !== ratings.game)) return null;

  const rating = ratings.ratings[mode] ?? null;
  const matches = history?.mode === mode ? history.matches : [];
  const drawn = matches.filter((m) => m.result === 'draw').length;
  const lost = rating ? Math.max(0, rating.games - rating.wins - drawn) : 0;
  const chart = matches
    .slice(0, CHART_MATCHES)
    .reverse()
    .map((m) => ({ eloAfter: m.eloAfter, createdAt: m.at }));

  return (
    <Panel
      component="section"
      aria-labelledby="profile-mm-rating"
      data-testid="profile-mm-rating"
      sx={{ p: 3, flex: '999 1 420px', minWidth: 0 }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 1.5,
          flexWrap: 'wrap',
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography
            id="profile-mm-rating"
            component="h2"
            sx={{ fontSize: textSize.lg, fontWeight: 600 }}
          >
            {t('matchmaking.rating.title')}
          </Typography>
          <Typography sx={{ color: 'text.secondary', fontSize: textSize.sm }}>
            {t('matchmaking.rating.profileHint')}
          </Typography>
        </Box>
        <SegmentedControl
          label={t('matchmaking.play.mode')}
          value={mode}
          onChange={setPicked}
          testId="profile-mm-mode"
          options={MATCHMAKING_MODES.map((m) => ({ value: m, label: m }))}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 1.5, mt: 2 }}>
        <Typography
          component="span"
          data-testid="profile-mm-value"
          sx={{
            fontFamily: fontDisplay,
            fontWeight: 700,
            fontSize: rating ? '3rem' : '1.75rem',
            lineHeight: 1.1,
            letterSpacing: '-0.02em',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {rating ? fmtNum(rating.elo) : t('matchmaking.rating.none')}
        </Typography>
        <Typography component="span" sx={{ color: 'text.secondary', fontSize: textSize.sm }}>
          {rating
            ? t('matchmaking.rating.record', { won: rating.wins, lost })
            : t('matchmaking.rating.noneHint', { mode })}
        </Typography>
      </Box>
      {chart.length > 1 && (
        <Box sx={{ mt: 2 }}>
          <RatingChart history={chart} limit={CHART_MATCHES} />
        </Box>
      )}
      {matches.length > 0 && (
        <Box
          component="ul"
          aria-label={t('matchmaking.profile.history')}
          data-testid="player-mm-history"
          sx={{ listStyle: 'none', p: 0, m: 0, mt: 2 }}
        >
          {matches.slice(0, LISTED_MATCHES).map((m) => {
            const change = m.eloAfter - m.eloBefore;
            const map = m.map ? getMapDisplayName(m.map) : null;
            const score =
              m.own !== null && m.other !== null
                ? t('matchmaking.match.score', { own: m.own, other: m.other })
                : null;
            return (
              <Box component="li" key={m.matchSlug} sx={{ borderTop: `1px solid ${color.rule}` }}>
                <Box
                  component={RouterLink}
                  to={matchPagePath(m.matchSlug)}
                  data-testid={`mm-history-${m.matchSlug}`}
                  sx={{
                    display: 'flex',
                    gap: 2,
                    py: 1.25,
                    color: 'inherit',
                    textDecoration: 'none',
                    fontSize: textSize.md,
                    '&:hover': { bgcolor: color.paper3 },
                  }}
                >
                  <Box component="span" sx={{ minWidth: 52, fontWeight: 600 }}>
                    {m.result ? t(`matchmaking.profile.${m.result}`) : '–'}
                  </Box>
                  <Box component="span" sx={{ flex: 1, minWidth: 0, color: 'text.secondary' }}>
                    {map && score
                      ? t('matchmaking.match.mapScore', { map, score })
                      : (map ?? score)}
                  </Box>
                  <Box
                    component="span"
                    sx={{
                      fontWeight: 600,
                      fontVariantNumeric: 'tabular-nums',
                      color: changeColor(change),
                    }}
                  >
                    {signed(change)}
                  </Box>
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Panel>
  );
}
