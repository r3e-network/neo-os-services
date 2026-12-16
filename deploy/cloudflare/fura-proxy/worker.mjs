import { proxyToOrigin } from '../lib/fixed-origin-proxy.mjs';
import pythonClient from './neoos-fura-1.0.mjs';

const ORIGIN = 'https://api.n3index.dev';

const CLIENT_URL = 'https://fura.neoos.network/sdk/python/1.0/neoos_fura.py';

export default {
  async fetch(request) {
    if (
      request.url === CLIENT_URL &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !request.signal.aborted
    ) {
      return new Response(request.method === 'HEAD' ? null : pythonClient, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="neoos_fura.py"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=3600, no-transform',
          'Repr-Digest': 'sha-256=:ZiuLX/HcHf3h/RPFwC4n3SBjNUpwH2tlP4ikT1eBcHs=:',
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
