import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  Box,
  CircularProgress,
  IconButton,
  Typography,
} from '@mui/material';
import { TrashIcon, XIcon } from '@phosphor-icons/react';
import { api } from '../../utils/api';
import { isInvalidDiscordIdInput, normalizeDiscordId } from '../../utils/discordId';
import { useSnackbar } from '../../contexts/SnackbarContext';
import ConfirmDialog from './ConfirmDialog';
import { PlayerAvatar } from '../player/PlayerAvatar';
import type { PlayerDetail } from '../../types/api.types';
import { useTranslation } from 'react-i18next';
import { MatchmakingRatingCheckbox } from './MatchmakingRatingCheckbox';
import { isSteamId64, useGameAccounts } from '../../hooks/useGameAccounts';
import { SwitchRow } from '../../components/common/ui';

interface PlayerModalProps {
  open: boolean;
  player: PlayerDetail | null;
  onClose: () => void;
  onSave: () => void;
  onDelete: (playerId: string) => void;
}

export default function PlayerModal({ open, player, onClose, onSave, onDelete }: PlayerModalProps) {
  const { t } = useTranslation();
  const { showSuccess, showError, showWarning } = useSnackbar();
  const [steamId, setSteamId] = useState('');
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState('');
  const [elo, setElo] = useState<number | ''>('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [forMatchmaking, setForMatchmaking] = useState(false);
  const [discordId, setDiscordId] = useState('');
  // Game accounts other than Steam (Epic Games, ...): provider -> id, as typed and as stored.
  const [accounts, setAccounts] = useState<Record<string, string>>({});
  const [storedAccounts, setStoredAccounts] = useState<
    Record<string, { externalId: string; verified: boolean }>
  >({});
  const gameAccounts = useGameAccounts();

  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmEloUpdateOpen, setConfirmEloUpdateOpen] = useState(false);
  const [pendingElo, setPendingElo] = useState<number | ''>('');

  const isEditing = !!player;
  // The Steam field is for games that use Steam (CS2), or a player who is a Steam player.
  const showSteam = gameAccounts.steam || isSteamId64(player?.id);
  const steamGames =
    (gameAccounts.accounts ?? [])
      .find((a) => a.provider === 'steam')
      ?.games.map((g) => g.name)
      .join(', ') || 'Steam games';
  const originalElo = player?.currentElo ?? null;
  const discordIdInvalid = isInvalidDiscordIdInput(discordId);

  useEffect(() => {
    setForMatchmaking(false);
    setAccounts({});
    setStoredAccounts({});
    if (player && open) {
      void api
        .get<{ accounts?: { provider: string; externalId: string; verified: boolean }[] }>(
          `/api/players/${encodeURIComponent(player.id)}/accounts`
        )
        .then((r) => {
          const stored = Object.fromEntries(
            (r.accounts ?? []).map((a) => [
              a.provider,
              { externalId: a.externalId, verified: a.verified },
            ])
          );
          setStoredAccounts(stored);
          setAccounts(
            Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v.externalId]))
          );
        })
        .catch(() => undefined);
    }
  }, [player, open]);

  useEffect(() => {
    if (player) {
      setSteamId(player.id);
      setName(player.name);
      setAvatar(player.avatar || '');
      setElo(player.currentElo);
      setPendingElo('');
      setIsAdmin(Boolean(player.isAdmin));
      setDiscordId(player.discordId ?? '');
    } else {
      resetForm();
    }
  }, [player, open]);

  const resetForm = () => {
    setSteamId('');
    setName('');
    setAvatar('');
    setElo('');
    setIsAdmin(false);
    setDiscordId('');
    setError('');
  };

  const handleResolveSteam = async () => {
    if (!steamId.trim()) {
      setError(t('playerModal.errors.steamLookupEmpty'));
      return;
    }

    setResolving(true);
    setError('');

    try {
      const response: {
        success: boolean;
        player?: { steamId: string; name: string; avatar?: string };
      } = await api.post('/api/steam/resolve', {
        input: steamId.trim(),
      });

      if (response.player) {
        setSteamId(response.player.steamId);
        setName(response.player.name);
        if (response.player.avatar) {
          setAvatar(response.player.avatar);
        }
        setError('');
      }
    } catch (err) {
      const error = err as Error;
      // If Steam API not available or resolution failed, allow manual entry
      if (error.message?.includes('Steam API is not configured')) {
        setError(t('playerModal.errors.steamApiNotConfigured'));
      } else {
        setError(t('playerModal.errors.steamResolveFailed'));
      }
    } finally {
      setResolving(false);
    }
  };

  const handleSave = async () => {
    if (!name.trim()) {
      showWarning(t('playerModal.errors.nameRequired'));
      return;
    }

    if (discordIdInvalid) {
      showWarning(t('discordId.helperInvalid'));
      return;
    }

    // Check if ELO is being changed for an existing player
    if (isEditing && originalElo !== null && elo !== '' && Number(elo) !== originalElo) {
      setPendingElo(elo);
      setConfirmEloUpdateOpen(true);
      return;
    }

    await performSave();
  };

  const handleDialogClose = (
    _event: React.SyntheticEvent | Event,
    reason: 'backdropClick' | 'escapeKeyDown'
  ) => {
    // Prevent accidental closes via backdrop or ESC; require explicit Cancel/X.
    if (reason === 'backdropClick' || reason === 'escapeKeyDown') {
      return;
    }
    onClose();
  };

  const performSave = async () => {
    setSaving(true);
    setError('');

    try {
      const normalizedDiscordId = normalizeDiscordId(discordId) ?? null;
      // Only send the Discord ID when the admin actually changed it, as
      // TeamModal does. The modal is opened from a list that may be minutes
      // old; if the player has since set (or removed) their own ID, echoing
      // the stale value back on a name-only save would silently overwrite
      // their edit. An absent key leaves the stored value alone on the server.
      // On create, a blank field is simply omitted.
      const originalDiscordId = isEditing ? (normalizeDiscordId(player.discordId) ?? null) : null;
      const discordIdChanged = normalizedDiscordId !== originalDiscordId;
      // Only the accounts the admin changed: a cleared one is null.
      const changedAccounts = Object.fromEntries(
        Object.entries(accounts)
          .filter(
            ([provider, value]) => value.trim() !== (storedAccounts[provider]?.externalId ?? '')
          )
          .map(([provider, value]) => [provider, value.trim() || null])
      );
      const payload = {
        ...(Object.keys(changedAccounts).length > 0 ? { accounts: changedAccounts } : {}),
        // Steam is optional: leave it empty and the server makes an account id.
        ...(steamId.trim() ? { id: steamId.trim() } : {}),
        name: name.trim(),
        avatar: avatar.trim() || undefined,
        elo: elo !== '' ? Number(elo) : undefined,
        ...(isEditing && forMatchmaking && elo !== '' ? { matchmakingElo: Number(elo) } : {}),
        isAdmin,
        // A value sets it; clearing the field on an existing player sends null
        // so the stored ID is removed.
        ...(discordIdChanged ? { discordId: normalizedDiscordId } : {}),
      };

      if (isEditing) {
        await api.put(`/api/players/${player.id}`, payload);
        showSuccess(t('playerModal.success.playerUpdated'));
      } else {
        await api.post('/api/players', payload);
        showSuccess(t('playerModal.success.playerCreated'));
      }

      onSave();
      onClose();
      resetForm();
      setConfirmEloUpdateOpen(false);
      setPendingElo('');
    } catch (err) {
      const error = err as Error;
      const errorMessage = error.message || t('playerModal.errors.saveFailed');
      setError(errorMessage);
      showError(errorMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleEloUpdateConfirm = async () => {
    setConfirmEloUpdateOpen(false);
    await performSave();
  };

  const handleEloUpdateCancel = () => {
    setConfirmEloUpdateOpen(false);
    setPendingElo('');
    // Reset ELO to original value
    if (player) {
      setElo(player.currentElo);
    }
  };

  const handleDeleteClick = () => {
    setConfirmDeleteOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!player) return;
    setConfirmDeleteOpen(false);
    onDelete(player.id);
    onClose();
    resetForm();
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={handleDialogClose}
        maxWidth="sm"
        fullWidth
        data-testid="player-modal"
        disableEscapeKeyDown
      >
        <DialogTitle>
          <Box display="flex" justifyContent="space-between" alignItems="center">
            <Typography variant="h6">
              {isEditing ? t('playerModal.titleEdit') : t('playerModal.titleCreate')}
            </Typography>
            <IconButton size="small" onClick={onClose}>
              <XIcon />
            </IconButton>
          </Box>
        </DialogTitle>
        <DialogContent>
          <Box display="flex" flexDirection="column" gap={2} mt={1}>
            {showSteam && (
              <TextField
                label={t('playerModal.steamLabel')}
                value={steamId}
                onChange={(e) => setSteamId(e.target.value)}
                disabled={isEditing || resolving}
                fullWidth
                error={!!error}
                slotProps={{
                  htmlInput: { 'data-testid': 'player-steam-id-input' },
                }}
                helperText={
                  error ||
                  (isEditing
                    ? t('playerModal.steamHelperEditing')
                    : t('playerModal.steamHelperNew', { games: steamGames }))
                }
              />
            )}

            {showSteam && !isEditing && (
              <Button
                variant="outlined"
                onClick={handleResolveSteam}
                disabled={resolving || !steamId.trim()}
                startIcon={resolving ? <CircularProgress size={16} /> : undefined}
              >
                {resolving ? t('playerModal.resolving') : t('playerModal.resolveSteam')}
              </Button>
            )}

            {avatar && (
              <Box display="flex" alignItems="center" gap={2}>
                <PlayerAvatar
                  id={steamId || player?.id || 'unknown'}
                  name={name || player?.name || t('playerModal.playerNamePlaceholder')}
                  avatarUrl={avatar}
                  size={48}
                />
              </Box>
            )}

            {gameAccounts.others.map((account) => {
              const stored = storedAccounts[account.provider];
              return (
                <TextField
                  key={account.provider}
                  label={t('playerModal.accountLabel', { account: account.label })}
                  value={accounts[account.provider] ?? ''}
                  onChange={(e) =>
                    setAccounts((prev) => ({ ...prev, [account.provider]: e.target.value }))
                  }
                  disabled={!!stored?.verified}
                  fullWidth
                  helperText={
                    stored?.verified
                      ? t('playerModal.accountVerified', { account: account.label })
                      : t('playerModal.accountHelper', {
                          account: account.label,
                          games: account.games.map((g) => g.name).join(', '),
                        })
                  }
                  slotProps={{
                    htmlInput: { 'data-testid': `player-account-${account.provider}-input` },
                  }}
                />
              );
            })}

            <TextField
              label={t('playerModal.playerNameLabel')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              fullWidth
              required
              disabled={resolving}
              slotProps={{
                htmlInput: { 'data-testid': 'player-name-input' },
              }}
            />

            <TextField
              label={t('playerPage.tournamentRating.title')}
              type="number"
              value={elo}
              onChange={(e) => setElo(e.target.value === '' ? '' : Number(e.target.value))}
              fullWidth
              slotProps={{
                htmlInput: { 'data-testid': 'player-elo-input' },
              }}
              helperText={isEditing ? t('playerModal.ratingHelper') : t('playerModal.eloHelperNew')}
            />

            {isEditing && (
              <MatchmakingRatingCheckbox
                playerId={player.id}
                rating={elo}
                checked={forMatchmaking}
                onChange={setForMatchmaking}
              />
            )}

            <TextField
              label={t('discordId.labelOptional')}
              value={discordId}
              onChange={(e) => setDiscordId(e.target.value)}
              placeholder={t('discordId.placeholder')}
              fullWidth
              error={discordIdInvalid}
              helperText={
                discordIdInvalid ? t('discordId.helperInvalid') : t('playerModal.discordIdHelper')
              }
              slotProps={{
                htmlInput: { inputMode: 'numeric', 'data-testid': 'player-discord-id-input' },
              }}
            />

            <SwitchRow
              label={t('playerModal.isAdminLabel')}
              checked={isAdmin}
              onChange={(e) => setIsAdmin(e.target.checked)}
            />

            {isEditing && (
              <Box>
                <Typography variant="body2" color="text.secondary" gutterBottom>
                  {t('playerModal.currentElo', { value: player.currentElo })}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  {t('playerModal.startingElo', { value: player.startingElo })}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  {t('playerModal.matchesPlayed', { count: player.matchCount })}
                </Typography>
              </Box>
            )}
          </Box>
        </DialogContent>
        <DialogActions>
          {isEditing && (
            <Button
              color="error"
              startIcon={<TrashIcon />}
              onClick={handleDeleteClick}
              disabled={saving}
            >
              {t('playerModal.buttons.delete')}
            </Button>
          )}
          <Box sx={{ flexGrow: 1 }} />
          <Button onClick={onClose} disabled={saving}>
            {t('playerModal.buttons.cancel')}
          </Button>
          <Button
            data-testid="player-save-button"
            variant="contained"
            onClick={handleSave}
            disabled={saving || resolving || discordIdInvalid}
            startIcon={saving ? <CircularProgress size={20} color="inherit" /> : undefined}
            sx={{
              ...(!name.trim() &&
                !saving &&
                !resolving && {
                  bgcolor: 'action.disabledBackground',
                  color: 'action.disabled',
                  '&:hover': {
                    bgcolor: 'action.disabledBackground',
                  },
                }),
            }}
          >
            {saving
              ? t('playerModal.buttons.saving')
              : isEditing
                ? t('playerModal.buttons.save')
                : t('playerModal.buttons.create')}
          </Button>
        </DialogActions>
      </Dialog>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t('playerModal.confirmDelete.title')}
        message={t('playerModal.confirmDelete.message', { name: player?.name })}
        onConfirm={handleDeleteConfirm}
        onCancel={() => setConfirmDeleteOpen(false)}
      />

      <ConfirmDialog
        open={confirmEloUpdateOpen}
        title={t('playerModal.confirmEloUpdate.title')}
        message={t('playerModal.confirmEloUpdate.message', {
          from: originalElo,
          to: pendingElo,
        })}
        onConfirm={handleEloUpdateConfirm}
        onCancel={handleEloUpdateCancel}
      />
    </>
  );
}
