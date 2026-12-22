const http = require('node:http');
const crypto = require('node:crypto');
const { sha256Hex, buildCanonicalRequest, signingKey } = require('../lib/sign');
const { escapeXml } = require('../lib/xml');

const accessKeyId = 'AKIDEXAMPLE';
const secretAccessKey = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const bucketName = 'test-bucket';

function parseQuery(search) {
  if (!search || search === '?') return [];
  return search
    .replace(/^\?/, '')
    .split('&')
    .filter((pair) => pair.length > 0)
    .map((pair) => {
      const index = pair.indexOf('=');
      const name = index === -1 ? pair : pair.slice(0, index);
      const value = index === -1 ? '' : pair.slice(index + 1);
      return [decodeURIComponent(name), decodeURIComponent(value)];
    });
}

function signatureFor({ method, path, query, headers, payloadHash, scope, amzDate }) {
  const built = buildCanonicalRequest({ method, path, query, headers, payloadHash });
  const [dateStamp, region, service] = scope.split('/');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(built.canonicalRequest)].join('\n');
  const signature = crypto
    .createHmac('sha256', signingKey(secretAccessKey, dateStamp, region, service))
    .update(stringToSign, 'utf8')
    .digest('hex');
  return { signature, canonicalRequest: built.canonicalRequest, stringToSign };
}

function verifyHeader(req, url, body) {
  const authorization = req.headers.authorization || '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(authorization);
  if (!match) return { ok: false, reason: 'malformed authorization header' };
  const [, keyId, scope, signedHeaders, signature] = match;
  if (keyId !== accessKeyId) return { ok: false, reason: 'unknown access key' };
  const payloadHash = req.headers['x-amz-content-sha256'];
  if (!payloadHash) return { ok: false, reason: 'missing payload hash' };
  if (payloadHash !== 'UNSIGNED-PAYLOAD' && payloadHash !== sha256Hex(body)) {
    return { ok: false, reason: 'payload hash mismatch' };
  }
  const headers = {};
  for (const name of signedHeaders.split(';')) headers[name] = req.headers[name];
  const computed = signatureFor({
    method: req.method,
    path: url.pathname,
    query: parseQuery(url.search),
    headers,
    payloadHash,
    scope,
    amzDate: req.headers['x-amz-date']
  });
  if (computed.signature !== signature) return { ok: false, reason: 'signature mismatch', canonicalRequest: computed.canonicalRequest };
  return { ok: true };
}

function verifyPresigned(req, url) {
  const signature = url.searchParams.get('X-Amz-Signature');
  const pairs = parseQuery(url.search).filter(([name]) => name !== 'X-Amz-Signature');
  const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders') || 'host';
  const credential = url.searchParams.get('X-Amz-Credential') || '';
  const scope = credential.split('/').slice(1).join('/');
  const headers = {};
  for (const name of signedHeaders.split(';')) headers[name] = req.headers[name];
  const computed = signatureFor({
    method: req.method,
    path: url.pathname,
    query: pairs,
    headers,
    payloadHash: 'UNSIGNED-PAYLOAD',
    scope,
    amzDate: url.searchParams.get('X-Amz-Date')
  });
  if (computed.signature !== signature) return { ok: false, reason: 'presigned signature mismatch' };
  const expires = Number(url.searchParams.get('X-Amz-Expires'));
  if (!(expires >= 1 && expires <= 604800)) return { ok: false, reason: 'expiry out of range' };
  return { ok: true };
}

function verify(req, url, body) {
  if (req.headers.authorization) return verifyHeader(req, url, body);
  if (url.searchParams.has('X-Amz-Signature')) return verifyPresigned(req, url);
  return { ok: false, reason: 'missing authorization' };
}

function startMockS3() {
  const state = {
    objects: new Map(),
    uploads: new Map(),
    requests: [],
    failures: [],
    uploadCounter: 0
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      handle(req, res, body).catch((error) => sendError(res, 500, 'InternalError', error.message));
    });
  });

  function sendXml(res, status, xml, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/xml', ...headers });
    res.end('<?xml version="1.0" encoding="UTF-8"?>\n' + xml);
  }

  function sendError(res, status, code, message, headers = {}) {
    sendXml(res, status, '<Error><Code>' + escapeXml(code) + '</Code><Message>' + escapeXml(message) + '</Message><RequestId>mock-request</RequestId></Error>', headers);
  }

  function metadataHeaders(headers) {
    const found = {};
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase().startsWith('x-amz-meta-')) found[name.toLowerCase()] = value;
    }
    return found;
  }

  function objectHeaders(object) {
    const headers = {
      etag: '"' + object.etag + '"',
      'content-type': object.contentType,
      'last-modified': new Date(object.lastModified).toUTCString()
    };
    for (const [name, value] of Object.entries(object.metadata)) headers[name] = value;
    if (object.checksumSha256) headers['x-amz-checksum-sha256'] = object.checksumSha256;
    return headers;
  }

  async function handle(req, res, body) {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ method: req.method, path: url.pathname, search: url.search, headers: { ...req.headers }, body });
    const failure = state.failures.find((entry) => entry.match(req, url));
    if (failure && failure.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, failure.delayMs));
    }
    if (failure) {
      if (failure.times === undefined) state.failures.splice(state.failures.indexOf(failure), 1);
      else if ((failure.times -= 1) <= 0) state.failures.splice(state.failures.indexOf(failure), 1);
      sendError(res, failure.status || 500, failure.code || 'InternalError', failure.message || 'injected failure', failure.headers || {});
      return;
    }
    const verified = verify(req, url, body);
    if (!verified.ok) {
      sendError(res, 403, 'SignatureDoesNotMatch', verified.reason);
      return;
    }
    const parts = url.pathname.split('/').filter((segment) => segment.length > 0);
    const bucket = decodeURIComponent(parts.shift() || '');
    if (bucket !== bucketName) {
      sendError(res, 404, 'NoSuchBucket', 'bucket not found');
      return;
    }
    const key = parts.map((segment) => decodeURIComponent(segment)).join('/');
    const query = url.searchParams;
    const uploadId = query.get('uploadId');

    if (req.method === 'POST' && key && query.has('uploads')) return createUpload(res, key, req);
    if (uploadId && req.method === 'PUT') return uploadPart(res, key, uploadId, Number(query.get('partNumber')), body);
    if (uploadId && req.method === 'POST') return completeUpload(res, key, uploadId, body);
    if (uploadId && req.method === 'GET') return listParts(res, uploadId);
    if (uploadId && req.method === 'DELETE') {
      state.uploads.delete(uploadId);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && !key && query.has('delete')) return deleteBatch(req, res, body);
    if (req.method === 'GET' && !key && query.get('list-type') === '2') return listObjects(res, query);
    if (req.method === 'PUT' && key && req.headers['x-amz-copy-source']) return copyObject(req, res, key);
    if (req.method === 'PUT' && key) return putObject(req, res, key, body);
    if (req.method === 'GET' && key) return getObject(res, key);
    if (req.method === 'HEAD' && key) return headObject(res, key);
    if (req.method === 'DELETE' && key) {
      state.objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    sendError(res, 400, 'InvalidRequest', 'unsupported request');
  }

  function putObject(req, res, key, body) {
    const existing = state.objects.get(key);
    const ifNoneMatch = req.headers['if-none-match'];
    const ifMatch = req.headers['if-match'];
    if (ifNoneMatch === '*' && existing) return sendError(res, 412, 'PreconditionFailed', 'object already exists');
    if (ifMatch && (!existing || existing.etag !== ifMatch.replace(/"/g, ''))) {
      return sendError(res, 412, 'PreconditionFailed', 'etag mismatch');
    }
    const checksum = req.headers['x-amz-checksum-sha256'];
    if (checksum) {
      const computed = crypto.createHash('sha256').update(body).digest('base64');
      if (computed !== checksum) return sendError(res, 400, 'BadDigest', 'checksum does not match payload');
    }
    const object = {
      body,
      etag: crypto.createHash('md5').update(body).digest('hex'),
      contentType: req.headers['content-type'] || 'application/octet-stream',
      metadata: metadataHeaders(req.headers),
      lastModified: new Date().toISOString(),
      checksumSha256: checksum || null
    };
    state.objects.set(key, object);
    res.writeHead(200, objectHeaders(object));
    res.end();
  }

  function getObject(res, key) {
    const object = state.objects.get(key);
    if (!object) return sendError(res, 404, 'NoSuchKey', 'the specified key does not exist');
    res.writeHead(200, { ...objectHeaders(object), 'content-length': object.body.length });
    res.end(object.body);
  }

  function headObject(res, key) {
    const object = state.objects.get(key);
    if (!object) return sendError(res, 404, 'NoSuchKey', 'the specified key does not exist');
    res.writeHead(200, { ...objectHeaders(object), 'content-length': object.body.length });
    res.end();
  }

  function listObjects(res, query) {
    const prefix = query.get('prefix') || '';
    const delimiter = query.get('delimiter') || '';
    const maxKeys = Number(query.get('max-keys') || 1000);
    const start = Number(query.get('continuation-token') || 0);
    const all = [...state.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const keys = [];
    const prefixes = new Set();
    for (const key of all) {
      if (delimiter) {
        const rest = key.slice(prefix.length);
        const index = rest.indexOf(delimiter);
        if (index >= 0) {
          prefixes.add(prefix + rest.slice(0, index + delimiter.length));
          continue;
        }
      }
      keys.push(key);
    }
    const page = keys.slice(start, start + maxKeys);
    const truncated = start + maxKeys < keys.length;
    const contents = page.map((key) => {
      const object = state.objects.get(key);
      return '<Contents><Key>' + escapeXml(key) + '</Key>' +
        '<LastModified>' + new Date(object.lastModified).toISOString() + '</LastModified>' +
        '<ETag>"' + object.etag + '"</ETag>' +
        '<Size>' + object.body.length + '</Size>' +
        '<StorageClass>STANDARD</StorageClass></Contents>';
    }).join('');
    const commonPrefixes = [...prefixes].sort().map((value) => '<CommonPrefixes><Prefix>' + escapeXml(value) + '</Prefix></CommonPrefixes>').join('');
    sendXml(res, 200, '<ListBucketResult>' +
      '<Name>' + bucketName + '</Name>' +
      '<Prefix>' + escapeXml(prefix) + '</Prefix>' +
      '<KeyCount>' + page.length + '</KeyCount>' +
      '<MaxKeys>' + maxKeys + '</MaxKeys>' +
      '<IsTruncated>' + (truncated ? 'true' : 'false') + '</IsTruncated>' +
      (truncated ? '<NextContinuationToken>' + (start + maxKeys) + '</NextContinuationToken>' : '') +
      contents + commonPrefixes + '</ListBucketResult>');
  }

  function deleteBatch(req, res, body) {
    const digest = req.headers['content-md5'];
    const computed = crypto.createHash('md5').update(body).digest('base64');
    if (digest !== computed) return sendError(res, 400, 'InvalidDigest', 'content-md5 does not match');
    const text = body.toString('utf8');
    const keys = [...text.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((match) => match[1]);
    const deleted = keys.map((key) => {
      state.objects.delete(key);
      return '<Deleted><Key>' + escapeXml(key) + '</Key></Deleted>';
    }).join('');
    sendXml(res, 200, '<DeleteResult>' + deleted + '</DeleteResult>');
  }

  function copyObject(req, res, key) {
    const source = req.headers['x-amz-copy-source'].replace(/^\//, '');
    const sourceKey = source.split('/').slice(1).map((segment) => decodeURIComponent(segment)).join('/');
    const object = state.objects.get(sourceKey);
    if (!object) return sendError(res, 404, 'NoSuchKey', 'source key does not exist');
    const existing = state.objects.get(key);
    if (req.headers['if-none-match'] === '*' && existing) return sendError(res, 412, 'PreconditionFailed', 'object already exists');
    if (req.headers['if-match'] && (!existing || existing.etag !== req.headers['if-match'].replace(/"/g, ''))) {
      return sendError(res, 412, 'PreconditionFailed', 'etag mismatch');
    }
    const copied = { ...object, lastModified: new Date().toISOString() };
    state.objects.set(key, copied);
    sendXml(res, 200, '<CopyObjectResult><ETag>"' + copied.etag + '"</ETag></CopyObjectResult>');
  }

  function createUpload(res, key, req) {
    state.uploadCounter += 1;
    const uploadId = 'upload-' + state.uploadCounter;
    state.uploads.set(uploadId, {
      key,
      parts: new Map(),
      contentType: req.headers['content-type'] || 'application/octet-stream',
      metadata: metadataHeaders(req.headers)
    });
    sendXml(res, 200, '<InitiateMultipartUploadResult><Bucket>' + bucketName + '</Bucket><Key>' +
      escapeXml(key) + '</Key><UploadId>' + uploadId + '</UploadId></InitiateMultipartUploadResult>');
  }

  function uploadPart(res, key, uploadId, partNumber, body) {
    const upload = state.uploads.get(uploadId);
    if (!upload || upload.key !== key) return sendError(res, 404, 'NoSuchUpload', 'upload not found');
    const etag = crypto.createHash('md5').update(body).digest('hex');
    upload.parts.set(partNumber, { body, etag });
    res.writeHead(200, { etag: '"' + etag + '"' });
    res.end();
  }

  function completeUpload(res, key, uploadId, body) {
    const upload = state.uploads.get(uploadId);
    if (!upload || upload.key !== key) return sendError(res, 404, 'NoSuchUpload', 'upload not found');
    const text = body.toString('utf8');
    const listed = [...text.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((match) => ({
      partNumber: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(match[1])[1]),
      etag: /<ETag>([\s\S]*?)<\/ETag>/.exec(match[1])[1].replace(/"/g, '')
    }));
    if (listed.length === 0) return sendError(res, 400, 'MalformedXML', 'no parts');
    const buffers = [];
    for (const part of listed) {
      const stored = upload.parts.get(part.partNumber);
      if (!stored) return sendError(res, 400, 'InvalidPart', 'part ' + part.partNumber + ' is missing');
      if (stored.etag !== part.etag) return sendError(res, 400, 'InvalidPart', 'part ' + part.partNumber + ' etag mismatch');
      buffers.push(stored.body);
    }
    const content = Buffer.concat(buffers);
    const etag = crypto.createHash('md5').update(content).digest('hex') + '-' + listed.length;
    state.objects.set(key, {
      body: content,
      etag,
      contentType: upload.contentType,
      metadata: upload.metadata,
      lastModified: new Date().toISOString(),
      checksumSha256: null
    });
    state.uploads.delete(uploadId);
    sendXml(res, 200, '<CompleteMultipartUploadResult><Key>' + escapeXml(key) + '</Key><ETag>"' + etag +
      '"</ETag><Location>http://127.0.0.1/' + bucketName + '/' + escapeXml(key) + '</Location></CompleteMultipartUploadResult>');
  }

  function listParts(res, uploadId) {
    const upload = state.uploads.get(uploadId);
    if (!upload) return sendError(res, 404, 'NoSuchUpload', 'upload not found');
    const parts = [...upload.parts.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([partNumber, part]) => '<Part><PartNumber>' + partNumber + '</PartNumber><ETag>"' + part.etag +
        '"</ETag><Size>' + part.body.length + '</Size></Part>')
      .join('');
    sendXml(res, 200, '<ListPartsResult><UploadId>' + uploadId + '</UploadId>' + parts + '</ListPartsResult>');
  }

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        state,
        url: 'http://127.0.0.1:' + address.port,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

module.exports = { startMockS3, accessKeyId, secretAccessKey, bucketName };
