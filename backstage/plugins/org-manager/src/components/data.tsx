import { ReactNode, createContext, useCallback, useContext, useEffect, useState } from 'react';
import { alertApiRef, useApi } from '@backstage/frontend-plugin-api';
import { Progress, ResponseErrorPanel } from '@backstage/core-components';
import { OrgManagerClient, OrgView, orgManagerApiRef } from '../api';

interface Ctx {
  view: OrgView;
  client: OrgManagerClient;
  reload(): Promise<void>;
  /** Run a mutation, toast the outcome, and refresh. Returns true on success. */
  act(fn: () => Promise<unknown>, success: string): Promise<boolean>;
  displayName(user: string): string;
}

const OrgContext = createContext<Ctx | undefined>(undefined);

export function useOrg(): Ctx {
  const c = useContext(OrgContext);
  if (!c) throw new Error('useOrg must be used inside OrgDataProvider');
  return c;
}

export function OrgDataProvider({ children }: { children: ReactNode }) {
  const client = useApi(orgManagerApiRef);
  const alerts = useApi(alertApiRef);
  const [view, setView] = useState<OrgView>();
  const [error, setError] = useState<Error>();

  const reload = useCallback(async () => {
    try {
      setView(await client.getView());
      setError(undefined);
    } catch (e) {
      setError(e as Error);
    }
  }, [client]);

  useEffect(() => {
    reload();
  }, [reload]);

  const act = useCallback<Ctx['act']>(
    async (fn, success) => {
      try {
        await fn();
        alerts.post({ message: success, severity: 'success', display: 'transient' });
        await reload();
        return true;
      } catch (e) {
        alerts.post({ message: (e as Error).message, severity: 'error' });
        return false;
      }
    },
    [alerts, reload],
  );

  if (error && !view) return <ResponseErrorPanel error={error} />;
  if (!view) return <Progress />;

  const displayName = (u: string) => view.people[u]?.displayName ?? u;
  return (
    <OrgContext.Provider value={{ view, client, reload, act, displayName }}>
      {children}
    </OrgContext.Provider>
  );
}

/** Load something once (and on dependency change), with a manual refresh. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<Error>();
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    fn().then(
      v => live && (setValue(v), setError(undefined)),
      e => live && setError(e as Error),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { value, error, refresh: () => setN(x => x + 1) };
}
