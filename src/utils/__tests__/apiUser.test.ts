import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/** Files a request through the real server and returns the X-API-User header Seerr received. */
async function apiUserHeader(env: Record<string, string>) {
  let header: string | string[] | undefined;
  const api = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/request') header = req.headers['x-api-user'];
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 1, status: 2, title: 'Movie' }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../../index.js', import.meta.url))],
    env: {
      SEERR_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      SEERR_API_KEY: 'regression-test-key-local-only',
      HTTP_MODE: 'false',
      ...env,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'regression-tests', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: 'request_media', arguments: { mediaType: 'movie', mediaId: 550 } });
    assert.ok(!result.isError, JSON.stringify(result));
    return header;
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => api.close(error => error ? reject(error) : resolve()));
  }
}

test('SEERR_API_USER: requests are filed as that user', async () => {
  assert.equal(await apiUserHeader({ SEERR_API_USER: '2' }), '2');
});

for (const env of [{}, { SEERR_API_USER: '' }] as Record<string, string>[]) {
  test(`SEERR_API_USER ${'SEERR_API_USER' in env ? 'empty' : 'unset'}: no X-API-User header`, async () => {
    assert.equal(await apiUserHeader(env), undefined);
  });
}

test('SEERR_API_USER: anything but a user id stops the server', async () => {
  await assert.rejects(apiUserHeader({ SEERR_API_USER: 'tom' }));
});
