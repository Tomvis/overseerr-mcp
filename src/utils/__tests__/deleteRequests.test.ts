import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

interface MockRequest {
  id: number;
  is4k: boolean;
  media: { id: number; tmdbId: number; status: number; status4k: number };
}

/** An HD movie request; its 4K version is unknown to Seerr. */
const movie: MockRequest = { id: 289, is4k: false, media: { id: 488, tmdbId: 1422, status: 3, status4k: 1 } };

/**
 * Runs manage_media_requests against a mock Seerr that records every call.
 * Like Seerr, clearing a media row also drops its requests. `fail` maps a call to
 * the statuses it answers with before it starts to succeed.
 */
async function deleteVia(
  args: Record<string, unknown>,
  { requests = [movie], fail = {} }: { requests?: MockRequest[]; fail?: Record<string, number[]> } = {},
) {
  const calls: string[] = [];
  let rows = [...requests];
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const call = `${req.method} ${req.url!.replace('/api/v1', '')}`;
    calls.push(call);
    const send = (status: number, body?: unknown) => {
      res.statusCode = status;
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const failure = fail[call]?.shift();
    if (failure) return send(failure, { message: 'mock failure' });

    const [, method, kind, id, file] = call.match(/^(\w+) \/(request|media)\/(\d+)(\/file\?is4k=\w+)?$/) ?? [];
    const matches = rows.filter(r => (kind === 'request' ? r.id : r.media.id) === Number(id));
    if (method === 'GET' && kind === 'request' && matches[0]) return send(200, { status: 2, ...matches[0] });
    if (method === 'DELETE' && file) return matches[0] ? send(204) : send(404, { message: 'Media not found' });
    if (method === 'DELETE' && (kind === 'media' || matches[0])) {
      rows = rows.filter(r => !matches.includes(r));
      return send(204);
    }
    send(404, { message: `Unexpected API call: ${call}` });
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../../index.js', import.meta.url))],
    env: {
      SEERR_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      SEERR_API_KEY: 'regression-test-key-local-only',
      HTTP_MODE: 'false',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'regression-tests', version: '1.0.0' });
  try {
    await client.connect(transport);
    const response = await client.callTool({ name: 'manage_media_requests', arguments: { action: 'delete', ...args } });
    const content = response.content as Array<{ type: string; text: string }>;
    return { result: JSON.parse(content[0].text), calls };
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => api.close(error => error ? reject(error) : resolve()));
  }
}

test('delete: without removeMedia only the request row goes', async () => {
  const { result, calls } = await deleteVia({ requestIds: [289] });
  assert.equal(result.summary.deleted, 1, JSON.stringify(result));
  assert.deepEqual(calls, ['DELETE /request/289']);
});

test('delete: removeMedia removes the files from the *arr, then clears the media and its requests', async () => {
  const { result, calls } = await deleteVia({ requestIds: [289], removeMedia: true });
  assert.equal(result.summary.deleted, 1, JSON.stringify(result));
  assert.deepEqual(result.results, [{ id: 289, deleted: true, mediaId: 488, mediaRemoved: true }]);
  assert.deepEqual(calls, ['GET /request/289', 'DELETE /media/488/file?is4k=false', 'DELETE /media/488']);
});

test('delete: removeMedia keeps the request when the *arr removal fails', async () => {
  const { result, calls } = await deleteVia(
    { requestIds: [289], removeMedia: true },
    { fail: { 'DELETE /media/488/file?is4k=false': [409] } },
  );
  assert.equal(result.summary.failed, 1, JSON.stringify(result));
  assert.deepEqual(calls, ['GET /request/289', 'DELETE /media/488/file?is4k=false']);
});

test('delete: removeMedia recovers when clearing the media fails once', async () => {
  const { result } = await deleteVia(
    { requestIds: [289], removeMedia: true },
    { fail: { 'DELETE /media/488': [500] } },
  );
  assert.equal(result.summary.deleted, 1, JSON.stringify(result));
});

for (const is4k of [true, false]) {
  test(`delete: removeMedia on the ${is4k ? '4K' : 'HD'} version leaves the other version in Seerr`, async () => {
    const media = { id: 488, tmdbId: 1422, status: 5, status4k: 5 };
    const { result, calls } = await deleteVia(
      { requestIds: [289], removeMedia: true },
      { requests: [{ id: 289, is4k, media }, { id: 290, is4k: !is4k, media }] },
    );
    assert.equal(result.summary.deleted, 1, JSON.stringify(result));
    assert.deepEqual(calls, ['GET /request/289', `DELETE /media/488/file?is4k=${is4k}`, 'DELETE /request/289']);
  });
}

test('delete: removeMedia removes a show once for several of its requests', async () => {
  const { result, calls } = await deleteVia(
    { requestIds: [289, 290], removeMedia: true },
    { requests: [movie, { ...movie, id: 290 }] },
  );
  assert.equal(result.summary.deleted, 2, JSON.stringify(result));
  assert.deepEqual(calls.filter(call => call.startsWith('DELETE')), [
    'DELETE /media/488/file?is4k=false',
    'DELETE /media/488',
  ]);
});
