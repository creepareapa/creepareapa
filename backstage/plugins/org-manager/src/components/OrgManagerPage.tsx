import { Route, Routes } from 'react-router-dom';
import { BootstrapPage } from './BootstrapPage';
import { HealthPage } from './HealthPage';
import { ChooseTeam } from './ChooseTeam';
import { OrgDataProvider } from './data';
import { OrgOverview } from './OrgOverview';
import { ProfessionPage } from './ProfessionPage';
import { TeamPage } from './TeamPage';

export function OrgManagerPage() {
  return (
    <OrgDataProvider>
      <Routes>
        <Route index element={<OrgOverview />} />
        <Route path="groups/:name" element={<TeamPage />} />
        <Route path="professions/:name" element={<ProfessionPage />} />
        <Route path="health" element={<HealthPage />} />
        <Route path="bootstrap" element={<BootstrapPage />} />
        <Route path="choose-team" element={<ChooseTeam />} />
      </Routes>
    </OrgDataProvider>
  );
}
