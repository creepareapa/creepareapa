import { useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid, Typography,
} from '@material-ui/core';
import {
  Content, ContentHeader, InfoCard, Link, Table, TableColumn, WarningPanel,
} from '@backstage/core-components';
import { AuditEntry, Membership } from '../api';
import { lineage } from '../tree';
import { useLoad, useOrg } from './data';
import { AddMemberDialog, EditMemberDialog } from './MemberDialogs';
import { ProfessionBreakdown } from './ProfessionBreakdown';
import { TeamWizard } from './TeamWizard';

const ROLE_LABEL = { member: 'Member', lead: 'Lead', 'product-owner': 'Product owner' } as const;

function describe(e: AuditEntry, name: (u: string) => string): string {
  const who = name(e.actor);
  const subj = name(e.subject);
  switch (e.action) {
    case 'member.add': return `${who} added ${subj}`;
    case 'member.remove': return `${who} removed ${subj}`;
    case 'member.leave': return `${subj} left`;
    case 'member.update': return `${who} changed ${subj}'s membership`;
    case 'request.create': return `${subj} asked to join`;
    case 'request.approve': return `${who} approved ${subj}'s request`;
    case 'request.reject': return `${who} declined ${subj}'s request`;
    case 'request.withdraw': return `${subj} withdrew their request`;
    case 'group.create': return `${who} created ${e.subject}`;
    case 'group.update': return `${who} edited ${e.subject}`;
    case 'team.create': return `${who} created ${e.subject}`;
    case 'team.request': return `${who} asked for a new team, ${e.subject}`;
    case 'team.request.reject': return `${who} declined the request for ${e.subject}`;
    case 'team.request.withdraw': return `${who} withdrew the request for ${e.subject}`;
    case 'group.archive': return `${who} retired ${e.subject}`;
    case 'profession.move': return `${who} assigned ${subj}`;
    case 'group.delete': return `${who} deleted ${e.subject}`;
    case 'seed': return 'Initial data imported';
    default: return `${who}: ${e.action} ${e.subject}`;
  }
}

export function TeamPage() {
  const { name = '' } = useParams();
  const { view, client, act, displayName } = useOrg();
  const [adding, setAdding] = useState(false);
  const [newTeam, setNewTeam] = useState(false);
  const [retiring, setRetiring] = useState(false);
  const [editing, setEditing] = useState<Membership>();
  const [removing, setRemoving] = useState<Membership>();
  const audit = useLoad(() => client.getAudit(name), [name, view]);

  const group = view.groups.find(g => g.name === name);
  if (!group) return <Content><WarningPanel title={`No group called “${name}”`} /></Content>;

  if (group.type === 'profession') return <Navigate to={`/org-manager/professions/${name}`} replace />;

  const crumbs = lineage(view.groups, name);
  const members = view.memberships.filter(m => m.team === name);
  const pending = view.pending.filter(m => m.team === name);
  const children = view.groups.filter(g => g.parent === name && !g.archived && g.type !== 'profession');
  const canManage = !!view.canManage[name];
  const mine = [...members, ...pending].find(m => m.user === view.me);
  const joinable = (group.type === 'team' || group.type === 'guild') && !group.archived;
  const allocs = new Map<string, number>();
  view.memberships.forEach(m => allocs.set(m.user, (allocs.get(m.user) ?? 0) + m.allocation));

  const cols: TableColumn<Membership>[] = [
    {
      title: 'Person', field: 'user', customSort: (a, b) => displayName(a.user).localeCompare(displayName(b.user)),
      render: m => <><Link to={`/catalog/default/user/${m.user}`}><strong>{displayName(m.user)}</strong></Link><br /><small>{view.people[m.user]?.title}</small></>,
    },
    { title: 'Role', field: 'role', render: m => (m.role === 'member' ? ROLE_LABEL.member : <Chip size="small" color="primary" label={ROLE_LABEL[m.role]} />) },
    {
      title: 'Allocation', field: 'allocation', type: 'numeric',
      render: m => {
        const total = allocs.get(m.user) ?? m.allocation;
        const other = total !== m.allocation;
        return <>{m.allocation}%{other && <small style={{ opacity: 0.7 }}> (of {total}% across teams)</small>}</>;
      },
    },
    { title: 'Home team', field: 'primary', render: m => (m.primary ? <Chip size="small" variant="outlined" label="primary" /> : <small>secondary</small>) },
    {
      title: '', sorting: false, cellStyle: { whiteSpace: 'nowrap' as const }, render: m => (
        <Box display="flex" style={{ gap: 8 }}>
          {canManage && <Button size="small" onClick={() => setEditing(m)}>Edit</Button>}
          {(canManage || m.user === view.me) && (
            <Button size="small" onClick={() => setRemoving(m)}>
              {m.user === view.me && !canManage ? 'Leave' : 'Remove'}
            </Button>
          )}
        </Box>
      ),
    },
  ];

  return (
    <Content>
      <Box mb={1}>
        <Link to="/org-manager">Organisation</Link>
        {crumbs.map(c => <span key={c.name}> › {c.name === name ? <strong>{c.displayName ?? c.name}</strong> : <Link to={`/org-manager/groups/${c.name}`}>{c.displayName ?? c.name}</Link>}</span>)}
      </Box>
      <ContentHeader title={group.displayName ?? group.name} description={group.description}>
        {canManage && !group.archived && <Button variant="contained" color="primary" onClick={() => setAdding(true)}>Add member</Button>}
        {group.type === 'product' && !group.archived && (
          <Button variant="outlined" color="primary" style={{ marginLeft: 8 }} onClick={() => setNewTeam(true)}>
            {canManage ? 'New team' : 'Request a new team'}
          </Button>
        )}
        {canManage && group.type === 'team' && !group.archived && (
          <Button style={{ marginLeft: 8 }} onClick={() => setRetiring(true)}>Retire team</Button>
        )}
        {group.archived && <Chip label="Retired" />}
        {joinable && !mine && !canManage && <Button variant="contained" color="primary" onClick={() => act(() => client.requestJoin(name), 'Request sent: a team lead will review it')}>Request to join</Button>}
        {mine?.status === 'pending' && <Chip label="Your request is awaiting approval" />}
      </ContentHeader>
      <Grid container spacing={3}>
        {canManage && pending.length > 0 && (
          <Grid item xs={12}>
            <InfoCard title={`Waiting for approval (${pending.length})`}>
              {pending.map(m => (
                <Box key={m.id} display="flex" alignItems="center" justifyContent="space-between" py={0.5}>
                  <span><strong>{displayName(m.user)}</strong> <small>{view.people[m.user]?.title}</small> · {m.allocation}%</span>
                  <Box display="flex" style={{ gap: 8 }}>
                    <Button size="small" variant="contained" color="primary" onClick={() => act(() => client.approve(m.id), 'Approved')}>Approve</Button>
                    <Button size="small" onClick={() => act(() => client.reject(m.id), 'Declined')}>Decline</Button>
                  </Box>
                </Box>
              ))}
            </InfoCard>
          </Grid>
        )}
        <Grid item xs={12} md={children.length || joinable ? 8 : 12}>
          <Table title={`Members (${members.length})`} options={{ paging: false, search: members.length > 10, padding: 'dense' }}
            columns={cols} data={members} emptyContent={<Box p={2}><Typography>No members yet.</Typography></Box>} />
        </Grid>
        <Grid item xs={12} md={4}>
          {children.length > 0 && (
            <InfoCard title="Inside this group">
              {children.map(c => (
                <Box key={c.name} py={0.25}><Link to={`/org-manager/groups/${c.name}`}>{c.displayName ?? c.name}</Link> <small>({c.type})</small></Box>
              ))}
            </InfoCard>
          )}
          <Box mt={children.length ? 3 : 0}><ProfessionBreakdown group={name} /></Box>
          <Box mt={3}>
            <InfoCard title="Recent activity">
              {audit.error && <Typography color="error">{audit.error.message}</Typography>}
              {audit.value?.length === 0 && <Typography color="textSecondary">Nothing yet.</Typography>}
              {audit.value?.slice(0, 10).map(e => (
                <Box key={e.id} py={0.5}>
                  <Typography variant="body2">{describe(e, displayName)}</Typography>
                  <Typography variant="caption" color="textSecondary">{new Date(e.at).toLocaleString()}</Typography>
                </Box>
              ))}
            </InfoCard>
          </Box>
        </Grid>
      </Grid>
      {removing && (
        <Dialog open onClose={() => setRemoving(undefined)}>
          <DialogTitle>
            {removing.user === view.me && !canManage ? 'Leave' : 'Remove'} {displayName(removing.user)}?
          </DialogTitle>
          <DialogContent>
            <Typography>
              The membership in {group.displayName ?? group.name} ends today. It stays in the activity history.
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setRemoving(undefined)}>Cancel</Button>
            <Button color="primary" variant="contained"
              onClick={async () => {
                const ok = await act(() => client.removeMember(removing.id), 'Removed');
                if (ok) setRemoving(undefined);
              }}>
              Confirm
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {newTeam && <TeamWizard parent={name} onClose={() => setNewTeam(false)} />}
      {retiring && (
        <Dialog open onClose={() => setRetiring(false)}>
          <DialogTitle>Retire {group.displayName ?? group.name}?</DialogTitle>
          <DialogContent>
            <Typography>
              Every membership ends today and the team disappears from pickers. History and ownership references are kept.
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setRetiring(false)}>Cancel</Button>
            <Button color="primary" variant="contained"
              onClick={async () => { if (await act(() => client.archiveGroup(name), 'Team retired')) setRetiring(false); }}>
              Retire
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {adding && <AddMemberDialog team={name} canGrantRoles={canManage} onClose={() => setAdding(false)} />}
      {editing && <EditMemberDialog membership={editing} canGrantRoles={canManage} onClose={() => setEditing(undefined)} />}
    </Content>
  );
}
