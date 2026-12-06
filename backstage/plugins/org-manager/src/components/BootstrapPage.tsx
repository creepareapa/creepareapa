import { useState } from 'react';
import {
  Box, Button, Checkbox, Chip, Grid, MenuItem, TextField, Typography,
} from '@material-ui/core';
import {
  Content, ContentHeader, InfoCard, Progress, Table, TableColumn, WarningPanel,
} from '@backstage/core-components';
import { Draft, DraftGroup, GroupType, StoredDraft } from '../api';
import { useLoad, useOrg } from './data';
import { PersonPicker } from './PersonPicker';

const TYPES: GroupType[] = ['organization', 'product-group', 'product', 'team', 'profession'];

/** Admin-only: review a proposal built from the directory's manager graph, then apply it. */
export function BootstrapPage() {
  const { view, client, act } = useOrg();
  const latest = useLoad(() => client.listDrafts(), [view]);
  const [minReports, setMinReports] = useState('4');
  const [open, setOpen] = useState<StoredDraft>();
  const [dirty, setDirty] = useState(false);

  if (!view.admin) return <Content><WarningPanel title="Only org admins can use the bootstrap" /></Content>;
  if (latest.error) return <Content><WarningPanel title="Could not load drafts" message={latest.error.message} /></Content>;
  if (!latest.value) return <Progress />;

  const current = open ?? latest.value.find(d => d.status === 'draft');
  const load = async (id: number) => { setOpen(await client.getDraft(id)); setDirty(false); };

  if (!current) {
    return (
      <Content>
        <ContentHeader title="Bootstrap from the directory"
          description="Propose teams, products and professions from the manager graph in AD. Nothing is created until you review the proposal and apply it." />
        <InfoCard>
          <Box display="flex" alignItems="center" style={{ gap: 16 }}>
            <TextField label="Minimum direct reports for a team" value={minReports} onChange={e => setMinReports(e.target.value)} style={{ width: 280 }} />
            <Button variant="contained" color="primary" data-testid="generate-draft"
              onClick={async () => {
                const ok = await act(async () => { const d = await client.generateDraft({ minReports: Number(minReports) || 4 }); await load(d.id); }, 'Proposal ready for review');
                if (ok) latest.refresh();
              }}>
              Generate proposal
            </Button>
          </Box>
        </InfoCard>
      </Content>
    );
  }

  const draft = current.draft;
  const set = (next: Draft) => { setOpen({ ...current, draft: next }); setDirty(true); };
  const patch = (name: string, p: Partial<DraftGroup>) =>
    set({ ...draft, groups: draft.groups.map(g => (g.name === name ? { ...g, ...p } : g)) });
  const existing = view.groups.filter(g => !g.archived && g.type !== 'profession');
  const parents = [...draft.groups.filter(g => g.type !== 'team' && g.type !== 'profession').map(g => ({ name: g.name, label: g.displayName })),
    ...existing.map(g => ({ name: g.name, label: g.displayName ?? g.name }))];
  const count = (team: string) => draft.members.filter(m => m.team === team).length;
  const problems = current.problems ?? [];

  const cols: TableColumn<DraftGroup>[] = [
    { title: 'Use', render: g => <Checkbox checked={g.include} onChange={e => patch(g.name, { include: e.target.checked })} /> },
    { title: 'Name', render: g => <TextField value={g.displayName} onChange={e => patch(g.name, { displayName: e.target.value })} /> },
    {
      title: 'Type', render: g => (
        <TextField select value={g.type} onChange={e => patch(g.name, { type: e.target.value as GroupType })}>
          {TYPES.map(t => <MenuItem key={t} value={t}>{t}</MenuItem>)}
        </TextField>
      ),
    },
    {
      title: 'Under', render: g => g.type === 'organization' ? <small>root</small> : (
        <TextField select value={g.parent ?? ''} onChange={e => patch(g.name, { parent: e.target.value })} style={{ minWidth: 160 }}>
          {parents.filter(p => p.name !== g.name).map(p => <MenuItem key={p.name} value={p.name}>{p.label}</MenuItem>)}
        </TextField>
      ),
    },
    {
      title: 'Lead / head', field: 'lead',
      render: g => (
        <Box minWidth={220}>
          {g.lead ? <Chip size="small" label={`${g.type === 'profession' ? 'head' : 'lead'}: ${g.lead}`} onDelete={() => patch(g.name, { lead: undefined })} />
            : <Chip size="small" color="secondary" label={g.type === 'profession' ? 'choose a head' : 'choose a lead'} />}
          {!g.lead && <PersonPicker label="Person" value={null} onChange={u => u && patch(g.name, { lead: u.name })} />}
        </Box>
      ),
    },
    { title: 'People', render: g => count(g.name) },
  ];

  return (
    <Content>
      <ContentHeader title="Bootstrap from the directory"
        description="A proposal built only from who reports to whom and job titles. Rename, retype, re-parent, pick leads and heads, or untick what you do not want. Nothing exists until you apply it." />
      <Grid container spacing={3}>
        {problems.length > 0 && (
          <Grid item xs={12}>
            <WarningPanel title={`${problems.length} thing${problems.length > 1 ? 's' : ''} to fix before applying`}>
              {problems.slice(0, 8).map(p => <div key={p}>{p}</div>)}
            </WarningPanel>
          </Grid>
        )}
        <Grid item xs={12}>
          <Table title={`Proposed groups (${draft.groups.filter(g => g.include).length} of ${draft.groups.length})`}
            options={{ paging: false, search: true, padding: 'dense' }} columns={cols} data={draft.groups} />
        </Grid>
        <Grid item xs={12} md={6}>
          <InfoCard title={`Not placed in a team (${draft.unassigned.length})`}>
            <Typography variant="body2" color="textSecondary" gutterBottom>
              People whose manager has too few reports. They will choose a team themselves at first login.
            </Typography>
            {draft.unassigned.slice(0, 60).map(u => <Chip key={u} size="small" label={u} style={{ margin: 2 }} />)}
          </InfoCard>
        </Grid>
        <Grid item xs={12} md={6}>
          <InfoCard title={`No profession proposed (${draft.unclassified.length})`}>
            <Typography variant="body2" color="textSecondary" gutterBottom>Job title shared by too few people.</Typography>
            {draft.unclassified.slice(0, 60).map(u => <Chip key={u} size="small" label={u} style={{ margin: 2 }} />)}
          </InfoCard>
        </Grid>
        <Grid item xs={12}>
          <Box display="flex" style={{ gap: 12 }}>
            <Button variant="contained" color="primary" data-testid="apply-draft" disabled={problems.length > 0 && !dirty}
              onClick={async () => {
                const ok = await act(async () => { await client.saveDraft(current.id, draft); await client.applyDraft(current.id); }, 'Structure created');
                if (ok) { setOpen(undefined); latest.refresh(); } else { await load(current.id); }
              }}>
              Apply
            </Button>
            <Button disabled={!dirty} onClick={async () => { if (await act(() => client.saveDraft(current.id, draft), 'Saved')) await load(current.id); }}>Save</Button>
            <Button onClick={async () => { if (await act(() => client.discardDraft(current.id), 'Discarded')) { setOpen(undefined); latest.refresh(); } }}>Discard</Button>
          </Box>
        </Grid>
      </Grid>
    </Content>
  );
}
