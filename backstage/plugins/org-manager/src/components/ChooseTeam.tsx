import { useState } from 'react';
import { Box, Button, Chip, Grid, MenuItem, Step, StepLabel, Stepper, TextField, Typography } from '@material-ui/core';
import { Content, ContentHeader, InfoCard, Link, Progress, WarningPanel } from '@backstage/core-components';
import { useLoad, useOrg } from './data';

/** Two steps: which team do you work in, and which profession are you. */
export function ChooseTeam() {
  const { view, client, act, displayName } = useOrg();
  const s = useLoad(() => client.getSuggestions(), [view]);
  const [other, setOther] = useState('');
  const [otherProf, setOtherProf] = useState('');
  const [forced, setForced] = useState<number>();

  const teams = view.groups.filter(g => g.type === 'team' && !g.archived);
  const professions = view.groups.filter(g => g.type === 'profession' && !g.archived);
  const name = (t: string) => view.groups.find(g => g.name === t)?.displayName ?? t;
  const pendingTeam = (t: string) => view.pending.some(m => m.user === view.me && m.team === t);
  const mineTeams = view.memberships.filter(m => m.user === view.me && view.groups.find(g => g.name === m.team)?.type === 'team');

  if (s.error) return <Content><WarningPanel title="Could not load suggestions" message={s.error.message} /></Content>;
  if (!s.value) return <Progress />;
  const sg = s.value;

  const teamDone = sg.member || !!sg.pendingTeams?.length;
  const profDone = sg.hasProfession || !!sg.pendingProfession;
  const step = forced ?? (teamDone ? 1 : 0);

  const join = (team: string) => act(() => client.requestJoin(team), `Request sent to ${name(team)}'s lead`);
  const prof = (p: string) => act(() => client.requestProfession(p), `Request sent to the head of ${name(p)}`);

  return (
    <Content>
      <ContentHeader title={`Welcome, ${displayName(view.me)}`}
        description="Tell us which team you work in and what your profession is, so colleagues can find you and work is owned by the right people. Team leads and heads of profession confirm each request." />
      <Stepper activeStep={step} nonLinear style={{ background: 'transparent' }}>
        <Step completed={teamDone}><StepLabel onClick={() => setForced(0)} style={{ cursor: 'pointer' }}>Your team</StepLabel></Step>
        <Step completed={profDone}><StepLabel onClick={() => setForced(1)} style={{ cursor: 'pointer' }}>Your profession</StepLabel></Step>
      </Stepper>

      {step === 0 && (
        <>
          {mineTeams.length > 0 && (
            <Box mb={3}>
              <Typography variant="subtitle2" gutterBottom>You are on</Typography>
              {mineTeams.map(m => <Chip key={m.id} style={{ marginRight: 8 }} label={name(m.team)} component="a" clickable href={`/org-manager/groups/${m.team}`} />)}
            </Box>
          )}
          <Grid container spacing={3}>
            {sg.teams.map(t => (
              <Grid item xs={12} md={6} key={t.team}>
                <InfoCard title={t.displayName} subheader="Suggested for you">
                  <ul style={{ margin: 0, paddingLeft: 20 }}>{t.reasons.map(r => <li key={r}>{r}</li>)}</ul>
                  <Box mt={2} display="flex" justifyContent="space-between" alignItems="center">
                    <Link to={`/org-manager/groups/${t.team}`}>See the team</Link>
                    {pendingTeam(t.team)
                      ? <Chip label="Awaiting approval" />
                      : <Button variant="contained" color="primary" onClick={() => join(t.team)}>Request to join</Button>}
                  </Box>
                </InfoCard>
              </Grid>
            ))}
            {sg.teams.length === 0 && (
              <Grid item xs={12}><Typography color="textSecondary">We could not find a likely team from your manager or department. Pick one below.</Typography></Grid>
            )}
            <Grid item xs={12}>
              <InfoCard title="Not listed? Choose any team">
                <Box display="flex" style={{ gap: 16 }} alignItems="center">
                  <TextField select style={{ minWidth: 320 }} label="Team" value={other} onChange={e => setOther(e.target.value)}>
                    {teams.map(t => <MenuItem key={t.name} value={t.name} disabled={pendingTeam(t.name)}>{t.displayName ?? t.name}</MenuItem>)}
                  </TextField>
                  <Button variant="contained" color="primary" disabled={!other || pendingTeam(other)} onClick={() => join(other)}>Request to join</Button>
                </Box>
              </InfoCard>
            </Grid>
            <Grid item xs={12}>
              <Button variant="outlined" color="primary" onClick={() => setForced(1)}>Next: your profession</Button>
            </Grid>
          </Grid>
        </>
      )}

      {step === 1 && (
        <Grid container spacing={3}>
          {profDone && (
            <Grid item xs={12}>
              <Typography>
                {sg.hasProfession ? 'You have a profession.' : `Your request for ${name(sg.pendingProfession!)} is awaiting its head.`}
              </Typography>
            </Grid>
          )}
          {!profDone && sg.professions.map(p => (
            <Grid item xs={12} md={6} key={p.profession}>
              <InfoCard title={p.displayName} subheader="Suggested for you">
                <ul style={{ margin: 0, paddingLeft: 20 }}>{p.reasons.map(r => <li key={r}>{r}</li>)}</ul>
                <Box mt={2} display="flex" justifyContent="space-between" alignItems="center">
                  <Link to={`/org-manager/professions/${p.profession}`}>See the profession</Link>
                  <Button variant="contained" color="primary" onClick={() => prof(p.profession)}>This is mine</Button>
                </Box>
              </InfoCard>
            </Grid>
          ))}
          {!profDone && (
            <Grid item xs={12}>
              <InfoCard title="Not listed? Choose any profession">
                <Box display="flex" style={{ gap: 16 }} alignItems="center">
                  <TextField select style={{ minWidth: 320 }} label="Profession" value={otherProf} onChange={e => setOtherProf(e.target.value)}>
                    {professions.map(p => <MenuItem key={p.name} value={p.name}>{p.displayName ?? p.name}</MenuItem>)}
                  </TextField>
                  <Button variant="contained" color="primary" disabled={!otherProf} onClick={() => prof(otherProf)}>Send request</Button>
                </Box>
              </InfoCard>
            </Grid>
          )}
          <Grid item xs={12}>
            <Button onClick={() => setForced(0)}>Back to your team</Button>
          </Grid>
        </Grid>
      )}
    </Content>
  );
}
