import { useState } from 'react';
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, TextField, Typography,
} from '@material-ui/core';
import { Content, ContentHeader, InfoCard, Link, Progress, Table, TableColumn, WarningPanel } from '@backstage/core-components';
import { OrgException, UserHit } from '../api';
import { useLoad, useOrg } from './data';
import { PersonPicker } from './PersonPicker';

const LABEL: Record<string, string> = {
  'no-team': 'No team', 'no-profession': 'No profession', 'team-no-lead': 'Team without lead',
  'group-no-lead': 'Group without lead', 'profession-no-head': 'Profession without head',
  'leaver-membership': 'Leaver still on a team', 'leaver-ended': 'Leaver removed',
  'manager-changed': 'Manager changed', 'team-manager-mismatch': 'Team vs manager',
  'title-profession-mismatch': 'Title vs profession', 'owner-missing': 'Ownership',
  'leaver-cap-exceeded': 'Leaver clean-up paused', 'multiple-professions': 'Several professions', 'allocation-over': 'Over-allocated', 'allocation-under': 'Under-allocated',
};
const SEV: Record<string, 'default' | 'primary' | 'secondary'> = { error: 'secondary', warning: 'primary', info: 'default' };

function Tile({ label, value, bad }: { label: string; value: string | number; bad?: boolean }) {
  return (
    <Grid item xs={6} md={3}>
      <InfoCard>
        <div style={{ textAlign: 'center' }} data-testid={`tile-${label}`}>
          <div style={{ fontSize: 32, fontWeight: 600, lineHeight: 1.1, color: bad ? '#c62828' : undefined }}>{value}</div>
          <Typography color="textSecondary">{label}</Typography>
        </div>
      </InfoCard>
    </Grid>
  );
}

export function HealthPage() {
  const { view, client, act } = useOrg();
  const health = useLoad(() => client.getHealth(), [view]);
  const [code, setCode] = useState('');
  const [severity, setSeverity] = useState('');
  const items = useLoad(() => client.listExceptions('open'), [view]);
  const [assigning, setAssigning] = useState<OrgException>();
  const [dismissing, setDismissing] = useState<OrgException>();
  const [approving, setApproving] = useState<OrgException>();
  const [who, setWho] = useState<UserHit | null>(null);
  const [reason, setReason] = useState('');

  if (health.error) return <Content><WarningPanel title="Could not load health" message={health.error.message} /></Content>;
  if (!health.value || !items.value) return <Progress />;
  const h = health.value;
  const rows = items.value.filter(e => (!code || e.code === code) && (!severity || e.severity === severity));
  const codes = [...new Set(items.value.map(e => e.code))].sort();
  const after = (ok: boolean) => { if (ok) items.refresh(); };

  const cols: TableColumn<OrgException>[] = [
    { title: 'Severity', field: 'severity', render: e => <Chip size="small" color={SEV[e.severity]} variant={e.severity === 'info' ? 'outlined' : 'default'} label={e.severity} /> },
    { title: 'Kind', field: 'code', render: e => LABEL[e.code] ?? e.code },
    { title: 'What', field: 'detail', render: e => <>{e.detail}{e.team && <> <Link to={`/org-manager/groups/${e.team}`}><small>({e.team})</small></Link></>}</> },
    { title: 'Since', field: 'firstSeen', render: e => new Date(e.firstSeen).toLocaleDateString() },
    { title: 'Assigned to', field: 'assignedTo', render: e => e.assignedToName ?? <small>nobody</small> },
    {
      title: '', sorting: false, cellStyle: { whiteSpace: 'nowrap' as const }, render: e => (
        <Box display="flex" style={{ gap: 4 }}>
          {view.admin && e.code === 'leaver-cap-exceeded' && (
            <Button size="small" color="primary" variant="contained" data-testid="approve-leavers" onClick={() => setApproving(e)}>
              Approve and end memberships
            </Button>
          )}
          <Button size="small" onClick={() => { setWho(null); setAssigning(e); }}>Assign</Button>
          <Button size="small" onClick={() => { setReason(''); setDismissing(e); }}>Dismiss</Button>
          <Button size="small" onClick={async () => after(await act(() => client.resolveException(e.id), 'Marked resolved'))}>Resolve</Button>
        </Box>
      ),
    },
  ];

  return (
    <Content>
      <Box mb={1}><Link to="/org-manager">Organisation</Link> › <strong>Health</strong></Box>
      <ContentHeader title="Org data health"
        description="How complete and trustworthy the people, team and ownership data is. Items clear themselves when the underlying condition is fixed.">
        {view.admin && (
          <Button variant="outlined" color="primary" data-testid="run-checks"
            onClick={async () => after(await act(async () => {
              const r = await client.runChecks();
              return r;
            }, 'Checks ran'))}>
            Run checks now
          </Button>
        )}
      </ContentHeader>
      <Grid container spacing={3}>
        <Tile label="People with a team" value={`${h.withTeamPct}%`} bad={h.withTeamPct < 90} />
        <Tile label="People with a profession" value={`${h.withProfessionPct}%`} bad={h.withProfessionPct < 90} />
        <Tile label="Teams without a lead" value={h.teamsWithoutLead} bad={h.teamsWithoutLead > 0} />
        <Tile label="Professions without a head" value={h.professionsWithoutHead} bad={h.professionsWithoutHead > 0} />
        <Tile label="Groups without a lead" value={h.groupsWithoutLead} bad={h.groupsWithoutLead > 0} />
        <Tile label="Open items" value={h.openExceptions} bad={h.bySeverity.error > 0} />
        <Tile label="Owned catalog entities" value={h.ownership.total === 0 ? 'none yet' : `${h.ownership.coveragePct}%`} bad={h.ownership.total > 0 && h.ownership.coveragePct < 90} />
        <Tile label="People" value={h.people} />
        <Grid item xs={12}>
          <Table title="Coverage by product group" options={{ paging: false, search: false, padding: 'dense' }}
            columns={[
              { title: 'Product group', render: (g: typeof h.byGroup[number]) => <Link to={`/org-manager/groups/${g.name}`}>{g.displayName}</Link> },
              { title: 'People', field: 'people', type: 'numeric' },
              { title: 'With profession', render: g => `${g.people === 0 ? 100 : Math.round((g.withProfession / g.people) * 100)}%` },
              { title: 'Teams', field: 'teams', type: 'numeric' },
              { title: 'Without lead', field: 'teamsWithoutLead', type: 'numeric' },
              { title: 'Open items', field: 'openExceptions', type: 'numeric' },
            ]}
            data={h.byGroup} />
        </Grid>
        <Grid item xs={12}>
          <Box display="flex" style={{ gap: 16 }} mb={1}>
            <TextField select label="Kind" value={code} onChange={e => setCode(e.target.value)} style={{ minWidth: 220 }}>
              <MenuItem value="">All</MenuItem>
              {codes.map(c => <MenuItem key={c} value={c}>{LABEL[c] ?? c}</MenuItem>)}
            </TextField>
            <TextField select label="Severity" value={severity} onChange={e => setSeverity(e.target.value)} style={{ minWidth: 160 }}>
              <MenuItem value="">All</MenuItem>
              {['error', 'warning', 'info'].map(c => <MenuItem key={c} value={c}>{c}</MenuItem>)}
            </TextField>
          </Box>
          <Table title={`Open items (${rows.length})`} options={{ paging: rows.length > 50, pageSize: 50, search: true, padding: 'dense' }}
            columns={cols} data={rows} emptyContent={<Box p={2}><Typography>Nothing to fix. 🎉</Typography></Box>} />
        </Grid>
      </Grid>
      {assigning && (
        <Dialog open onClose={() => setAssigning(undefined)} fullWidth maxWidth="sm">
          <DialogTitle>Assign to</DialogTitle>
          <DialogContent>
            <Typography variant="body2" gutterBottom>{assigning.detail}</Typography>
            <PersonPicker label="Person" value={who} onChange={setWho} />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setAssigning(undefined)}>Cancel</Button>
            <Button color="primary" variant="contained" disabled={!who}
              onClick={async () => { const ok = await act(() => client.assignException(assigning.id, who!.name), `Assigned to ${who!.displayName}`); if (ok) { setAssigning(undefined); items.refresh(); } }}>
              Assign
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {approving && (
        <Dialog open onClose={() => setApproving(undefined)} fullWidth maxWidth="sm">
          <DialogTitle>End these memberships?</DialogTitle>
          <DialogContent>
            <Typography variant="body2" gutterBottom>{approving.detail}</Typography>
            <Typography variant="body2">
              This ends every leaver's memberships now and records you as the approver. Only do this if the list of
              disabled accounts in the directory is what you expect.
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setApproving(undefined)}>Cancel</Button>
            <Button color="primary" variant="contained" data-testid="confirm-approve-leavers"
              onClick={async () => {
                const ok = await act(() => client.runChecks({ approveLeavers: true }), 'Leavers ended');
                if (ok) { setApproving(undefined); items.refresh(); }
              }}>
              End memberships
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {dismissing && (
        <Dialog open onClose={() => setDismissing(undefined)} fullWidth maxWidth="sm">
          <DialogTitle>Dismiss this item</DialogTitle>
          <DialogContent>
            <Typography variant="body2" gutterBottom>{dismissing.detail}</Typography>
            <TextField fullWidth multiline label="Why is this fine?" value={reason} onChange={e => setReason(e.target.value)}
              helperText="Dismissed items stay hidden while the condition lasts, and the reason is kept." />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDismissing(undefined)}>Cancel</Button>
            <Button color="primary" variant="contained" disabled={!reason.trim()}
              onClick={async () => { const ok = await act(() => client.dismissException(dismissing.id, reason), 'Dismissed'); if (ok) { setDismissing(undefined); items.refresh(); } }}>
              Dismiss
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Content>
  );
}
