import { useEffect, useState } from 'react';
import { Button, Paper, Typography } from '@material-ui/core';
import { useApi } from '@backstage/frontend-plugin-api';
import { useLocation } from 'react-router-dom';
import { LinkButton } from '@backstage/core-components';
import { orgManagerApiRef } from '../api';

/**
 * Onboarding nudge shown anywhere in the app to people who are in the directory
 * but on no team yet. Disappears once they have a team or a pending request.
 */
export function NoTeamBanner() {
  const client = useApi(orgManagerApiRef);
  const { pathname } = useLocation();
  const [show, setShow] = useState(false);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem('org-banner-dismissed') === '1');

  useEffect(() => {
    let live = true;
    client.getSuggestions().then(
      s => live && setShow(
        (!s.member && !s.pendingTeams?.length) || (!s.hasProfession && !s.pendingProfession),
      ),
      () => undefined, // not signed in yet / service down: stay quiet
    );
    return () => { live = false; };
  }, [client]);

  // already on the page the banner points to
  if (!show || dismissed || pathname.startsWith('/org-manager/choose-team')) return null;
  return (
    <Paper elevation={6} data-testid="no-team-banner"
      style={{ position: 'fixed', right: 24, bottom: 24, zIndex: 1300, padding: 16, maxWidth: 360 }}>
      <Typography variant="subtitle1"><strong>Finish setting up your profile</strong></Typography>
      <Typography variant="body2" color="textSecondary" gutterBottom>
        Pick your team and your profession. It takes a minute and we will suggest answers.
      </Typography>
      <LinkButton to="/org-manager/choose-team" color="primary" variant="contained" size="small">Get started</LinkButton>
      <Button size="small" onClick={() => { sessionStorage.setItem('org-banner-dismissed', '1'); setDismissed(true); }}>Later</Button>
    </Paper>
  );
}
