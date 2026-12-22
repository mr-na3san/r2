const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createR2 } = require('../../index');
const { createR2Qeed } = require('../index');
const { startMockS3, accessKeyId, secretAccessKey } = require('../../test/mock-s3');

let Qeed;
try {
  Qeed = require('@na3san/qeed');
} catch (error) {
  Qeed = null;
}

function listCalls(mock) {
  return mock.state.requests.filter((request) => request.search.includes('list-type=2')).length;
}

function headCalls(mock) {
  return mock.state.requests.filter((request) => request.method === 'HEAD').length;
}

if (Qeed) {
  let mock;
  let r2;
  let qeed;
  let index;
  let directory;

  test.before(async () => {
    mock = await startMockS3();
    directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'r2-qeed-'));
    r2 = createR2({ accessKeyId, secretAccessKey, bucket: 'test-bucket', endpoint: mock.url, prefix: 'app', retries: 0 });
    qeed = new Qeed(path.join(directory, 'index.sqlite'), { namespace: 'test' });
    index = createR2Qeed({ r2, qeed, namespace: 'test-index', headTtl: 60000 });
  });

  test.after(async () => {
    qeed.close();
    await mock.close();
    await fsp.rm(directory, { recursive: true, force: true });
  });

  test('put indexes the object and list answers from qeed without an S3 list', async () => {
    await index.put('notes/a.txt', 'alpha', { contentType: 'text/plain' });
    await index.put('notes/b.txt', 'beta');
    const before = listCalls(mock);
    const page = index.list({ prefix: 'notes/' });
    assert.equal(listCalls(mock), before);
    assert.deepEqual(page.keys.map((entry) => entry.key), ['app/notes/a.txt', 'app/notes/b.txt']);
    assert.equal(page.keys[0].size, 5);
    assert.equal(page.keys[0].contentType, 'text/plain');
    assert.equal(page.truncated, false);
  });

  test('head is served from the index until the ttl expires', async () => {
    const before = headCalls(mock);
    const first = await index.head('notes/a.txt');
    assert.equal(headCalls(mock), before);
    assert.equal(first.size, 5);
    const refreshed = await index.refresh('notes/a.txt');
    assert.equal(headCalls(mock), before + 1);
    assert.equal(refreshed.size, 5);
  });

  test('delete removes the entry from the index', async () => {
    await index.delete('notes/b.txt');
    const page = index.list({ prefix: 'notes/' });
    assert.deepEqual(page.keys.map((entry) => entry.key), ['app/notes/a.txt']);
    assert.equal(await r2.head('notes/b.txt', { allowMissing: true }), null);
  });

  test('list paginates by cursor and groups delimiters', async () => {
    await index.put('tree/x/1.txt', 'x');
    await index.put('tree/y/2.txt', 'y');
    const first = index.list({ prefix: 'tree/', maxKeys: 1 });
    assert.equal(first.keys.length, 1);
    assert.equal(first.truncated, true);
    const second = index.list({ prefix: 'tree/', maxKeys: 1, cursor: first.cursor });
    assert.equal(second.keys.length, 1);
    assert.notEqual(second.keys[0].key, first.keys[0].key);
    const grouped = index.list({ prefix: 'tree/', delimiter: '/' });
    assert.deepEqual(grouped.prefixes, ['app/tree/x/', 'app/tree/y/']);
    assert.equal(grouped.keys.length, 0);
  });

  test('copy and move keep the index in step', async () => {
    await index.copy('notes/a.txt', 'notes/copy.txt');
    assert.equal(index.list({ prefix: 'notes/' }).keys.length, 2);
    await index.move('notes/copy.txt', 'notes/moved.txt');
    const keys = index.list({ prefix: 'notes/' }).keys.map((entry) => entry.key).sort();
    assert.deepEqual(keys, ['app/notes/a.txt', 'app/notes/moved.txt']);
  });

  test('sync rebuilds the index from the bucket', async () => {
    await r2.put('outside/1.txt', 'direct');
    await r2.put('outside/2.txt', 'direct');
    const result = await index.sync();
    assert.ok(result.indexed >= 4);
    const keys = index.list({ prefix: 'outside/' }).keys.map((entry) => entry.key).sort();
    assert.deepEqual(keys, ['app/outside/1.txt', 'app/outside/2.txt']);
    await r2.delete('outside/2.txt');
    const second = await index.sync();
    assert.equal(second.removed, 1);
    assert.deepEqual(index.list({ prefix: 'outside/' }).keys.map((entry) => entry.key), ['app/outside/1.txt']);
  });

  test('stats reports the indexed key count and bytes', async () => {
    const stats = index.stats();
    assert.ok(stats.keys >= 3);
    assert.ok(stats.bytes > 0);
  });
} else {
  test('qeed is not installed, index tests skipped', () => {
    assert.equal(Qeed, null);
  });
}
