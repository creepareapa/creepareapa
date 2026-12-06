import { ReactNode, useState } from 'react';
import {
  Box, Button, Chip, Grid, IconButton, Tooltip, Typography, makeStyles,
} from '@material-ui/core';
import ExpandMore from '@material-ui/icons/ExpandMore';
import ChevronRight from '@material-ui/icons/ChevronRight';
import AddIcon from '@material-ui/icons/Add';
import { Content, ContentHeader, InfoCard, Link, LinkButton, Table, TableColumn } from '@backstage/core-components';
import { Membership } from '../api';
import { TreeNode, buildTree } from '../tree';
import { useOrg } from './data';
import { GroupDialog } from './GroupDialog';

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
};

function NodeRow({ node, depth, onAdd }: { node: TreeNode; depth: number; onAdd(parent: string): void }) {
  const c = useStyles();
  const { view, displayName } = useOrg();
  const [open, setOpen] = useState(depth < 2);
  const g = node.group;
  const canAdd = view.canManage[g.name] && g.type !== 'team';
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
        <div style={{ width: 40 }}>
          {canAdd && (
            <Tooltip title="Add a group here">
              <IconButton size="small" aria-label={`add under ${g.name}`} onClick={() => onAdd(g.name)}>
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
  const c = useStyles();
  const tree = buildTree(view.groups, view.memberships);
  const people = new Set(view.memberships.map(m => m.user)).size;
  const teams = view.groups.filter(g => g.type === 'team');
  const noLead = teams.filter(t => !view.memberships.some(m => m.team === t.name && m.role !== 'member'));
  const review = view.pending.filter(m => view.canManage[m.team]);
  const mine = view.memberships.some(m => m.user === view.me);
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

  return (
    <Content>
      <ContentHeader title="Organisation">
        {!mine && <LinkButton variant="contained" color="primary" to="/org-manager/choose-team">Choose your team</LinkButton>}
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
        {review.length > 0 && (
          <Grid item xs={12}>
            <Table title={`Requests waiting for you (${review.length})`} options={{ paging: false, search: false, padding: 'dense' }} columns={cols} data={review} />
          </Grid>
        )}
        <Grid item xs={12}>
          <InfoCard title="Structure" noPadding>
            {tree.length === 0 && <Box p={2}><Typography>No groups yet.</Typography></Box>}
            {tree.map(n => <NodeRow key={n.group.name} node={n} depth={0} onAdd={setAdding} />)}
          </InfoCard>
        </Grid>
      </Grid>
      {adding && (
        <GroupDialog
          parent={adding}
          onClose={() => setAdding(undefined)}
          onSubmit={g => act(() => client.createGroup(g), `Created ${g.displayName ?? g.name}`).then(ok => ok && setAdding(undefined))}
        />
      )}
    </Content>
  );
}
