const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { R2Error } = require('./errors');
const { sha256Hex } = require('./sign');
const { resolveKey } = require('./keys');

const minimumPartSize = 5 * 1024 * 1024;
const defaultPartSize = 8 * 1024 * 1024;
const defaultConcurrency = 4;

function manifestPathFor(bucket, key, override) {
  if (override) return override;
  return path.join(os.tmpdir(), 'r2-multipart', sha256Hex(bucket + '/' + key).slice(0, 32) + '.json');
}

async function readManifest(file) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    const manifest = JSON.parse(text);
    if (!manifest || manifest.version !== 1 || !manifest.uploadId || !manifest.key) return null;
    return manifest;
  } catch (error) {
    return null;
  }
}

const manifestWrites = new Map();

function writeManifest(file, manifest) {
  const previous = manifestWrites.get(file) || Promise.resolve();
  const next = previous.then(async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const temporary = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
    await fsp.writeFile(temporary, JSON.stringify(manifest, null, 2));
    await fsp.rename(temporary, file);
  });
  manifestWrites.set(file, next.catch(() => {}));
  return next;
}

async function loadSource(source) {
  if (Buffer.isBuffer(source)) return { kind: 'buffer', buffer: source, size: source.length };
  if (typeof source === 'string') {
    const buffer = Buffer.from(source);
    return { kind: 'buffer', buffer, size: buffer.length };
  }
  if (source instanceof Uint8Array) {
    const buffer = Buffer.from(source);
    return { kind: 'buffer', buffer, size: buffer.length };
  }
  if (source && typeof source.path === 'string') {
    const stat = await fsp.stat(source.path);
    if (!stat.isFile()) throw new R2Error('R2_INVALID', source.path + ' is not a file');
    return { kind: 'file', file: source.path, size: stat.size };
  }
  if (source && typeof source[Symbol.asyncIterator] === 'function') {
    return { kind: 'stream', stream: source, size: Number.isInteger(source.size) ? source.size : null };
  }
  throw new R2Error('R2_INVALID', 'source must be a Buffer, string, { path } or a readable stream');
}

async function readPart(source, partSize, partNumber, totalSize) {
  const start = (partNumber - 1) * partSize;
  const end = totalSize === null ? start + partSize : Math.min(start + partSize, totalSize);
  const length = end - start;
  if (length <= 0) return null;
  if (source.kind === 'buffer') return source.buffer.subarray(start, end);
  const handle = await fsp.open(source.file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const read = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
}

function createStreamReader(stream, partSize) {
  const iterator = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let ended = false;
  return {
    async nextPart() {
      while (pending.length < partSize && !ended) {
        const step = await iterator.next();
        if (step.done) {
          ended = true;
          break;
        }
        pending = Buffer.concat([pending, Buffer.from(step.value)]);
      }
      if (pending.length === 0) return null;
      const part = pending.subarray(0, partSize);
      pending = pending.subarray(partSize);
      return part;
    }
  };
}

async function runPool(items, concurrency, worker) {
  const failures = [];
  let index = 0;
  const run = async () => {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      try {
        await worker(items[current]);
      } catch (error) {
        failures.push(error);
        return;
      }
    }
  };
  const runners = [];
  for (let started = 0; started < Math.min(concurrency, items.length); started += 1) runners.push(run());
  await Promise.all(runners);
  if (failures.length) throw failures[0];
}

async function confirmParts(client, name, manifest) {
  let listed;
  try {
    listed = await client.listParts(name, manifest.uploadId);
  } catch (error) {
    if (error instanceof R2Error && error.code === 'R2_NOT_FOUND') return null;
    throw error;
  }
  const confirmed = {};
  for (const part of listed.parts) {
    if (manifest.parts[part.partNumber] === part.etag) confirmed[part.partNumber] = part.etag;
  }
  return confirmed;
}

async function uploadBig(client, name, source, options = {}) {
  const fullKey = resolveKey(client.prefix, name);
  const partSize = options.partSize === undefined ? defaultPartSize : options.partSize;
  const concurrency = options.concurrency === undefined ? defaultConcurrency : options.concurrency;
  if (!Number.isInteger(partSize) || partSize < minimumPartSize) {
    throw new R2Error('R2_INVALID', 'partSize must be at least ' + minimumPartSize + ' bytes');
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new R2Error('R2_INVALID', 'concurrency must be a positive integer');

  const loaded = await loadSource(source);
  if (loaded.size === 0) {
    const stored = await client.put(name, Buffer.alloc(0), options);
    return { key: fullKey, etag: stored.etag, parts: 0, partSize, size: 0, uploadId: null };
  }

  const manifestFile = manifestPathFor(client.bucket, fullKey, options.manifestPath);
  let manifest = options.resume === false ? null : await readManifest(manifestFile);
  if (manifest && (manifest.bucket !== client.bucket || manifest.key !== fullKey)) manifest = null;
  if (manifest) {
    const confirmed = await confirmParts(client, name, manifest);
    if (!confirmed) manifest = null;
    else manifest.parts = confirmed;
  }
  const effectivePartSize = manifest ? manifest.partSize : partSize;
  if (!Number.isInteger(effectivePartSize) || effectivePartSize < minimumPartSize) {
    throw new R2Error('R2_INVALID', 'manifest partSize is not usable');
  }
  if (!manifest) {
    const created = await client.createMultipartUpload(name, options);
    manifest = {
      version: 1,
      bucket: client.bucket,
      key: fullKey,
      uploadId: created.uploadId,
      partSize: effectivePartSize,
      parts: {},
      size: loaded.size,
      createdAt: new Date().toISOString()
    };
    await writeManifest(manifestFile, manifest);
  }

  const parts = { ...manifest.parts };
  const uploadOne = async (partNumber, buffer) => {
    const uploaded = await client.uploadPart(name, manifest.uploadId, partNumber, buffer, options);
    parts[partNumber] = uploaded.etag;
    manifest.parts = parts;
    await writeManifest(manifestFile, manifest);
    return uploaded;
  };

  if (loaded.size !== null) {
    const totalParts = Math.max(1, Math.ceil(loaded.size / effectivePartSize));
    const queue = [];
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      if (!parts[partNumber]) queue.push(partNumber);
    }
    await runPool(queue, concurrency, async (partNumber) => {
      const buffer = await readPart(loaded, effectivePartSize, partNumber, loaded.size);
      if (!buffer || buffer.length === 0) throw new R2Error('R2_INVALID', 'part ' + partNumber + ' is empty');
      await uploadOne(partNumber, buffer);
    });
  } else {
    const reader = createStreamReader(loaded.stream, effectivePartSize);
    const failures = [];
    const active = new Set();
    let partNumber = 0;
    for (;;) {
      const buffer = await reader.nextPart();
      if (!buffer) break;
      partNumber += 1;
      if (parts[partNumber]) continue;
      const task = uploadOne(partNumber, buffer)
        .then(() => {}, (error) => { failures.push(error); })
        .finally(() => { active.delete(task); });
      active.add(task);
      if (active.size >= concurrency) {
        await Promise.race(active);
        if (failures.length) throw failures[0];
      }
    }
    await Promise.all(active);
    if (failures.length) throw failures[0];
  }

  const ordered = Object.keys(parts)
    .map(Number)
    .sort((left, right) => left - right)
    .map((partNumber) => ({ partNumber, etag: parts[partNumber] }));
  const completed = await client.completeMultipartUpload(name, manifest.uploadId, ordered, options);
  await fsp.rm(manifestFile, { force: true });
  return {
    key: fullKey,
    etag: completed.etag,
    parts: ordered.length,
    partSize: effectivePartSize,
    size: loaded.size,
    uploadId: manifest.uploadId
  };
}

module.exports = { uploadBig, minimumPartSize, defaultPartSize, manifestPathFor };
