const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { R2Error } = require('./lib/errors');
const { Transport } = require('./lib/request');
const { normalizePrefix, resolveKey, resolveListPrefix, objectPath, bucketPath, encodeKeyPath } = require('./lib/keys');
const { sha256Hex, sha256Base64, md5Base64, presignUrl, emptyPayloadHash, unsignedPayload } = require('./lib/sign');
const { escapeXml, pickTag, matchAll, stripQuotes } = require('./lib/xml');
const { uploadBig } = require('./lib/multipart');

const maxPresignSeconds = 604800;
const defaultMaxKeys = 1000;
const maxDeleteBatch = 1000;

function createR2(options = {}) {
  if (!options.accessKeyId) throw new R2Error('R2_INVALID', 'accessKeyId is required');
  if (!options.secretAccessKey) throw new R2Error('R2_INVALID', 'secretAccessKey is required');
  if (!options.bucket) throw new R2Error('R2_INVALID', 'bucket is required');
  if (!options.endpoint && !options.accountId) throw new R2Error('R2_INVALID', 'accountId or endpoint is required');

  const bucket = options.bucket;
  const prefix = normalizePrefix(options.prefix);
  const endpoint = options.endpoint
    ? String(options.endpoint).replace(/\/+$/, '')
    : 'https://' + options.accountId + '.r2.cloudflarestorage.com';
  const region = options.region || 'auto';
  const publicBaseUrl = options.publicBaseUrl ? String(options.publicBaseUrl).replace(/\/+$/, '') : null;
  const transport = new Transport({
    endpoint,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    sessionToken: options.sessionToken,
    region,
    service: 's3',
    retries: options.retries,
    timeout: options.timeout,
    baseDelay: options.baseDelay,
    fetch: options.fetch
  });

  const client = { bucket, prefix, endpoint, region, publicBaseUrl, transport };

  client.key = function key(name) {
    return resolveKey(prefix, name);
  };

  client.publicUrl = function publicUrl(name) {
    if (!publicBaseUrl) throw new R2Error('R2_INVALID', 'publicBaseUrl is not configured');
    return publicBaseUrl + '/' + encodeKeyPath(resolveKey(prefix, name));
  };

  client.put = async function put(name, body, putOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const prepared = await prepareBody(body, putOptions);
    const headers = {};
    if (putOptions.contentType) headers['content-type'] = putOptions.contentType;
    if (putOptions.ifMatch) headers['if-match'] = putOptions.ifMatch;
    if (putOptions.ifNoneMatch) headers['if-none-match'] = putOptions.ifNoneMatch;
    if (putOptions.metadata) {
      for (const [metaKey, metaValue] of Object.entries(putOptions.metadata)) {
        headers['x-amz-meta-' + metaKey.toLowerCase()] = String(metaValue);
      }
    }
    const checksum = checksumFor(prepared, putOptions.sha256);
    if (checksum) headers['x-amz-checksum-sha256'] = checksum;
    const extraHeaders = {};
    if (prepared.size !== null) extraHeaders['content-length'] = String(prepared.size);
    const response = await transport.send({
      method: 'PUT',
      path: objectPath(bucket, fullKey),
      headers,
      extraHeaders,
      body: prepared.body,
      payloadHash: prepared.payloadHash,
      streamBody: prepared.stream,
      timeout: putOptions.timeout,
      retries: prepared.stream ? 0 : putOptions.retries,
      signal: putOptions.signal
    });
    if (checksum) verifyChecksum(response, checksum);
    return {
      key: fullKey,
      etag: stripQuotes(response.headers.get('etag')),
      versionId: response.headers.get('x-amz-version-id')
    };
  };

  client.get = async function get(name, getOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const response = await transport.send({
      method: 'GET',
      path: objectPath(bucket, fullKey),
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: getOptions.timeout,
      retries: getOptions.retries,
      signal: getOptions.signal
    });
    const meta = {
      key: fullKey,
      etag: stripQuotes(response.headers.get('etag')),
      size: numberOrNull(response.headers.get('content-length')),
      contentType: response.headers.get('content-type'),
      lastModified: response.headers.get('last-modified')
    };
    if (getOptions.asBuffer) {
      const buffer = Buffer.from(await response.arrayBuffer());
      return attach(buffer, meta);
    }
    if (!response.body) throw new R2Error('R2_INVALID', 'response has no body');
    return attach(Readable.fromWeb(response.body), meta);
  };

  client.head = async function head(name, headOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    try {
      const response = await transport.send({
        method: 'HEAD',
        path: objectPath(bucket, fullKey),
        headers: {},
        payloadHash: emptyPayloadHash,
        timeout: headOptions.timeout,
        retries: headOptions.retries,
        signal: headOptions.signal
      });
      return {
        key: fullKey,
        size: numberOrNull(response.headers.get('content-length')),
        etag: stripQuotes(response.headers.get('etag')),
        contentType: response.headers.get('content-type'),
        lastModified: response.headers.get('last-modified'),
        checksumSha256: response.headers.get('x-amz-checksum-sha256'),
        metadata: metadataFrom(response)
      };
    } catch (error) {
      if (headOptions.allowMissing && error instanceof R2Error && error.code === 'R2_NOT_FOUND') return null;
      throw error;
    }
  };

  client.delete = async function remove(name, deleteOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    await transport.send({
      method: 'DELETE',
      path: objectPath(bucket, fullKey),
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: deleteOptions.timeout,
      retries: deleteOptions.retries,
      signal: deleteOptions.signal
    });
    return { key: fullKey, deleted: true };
  };

  client.list = async function list(listOptions = {}) {
    const query = [['list-type', '2']];
    const listPrefix = resolveListPrefix(prefix, listOptions.prefix);
    if (listPrefix) query.push(['prefix', listPrefix]);
    if (listOptions.delimiter) query.push(['delimiter', listOptions.delimiter]);
    if (listOptions.cursor) query.push(['continuation-token', listOptions.cursor]);
    query.push(['max-keys', String(listOptions.maxKeys || defaultMaxKeys)]);
    const response = await transport.send({
      method: 'GET',
      path: bucketPath(bucket),
      query,
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: listOptions.timeout,
      retries: listOptions.retries,
      signal: listOptions.signal
    });
    const text = await response.text();
    return parseListResult(text);
  };

  client.listAll = async function* listAll(listOptions = {}) {
    let cursor = listOptions.cursor || null;
    do {
      const page = await client.list({ ...listOptions, cursor });
      for (const item of page.keys) yield item;
      for (const item of page.prefixes) yield { prefix: item };
      cursor = page.cursor;
    } while (cursor);
  };

  client.deleteMany = async function deleteMany(names, manyOptions = {}) {
    if (!Array.isArray(names)) throw new R2Error('R2_INVALID', 'keys must be an array');
    const fullKeys = names.map((name) => resolveKey(prefix, name));
    const batchSize = Math.min(manyOptions.batchSize || maxDeleteBatch, maxDeleteBatch);
    const result = { deleted: [], errors: [] };
    for (let index = 0; index < fullKeys.length; index += batchSize) {
      const batch = fullKeys.slice(index, index + batchSize);
      const xml = '<Delete><Quiet>false</Quiet>' +
        batch.map((key) => '<Object><Key>' + escapeXml(key) + '</Key></Object>').join('') +
        '</Delete>';
      const body = Buffer.from(xml, 'utf8');
      const response = await transport.send({
        method: 'POST',
        path: bucketPath(bucket),
        query: [['delete', '']],
        headers: {
          'content-md5': md5Base64(body),
          'content-type': 'application/xml'
        },
        extraHeaders: { 'content-length': String(body.length) },
        body,
        payloadHash: sha256Hex(body),
        timeout: manyOptions.timeout,
        retries: manyOptions.retries,
        signal: manyOptions.signal
      });
      const text = await response.text();
      for (const block of matchAll(text, 'Deleted')) result.deleted.push(pickTag(block, 'Key'));
      for (const block of matchAll(text, 'Error')) {
        result.errors.push({
          key: pickTag(block, 'Key'),
          code: pickTag(block, 'Code'),
          message: pickTag(block, 'Message')
        });
      }
    }
    return result;
  };

  client.copy = async function copy(from, to, copyOptions = {}) {
    const sourceKey = resolveKey(prefix, from);
    const targetKey = resolveKey(prefix, to);
    const headers = {
      'x-amz-copy-source': bucketPath(bucket) + '/' + encodeKeyPath(sourceKey)
    };
    if (copyOptions.metadataDirective) headers['x-amz-metadata-directive'] = copyOptions.metadataDirective;
    if (copyOptions.contentType) headers['content-type'] = copyOptions.contentType;
    if (copyOptions.ifMatch) headers['if-match'] = copyOptions.ifMatch;
    if (copyOptions.ifNoneMatch) headers['if-none-match'] = copyOptions.ifNoneMatch;
    const response = await transport.send({
      method: 'PUT',
      path: objectPath(bucket, targetKey),
      headers,
      payloadHash: emptyPayloadHash,
      timeout: copyOptions.timeout,
      retries: copyOptions.retries,
      signal: copyOptions.signal
    });
    const text = await response.text();
    return {
      key: targetKey,
      etag: stripQuotes(pickTag(text, 'ETag')) || stripQuotes(response.headers.get('etag'))
    };
  };

  client.move = async function move(from, to, moveOptions = {}) {
    const sourceKey = resolveKey(prefix, from);
    const copied = await client.copy(from, to, moveOptions);
    await client.delete(from, moveOptions);
    return { from: sourceKey, to: copied.key, etag: copied.etag };
  };

  client.rename = function rename(from, to, renameOptions = {}) {
    return client.move(from, to, renameOptions);
  };

  client.presign = function presign(method, name, presignOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const verb = String(method).toUpperCase();
    if (verb !== 'GET' && verb !== 'PUT') throw new R2Error('R2_INVALID', 'presign supports GET and PUT');
    const expiresIn = Math.floor(presignOptions.expiresIn === undefined ? 3600 : presignOptions.expiresIn);
    if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > maxPresignSeconds) {
      throw new R2Error('R2_INVALID', 'expiresIn must be between 1 and ' + maxPresignSeconds + ' seconds');
    }
    const origin = new URL(endpoint);
    const signed = presignUrl({
      method: verb,
      path: objectPath(bucket, fullKey),
      host: origin.host,
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      sessionToken: options.sessionToken,
      region,
      service: 's3',
      expiresIn
    });
    return origin.origin + objectPath(bucket, fullKey) + '?' + signed.query;
  };

  client.presignPut = function presignPut(name, presignOptions = {}) {
    return client.presign('PUT', name, presignOptions);
  };

  client.presignGet = function presignGet(name, presignOptions = {}) {
    return client.presign('GET', name, presignOptions);
  };

  client.download = async function download(name, destination, downloadOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const response = await transport.send({
      method: 'GET',
      path: objectPath(bucket, fullKey),
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: downloadOptions.timeout,
      retries: downloadOptions.retries,
      signal: downloadOptions.signal
    });
    if (!response.body) throw new R2Error('R2_INVALID', 'response has no body');
    const expected = numberOrNull(response.headers.get('content-length'));
    const source = Readable.fromWeb(response.body);
    let written = 0;
    await fsp.mkdir(path.dirname(path.resolve(destination)), { recursive: true });
    try {
      await pipeline(source, fs.createWriteStream(destination));
    } catch (error) {
      await fsp.rm(destination, { force: true });
      throw new R2Error('R2_IO', 'failed writing ' + destination + ': ' + error.message, { cause: error });
    }
    written = (await fsp.stat(destination)).size;
    if (expected !== null && written !== expected) {
      await fsp.rm(destination, { force: true });
      throw new R2Error('R2_IO', 'wrote ' + written + ' bytes but expected ' + expected);
    }
    return {
      key: fullKey,
      path: destination,
      size: written,
      etag: stripQuotes(response.headers.get('etag'))
    };
  };

  client.createMultipartUpload = async function createMultipartUpload(name, createOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const headers = {};
    if (createOptions.contentType) headers['content-type'] = createOptions.contentType;
    if (createOptions.metadata) {
      for (const [metaKey, metaValue] of Object.entries(createOptions.metadata)) {
        headers['x-amz-meta-' + metaKey.toLowerCase()] = String(metaValue);
      }
    }
    const response = await transport.send({
      method: 'POST',
      path: objectPath(bucket, fullKey),
      query: [['uploads', '']],
      headers,
      payloadHash: emptyPayloadHash,
      timeout: createOptions.timeout,
      retries: createOptions.retries,
      signal: createOptions.signal
    });
    const text = await response.text();
    const uploadId = pickTag(text, 'UploadId');
    if (!uploadId) throw new R2Error('R2_INVALID', 'multipart upload was not created');
    return { key: fullKey, uploadId };
  };

  client.uploadPart = async function uploadPart(name, uploadId, partNumber, body, partOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const response = await transport.send({
      method: 'PUT',
      path: objectPath(bucket, fullKey),
      query: [['partNumber', String(partNumber)], ['uploadId', uploadId]],
      headers: {},
      extraHeaders: { 'content-length': String(buffer.length) },
      body: buffer,
      payloadHash: sha256Hex(buffer),
      timeout: partOptions.timeout,
      retries: partOptions.retries,
      signal: partOptions.signal
    });
    const etag = stripQuotes(response.headers.get('etag'));
    if (!etag) throw new R2Error('R2_INVALID', 'part upload returned no ETag');
    return { partNumber, etag, size: buffer.length };
  };

  client.completeMultipartUpload = async function completeMultipartUpload(name, uploadId, parts, completeOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const ordered = [...parts].sort((left, right) => left.partNumber - right.partNumber);
    const xml = '<CompleteMultipartUpload>' +
      ordered.map((part) => '<Part><PartNumber>' + part.partNumber + '</PartNumber><ETag>"' + part.etag + '"</ETag></Part>').join('') +
      '</CompleteMultipartUpload>';
    const body = Buffer.from(xml, 'utf8');
    const response = await transport.send({
      method: 'POST',
      path: objectPath(bucket, fullKey),
      query: [['uploadId', uploadId]],
      headers: { 'content-type': 'application/xml' },
      extraHeaders: { 'content-length': String(body.length) },
      body,
      payloadHash: sha256Hex(body),
      timeout: completeOptions.timeout,
      retries: completeOptions.retries,
      signal: completeOptions.signal
    });
    const text = await response.text();
    return {
      key: fullKey,
      etag: stripQuotes(pickTag(text, 'ETag')),
      location: pickTag(text, 'Location')
    };
  };

  client.listParts = async function listParts(name, uploadId, listOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    const response = await transport.send({
      method: 'GET',
      path: objectPath(bucket, fullKey),
      query: [['uploadId', uploadId]],
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: listOptions.timeout,
      retries: listOptions.retries,
      signal: listOptions.signal
    });
    const text = await response.text();
    const parts = matchAll(text, 'Part')
      .map((block) => ({
        partNumber: Number(pickTag(block, 'PartNumber')),
        etag: stripQuotes(pickTag(block, 'ETag')),
        size: Number(pickTag(block, 'Size') || 0)
      }))
      .sort((left, right) => left.partNumber - right.partNumber);
    return { parts };
  };

  client.abortMultipartUpload = async function abortMultipartUpload(name, uploadId, abortOptions = {}) {
    const fullKey = resolveKey(prefix, name);
    await transport.send({
      method: 'DELETE',
      path: objectPath(bucket, fullKey),
      query: [['uploadId', uploadId]],
      headers: {},
      payloadHash: emptyPayloadHash,
      timeout: abortOptions.timeout,
      retries: abortOptions.retries,
      signal: abortOptions.signal
    });
    return { key: fullKey, uploadId, aborted: true };
  };

  client.uploadBig = function uploadBigFile(name, source, bigOptions = {}) {
    return uploadBig(client, name, source, bigOptions);
  };

  return client;
}

async function prepareBody(body, options) {
  if (Buffer.isBuffer(body)) {
    return { body, size: body.length, payloadHash: sha256Hex(body), stream: false };
  }
  if (typeof body === 'string') {
    const buffer = Buffer.from(body);
    return { body: buffer, size: buffer.length, payloadHash: sha256Hex(buffer), stream: false };
  }
  if (body instanceof Uint8Array) {
    const buffer = Buffer.from(body);
    return { body: buffer, size: buffer.length, payloadHash: sha256Hex(buffer), stream: false };
  }
  if (body && typeof body.path === 'string') {
    const stat = await fsp.stat(body.path);
    if (!stat.isFile()) throw new R2Error('R2_INVALID', body.path + ' is not a file');
    return {
      body: fs.createReadStream(body.path),
      size: stat.size,
      payloadHash: unsignedPayload,
      stream: true
    };
  }
  if (body && typeof body.pipe === 'function') {
    if (!Number.isInteger(options.size) || options.size < 0) {
      throw new R2Error('R2_INVALID', 'a stream body needs its byte length: pass { size } in the put options, or pass { path } to a file, or use uploadBig() for large bodies');
    }
    return { body, size: options.size, payloadHash: unsignedPayload, stream: true };
  }
  throw new R2Error('R2_INVALID', 'body must be a Buffer, string, Uint8Array, { path } or a readable stream with size');
}

function checksumFor(prepared, option) {
  if (!option) return null;
  if (option === true) {
    if (prepared.stream) throw new R2Error('R2_INVALID', 'sha256 needs a Buffer body; for a stream pass the known hex digest');
    return sha256Base64(prepared.body);
  }
  if (typeof option === 'string') {
    if (!/^[0-9a-fA-F]{64}$/.test(option)) throw new R2Error('R2_INVALID', 'sha256 must be a 64 character hex digest');
    return Buffer.from(option, 'hex').toString('base64');
  }
  throw new R2Error('R2_INVALID', 'sha256 must be true or a hex digest');
}

function verifyChecksum(response, expected) {
  const received = response.headers.get('x-amz-checksum-sha256');
  if (received && received !== expected) {
    throw new R2Error('R2_CHECKSUM', 'uploaded checksum does not match the payload');
  }
}

function metadataFrom(response) {
  const metadata = {};
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('x-amz-meta-')) metadata[lower.slice('x-amz-meta-'.length)] = value;
  });
  return metadata;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function attach(target, meta) {
  target.key = meta.key;
  target.etag = meta.etag;
  target.size = meta.size;
  target.contentType = meta.contentType;
  target.lastModified = meta.lastModified;
  return target;
}

function parseListResult(text) {
  const keys = matchAll(text, 'Contents').map((block) => ({
    key: pickTag(block, 'Key'),
    size: Number(pickTag(block, 'Size') || 0),
    etag: stripQuotes(pickTag(block, 'ETag')),
    lastModified: pickTag(block, 'LastModified'),
    storageClass: pickTag(block, 'StorageClass')
  }));
  const prefixes = matchAll(text, 'CommonPrefixes').map((block) => pickTag(block, 'Prefix'));
  const truncated = pickTag(text, 'IsTruncated') === 'true';
  const cursor = pickTag(text, 'NextContinuationToken');
  return { keys, prefixes, truncated, cursor: truncated ? cursor : null };
}

module.exports = { createR2, R2Error };
module.exports.default = createR2;
