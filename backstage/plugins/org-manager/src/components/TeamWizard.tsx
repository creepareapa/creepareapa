import { useState } from 'react';
import {
  Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, TextField, Typography,
} from '@material-ui/core';
import { UserHit } from '../api';
import { useOrg } from './data';
import { PersonPicker } from './PersonPicker';

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

/**
 * Create a team (lead of the product / admin) or ask for one (everyone else).
 * A team is always created together with its lead, never empty.
 */
export function TeamWizard({ parent, onClose }: { parent?: string; onClose(): void }) {
  const { view, client, act } = useOrg();
  const products = view.groups.filter(g => (g.type === 'product' || g.type === 'product-group') && !g.archived);
  const [parentName, setParentName] = useState(parent ?? '');
  const [displayName, setDisplayName] = useState('');
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [reason, setReason] = useState('');
  const [lead, setLead] = useState<UserHit | null>(null);
  const [first, setFirst] = useState<UserHit | null>(null);
  const [members, setMembers] = useState<UserHit[]>([]);

  const id = touched ? name : slug(displayName);
  const direct = !!view.canManage[parentName];
  const ready = !!id && !!displayName && !!parentName && !!lead;

  const submit = async () => {
    const base = { name: id, displayName, parent: parentName, ...(description ? { description } : {}) };
    const ok = direct
      ? await act(() => client.createTeam({ ...base, lead: lead!.name, members: members.map(m => m.name) }), `Created ${displayName}`)
      : await act(() => client.requestTeam({ ...base, proposedLead: lead!.name, ...(reason ? { reason } : {}) }), 'Request sent: the product lead will review it');
    if (ok) onClose();
  };

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{direct ? 'New team' : 'Request a new team'}</DialogTitle>
      <DialogContent>
        <TextField select fullWidth margin="dense" label="Product" value={parentName} onChange={e => setParentName(e.target.value)}
          helperText={parentName && !direct ? 'You do not lead this product, so the request goes to its lead for approval.' : ''}>
          {products.map(p => <MenuItem key={p.name} value={p.name}>{p.displayName ?? p.name}</MenuItem>)}
        </TextField>
        <TextField fullWidth margin="dense" label="Team name" value={displayName} onChange={e => setDisplayName(e.target.value)} />
        <TextField fullWidth margin="dense" label="Identifier" value={id}
          helperText="Lowercase letters, digits and dashes. Used in URLs and catalog refs."
          onChange={e => { setTouched(true); setName(slug(e.target.value)); }} />
        <PersonPicker label={direct ? 'Team lead' : 'Proposed team lead'} value={lead} onChange={setLead}
          helperText="Every team starts with a lead." />
        <TextField fullWidth margin="dense" multiline label="What does the team do? (optional)" value={description} onChange={e => setDescription(e.target.value)} />
        {direct ? (
          <>
            <Typography variant="subtitle2" style={{ marginTop: 12 }}>First members (optional)</Typography>
            <PersonPicker label="Add a person" value={first} onChange={u => { if (u && !members.some(m => m.name === u.name) && u.name !== lead?.name) setMembers([...members, u]); setFirst(null); }} />
            {members.map(m => (
              <Button key={m.name} size="small" onClick={() => setMembers(members.filter(x => x !== m))}>{m.displayName} ✕</Button>
            ))}
          </>
        ) : (
          <TextField fullWidth margin="dense" multiline label="Why is it needed?" value={reason} onChange={e => setReason(e.target.value)} />
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button color="primary" variant="contained" disabled={!ready} onClick={submit}>
          {direct ? 'Create team' : 'Send request'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
