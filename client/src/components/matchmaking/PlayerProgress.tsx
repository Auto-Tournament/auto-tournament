/**
 * A player's matchmaking level and commends on their profile (the rating and
 * its matches are in player/profile/MatchmakingRatingSection). Nothing while matchmaking is off (the API answers 404) or
 * before their first match.
 */
import { useEffect, useState } from 'react';
import { Box, Chip, LinearProgress, Stack, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { Panel } from '../common/ui';
import { COMMEND_ICONS } from './commendIcons';

interface Progress {
  level: number;
  totalXp: number;
  intoLevel: number;
  forNext: number;
  thumbsUp: number;
  positivePercent: number | null;
  topTags: Array<{ tag: string; count: number }>;
  /** Only for the player and admins. */
  thumbsDown?: number;
  downTags?: Array<{ tag: string; count: number }>;
}

function CommendChip({
  tag,
  count,
  negative = false,
}: {
  tag: string;
  count: number;
  negative?: boolean;
}) {
  const { t } = useTranslation();
  const Icon = COMMEND_ICONS[tag];
  return (
    <Chip
      size="small"
      variant="outlined"
      color={negative ? 'error' : 'default'}
      icon={Icon ? <Icon size={16} aria-hidden /> : undefined}
      label={`${t(`matchmaking.profile.tag.${tag}`, { defaultValue: tag })} · ${count}`}
      data-testid={`player-progress-tag-${tag}`}
    />
  );
}

export function PlayerProgress({ playerId }: { playerId: string }) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<Progress | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/matchmaking/players/${encodeURIComponent(playerId)}/progress`, {
      credentials: 'same-origin',
    })
      .then((res) => (res.ok ? (res.json() as Promise<{ progress: Progress }>) : null))
      .then((body) => {
        if (!cancelled) setProgress(body?.progress ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [playerId]);

  if (!progress || (progress.totalXp === 0 && !progress.thumbsUp && !progress.thumbsDown))
    return null;

  return (
    <Panel sx={{ p: 2.5, mt: 3 }} data-testid="player-progress">
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={3} alignItems={{ sm: 'center' }}>
        <Box sx={{ minWidth: 180 }}>
          <Typography sx={{ fontWeight: 700 }}>
            {t('matchmaking.profile.level', { level: progress.level })}
          </Typography>
          <LinearProgress
            variant="determinate"
            value={(progress.intoLevel / progress.forNext) * 100}
            aria-label={t('matchmaking.result.levelProgress', {
              into: progress.intoLevel,
              next: progress.forNext,
            })}
            sx={{ height: 6, borderRadius: 3, my: 0.5 }}
          />
          <Typography variant="caption" color="text.secondary">
            {t('matchmaking.profile.xp', { xp: progress.totalXp })}
          </Typography>
        </Box>
        <Stack spacing={1} sx={{ minWidth: 0 }}>
          {progress.positivePercent !== null && (
            <Typography sx={{ fontWeight: 600 }} data-testid="player-progress-percent">
              {t('matchmaking.profile.positivePercent', { percent: progress.positivePercent })}
            </Typography>
          )}
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {progress.topTags.map((tag) => (
              <CommendChip key={tag.tag} {...tag} />
            ))}
          </Stack>
          {!!progress.downTags?.length && (
            <>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                {progress.downTags.map((tag) => (
                  <CommendChip key={tag.tag} {...tag} negative />
                ))}
              </Stack>
              <Typography variant="caption" color="text.secondary">
                {t('matchmaking.profile.negativesPrivate')}
              </Typography>
            </>
          )}
        </Stack>
      </Stack>
    </Panel>
  );
}
