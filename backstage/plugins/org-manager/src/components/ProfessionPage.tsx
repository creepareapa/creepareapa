import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid, Typography,
} from '@material-ui/core';
import { Content, ContentHeader, InfoCard, Link, Table, TableColumn, WarningPanel } from '@backstage/core-components';
import { Membership, UserHit } from '../api';
import { lineage } from '../tree';
import { useOrg } from './data';
import { PersonPicker } from './PersonPicker';

export function ProfessionPage() {
  const { name = '' } = useParams();
  const { view, client, act, displayName } = useOrg();
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<UserHit | null>(null);

  const group = view.groups.find(g => g.name === name && g.type === 'profession');
  if (!group) return <Content><WarningPanel title={`No profession called “${name}”`} /></Content>;

  const isHead = !!view.canManage[name];
  const members = view.memberships.filter(m => m.team === name);
  const heads = members.filter(m => m.role !== 'member').map(m => displayName(m.user));
  const pending = view.pending.filter(m => m.team === name);
  const mine = [...members, ...pending].find(m => m.user === view.me);
  const teamsOf = (user: string) =>
    view.memberships.filter(m => m.user === user && view.groups.find(g => g.name === m.team)?.type === 'team');
  const productOf = (team: string) =>
    lineage(view.groups, team).find(g => g.type === 'product' || g.type === 'product-group');
  const nameOf = (t: string) => view.groups.find(g => g.name === t)?.displayName ?? t;

  const perProduct = new Map<string, Set<string>>();
  for (const m of members) {
    for (const t of teamsOf(m.user)) {
      const p = productOf(t.team)?.name ?? '(none)';
      perProduct.set(p, (perProduct.get(p) ?? new Set()).add(m.user));
    }
  }

  const cols: TableColumn<Membership>[] = [
    {
      title: 'Person', field: 'user', customSort: (a, b) => displayName(a.user).localeCompare(displayName(b.user)),
      render: m => (
        <>
          <Link to={`/catalog/default/user/${m.user}`}><strong>{displayName(m.user)}</strong></Link>
          {m.role !== 'member' && <> <Chip size="small" color="primary" label="Head" /></>}
          <br /><small>{view.people[m.user]?.title}</small>
        </>
      ),
    },
    {
      title: 'Team', sorting: false,
      render: m => {
        const ts = teamsOf(m.user);
        if (ts.length === 0) return <small>no team</small>;
        return ts.map((t, i) => <span key={t.id}>{i > 0 && ', '}<Link to={`/org-manager/groups/${t.team}`}>{nameOf(t.team)}</Link></span>);
      },
    },
    {
      title: '', sorting: false, render: m => isHead && m.role === 'member' && (
        <Button size="small" onClick={() => act(() => client.removeMember(m.id), 'Removed from the profession')}>Remove</Button>
      ),
    },
  ];

  return (
    <Content>
      <Box mb={1}><Link to="/org-manager">Organisation</Link> › <strong>{group.displayName ?? group.name}</strong></Box>
      <ContentHeader title={group.displayName ?? group.name}
        description={`Head of profession: ${heads.length ? heads.join(', ') : 'nobody yet'}. The head decides who belongs here.`}>
        {isHead && <Button variant="contained" color="primary" onClick={() => setAdding(true)}>Assign a person</Button>}
        {!isHead && !mine && (
          <Button variant="contained" color="primary"
            onClick={() => act(() => client.requestProfession(name), `Request sent to the head of ${group.displayName ?? name}`)}>
            I belong here
          </Button>
        )}
        {mine?.status === 'pending' && <Chip label="Your request is awaiting the head" />}
      </ContentHeader>
      <Grid container spacing={3}>
        {isHead && pending.length > 0 && (
          <Grid item xs={12}>
            <InfoCard title={`Waiting for your decision (${pending.length})`}>
              {pending.map(m => (
                <Box key={m.id} display="flex" alignItems="center" justifyContent="space-between" py={0.5}>
                  <span><strong>{displayName(m.user)}</strong> <small>{view.people[m.user]?.title}</small>{m.requestedBy && m.requestedBy !== m.user && <small> · proposed by {displayName(m.requestedBy)}</small>}</span>
                  <Box display="flex" style={{ gap: 8 }}>
                    <Button size="small" variant="contained" color="primary" onClick={() => act(() => client.approve(m.id), 'Approved')}>Approve</Button>
                    <Button size="small" onClick={() => act(() => client.reject(m.id), 'Declined')}>Decline</Button>
                  </Box>
                </Box>
              ))}
            </InfoCard>
          </Grid>
        )}
        <Grid item xs={12} md={8}>
          <Table title={`People (${members.length})`} options={{ paging: false, search: members.length > 10, padding: 'dense' }}
            columns={cols} data={members} emptyContent={<Box p={2}><Typography>Nobody yet.</Typography></Box>} />
        </Grid>
        <Grid item xs={12} md={4}>
          <InfoCard title="Headcount by product">
            {perProduct.size === 0 && <Typography color="textSecondary">Nobody on a team yet.</Typography>}
            {[...perProduct].sort((a, b) => b[1].size - a[1].size).map(([p, us]) => (
              <Box key={p} display="flex" justifyContent="space-between" py={0.25}>
                <span>{nameOf(p)}</span><strong>{us.size}</strong>
              </Box>
            ))}
          </InfoCard>
        </Grid>
      </Grid>
      {adding && (
        <Dialog open onClose={() => setAdding(false)} fullWidth maxWidth="sm">
          <DialogTitle>Assign a person to {group.displayName ?? group.name}</DialogTitle>
          <DialogContent>
            <PersonPicker label="Person" value={picked} onChange={setPicked}
              helperText="If they hold another profession they are moved here." />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setAdding(false)}>Cancel</Button>
            <Button color="primary" variant="contained" disabled={!picked}
              onClick={async () => {
                const ok = await act(() => client.moveProfession(name, picked!.name), `Assigned ${picked!.displayName}`);
                if (ok) { setAdding(false); setPicked(null); }
              }}>
              Assign
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Content>
  );
}
