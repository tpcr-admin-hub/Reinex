/* eslint-env node */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

/**
 * An in-memory S3 endpoint on a loopback port, for tests that run an endpoint with the real storage
 * driver. It knows PUT, GET, HEAD, DELETE, DeleteObjects and ListObjectsV2 of one bucket, and checks no
 * signature. While `state.failDeletes` is true, it refuses every deletion.
 *
 * @returns {Promise<{ files: Map<string, Buffer>, state: { failDeletes: boolean }, env: Record<string, string>, close: () => Promise<void> }>}
 */
export async function startLocalS3Server() {
  const bucket = 'test-bucket';
  const files = new Map();
  const state = { failDeletes: false };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const key = decodeURIComponent(url.pathname).replace(`/${bucket}`, '').replace(/^\//, '');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);

    if (request.method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const contents = [...files].filter(([name]) => name.startsWith(prefix))
        .map(([name, content]) => `<Contents><Key>${name}</Key><Size>${content.length}</Size></Contents>`);
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents.join('')}</ListBucketResult>`);
      return;
    }
    if (request.method === 'PUT') {
      files.set(key, Buffer.concat(chunks));
      response.writeHead(200).end();
      return;
    }
    const isBatchDelete = request.method === 'POST' && url.searchParams.has('delete');
    if (state.failDeletes && (isBatchDelete || request.method === 'DELETE')) {
      response.writeHead(403, { 'content-type': 'application/xml' });
      response.end('<Error><Code>AccessDenied</Code></Error>');
      return;
    }
    if (isBatchDelete) {
      for (const [, name] of Buffer.concat(chunks).toString('utf8').matchAll(/<Key>([^<]+)<\/Key>/g)) files.delete(name);
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end('<DeleteResult></DeleteResult>');
      return;
    }
    if (request.method === 'DELETE') {
      files.delete(key);
      response.writeHead(204).end();
      return;
    }
    const content = files.get(key);
    response.writeHead(content ? 200 : 404, {
      'content-length': content?.length ?? 0,
      ...(content ? { etag: `"${createHash('md5').update(content).digest('hex')}"` } : {}),
    });
    response.end(request.method === 'GET' ? content : undefined);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    files,
    state,
    env: {
      SYSTEM_R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      SYSTEM_R2_ACCESS_KEY: 'test',
      SYSTEM_R2_SECRET_KEY: 'test',
      SYSTEM_R2_BUCKET_NAME: bucket,
    },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
