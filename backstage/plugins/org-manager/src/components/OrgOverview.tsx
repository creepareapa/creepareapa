import { ReactNode, useState } from 'react';
import {
  Box, Button, Chip, Grid, IconButton, Tab, Tabs, Tooltip, Typography, makeStyles,
} from '@material-ui/core';
import { useSearchParams } from 'react-router-dom';
import ExpandMore from '@material-ui/icons/ExpandMore';
import ChevronRight from '@material-ui/icons/ChevronRight';
import AddIcon from '@material-ui/icons/Add';
import { Content, ContentHeader, InfoCard, Link, LinkButton, Table, TableColumn } from '@backstage/core-components';
import { Group, Membership, TeamRequest } from '../api';
import { TreeNode, buildTree } from '../tree';
import { useOrg } from './data';
import { StructureKind, StructureWizard } from './StructureWizard';
import { TeamWizard } from './TeamWizard';

const useStyles = makeStyles(t => ({
  row: {
    display: 'flex', alignItems: 'center', padding: t.spacing(0.75, 1),
    borderBottom: `1px solid ${t.palette.divider}`, '&:hover': { background: t.palette.action.hover },
  },
  name: { flex: 1, minWidth: 0 },
  num: { width: 90, textAlign: 'right', color: t.palette.text.secondary },
  lead: { width: 220, color: t.palette.text.secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  type: { width: 130 },
  stat: { textAlign: 'center' },
  statNum: { fontSize: 32, fontWeight: 600, lineHeight: 1.1 },
}));

const TYPE_LABEL: Record<string, string> = {
  organization: 'Organisation', 'product-group': 'Product group', product: 'Product', team: 'Team', guild: 'Guild',
  profession: 'Profession', 'profession-family': 'Profession family',
};

const CHILD_KIND: Partial<Record<Group['type'], StructureKind>> = {
  organization: 'product-group',
  'product-group': 'product',
};

function ProfessionRows({ onNew }: { onNew(): void }) {
  const { view, displayName } = useOrg();
  const c = useStyles();
  const profs = view.groups.filter(g => g.type === 'profession' && !g.archived)
    .sort((a, b) => (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name));
  return (
    <>
      <Box p={1} display="flex" justifyContent="flex-end">
        <Button size="small" color="primary" onClick={onNew} data-testid="new-profession">{view.admin ? 'New profession' : 'Suggest a profession'}</Button>
      </Box>
      {profs.map(g => {
        const ms = view.memberships.filter(m => m.team === g.name);
        const heads = ms.filter(m => m.role !== 'member').map(m => displayName(m.user)).join(', ');
        return (
          <div className={c.row} key={g.name} data-testid={`profession-${g.name}`} style={{ paddingLeft: 16 }}>
            <div className={c.name}><Link to={`/org-manager/professions/${g.name}`}><strong>{g.displayName ?? g.name}</strong></Link></div>
            <div className={c.lead}>{heads || <em>no head</em>}</div>
            <div className={c.num}>{ms.length} people</div>
          </div>
        );
      })}
      {profs.length === 0 && <Box p={2}><Typography>No professions defined yet.</Typography></Box>}
    </>
  );
}

function NodeRow({ node, depth, onAdd }: { node: TreeNode; depth: number; onAdd(parent: string): void }) {
  const c = useStyles();
  const { view, displayName } = useOrg();
  const [open, setOpen] = useState(depth < 2);
  const g = node.group;
  const childKind: StructureKind | undefined = CHILD_KIND[g.type];
  const canAdd = !!view.canManage[g.name] && !!childKind;
  const canAddTeam = view.canManage[g.name] && (g.type === 'product');
  let leadText: ReactNode = node.leads.map(displayName).join(', ');
  if (node.leads.length === 0 && g.type === 'team') leadText = <em>no lead</em>;
  return (
    <>
      <div className={c.row} style={{ paddingLeft: 8 + depth * 24 }} data-testid={`node-${g.name}`}>
        <div style={{ width: 32 }}>
          {node.children.length > 0 && (
            <IconButton size="small" aria-label={open ? 'collapse' : 'expand'} onClick={() => setOpen(!open)}>
              {open ? <ExpandMore fontSize="small" /> : <ChevronRight fontSize="small" />}
            </IconButton>
          )}
        </div>
        <div className={c.name}>
          <Link to={`/org-manager/groups/${g.name}`}>
            <strong>{g.displayName ?? g.name}</strong>
          </Link>
        </div>
        <div className={c.type}><Chip size="small" variant="outlined" label={TYPE_LABEL[g.type]} /></div>
        <div className={c.lead}>
          {leadText}
        </div>
        <div className={c.num}>{node.people} people</div>
        <div style={{ width: 72 }}>
          {canAddTeam && (
            <Tooltip title="New team in this product">
              <IconButton size="small" aria-label={`new team in ${g.name}`} onClick={() => onAdd(`team:${g.name}`)}>
                <AddIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
          {canAdd && (
            <Tooltip title={childKind === 'product' ? 'New product in this group' : 'New product group'}>
              <IconButton size="small" aria-label={`add ${childKind} under ${g.name}`} onClick={() => onAdd(`${childKind}:${g.name}`)}>
                <AddIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </div>
      {open && node.children.map(ch => <NodeRow key={ch.group.name} node={ch} depth={depth + 1} onAdd={onAdd} />)}
    </>
  );
}

export function OrgOverview() {
  const { view, client, act, displayName } = useOrg();
  const [adding, setAdding] = useState<string>();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'professions' ? 'professions' : 'structure';
  const [requesting, setRequesting] = useState(false);
  const c = useStyles();
  const live = view.groups.filter(g => !g.archived && g.type !== 'profession' && g.type !== 'profession-family');
  const tree = buildTree(live, view.memberships.filter(m => live.some(g => g.name === m.team)));
  const people = new Set(view.memberships.filter(m => live.some(g => g.name === m.team)).map(m => m.user)).size;
  const teams = live.filter(g => g.type === 'team');
  const noLead = view.teamsWithoutLead.filter(n => teams.some(t => t.name === n));
  const review = view.pending.filter(m => view.canManage[m.team]);
  const mine = view.memberships.some(m => m.user === view.me && live.some(g => g.name === m.team));
  const myProfession = view.memberships.some(m => m.user === view.me && view.groups.find(g => g.name === m.team)?.type === 'profession');
  const reqs = view.teamRequests;
  const nameOf = (team: string) => view.groups.find(g => g.name === team)?.displayName ?? team;

  const cols: TableColumn<Membership>[] = [
    { title: 'Person', render: m => <><strong>{displayName(m.user)}</strong> <small>({view.people[m.user]?.title ?? ''})</small></> },
    { title: 'Wants to join', render: m => <Link to={`/org-manager/groups/${m.team}`}>{nameOf(m.team)}</Link> },
    { title: 'Allocation', render: m => `${m.allocation}%` },
    {
      title: '', render: m => (
        <Box display="flex" style={{ gap: 8 }}>
          <Button size="small" variant="contained" color="primary" onClick={() => act(() => client.approve(m.id), 'Approved')}>Approve</Button>
          <Button size="small" onClick={() => act(() => client.reject(m.id), 'Rejected')}>Reject</Button>
        </Box>
      ),
    },
  ];

  const reqCols: TableColumn<TeamRequest>[] = [
    { title: 'Request', render: r => <><strong>{r.displayName}</strong> <Chip size="small" variant="outlined" label={r.kind === 'profession' ? 'profession' : 'team'} /><br /><small>{r.reason}</small></> },
    { title: 'In', render: r => nameOf(r.parent) },
    { title: 'Proposed lead / head', render: r => displayName(r.proposedLead) },
    { title: 'Requested by', render: r => displayName(r.requestedBy) },
    {
      title: '', render: r => (
        <Box display="flex" style={{ gap: 8 }}>
          {r.canDecide && <Button size="small" variant="contained" color="primary" onClick={() => act(() => client.approveTeamRequest(r.id), `Created ${r.displayName}`)}>Approve</Button>}
          <Button size="small" onClick={() => act(() => client.rejectTeamRequest(r.id), r.canDecide ? 'Declined' : 'Withdrawn')}>{r.canDecide ? 'Decline' : 'Withdraw'}</Button>
        </Box>
      ),
    },
  ];

  return (
    <Content>
      <ContentHeader title="Organisation">
        {(!mine || !myProfession) && <LinkButton variant="contained" color="primary" to="/org-manager/choose-team">{mine ? 'Choose your profession' : 'Choose your team'}</LinkButton>}
        <Button variant="outlined" color="primary" style={{ marginLeft: 8 }} onClick={() => setRequesting(true)}>New team</Button>
        <LinkButton to="/org-manager/health" style={{ marginLeft: 8 }}>Health</LinkButton>
        {view.admin && <LinkButton to="/org-manager/bootstrap" style={{ marginLeft: 8 }}>Bootstrap from directory</LinkButton>}
      </ContentHeader>
      <Grid container spacing={3}>
        {[
          ['Groups', view.groups.length], ['Teams', teams.length],
          ['People on a team', people], ['Teams without a lead', noLead.length],
        ].map(([label, n]) => (
          <Grid item xs={6} md={3} key={label as string}>
            <InfoCard>
              <div className={c.stat}>
                <div className={c.statNum}>{n}</div>
                <Typography color="textSecondary">{label}</Typography>
              </div>
            </InfoCard>
          </Grid>
        ))}
        {view.assignedToMe.length > 0 && (
          <Grid item xs={12}>
            <InfoCard title={`Assigned to you (${view.assignedToMe.length})`}>
              {view.assignedToMe.slice(0, 5).map(a => <Box key={a.id} py={0.25}><Link to="/org-manager/health">{a.detail}</Link></Box>)}
              {view.assignedToMe.length > 5 && <Typography variant="caption">and {view.assignedToMe.length - 5} more on the health page</Typography>}
            </InfoCard>
          </Grid>
        )}
        {reqs.length > 0 && (
          <Grid item xs={12}>
            <Table title={`New team and profession requests (${reqs.length})`} options={{ paging: false, search: false, padding: 'dense' }} columns={reqCols} data={reqs} />
          </Grid>
        )}
        {review.length > 0 && (
          <Grid item xs={12}>
            <Table title={`Requests waiting for you (${review.length})`} options={{ paging: false, search: false, padding: 'dense' }} columns={cols} data={review} />
          </Grid>
        )}
        <Grid item xs={12}>
          <Tabs value={tab} indicatorColor="primary" onChange={(_, v) => setParams(v === 'structure' ? {} : { tab: v })}>
            <Tab value="structure" label="Structure" />
            <Tab value="professions" label="Professions" data-testid="tab-professions" />
          </Tabs>
          <InfoCard noPadding>
            {tab === 'structure' ? (
              <>
                {tree.length === 0 && <Box p={2}><Typography>No groups yet.</Typography></Box>}
                {tree.map(n => <NodeRow key={n.group.name} node={n} depth={0} onAdd={setAdding} />)}
              </>
            ) : <ProfessionRows onNew={() => setAdding(`profession:${  view.groups.find(g => g.type === 'organization')?.name ?? ''}`)} />}
          </InfoCard>
        </Grid>
      </Grid>
      {requesting && <TeamWizard onClose={() => setRequesting(false)} />}
      {adding?.startsWith('team:') && <TeamWizard parent={adding.slice(5)} onClose={() => setAdding(undefined)} />}
      {adding && !adding.startsWith('team:') && (
        <StructureWizard
          kind={adding.split(':')[0] as StructureKind}
          parent={adding.slice(adding.indexOf(':') + 1)}
          onClose={() => setAdding(undefined)}
        />
      )}
    </Content>
  );
}
