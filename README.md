# @na3san/r2

A Cloudflare R2 client for Node.js with no dependencies. It signs requests itself with `node:crypto` and `fetch`, streams objects instead of buffering them, turns S3 XML errors into stable codes, and resumes multipart uploads after a crash.

Requires Node.js 18 or newer.

```bash
npm install @na3san/r2
```

## Quick start

```js
const { createR2 } = require('@na3san/r2');

const r2 = createR2({
  accountId: 'a1b2c3',
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  bucket: 'my-bucket',
  prefix: 'app',
  publicBaseUrl: 'https://cdn.example.com'
});

await r2.put('notes/a.txt', 'hello', { contentType: 'text/plain' });

const head = await r2.head('notes/a.txt');
const stream = await r2.get('notes/a.txt');
const buffer = await r2.get('notes/a.txt', { asBuffer: true });

await r2.delete('notes/a.txt');
```

`prefix` is optional. When it is set, every key is resolved under it and a key that tries to leave it is refused.

## Options

| option | default | meaning |
| --- | --- | --- |
| `accessKeyId`, `secretAccessKey` | required | R2 API token credentials |
| `bucket` | required | bucket name |
| `accountId` | - | builds `https://<accountId>.r2.cloudflarestorage.com` |
| `endpoint` | - | full endpoint override, used instead of `accountId` |
| `prefix` | `''` | key prefix applied to every call |
| `region` | `auto` | signing region |
| `publicBaseUrl` | - | domain used by `publicUrl()` |
| `retries` | `2` | retries after the first attempt, for 429 and 5xx |
| `timeout` | `30000` | milliseconds per attempt |
| `baseDelay` | `200` | backoff base in milliseconds |
| `fetch` | global `fetch` | injectable for tests |

## Objects

### `put(key, body, options)`

`body` is a `Buffer`, a string, a `Uint8Array`, `{ path }` or a readable stream. A stream needs `size` in bytes, because S3 rejects a `PUT` without a content length; a `{ path }` body takes its size from the file.

Options: `contentType`, `metadata`, `ifMatch`, `ifNoneMatch`, `sha256`, `timeout`, `signal`.

Returns `{ key, etag, versionId }`.

### `get(key, options)`

Returns a readable stream by default, with `key`, `etag`, `size`, `contentType` and `lastModified` attached. Pass `{ asBuffer: true }` to get a `Buffer` instead.

### `head(key, options)`

Returns `{ key, size, etag, contentType, lastModified, metadata, checksumSha256 }`. Throws `R2_NOT_FOUND` when the key is missing, or returns `null` with `{ allowMissing: true }`.

### `delete(key)`

Returns `{ key, deleted: true }`. R2 answers a delete for a missing key the same way, so this does not tell you whether the object existed.

### `download(key, path, options)`

Streams the object to disk, compares the bytes written with the content length, and removes the partial file when they differ. Returns `{ key, path, size, etag }`.

### `publicUrl(key)`

Joins `publicBaseUrl`, the prefix and the encoded key. Throws `R2_INVALID` when no `publicBaseUrl` is configured.

## Listing

### `list({ prefix, delimiter, cursor, maxKeys })`

Returns `{ keys, prefixes, truncated, cursor }`. Each key carries `key`, `size`, `etag`, `lastModified` and `storageClass`. Pass the returned `cursor` back to get the next page; `cursor` is `null` on the last page.

### `listAll({ prefix, delimiter })`

An async iterator over every key, fetching pages as it goes.

```js
for await (const entry of r2.listAll({ prefix: 'logs/' })) {
  if (entry.prefix) continue;
  console.log(entry.key, entry.size);
}
```

### `deleteMany(keys, { batchSize })`

Deletes in batches of at most 1000 per request. Returns `{ deleted, errors }`.

## Moving objects

- `copy(from, to, { metadataDirective, ifMatch, ifNoneMatch })`
- `move(from, to)` copies and then deletes
- `rename(from, to)` is an alias for `move`

## Presigned URLs

```js
const uploadUrl = r2.presignPut('avatars/42.png', { expiresIn: 300 });
const viewUrl = r2.presignGet('avatars/42.png', { expiresIn: 3600 });
```

`presign('PUT' | 'GET', key, { expiresIn })` is the generic form. `expiresIn` is in seconds, from 1 to 604800 (7 days). Presigned URLs sign the host only, so a browser can send any content type.

## Conditional writes

```js
await r2.put('lock', 'mine', { ifNoneMatch: '*' });
await r2.put('doc.json', next, { ifMatch: currentEtag });
```

A failed condition throws `R2_PRECONDITION`.

## Checksums

`put` with `{ sha256: true }` hashes the payload before the upload and sends `x-amz-checksum-sha256`, so R2 rejects a body that does not match. For a stream, pass the known digest as a hex string: `{ sha256: '9f86d0…' }`.

Multipart ETags are not MD5 digests: they are `<md5 of the part digests>-<part count>`. Do not compare them with an MD5 of the file.

## Multipart uploads

```js
const result = await r2.uploadBig('backups/db.tar', { path: '/data/db.tar' }, {
  partSize: 16 * 1024 * 1024,
  concurrency: 4,
  contentType: 'application/x-tar'
});
```

`uploadBig(key, source, options)`:

- `source` is a `Buffer`, a string, `{ path }` or a readable stream.
- `partSize` defaults to 8 MB and cannot go below 5 MB, the S3 minimum.
- `concurrency` defaults to 4.
- `manifestPath` overrides where the resume manifest lives. The default is a file under the system temp directory, keyed by bucket and object key.
- `resume` defaults to `true`. Pass `false` to always start a new upload.

After every finished part the manifest is rewritten, so a crashed process can run the same call again: it lists the parts R2 already holds, uploads only the missing ones, and completes the upload. The manifest is deleted once the upload completes. To abandon an interrupted upload, delete its manifest and call `abortMultipartUpload(key, uploadId)`.

The lower level calls are public too: `createMultipartUpload`, `uploadPart`, `listParts`, `completeMultipartUpload`, `abortMultipartUpload`.

## Keys

Keys are validated on every call: no empty key, no leading slash, no backslash, no `.` or `..` segment, no empty segment, no control characters, and at most 1024 bytes including the prefix. `r2.key(name)` returns the resolved key without touching the network.

## Errors

Every failure is an `R2Error` with a stable `code`, plus `status`, `requestId` and `retryable`.

| code | when |
| --- | --- |
| `R2_NOT_FOUND` | missing key or bucket |
| `R2_FORBIDDEN` | bad credentials, denied access, bad signature |
| `R2_PRECONDITION` | `ifMatch` or `ifNoneMatch` failed |
| `R2_RATE_LIMITED` | 429 or `SlowDown` |
| `R2_INVALID` | bad argument, bad key, malformed request |
| `R2_CHECKSUM` | checksum mismatch |
| `R2_IO` | local disk failure, or a size mismatch while downloading |
| `R2_TIMEOUT` | the attempt ran past `timeout` |
| `R2_NETWORK` | connection failed or the request was aborted |
| `R2_SERVER` | 5xx from R2 |

Retries happen automatically for `R2_RATE_LIMITED`, `R2_SERVER`, `R2_TIMEOUT` and `R2_NETWORK`, with exponential backoff and a `Retry-After` override. A stream body is never retried, because it cannot be replayed.

## Index layer: `@na3san/r2-qeed`

`r2-qeed` keeps a key index and metadata cache in [Qeed](https://www.npmjs.com/package/@na3san/qeed), so listing and `head` stop hitting R2.

```js
const Qeed = require('@na3san/qeed');
const { createR2Qeed } = require('@na3san/r2-qeed');

const qeed = new Qeed('index.sqlite');
const index = createR2Qeed({ r2, qeed, namespace: 'files', headTtl: 60000 });

await index.put('notes/a.txt', 'hello');
index.list({ prefix: 'notes/' });
await index.head('notes/a.txt');
await index.sync();
```

- `put`, `delete`, `deleteMany`, `copy` and `move` keep the index in step with R2.
- `head` answers from the index until `headTtl` milliseconds have passed, then refreshes from R2.
- `list` answers from Qeed, paginating by offset, and computes delimiter groups.
- `sync()` walks the bucket and reconciles the index, adding new keys and dropping stale ones.
- `stats()` reports indexed key count and total bytes.

Objects written outside the index are invisible until `sync()` runs. That is the trade: listing never calls R2, so the index has to be kept current.

## Limits

- R2 only. Other S3-compatible services work when they accept the same signing and error shape, but they are not tested.
- No range reads, object tags or cross-bucket copy yet.
- `get` returns a stream; there is no built-in resume for downloads.

## TypeScript

The package ships its own declarations in `index.d.ts`, so no `@types` package is needed. `createR2` returns an `R2Client` with every option and result shape declared, including the two overloads that matter in practice: `get` with `{ asBuffer: true }` resolves to a `Buffer` and without it to a readable stream, and `head` with `{ allowMissing: true }` can resolve to `null`. `R2Error` is declared with its `code`, `status`, `requestId` and `retryable` fields.

## Tests

```bash
npm test
```

The suite signs requests against the official AWS SigV4 test vectors, then runs the client against a local mock S3 that verifies every signature before answering.

## License

MIT
