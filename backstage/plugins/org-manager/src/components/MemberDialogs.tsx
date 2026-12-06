import { useEffect, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControlLabel, MenuItem, TextField,
} from '@material-ui/core';
import { Autocomplete } from '@material-ui/lab';
import { Membership, Role, UserHit } from '../api';
import { useOrg } from './data';

const ROLES: { value: Role; label: string }[] = [
  { value: 'member', label: 'Member' },
  { value: 'lead', label: 'Lead' },
  { value: 'product-owner', label: 'Product owner' },
];

function RoleFields(props: {
  role: Role; setRole(r: Role): void; canGrantRoles: boolean;
  allocation: string; setAllocation(a: string): void;
  primary: boolean; setPrimary(p: boolean): void;
}) {
  const bad = props.allocation !== '' && !(Number.isInteger(+props.allocation) && +props.allocation >= 0 && +props.allocation <= 100);
  return (
    <>
      <TextField select fullWidth margin="dense" label="Role" value={props.role}
        disabled={!props.canGrantRoles} helperText={props.canGrantRoles ? '' : 'Only a lead can grant roles'}
        onChange={e => props.setRole(e.target.value as Role)}>
        {ROLES.map(r => <MenuItem key={r.value} value={r.value}>{r.label}</MenuItem>)}
      </TextField>
      <TextField fullWidth margin="dense" label="Allocation (%)" value={props.allocation} error={bad}
        helperText={bad ? 'Whole number from 0 to 100' : 'Share of their time on this team. Leave empty for the remainder.'}
        onChange={e => props.setAllocation(e.target.value)} />
      <FormControlLabel control={<Checkbox checked={props.primary} onChange={e => props.setPrimary(e.target.checked)} />}
        label="Primary (home) team" />
    </>
  );
}

const allocOf = (s: string) => (s === '' ? undefined : Number(s));

export function AddMemberDialog({ team, canGrantRoles, onClose }: { team: string; canGrantRoles: boolean; onClose(): void }) {
  const { client, act } = useOrg();
  const [q, setQ] = useState('');
  const [options, setOptions] = useState<UserHit[]>([]);
  const [user, setUser] = useState<UserHit | null>(null);
  const [role, setRole] = useState<Role>('member');
  const [allocation, setAllocation] = useState('');
  const [primary, setPrimary] = useState(false);

  useEffect(() => {
    if (q.length < 2) return undefined;
    let live = true;
    const t = setTimeout(() => client.searchUsers(q).then(r => live && setOptions(r), () => undefined), 200);
    return () => { live = false; clearTimeout(t); };
  }, [q, client]);

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Add a member</DialogTitle>
      <DialogContent>
        <Autocomplete
          options={options} value={user} onChange={(_, v) => setUser(v)}
          onInputChange={(_, v) => setQ(v)} filterOptions={x => x}
          getOptionLabel={o => `${o.displayName} (${o.name})`}
          renderOption={o => <div><strong>{o.displayName}</strong><br /><small>{[o.title, o.department].filter(Boolean).join(' · ')}</small></div>}
          noOptionsText={q.length < 2 ? 'Type at least 2 characters' : 'No matching people'}
          renderInput={p => <TextField {...p} margin="dense" label="Person" />}
        />
        <RoleFields {...{ role, setRole, canGrantRoles, allocation, setAllocation, primary, setPrimary }} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button color="primary" variant="contained" disabled={!user}
          onClick={async () => {
            const ok = await act(() => client.addMember({
              user: user!.name, team, role, allocation: allocOf(allocation), ...(primary ? { primary: true } : {}),
            }), `Added ${user!.displayName}`);
            if (ok) onClose();
          }}>
          Add
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function EditMemberDialog({ membership, canGrantRoles, onClose }: { membership: Membership; canGrantRoles: boolean; onClose(): void }) {
  const { client, act, displayName } = useOrg();
  const [role, setRole] = useState<Role>(membership.role);
  const [allocation, setAllocation] = useState(String(membership.allocation));
  const [primary, setPrimary] = useState(membership.primary);
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Edit {displayName(membership.user)}</DialogTitle>
      <DialogContent>
        <RoleFields {...{ role, setRole, canGrantRoles, allocation, setAllocation, primary, setPrimary }} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button color="primary" variant="contained"
          onClick={async () => {
            const patch = {
              ...(role !== membership.role ? { role } : {}),
              ...(allocOf(allocation) !== undefined && Number(allocation) !== membership.allocation ? { allocation: Number(allocation) } : {}),
              ...(primary !== membership.primary ? { primary } : {}),
            };
            if (Object.keys(patch).length === 0) return onClose();
            const ok = await act(() => client.updateMember(membership.id, patch), 'Saved');
            return ok && onClose();
          }}>
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}
