/** A short number field with its unit after it: "20 seconds". */
import { Box, TextField, Typography } from '@mui/material';

export function UnitInput({
  label,
  unit,
  value,
  onChange,
  onCommit,
  min,
  max,
  step,
  placeholder,
  disabled = false,
  testId,
}: {
  /** For screen readers: the row's title names the field on screen. */
  label: string;
  unit?: string;
  value: string;
  onChange: (value: string) => void;
  /** Left the field, or pressed Enter. */
  onCommit?: () => void;
  min: number;
  max: number;
  step?: number | 'any';
  placeholder?: string;
  disabled?: boolean;
  testId?: string;
}) {
  const n = Number(value);
  const wrong =
    value !== '' && (!Number.isFinite(n) || n < min || n > max || (!step && !Number.isInteger(n)));
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <TextField
        size="small"
        type="number"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        error={wrong}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onCommit?.();
        }}
        slotProps={{
          htmlInput: { min, max, step, 'aria-label': label, 'data-testid': testId },
        }}
        sx={{ width: 92 }}
      />
      {unit && (
        <Typography component="span" variant="body2" color="text.secondary">
          {unit}
        </Typography>
      )}
    </Box>
  );
}
