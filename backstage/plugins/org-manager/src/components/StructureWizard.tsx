import { useState } from 'react';
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from '@material-ui/core';
import { GroupType, UserHit } from '../api';
import { useOrg } from './data';
import { PersonPicker } from './PersonPicker';

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

export type StructureKind = Extract<GroupType, 'product-group' | 'product' | 'profession'>;

const COPY: Record<StructureKind, { noun: string; lead: string }> = {
  'product-group': { noun: 'product group', lead: 'Lead of the product group' },
  product: { noun: 'product', lead: 'Lead of the product' },
  profession: { noun: 'profession', lead: 'Head of the profession' },
};

/**
 * New product group / product / profession. Each starts with its lead (or head), never
 * ownerless. Professions are admin-only to create; everyone else suggests one.
 */
export function StructureWizard({ kind, parent, onClose }: { kind: StructureKind; parent: string; onClose(): void }) {
  const { view, client, act } = useOrg();
  const suggest = kind === 'profession' && !view.admin;
  const { noun, lead: leadLabel } = COPY[kind];
  const [displayName, setDisplayName] = useState('');
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [reason, setReason] = useState('');
  const [lead, setLead] = useState<UserHit | null>(null);
  const id = touched ? name : slug(displayName);
  const parentName = view.groups.find(g => g.name === parent)?.displayName ?? parent;

  const submit = async () => {
    const base = { name: id, displayName, parent, ...(description ? { description } : {}) };
    const ok = suggest
      ? await act(() => client.requestProfessionGroup({ ...base, proposedLead: lead!.name, ...(reason ? { reason } : {}) }),
          'Suggestion sent: an org admin will review it')
      : await act(() => client.createGroup({ ...base, type: kind, lead: lead!.name }), `Created ${displayName}`);
    if (ok) onClose();
  };

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{suggest ? 'Suggest a profession' : `New ${noun}`} <small>in {parentName}</small></DialogTitle>
      <DialogContent>
        <TextField fullWidth margin="dense" label="Name" value={displayName} onChange={e => setDisplayName(e.target.value)} />
        <TextField fullWidth margin="dense" label="Identifier" value={id}
          helperText="Lowercase letters, digits and dashes. Used in URLs and catalog refs."
          onChange={e => { setTouched(true); setName(slug(e.target.value)); }} />
        <PersonPicker label={suggest ? `Proposed ${leadLabel.toLowerCase()}` : leadLabel} value={lead} onChange={setLead}
          helperText={`Every ${noun} starts with ${kind === 'profession' ? 'a head' : 'a lead'}.`} />
        <TextField fullWidth margin="dense" multiline label="Description (optional)" value={description} onChange={e => setDescription(e.target.value)} />
        {suggest && <TextField fullWidth margin="dense" multiline label="Why is it needed?" value={reason} onChange={e => setReason(e.target.value)} />}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button color="primary" variant="contained" disabled={!id || !displayName || !lead} onClick={submit}>
          {suggest ? 'Send suggestion' : `Create ${noun}`}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
