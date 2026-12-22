const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createR2, R2Error } = require('../index');
const { startMockS3, accessKeyId, secretAccessKey } = require('./mock-s3');

let mock;
let r2;

test.before(async () => {
  mock = await startMockS3();
  r2 = createR2({
    accessKeyId,
    secretAccessKey,
    bucket: 'test-bucket',
    endpoint: mock.url,
    prefix: 'app',
    retries: 0,
    timeout: 5000
  });
});

test.after(async () => {
  await mock.close();
});

test('put, get, head and delete round trip under the prefix', async () => {
  const stored = await r2.put('notes/a.txt', 'hello', { contentType: 'text/plain' });
  assert.equal(stored.key, 'app/notes/a.txt');
  assert.equal(stored.etag, crypto.createHash('md5').update('hello').digest('hex'));
  const stream = await r2.get('notes/a.txt');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'hello');
  assert.equal(stream.key, 'app/notes/a.txt');
  assert.equal(stream.size, 5);
  const buffer = await r2.get('notes/a.txt', { asBuffer: true });
  assert.equal(buffer.toString(), 'hello');
  const head = await r2.head('notes/a.txt');
  assert.equal(head.size, 5);
  assert.equal(head.contentType, 'text/plain');
  await r2.delete('notes/a.txt');
  assert.equal(await r2.head('notes/a.txt', { allowMissing: true }), null);
});

test('a missing key throws R2_NOT_FOUND', async () => {
  await assert.rejects(r2.get('missing.txt'), (error) => error instanceof R2Error && error.code === 'R2_NOT_FOUND');
  await assert.rejects(r2.head('missing.txt'), (error) => error.code === 'R2_NOT_FOUND');
});

test('rejects keys that would escape the prefix', () => {
  assert.throws(() => r2.key(''), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.key('/etc/passwd'), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.key('a/../b'), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.key('a//b'), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.key('a\\b'), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.key('x'.repeat(1025)), (error) => error.code === 'R2_INVALID');
  assert.equal(r2.key('a/b.txt'), 'app/a/b.txt');
  assert.throws(() => createR2({ accessKeyId, secretAccessKey, bucket: 'b', endpoint: mock.url, prefix: '..' }), (error) => error.code === 'R2_INVALID');
});

test('list paginates with a cursor and groups prefixes', async () => {
  for (const name of ['list/a.txt', 'list/b.txt', 'list/c.txt']) await r2.put(name, name);
  const first = await r2.list({ prefix: 'list/', maxKeys: 2 });
  assert.equal(first.keys.length, 2);
  assert.equal(first.truncated, true);
  const second = await r2.list({ prefix: 'list/', maxKeys: 2, cursor: first.cursor });
  assert.equal(second.keys.length, 1);
  assert.equal(second.truncated, false);
  assert.equal(second.cursor, null);
  const names = [...first.keys, ...second.keys].map((entry) => entry.key).sort();
  assert.deepEqual(names, ['app/list/a.txt', 'app/list/b.txt', 'app/list/c.txt']);
  await r2.put('tree/x/1.txt', 'x');
  await r2.put('tree/y/2.txt', 'y');
  const grouped = await r2.list({ prefix: 'tree/', delimiter: '/' });
  assert.deepEqual(grouped.prefixes.sort(), ['app/tree/x/', 'app/tree/y/']);
  assert.equal(grouped.keys.length, 0);
  const collected = [];
  for await (const entry of r2.listAll({ prefix: 'list/' })) collected.push(entry.key);
  assert.equal(collected.length, 3);
});

test('deleteMany splits into batches of 1000', async () => {
  const keys = Array.from({ length: 1001 }, (_, index) => 'bulk/' + index);
  const result = await r2.deleteMany(keys);
  assert.equal(result.deleted.length, 1001);
  assert.equal(result.errors.length, 0);
  const posts = mock.state.requests.filter((request) => request.method === 'POST' && request.search.includes('delete'));
  assert.equal(posts.length, 2);
});

test('copy, move and rename keep the content', async () => {
  await r2.put('src.txt', 'copy me');
  const copied = await r2.copy('src.txt', 'dst.txt');
  assert.ok(copied.etag);
  assert.equal((await r2.get('dst.txt', { asBuffer: true })).toString(), 'copy me');
  await r2.move('dst.txt', 'moved.txt');
  assert.equal(await r2.head('dst.txt', { allowMissing: true }), null);
  assert.equal((await r2.get('moved.txt', { asBuffer: true })).toString(), 'copy me');
  await r2.rename('moved.txt', 'renamed.txt');
  assert.equal((await r2.get('renamed.txt', { asBuffer: true })).toString(), 'copy me');
});

test('presigned URLs work without the client', async () => {
  const putUrl = r2.presignPut('signed/upload.txt', { expiresIn: 60 });
  const putResponse = await fetch(putUrl, { method: 'PUT', body: 'signed body' });
  assert.equal(putResponse.status, 200);
  const getUrl = r2.presignGet('signed/upload.txt', { expiresIn: 60 });
  const getResponse = await fetch(getUrl);
  assert.equal(getResponse.status, 200);
  assert.equal(await getResponse.text(), 'signed body');
  assert.throws(() => r2.presign('DELETE', 'x'), (error) => error.code === 'R2_INVALID');
  assert.throws(() => r2.presignGet('x', { expiresIn: 700000 }), (error) => error.code === 'R2_INVALID');
});

test('conditional writes are enforced', async () => {
  await r2.put('cond.txt', 'one', { ifNoneMatch: '*' });
  await assert.rejects(r2.put('cond.txt', 'two', { ifNoneMatch: '*' }), (error) => error.code === 'R2_PRECONDITION');
  const head = await r2.head('cond.txt');
  await r2.put('cond.txt', 'two', { ifMatch: head.etag });
  assert.equal((await r2.get('cond.txt', { asBuffer: true })).toString(), 'two');
  await assert.rejects(r2.put('cond.txt', 'three', { ifMatch: 'deadbeef' }), (error) => error.code === 'R2_PRECONDITION');
});

test('sha256 verifies the payload end to end', async () => {
  await r2.put('hash.txt', 'checksum me', { sha256: true });
  const head = await r2.head('hash.txt');
  assert.equal(head.checksumSha256, crypto.createHash('sha256').update('checksum me').digest('base64'));
  const wrong = crypto.createHash('sha256').update('other').digest('hex');
  await assert.rejects(r2.put('hash.txt', 'checksum me', { sha256: wrong }), (error) => error.code === 'R2_CHECKSUM');
});

test('stream and file bodies upload with a known size', async () => {
  await r2.put('stream.txt', Readable.from(['streamed ', 'content']), { size: 16 });
  assert.equal((await r2.get('stream.txt', { asBuffer: true })).toString(), 'streamed content');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'r2-test-'));
  const file = path.join(directory, 'input.txt');
  await fsp.writeFile(file, 'from disk');
  await r2.put('file.txt', { path: file });
  assert.equal((await r2.get('file.txt', { asBuffer: true })).toString(), 'from disk');
  await assert.rejects(r2.put('bad.txt', Readable.from(['x'])), (error) => error.code === 'R2_INVALID');
});

test('download writes to disk and checks the size', async () => {
  await r2.put('download.txt', 'to disk');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'r2-download-'));
  const destination = path.join(directory, 'out.txt');
  const result = await r2.download('download.txt', destination);
  assert.equal(result.size, 7);
  assert.equal(await fsp.readFile(destination, 'utf8'), 'to disk');
});

test('publicUrl joins the custom domain and the prefix', () => {
  const client = createR2({
    accessKeyId,
    secretAccessKey,
    bucket: 'test-bucket',
    endpoint: mock.url,
    prefix: 'app',
    publicBaseUrl: 'https://cdn.example.com/'
  });
  assert.equal(client.publicUrl('a b.png'), 'https://cdn.example.com/app/a%20b.png');
  const plain = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url });
  assert.throws(() => plain.publicUrl('a.png'), (error) => error.code === 'R2_INVALID');
});

test('metadata survives a round trip', async () => {
  await r2.put('meta.txt', 'x', { metadata: { Owner: 'na3san' } });
  const head = await r2.head('meta.txt');
  assert.equal(head.metadata.owner, 'na3san');
});

test('retries a 503 and then succeeds', async () => {
  const client = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, retries: 2, baseDelay: 1 });
  await client.put('retry.txt', 'retried');
  mock.state.failures.push({
    match: (request, url) => request.method === 'GET' && url.pathname === '/test-bucket/retry.txt',
    status: 503,
    code: 'SlowDown',
    message: 'try again'
  });
  const buffer = await client.get('retry.txt', { asBuffer: true });
  assert.equal(buffer.toString(), 'retried');
  assert.equal(mock.state.failures.length, 0);
});

test('honours Retry-After on a 429', async () => {
  const client = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, retries: 1, baseDelay: 1 });
  await client.put('limited.txt', 'ok');
  mock.state.failures.push({
    match: (request, url) => url.pathname === '/test-bucket/limited.txt',
    status: 429,
    code: 'SlowDown',
    headers: { 'retry-after': '0' }
  });
  const buffer = await client.get('limited.txt', { asBuffer: true });
  assert.equal(buffer.toString(), 'ok');
});

test('gives up after the retry budget', async () => {
  const client = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, retries: 1, baseDelay: 1 });
  await client.put('down.txt', 'x');
  mock.state.failures.push({ match: (request, url) => url.pathname === '/test-bucket/down.txt', status: 500, code: 'InternalError', times: 5 });
  await assert.rejects(client.get('down.txt'), (error) => error.code === 'R2_SERVER');
});

test('maps a bad signature to R2_FORBIDDEN', async () => {
  const client = createR2({ accessKeyId, secretAccessKey: 'wrong-secret', bucket: 'test-bucket', endpoint: mock.url, retries: 0 });
  await assert.rejects(client.put('forbidden.txt', 'x'), (error) => error.code === 'R2_FORBIDDEN' && error.status === 403);
});

test('times out a slow request', async () => {
  const client = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, retries: 0, timeout: 20 });
  mock.state.failures.push({
    match: (request, url) => url.pathname === '/test-bucket/slow.txt',
    status: 200,
    code: 'InternalError',
    delayMs: 150
  });
  await assert.rejects(client.get('slow.txt'), (error) => error.code === 'R2_TIMEOUT');
});
