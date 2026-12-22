const { R2Error } = require('./errors');
const { encodeRfc3986 } = require('./sign');

const maxKeyBytes = 1024;

function invalid(message) {
  return new R2Error('R2_INVALID', message);
}

function checkSegment(segment, label) {
  if (segment.length === 0) throw invalid(label + ' must not contain empty segments');
  if (segment === '.' || segment === '..') throw invalid(label + ' must not contain . or .. segments');
  if (/[\u0000-\u001f\u007f]/.test(segment)) throw invalid(label + ' must not contain control characters');
}

function checkSegments(value, label) {
  for (const segment of value.split('/')) checkSegment(segment, label);
}

function normalizePrefix(prefix) {
  if (prefix === undefined || prefix === null) return '';
  if (typeof prefix !== 'string') throw invalid('prefix must be a string');
  const trimmed = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed.length === 0) return '';
  checkSegments(trimmed, 'prefix');
  if (Buffer.byteLength(trimmed) > maxKeyBytes) throw invalid('prefix exceeds ' + maxKeyBytes + ' bytes');
  return trimmed;
}

function resolveKey(prefix, key) {
  if (typeof key !== 'string') throw invalid('key must be a string');
  if (key.length === 0) throw invalid('key must not be empty');
  if (key.startsWith('/')) throw invalid('key must not start with a slash');
  if (key.includes('\\')) throw invalid('key must not contain a backslash');
  if (/[\u0000-\u001f\u007f]/.test(key)) throw invalid('key must not contain control characters');
  checkSegments(key, 'key');
  const full = prefix ? prefix + '/' + key : key;
  if (Buffer.byteLength(full) > maxKeyBytes) throw invalid('key exceeds ' + maxKeyBytes + ' bytes');
  return full;
}

function resolveListPrefix(prefix, extra) {
  const base = prefix ? prefix + '/' : '';
  if (extra === undefined || extra === null || extra === '') return base;
  if (typeof extra !== 'string') throw invalid('prefix must be a string');
  if (extra.startsWith('/')) throw invalid('prefix must not start with a slash');
  if (extra.includes('\\')) throw invalid('prefix must not contain a backslash');
  checkSegments(extra.replace(/\/+$/, ''), 'prefix');
  return base + extra;
}

function encodeKeyPath(key) {
  return key.split('/').map(encodeRfc3986).join('/');
}

function objectPath(bucket, key) {
  return '/' + encodeRfc3986(bucket) + '/' + encodeKeyPath(key);
}

function bucketPath(bucket) {
  return '/' + encodeRfc3986(bucket);
}

module.exports = { maxKeyBytes, normalizePrefix, resolveKey, resolveListPrefix, encodeKeyPath, objectPath, bucketPath };
