if (process.env.AUTOSHIP_REMOTE_TEST !== '1' || !/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')
  || !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.AUTOSHIP_FIXTURE_ORIGIN ?? '')) {
  throw new Error('isolated_operations_fixture_required');
}

const originalFetch = globalThis.fetch;
const origins = new Map([
  ['https://api.github.com', 'github'], ['https://api.deepseek.com', 'deepseek'], ['https://api.typesafe.ai', 'typesafe'],
]);
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  const url = new URL(request.url);
  if (url.hostname === '127.0.0.1' && url.protocol === 'http:') return originalFetch(request, { redirect: 'error' });
  const service = origins.get(url.origin);
  if (!service || !/^(Bearer|token) fixture-/.test(request.headers.get('authorization') ?? '')) throw new Error('fixture_refused_external_request');
  return originalFetch(`${process.env.AUTOSHIP_FIXTURE_ORIGIN}/${service}${url.pathname}${url.search}`, {
    method: request.method, redirect: 'error', signal: request.signal,
    headers: { 'content-type': 'application/json' },
    ...(['GET', 'HEAD'].includes(request.method) ? {} : { body: await request.text() }),
  });
};
