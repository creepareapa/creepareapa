import { AuthenticationError, NotAllowedError } from '@backstage/errors';
import express from 'express';
import { AddressInfo } from 'node:net';
import { createRouter } from './router';

describe('POST /internal/issues', () => {
  const ingestIssues = jest.fn();
  let base: string;
  let close: () => void;

  beforeAll(async () => {
    const httpAuth: any = {
      credentials: async (req: express.Request, opts: { allow: string[] }) => {
        const subject = { 'Bearer catalog': 'plugin:catalog', 'Bearer reader': 'external:dev-org-reader' }[req.headers.authorization ?? ''];
        if (!subject) throw new AuthenticationError('Missing credentials');
        if (!opts.allow.includes('service')) throw new NotAllowedError('services not allowed here');
        return { principal: { type: 'service', subject } };
      },
    };
    const app = express();
    app.use(createRouter({ service: { ingestIssues } as any, httpAuth, userInfo: {} as any, permissions: {} as any }));
    app.use((err: any, _req: any, res: express.Response, _next: any) => {
      res.status({ AuthenticationError: 401, NotAllowedError: 403, InputError: 400 }[err.name as string] ?? 500).json({ error: err.message });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  const post = (token: string) =>
    fetch(`${base}/internal/issues`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ issues: [] }),
    });

  it('accepts the catalog plugin', async () => {
    expect((await post('catalog')).status).toBe(204);
    expect(ingestIssues).toHaveBeenCalledTimes(1);
  });
  it('refuses an external token that is merely allowed to use this plugin', async () => {
    ingestIssues.mockClear();
    expect((await post('reader')).status).toBe(403);
    expect(ingestIssues).not.toHaveBeenCalled();
  });
});
