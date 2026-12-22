export function normalizeSlackRelayBaseUrl(relayBaseUrl: string): string {
  const normalized = relayBaseUrl.trim();
  if (!normalized) throw new Error('Slack relay base URL is required');
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error('Slack relay base URL is invalid');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Slack relay base URL must use http or https');
  }
  const host = url.hostname.toLowerCase();
  if (host === 'api.agents.hypercli.com') {
    url.hostname = 'api.hypercli.com';
  } else if (host === 'api.agents.dev.hypercli.com') {
    url.hostname = 'api.dev.hypercli.com';
  }
  url.pathname = '';
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}
