const crypto = require('node:crypto');

const algorithm = 'AWS4-HMAC-SHA256';
const emptyPayloadHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const unsignedPayload = 'UNSIGNED-PAYLOAD';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256Base64(data) {
  return crypto.createHash('sha256').update(data).digest('base64');
}

function md5Base64(data) {
  return crypto.createHash('md5').update(data).digest('base64');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function normalizeHeaders(headers) {
  const normalized = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    normalized[name.toLowerCase()] = String(value).trim().replace(/\s+/g, ' ');
  }
  return normalized;
}

function canonicalQuery(pairs) {
  const encoded = pairs.map(([name, value]) => [
    encodeRfc3986(String(name)),
    encodeRfc3986(value === undefined || value === null ? '' : String(value))
  ]);
  encoded.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  return encoded.map(([name, value]) => name + '=' + value).join('&');
}

function canonicalHeaders(headers) {
  const normalized = normalizeHeaders(headers);
  const names = Object.keys(normalized).sort();
  const block = names.map((name) => name + ':' + normalized[name]).join('\n') + '\n';
  return { names, block };
}

function buildCanonicalRequest({ method, path, query, headers, payloadHash }) {
  const queryString = canonicalQuery(query || []);
  const canonical = canonicalHeaders(headers);
  const request = [
    String(method).toUpperCase(),
    path || '/',
    queryString,
    canonical.block,
    canonical.names.join(';'),
    payloadHash
  ].join('\n');
  return {
    canonicalRequest: request,
    queryString,
    signedHeaders: canonical.names.join(';')
  };
}

function signingKey(secretAccessKey, dateStamp, region, service) {
  const dateKey = hmac('AWS4' + secretAccessKey, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, 'aws4_request');
}

function scopeFor(dateStamp, region, service) {
  return dateStamp + '/' + region + '/' + service + '/aws4_request';
}

function signRequest(options) {
  const method = String(options.method).toUpperCase();
  const amzDate = formatAmzDate(options.date || new Date());
  const dateStamp = amzDate.slice(0, 8);
  const scope = scopeFor(dateStamp, options.region, options.service);
  const headers = normalizeHeaders({
    ...options.headers,
    'x-amz-date': amzDate
  });
  if (options.sessionToken) headers['x-amz-security-token'] = options.sessionToken;
  const built = buildCanonicalRequest({
    method,
    path: options.path,
    query: options.query,
    headers,
    payloadHash: options.payloadHash
  });
  const stringToSign = [algorithm, amzDate, scope, sha256Hex(built.canonicalRequest)].join('\n');
  const signature = hmac(
    signingKey(options.secretAccessKey, dateStamp, options.region, options.service),
    stringToSign
  ).toString('hex');
  headers.authorization = algorithm + ' Credential=' + options.accessKeyId + '/' + scope +
    ', SignedHeaders=' + built.signedHeaders + ', Signature=' + signature;
  return {
    headers,
    signature,
    signedHeaders: built.signedHeaders,
    canonicalRequest: built.canonicalRequest,
    stringToSign,
    amzDate,
    scope
  };
}

function presignUrl(options) {
  const method = String(options.method).toUpperCase();
  const amzDate = formatAmzDate(options.date || new Date());
  const dateStamp = amzDate.slice(0, 8);
  const scope = scopeFor(dateStamp, options.region, options.service);
  const headers = normalizeHeaders(options.headers || { host: options.host });
  const signedHeaderNames = Object.keys(headers).sort().join(';');
  const pairs = [...(options.query || [])];
  pairs.push(['X-Amz-Algorithm', algorithm]);
  pairs.push(['X-Amz-Credential', options.accessKeyId + '/' + scope]);
  pairs.push(['X-Amz-Date', amzDate]);
  pairs.push(['X-Amz-Expires', String(options.expiresIn)]);
  pairs.push(['X-Amz-SignedHeaders', signedHeaderNames]);
  if (options.sessionToken) pairs.push(['X-Amz-Security-Token', options.sessionToken]);
  const built = buildCanonicalRequest({
    method,
    path: options.path,
    query: pairs,
    headers,
    payloadHash: unsignedPayload
  });
  const stringToSign = [algorithm, amzDate, scope, sha256Hex(built.canonicalRequest)].join('\n');
  const signature = hmac(
    signingKey(options.secretAccessKey, dateStamp, options.region, options.service),
    stringToSign
  ).toString('hex');
  return {
    query: built.queryString + '&X-Amz-Signature=' + signature,
    signature,
    canonicalRequest: built.canonicalRequest,
    stringToSign
  };
}

module.exports = {
  algorithm,
  emptyPayloadHash,
  unsignedPayload,
  sha256Hex,
  sha256Base64,
  md5Base64,
  hmac,
  encodeRfc3986,
  formatAmzDate,
  canonicalQuery,
  canonicalHeaders,
  buildCanonicalRequest,
  signingKey,
  signRequest,
  presignUrl
};
