import { Box, Chip, Typography } from '@material-ui/core';
import { InfoCard, Link } from '@backstage/core-components';
import { professionBreakdown } from '../tree';
import { useOrg } from './data';

/** "3 DevOps Engineers, 2 Software Engineers" for everyone beneath a group. */
export function ProfessionBreakdown({ group }: { group: string }) {
  const { view } = useOrg();
  const { counts, unclassified } = professionBreakdown(view.groups, view.memberships, group);
  if (counts.length === 0 && unclassified === 0) return null;
  const name = (p: string) => view.groups.find(g => g.name === p)?.displayName ?? p;
  return (
    <InfoCard title="Professions">
      <Box display="flex" flexWrap="wrap" style={{ gap: 8 }} data-testid="profession-breakdown">
        {counts.map(c => (
          <Chip key={c.profession} component="a" clickable href={`/org-manager/professions/${c.profession}`}
            label={`${c.people} ${name(c.profession)}`} />
        ))}
        {unclassified > 0 && <Chip variant="outlined" label={`${unclassified} not classified`} />}
      </Box>
      <Typography variant="caption" color="textSecondary" component="div" style={{ marginTop: 8 }}>
        Each person holds one profession, decided by its head. See all in <Link to="/org-manager?tab=professions">Professions</Link>.
      </Typography>
    </InfoCard>
  );
}
