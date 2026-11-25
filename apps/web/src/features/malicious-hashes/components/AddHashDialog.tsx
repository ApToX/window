import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import { useState, type FormEvent } from 'react';
import { HASH_PATTERN, MAX_HASH_DESCRIPTION_LENGTH } from '@window/contracts';
import { MONOSPACE } from '../../../shared/styles';
import { useNotify } from '../../../shared/notifications/useNotify';
import { useAddMaliciousHash } from '../hooks';

interface AddHashDialogProps {
  open: boolean;
  onClose: () => void;
}

export function AddHashDialog({ open, onClose }: AddHashDialogProps) {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      {/* Remounted on every open, so the form starts empty. */}
      {open && <AddHashForm onClose={onClose} />}
    </Dialog>
  );
}

function AddHashForm({ onClose }: { onClose: () => void }) {
  const [hash, setHash] = useState('');
  const [description, setDescription] = useState('');
  const [touched, setTouched] = useState(false);
  const add = useAddMaliciousHash();
  const notify = useNotify();

  const value = hash.trim();
  const invalid = !HASH_PATTERN.test(value);

  function submit(event: FormEvent): void {
    event.preventDefault();
    setTouched(true);
    if (invalid) {
      return;
    }
    add.mutate(
      { hash: value, description: description.trim() || undefined },
      {
        onSuccess: () => {
          notify('Hash added to the malicious list. New scans are checked against it.');
          onClose();
        },
      },
    );
  }

  return (
    <form onSubmit={submit} noValidate>
      <DialogTitle>Add malicious hash</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {add.isError && <Alert severity="error">{add.error.message}</Alert>}
          <TextField
            label="Hash"
            value={hash}
            onChange={(event) => setHash(event.target.value)}
            onBlur={() => setTouched(true)}
            error={touched && invalid}
            helperText="Hex digest of 32, 40, 56, 64, 96 or 128 characters (MD5 to SHA-512). An existing hash gets its description updated."
            required
            autoFocus
            fullWidth
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: MONOSPACE } } }}
          />
          <TextField
            label="Description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            multiline
            minRows={2}
            fullWidth
            slotProps={{ htmlInput: { maxLength: MAX_HASH_DESCRIPTION_LENGTH } }}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="contained" loading={add.isPending}>
          Add hash
        </Button>
      </DialogActions>
    </form>
  );
}
