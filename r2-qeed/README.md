# @na3san/r2-qeed

A Qeed-backed key index and metadata cache for [`@na3san/r2`](https://www.npmjs.com/package/@na3san/r2). Listing and `head` answer from a local Qeed database instead of calling R2.

```bash
npm install @na3san/r2 @na3san/qeed @na3san/r2-qeed
```

Requires Node.js 22 or newer, because `@na3san/qeed` does.

```js
const { createR2 } = require('@na3san/r2');
const Qeed = require('@na3san/qeed');
const { createR2Qeed } = require('@na3san/r2-qeed');

const r2 = createR2({
  accountId: process.env.R2_ACCOUNT_ID,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  bucket: 'my-bucket',
  prefix: 'app'
});

const qeed = new Qeed('r2-index.sqlite');
const index = createR2Qeed({ r2, qeed, namespace: 'files', headTtl: 60000 });
```

## Options

| option | default | meaning |
| --- | --- | --- |
| `r2` | required | a client from `createR2` |
| `qeed` | required | a Qeed handle |
| `namespace` | `r2-index` | Qeed namespace holding the index |
| `headTtl` | `60000` | milliseconds a cached `head` stays fresh |

## Methods

- `put(key, body, options)` uploads through `r2.put`, then records size, ETag, content type and metadata in the index.
- `get(key, options)` passes straight through to `r2.get`.
- `head(key, { fresh })` answers from the index while the entry is younger than `headTtl`, otherwise refreshes from R2. `fresh: true` always refreshes.
- `refresh(key)` is `head` with `fresh: true`.
- `delete(key)` deletes from R2 and drops the index entry.
- `deleteMany(keys)` deletes in batches and drops the entries.
- `copy(from, to)` and `move(from, to)` keep both sides of the index correct.
- `list({ prefix, delimiter, cursor, maxKeys })` answers from Qeed. The cursor is an offset, so pages stay consistent as long as writes are not interleaved with reads.
- `sync({ prefix })` walks the bucket with `r2.listAll` and reconciles the index: new keys are added, keys that no longer exist are dropped.
- `stats({ prefix })` returns `{ keys, bytes }` from the index.

## What it does not do

The index only knows about writes that go through it. Objects written straight to the bucket, by another service or by `r2` directly, are invisible to `list` and `head` until `sync()` runs. Run `sync()` after any external writer, or send all writes through the index.

## TypeScript

The package ships its own declarations in `index.d.ts`: `createR2Qeed` takes `R2QeedOptions` and returns an `R2QeedIndex` typed through `put`, `get`, `head`, `refresh`, `delete`, `deleteMany`, `copy`, `move`, `list`, `sync` and `stats`. `@na3san/r2` ships no declarations of its own, so the client is described structurally by the `R2Client` interface here, which a client from `createR2` satisfies without a cast.

## Changes

**0.1.7** - packaging only, no code change. The package ships its own TypeScript declarations and the manifest points at them with `types`.

**0.1.6** - packaging only, no code change. The `engines` field now says Node.js 22 or newer, which is what the required `@na3san/qeed` needs, and the README says so too.

**0.1.5** - a failed `head` no longer fails a write that already landed: `put`, `copy` and `move` fall back to the values the write returned, and `list`, `sync` and `stats` pass a prefix only when there is one, so an index with no prefix reads the whole namespace instead of a prefix of the empty string.

**0.1.4** - `head` on a missing object answers null instead of throwing, and a `put` whose head lags the upload records the values the write returned instead of failing after the object landed.

## License

MIT