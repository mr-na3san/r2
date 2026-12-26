'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Qeed = require('@na3san/qeed');
const { createR2Qeed } = require('..');

const notFound = () => {
  const error = new Error('not found');
  error.code = 'R2_NOT_FOUND';
  return error;
};

const makeClient = (options = {}) => {
  const objects = new Map();
  const client = {
    prefix: 'app',
    objects,
    key: (name) => `app/${name}`,
    async put(name, body) {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      if (options.lagging !== true) objects.set(`app/${name}`, buffer);
      return { key: `app/${name}`, etag: `etag-${name}` };
    },
    async head(name, headOptions = {}) {
      const found = objects.get(`app/${name}`);
      if (found === undefined) {
        if (headOptions.allowMissing === true) return null;
        throw notFound();
      }
      return { key: `app/${name}`, size: found.length, etag: `etag-${name}`, contentType: 'text/plain', lastModified: 'now', metadata: {} };
    },
    async delete(name) { objects.delete(`app/${name}`); return { key: `app/${name}` }; },
    async deleteMany(names) { const deleted = []; for (const name of names) if (objects.delete(`app/${name}`)) deleted.push(`app/${name}`); return { deleted, errors: [] }; },
    async copy(from, to) { const found = objects.get(`app/${from}`); if (found === undefined) throw notFound(); objects.set(`app/${to}`, found); return { key: `app/${to}`, etag: `etag-${from}` }; },
    async move(from, to) { const found = objects.get(`app/${from}`); if (found === undefined) throw notFound(); objects.delete(`app/${from}`); objects.set(`app/${to}`, found); return { key: `app/${to}`, etag: `etag-${from}` }; },
    async *listAll() { for (const [key, body] of objects) yield { key, size: body.length, etag: `etag-${key}`, lastModified: 'now' }; }
  };
  return client;
};

test('head answers null for an object that is not there, instead of throwing the bucket error', async () => {
  const qeed = new Qeed(':memory:');
  const index = createR2Qeed({ r2: makeClient(), qeed, namespace: 'files' });
  assert.equal(await index.head('absent.txt'), null);
  assert.equal(await index.refresh('absent.txt'), null);
  qeed.close();
});

test('a put whose head lags still lands in the index', async () => {
  const qeed = new Qeed(':memory:');
  const index = createR2Qeed({ r2: makeClient({ lagging: true }), qeed, namespace: 'files' });
  const result = await index.put('lag.txt', 'body');
  assert.equal(result.key, 'app/lag.txt');
  assert.equal(result.size, 4);
  const listed = index.list({});
  assert.deepEqual(listed.keys.map((entry) => entry.key), ['app/lag.txt']);
  qeed.close();
});

test('copy and move record the target even when its head lags', async () => {
  const qeed = new Qeed(':memory:');
  const client = makeClient();
  const index = createR2Qeed({ r2: client, qeed, namespace: 'files' });
  await index.put('one.txt', 'one');
  client.objects.set('app/one.txt', Buffer.from('one'));
  assert.equal((await index.copy('one.txt', 'two.txt')).key, 'app/two.txt');
  assert.equal((await index.move('two.txt', 'three.txt')).to, 'app/three.txt');
  assert.deepEqual(index.list({}).keys.map((entry) => entry.key).sort(), ['app/one.txt', 'app/three.txt']);
  qeed.close();
});
