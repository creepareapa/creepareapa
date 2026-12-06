import { useState } from 'react';
import {
  Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, TextField,
} from '@material-ui/core';
import { Group, GroupType } from '../api';

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

const TYPES: { value: GroupType; label: string }[] = [
  { value: 'product-group', label: 'Product group' },
  { value: 'product', label: 'Product' },
  { value: 'team', label: 'Team' },
  { value: 'guild', label: 'Guild' },
];

export function GroupDialog({
  parent, onClose, onSubmit,
}: { parent: string; onClose(): void; onSubmit(g: Group): void }) {
  const [displayName, setDisplayName] = useState('');
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const [type, setType] = useState<GroupType>('team');
  const [description, setDescription] = useState('');
  const id = touched ? name : slug(displayName);
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Add a group under “{parent}”</DialogTitle>
      <DialogContent>
        <TextField select fullWidth margin="dense" label="Type" value={type} onChange={e => setType(e.target.value as GroupType)}>
          {TYPES.map(t => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
        </TextField>
        <TextField fullWidth margin="dense" label="Display name" value={displayName} onChange={e => setDisplayName(e.target.value)} />
        <TextField
          fullWidth margin="dense" label="Identifier" value={id}
          helperText="Lowercase letters, digits and dashes. Used in URLs and catalog refs."
          onChange={e => { setTouched(true); setName(slug(e.target.value)); }}
        />
        <TextField fullWidth margin="dense" multiline label="Description (optional)" value={description} onChange={e => setDescription(e.target.value)} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button color="primary" variant="contained" disabled={!id || !displayName}
          onClick={() => onSubmit({ name: id, type, displayName, parent, ...(description ? { description } : {}) })}>
          Create
        </Button>
      </DialogActions>
    </Dialog>
  );
}
