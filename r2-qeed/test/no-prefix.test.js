'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Qeed = require('@na3san/qeed');
const { createR2Qeed } = require('..');

const makeClient = (options = {}) => {
  const objects = new Map();
  const client = {
    objects,
    key: (name) => name,
    async put(name, body) {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      objects.set(name, buffer);
      return { key: name, etag: `etag-${name}` };
    },
    async head(name, headOptions = {}) {
      if (options.headFails === true) {
        const error = new Error('service unavailable');
        error.code = 'R2_UNAVAILABLE';
        throw error;
      }
      const found = objects.get(name);
      if (found === undefined) {
        if (headOptions.allowMissing === true) return null;
        const error = new Error('not found');
        error.code = 'R2_NOT_FOUND';
        throw error;
      }
      return { key: name, size: found.length, etag: `etag-${name}`, contentType: 'text/plain', lastModified: 'now', metadata: {} };
    },
    async delete(name) { objects.delete(name); return { key: name }; },
    async deleteMany(names) { return { deleted: names, errors: [] }; },
    async copy(from, to) { objects.set(to, objects.get(from)); return { key: to, etag: `etag-${from}` }; },
    async move(from, to) { objects.set(to, objects.get(from)); objects.delete(from); return { key: to, etag: `etag-${from}` }; },
    async *listAll() { for (const [key, body] of objects) yield { key, size: body.length, etag: `etag-${key}`, lastModified: 'now' }; }
  };
  return client;
};

test('list, stats and sync work with no prefix configured', async () => {
  const db = new Qeed(':memory:');
  const client = makeClient();
  const index = createR2Qeed({ r2: client, qeed: db });
  await index.put('one.txt', 'a');
  await index.put('two.txt', 'bb');
  const listed = index.list();
  assert.deepEqual(listed.keys.map((entry) => entry.key).sort(), ['one.txt', 'two.txt']);
  const stats = index.stats();
  assert.equal(stats.keys, 2);
  const synced = await index.sync();
  assert.equal(synced.indexed, 2);
  assert.equal(synced.removed, 0);
  db.close();
});

test('a prefix that is set still narrows the listing', async () => {
  const db = new Qeed(':memory:');
  const client = makeClient();
  const index = createR2Qeed({ r2: client, qeed: db });
  await index.put('keep.txt', 'a');
  index.list({ prefix: 'keep' });
  assert.equal(index.stats({ prefix: 'keep' }).keys, 1);
  assert.equal(index.stats({ prefix: 'nothing' }).keys, 0);
  db.close();
});

test('a failing head after a successful put does not orphan the object', async () => {
  const db = new Qeed(':memory:');
  const client = makeClient({ headFails: true });
  const index = createR2Qeed({ r2: client, qeed: db });
  const result = await index.put('orphan.txt', 'body');
  assert.equal(result.key, 'orphan.txt');
  const entry = index.list().keys.find((item) => item.key === 'orphan.txt');
  assert.ok(entry, 'the index has an entry for the uploaded object');
  assert.equal(entry.etag, 'etag-orphan.txt');
  db.close();
});
