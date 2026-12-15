import { readRelayerPage } from '@/lib/relayer-reads';

export function GET(request: Request) {
  return readRelayerPage(request, 'dead-letters');
}
