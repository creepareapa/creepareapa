import { useState } from 'react';
import { Box, Button, Chip, Grid, MenuItem, TextField, Typography } from '@material-ui/core';
import { Content, ContentHeader, InfoCard, Link, Progress, WarningPanel } from '@backstage/core-components';
import { useLoad, useOrg } from './data';

export function ChooseTeam() {
  const { view, client, act, displayName } = useOrg();
  const s = useLoad(() => client.getSuggestions(), [view]);
  const [other, setOther] = useState('');
  const teams = view.groups.filter(g => g.type === 'team');
  const pending = view.pending.filter(m => m.user === view.me);
  const mine = view.memberships.filter(m => m.user === view.me);
  const isPending = (t: string) => pending.some(m => m.team === t);
  const name = (t: string) => view.groups.find(g => g.name === t)?.displayName ?? t;

  if (s.error) return <Content><WarningPanel title="Could not load suggestions" message={s.error.message} /></Content>;
  if (!s.value) return <Progress />;

  const join = (team: string) => act(() => client.requestJoin(team), `Request sent to ${name(team)}'s lead`);

  return (
    <Content>
      <ContentHeader title={`Welcome, ${displayName(view.me)}`}
        description="Tell us which team you work in so colleagues can find you and so work is owned by the right people. A team lead confirms each request." />
      {mine.length > 0 && (
        <Box mb={3}>
          <Typography variant="subtitle2" gutterBottom>You are on</Typography>
          {mine.map(m => <Chip key={m.id} style={{ marginRight: 8 }} label={name(m.team)} component="a" clickable href={`/org-manager/groups/${m.team}`} />)}
        </Box>
      )}
      <Grid container spacing={3}>
        {s.value.teams.map(t => (
          <Grid item xs={12} md={6} key={t.team}>
            <InfoCard title={t.displayName} subheader="Suggested for you">
              <ul style={{ margin: 0, paddingLeft: 20 }}>{t.reasons.map(r => <li key={r}>{r}</li>)}</ul>
              <Box mt={2} display="flex" justifyContent="space-between" alignItems="center">
                <Link to={`/org-manager/groups/${t.team}`}>See the team</Link>
                {isPending(t.team)
                  ? <Chip label="Awaiting approval" />
                  : <Button variant="contained" color="primary" onClick={() => join(t.team)}>Request to join</Button>}
              </Box>
            </InfoCard>
          </Grid>
        ))}
        {s.value.teams.length === 0 && (
          <Grid item xs={12}><Typography color="textSecondary">We could not find a likely team from your manager or department. Pick one below.</Typography></Grid>
        )}
        <Grid item xs={12}>
          <InfoCard title="Not listed? Choose any team">
            <Box display="flex" style={{ gap: 16 }} alignItems="center">
              <TextField select style={{ minWidth: 320 }} label="Team" value={other} onChange={e => setOther(e.target.value)}>
                {teams.map(t => <MenuItem key={t.name} value={t.name} disabled={isPending(t.name)}>{t.displayName ?? t.name}</MenuItem>)}
              </TextField>
              <Button variant="contained" color="primary" disabled={!other || isPending(other)} onClick={() => join(other)}>Request to join</Button>
            </Box>
          </InfoCard>
        </Grid>
      </Grid>
    </Content>
  );
}
