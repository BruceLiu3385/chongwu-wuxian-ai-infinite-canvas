export function publisherConfig() {
  const address = process.env.CHONGWU_PUBLISHER_URL?.trim();
  const key = process.env.CHONGWU_PUBLISHER_KEY?.trim();
  if (!address || !key) return undefined;
  try {
    const url = new URL(address);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') return undefined;
    return { origin: url.origin, key };
  } catch {
    return undefined;
  }
}
