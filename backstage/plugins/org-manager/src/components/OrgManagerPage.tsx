import { Route, Routes } from 'react-router-dom';
import { ChooseTeam } from './ChooseTeam';
import { OrgDataProvider } from './data';
import { OrgOverview } from './OrgOverview';
import { TeamPage } from './TeamPage';

export function OrgManagerPage() {
  return (
    <OrgDataProvider>
      <Routes>
        <Route index element={<OrgOverview />} />
        <Route path="groups/:name" element={<TeamPage />} />
        <Route path="choose-team" element={<ChooseTeam />} />
      </Routes>
    </OrgDataProvider>
  );
}
