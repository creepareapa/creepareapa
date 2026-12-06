import {
  ApiBlueprint,
  AppRootElementBlueprint,
  PageBlueprint,
  createApiFactory,
  createFrontendPlugin,
  discoveryApiRef,
  fetchApiRef,
} from '@backstage/frontend-plugin-api';
import AccountTreeIcon from '@material-ui/icons/AccountTree';
import { OrgManagerClient, orgManagerApiRef } from './api';
import { NoTeamBanner } from './components/NoTeamBanner';

const api = ApiBlueprint.make({
  params: defineParams =>
    defineParams(
      createApiFactory({
        api: orgManagerApiRef,
        deps: { discoveryApi: discoveryApiRef, fetchApi: fetchApiRef },
        factory: ({ discoveryApi, fetchApi }) => new OrgManagerClient(discoveryApi, fetchApi),
      }),
    ),
});

const page = PageBlueprint.make({
  params: {
    path: '/org-manager',
    title: 'Organisation',
    icon: <AccountTreeIcon />,
    noHeader: true,
    loader: () => import('./components/OrgManagerPage').then(m => <m.OrgManagerPage />),
  },
});

const banner = AppRootElementBlueprint.make({
  name: 'no-team-banner',
  params: { element: <NoTeamBanner /> },
});

export const orgManagerPlugin = createFrontendPlugin({
  pluginId: 'org-manager',
  extensions: [api, page, banner],
});
