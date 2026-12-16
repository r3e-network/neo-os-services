import { proxyToOrigin } from '../lib/fixed-origin-proxy.mjs';

const ORIGIN = 'https://api.n3index.dev';

export default {
  async fetch(request) {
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
