const { decodeXml } = require('./xml');

class R2Error extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'R2Error';
    this.code = code;
    this.status = options.status === undefined ? null : options.status;
    this.requestId = options.requestId === undefined ? null : options.requestId;
    this.retryable = options.retryable === true;
    if (options.cause !== undefined) this.cause = options.cause;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      requestId: this.requestId,
      retryable: this.retryable
    };
  }
}

const errorCodes = {
  invalid: 'R2_INVALID',
  notFound: 'R2_NOT_FOUND',
  forbidden: 'R2_FORBIDDEN',
  precondition: 'R2_PRECONDITION',
  rateLimited: 'R2_RATE_LIMITED',
  checksum: 'R2_CHECKSUM',
  io: 'R2_IO',
  network: 'R2_NETWORK',
  timeout: 'R2_TIMEOUT',
  server: 'R2_SERVER'
};

const statusToCode = {
  400: 'R2_INVALID',
  401: 'R2_FORBIDDEN',
  403: 'R2_FORBIDDEN',
  404: 'R2_NOT_FOUND',
  405: 'R2_INVALID',
  409: 'R2_INVALID',
  411: 'R2_INVALID',
  412: 'R2_PRECONDITION',
  413: 'R2_INVALID',
  416: 'R2_INVALID',
  429: 'R2_RATE_LIMITED',
  500: 'R2_SERVER',
  501: 'R2_SERVER',
  502: 'R2_SERVER',
  503: 'R2_SERVER',
  504: 'R2_SERVER'
};

const s3ToCode = {
  NoSuchKey: 'R2_NOT_FOUND',
  NoSuchBucket: 'R2_NOT_FOUND',
  NoSuchUpload: 'R2_NOT_FOUND',
  NotFound: 'R2_NOT_FOUND',
  AccessDenied: 'R2_FORBIDDEN',
  AllAccessDisabled: 'R2_FORBIDDEN',
  InvalidAccessKeyId: 'R2_FORBIDDEN',
  SignatureDoesNotMatch: 'R2_FORBIDDEN',
  RequestTimeTooSkewed: 'R2_FORBIDDEN',
  PreconditionFailed: 'R2_PRECONDITION',
  SlowDown: 'R2_RATE_LIMITED',
  BadDigest: 'R2_CHECKSUM',
  InvalidDigest: 'R2_CHECKSUM',
  XAmzContentSHA256Mismatch: 'R2_CHECKSUM',
  EntityTooLarge: 'R2_INVALID',
  InvalidPart: 'R2_INVALID',
  InvalidPartOrder: 'R2_INVALID',
  MalformedXML: 'R2_INVALID',
  MissingContentLength: 'R2_INVALID',
  InvalidArgument: 'R2_INVALID'
};

function isRetryable(status, code) {
  if (code === 'R2_RATE_LIMITED' || code === 'R2_SERVER') return true;
  if (status === 429) return true;
  return typeof status === 'number' && status >= 500;
}

function parseErrorXml(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { code: null, message: null, requestId: null };
  }
  const code = tagValue(text, 'Code');
  const message = tagValue(text, 'Message');
  const requestId = tagValue(text, 'RequestId');
  return { code, message, requestId };
}

function tagValue(text, tag) {
  const match = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(text);
  return match ? decodeXml(match[1]).trim() : null;
}

function errorFromResponse(status, text, requestIdHeader) {
  const parsed = parseErrorXml(text);
  const code = s3ToCode[parsed.code] || statusToCode[status] || 'R2_SERVER';
  const message = parsed.message || parsed.code || 'request failed with status ' + status;
  return new R2Error(code, message, {
    status,
    requestId: parsed.requestId || requestIdHeader || null,
    retryable: isRetryable(status, code)
  });
}

module.exports = { R2Error, errorCodes, statusToCode, s3ToCode, isRetryable, parseErrorXml, errorFromResponse };
