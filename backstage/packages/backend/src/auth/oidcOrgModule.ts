import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import {
  authProvidersExtensionPoint,
  createOAuthProviderFactory,
} from '@backstage/plugin-auth-node';
import { oidcAuthenticator } from '@backstage/plugin-auth-backend-module-oidc-provider';
import { readProviderConfigs } from '@backstage/plugin-catalog-backend-module-ldap';
import {
  createDirectoryLookup,
  resolveFactAttributes,
} from '@internal/backstage-plugin-catalog-backend-module-org-composer';
import { resolveOrgSignIn } from './orgSignIn';

/**
 * Registers the "oidc" provider (Keycloak) with the org sign-in policy. Replaces
 * the stock OIDC module, so do not also add @backstage/plugin-auth-backend-module-oidc-provider.
 */
export const authModuleOidcOrgSignIn = createBackendModule({
  pluginId: 'auth',
  moduleId: 'oidc-org-sign-in',
  register(env) {
    env.registerInit({
      deps: {
        providers: authProvidersExtensionPoint,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
      },
      async init({ providers, config, logger }) {
        const oc = config.getOptionalConfig('orgComposer');
        const wanted = oc?.getOptionalString('ldapProviderId');
        const all = readProviderConfigs(config);
        const ldap = wanted ? all.find(p => p.id === wanted) : all[0];
        if (!ldap) {
          throw new Error('OIDC org sign-in needs a catalog.providers.ldapOrg entry');
        }
        const lookup = createDirectoryLookup(
          ldap,
          resolveFactAttributes(oc?.getOptional<unknown>('attributes')),
          logger,
        );
        providers.registerProvider({
          providerId: 'oidc',
          factory: createOAuthProviderFactory({
            authenticator: oidcAuthenticator,
            signInResolver: async (info, ctx) => {
              const claims = info.result.fullProfile.userinfo;
              return resolveOrgSignIn(
                ctx,
                {
                  username: claims.preferred_username as string | undefined,
                  email: claims.email,
                },
                lookup,
              );
            },
          }),
        });
      },
    });
  },
});
