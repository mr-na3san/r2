const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createR2 } = require('../index');
const { startMockS3, accessKeyId, secretAccessKey } = require('./mock-s3');

const megabyte = 1024 * 1024;
let mock;
let r2;
let directory;

test.before(async () => {
  mock = await startMockS3();
  r2 = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, prefix: 'app', retries: 0, timeout: 20000 });
  directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'r2-multipart-'));
});

test.after(async () => {
  await mock.close();
  await fsp.rm(directory, { recursive: true, force: true });
});

function manifestFor(name) {
  return path.join(directory, name + '.json');
}

test('uploadBig uploads in parts and matches the bytes', async () => {
  const content = crypto.randomBytes(12 * megabyte);
  const manifestPath = manifestFor('plain');
  const result = await r2.uploadBig('big/random.bin', content, { partSize: 5 * megabyte, concurrency: 2, manifestPath });
  assert.equal(result.parts, 3);
  assert.equal(result.partSize, 5 * megabyte);
  const stored = mock.state.objects.get('app/big/random.bin');
  assert.equal(stored.body.length, content.length);
  assert.ok(stored.body.equals(content));
  assert.equal(fs.existsSync(manifestPath), false);
});

test('uploadBig resumes after a failed part without re-uploading finished parts', async () => {
  const content = crypto.randomBytes(12 * megabyte);
  const manifestPath = manifestFor('resume');
  mock.state.failures.push({
    match: (request, url) => request.method === 'PUT' && url.search.includes('partNumber=2'),
    status: 500,
    code: 'InternalError'
  });
  await assert.rejects(r2.uploadBig('big/resume.bin', content, { partSize: 5 * megabyte, concurrency: 1, manifestPath }));
  assert.equal(fs.existsSync(manifestPath), true);
  const firstPartBefore = mock.state.requests.filter((request) => request.method === 'PUT' && request.search.includes('partNumber=1')).length;
  assert.ok(firstPartBefore >= 1);
  const result = await r2.uploadBig('big/resume.bin', content, { partSize: 5 * megabyte, concurrency: 1, manifestPath });
  assert.equal(result.parts, 3);
  const firstPartAfter = mock.state.requests.filter((request) => request.method === 'PUT' && request.search.includes('partNumber=1')).length;
  assert.equal(firstPartAfter, firstPartBefore);
  const stored = mock.state.objects.get('app/big/resume.bin');
  assert.ok(stored.body.equals(content));
  assert.equal(fs.existsSync(manifestPath), false);
});

test('uploadBig reads a stream source', async () => {
  const content = crypto.randomBytes(6 * megabyte);
  const stream = Readable.from([content.subarray(0, 3 * megabyte), content.subarray(3 * megabyte)]);
  const result = await r2.uploadBig('big/stream.bin', stream, { partSize: 5 * megabyte, concurrency: 2, manifestPath: manifestFor('stream') });
  assert.equal(result.parts, 2);
  assert.ok(mock.state.objects.get('app/big/stream.bin').body.equals(content));
});

test('uploadBig reads a file source', async () => {
  const content = crypto.randomBytes(7 * megabyte);
  const file = path.join(directory, 'input.bin');
  await fsp.writeFile(file, content);
  const result = await r2.uploadBig('big/file.bin', { path: file }, { partSize: 5 * megabyte, concurrency: 2, manifestPath: manifestFor('file') });
  assert.equal(result.parts, 2);
  assert.ok(mock.state.objects.get('app/big/file.bin').body.equals(content));
});

test('uploadBig stores an empty payload with a single put', async () => {
  const result = await r2.uploadBig('big/empty.bin', Buffer.alloc(0), { manifestPath: manifestFor('empty') });
  assert.equal(result.parts, 0);
  assert.equal(mock.state.objects.get('app/big/empty.bin').body.length, 0);
});

test('uploadBig refuses a part size below the S3 minimum', async () => {
  await assert.rejects(
    r2.uploadBig('big/small.bin', Buffer.from('x'), { partSize: 1024, manifestPath: manifestFor('small') }),
    (error) => error.code === 'R2_INVALID'
  );
});
