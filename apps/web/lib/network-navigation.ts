import { getSelectedNetworkKey, type NetworkKey } from './networks';

// These routes read the network in a keyed client view. Changing the URL remounts
// their keyed view, including the cancellation of old requests. Other routes
// can use server searchParams (notably the deployment reference on "/").
const clientNetworkViews = new Set([
  '/explorer',
  '/launchpad',
  '/docs/launchpad',
  '/docs/networks',
  '/verifier',
  '/status',
  '/docs/studio',
  '/docs/datafeeds',
  '/docs/feed-status',
]);

export function networkChange(href: string, next: NetworkKey) {
  const url = new URL(href);
  if (getSelectedNetworkKey(url.searchParams.get('network')) === next) return null;
  url.searchParams.set('network', next);
  return { url, clientOnly: clientNetworkViews.has(url.pathname) };
}

export type DashboardTabId = 'overview' | 'providers' | 'oracle' | 'compute' | 'studio' | 'devhub';

export function workflowUrl(href: string, next: DashboardTabId) {
  const url = new URL(href);
  if (next === 'oracle') url.searchParams.delete('workflow');
  else url.searchParams.set('workflow', next);
  return url;
}

// Next tracks the current server-rendered deployment in the history entry.
// A native hash jump creates an entry without that state. Going Back after
// switching networks would then restore the URL but not the deployment.
export function jumpToWorkbench(
  event: Pick<
    MouseEvent,
    'button' | 'defaultPrevented' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'preventDefault'
  >
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  const target = document.getElementById('oracle-workbench');
  if (!target) return;
  event.preventDefault();
  if (window.location.hash !== '#oracle-workbench') {
    window.history.pushState(null, '', '#oracle-workbench');
  }
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
}
