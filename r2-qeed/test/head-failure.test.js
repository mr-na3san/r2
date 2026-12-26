'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Qeed = require('@na3san/qeed');
const { createR2Qeed } = require('..');

const makeClient = () => {
  const objects = new Map();
  return {
    prefix: 'app',
    objects,
    key: (name) => `app/${name}`,
    async put(name, body) {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      objects.set(`app/${name}`, buffer);
      return { key: `app/${name}`, etag: `etag-${name}` };
    },
    async get(name) {
      const found = objects.get(`app/${name}`);
      if (found === undefined) throw new Error('not found');
      return { body: found, key: `app/${name}` };
    },
    async head() {
      throw new Error('head unavailable');
    },
    async delete(name) { objects.delete(`app/${name}`); return { key: `app/${name}` }; },
    async copy(from, to) {
      const found = objects.get(`app/${from}`);
      if (found === undefined) throw new Error('not found');
      objects.set(`app/${to}`, found);
      return { key: `app/${to}`, etag: `etag-${from}` };
    },
    async move(from, to) {
      const found = objects.get(`app/${from}`);
      if (found === undefined) throw new Error('not found');
      objects.delete(`app/${from}`);
      objects.set(`app/${to}`, found);
      return { key: `app/${to}`, etag: `etag-${from}` };
    },
    async *listAll() {}
  };
};

test('put survives a head failure', async () => {
  const db = new Qeed(':memory:');
  const r2 = makeClient();
  const store = createR2Qeed({ r2, qeed: db });
  const result = await store.put('alpha', 'value');
  assert.equal(result.key, 'app/alpha');
  assert.equal(String((await store.get('alpha')).body), 'value');
  db.close();
});

test('copy survives a head failure', async () => {
  const db = new Qeed(':memory:');
  const r2 = makeClient();
  const store = createR2Qeed({ r2, qeed: db });
  await store.put('alpha', 'value');
  const result = await store.copy('alpha', 'beta');
  assert.equal(result.key, 'app/beta');
  const beta = store.list().keys.find((item) => item.key === 'app/beta');
  assert.equal(beta.etag, 'etag-alpha');
  assert.equal(String((await store.get('beta')).body), 'value');
  db.close();
});

test('move survives a head failure', async () => {
  const db = new Qeed(':memory:');
  const r2 = makeClient();
  const store = createR2Qeed({ r2, qeed: db });
  await store.put('alpha', 'value');
  const result = await store.move('alpha', 'gamma');
  assert.equal(result.to, 'app/gamma');
  const keys = store.list().keys;
  const gamma = keys.find((item) => item.key === 'app/gamma');
  assert.equal(gamma.etag, 'etag-alpha');
  assert.equal(keys.find((item) => item.key === 'app/alpha'), undefined);
  assert.equal(String((await store.get('gamma')).body), 'value');
  db.close();
});
