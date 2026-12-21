import { proxyToOrigin } from '../lib/fixed-origin-proxy.mjs';
import python10 from './neoos-fura-1.0.mjs';
import python11 from './neoos-fura-1.1.mjs';
import python13 from './neoos-fura-1.3.mjs';
import python12 from './neoos-fura-1.2.mjs';

const ORIGIN = 'https://api.n3index.dev';

const clients = new Map([
  [
    'https://fura.neoos.network/sdk/python/1.0/neoos_fura.py',
    { body: python10, digest: 'ZiuLX/HcHf3h/RPFwC4n3SBjNUpwH2tlP4ikT1eBcHs=' },
  ],
  [
    'https://fura.neoos.network/sdk/python/1.1/neoos_fura.py',
    { body: python11, digest: 'zJo7UmpIaOj7OWoPdg5ptp8NfLk45HVqicWZ8geH5ec=' },
  ],
  [
    'https://fura.neoos.network/sdk/python/1.2/neoos_fura.py',
    { body: python12, digest: 'N2QtpYuGDZ68cKnXW3Cmd6s3YqhQ1jM1ovpdUc7uZqU=' },
  ],
  [
    'https://fura.neoos.network/sdk/python/1.3/neoos_fura.py',
    { body: python13, digest: 'Nm6rURdEV2qA4+VY3yhiWzcxNPWcwfbFo7MkuWOnmYs=' },
  ],
]);

export default {
  async fetch(request) {
    const client = clients.get(request.url);
    if (
      client &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !request.signal.aborted
    ) {
      return new Response(request.method === 'HEAD' ? null : client.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="neoos_fura.py"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=3600, no-transform',
          'Repr-Digest': 'sha-256=:' + client.digest + ':',
        },
      });
    }
    const response = await proxyToOrigin(request, ORIGIN);
    // A missing marker cannot establish the cause of a denial on its own.
    if (response.status === 403) {
      response.headers.set('x-neoos-fura-upstream-status', '403');
    } else {
      response.headers.delete('x-neoos-fura-upstream-status');
    }
    return response;
  },
};
