const { R2Error, errorFromResponse } = require('./errors');
const { signRequest, canonicalQuery } = require('./sign');

const defaultTimeout = 30000;
const defaultRetries = 2;
const defaultBaseDelay = 200;
const maxDelay = 8000;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryAfterMilliseconds(response) {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return null;
}

class Transport {
  constructor(options) {
    this.endpoint = String(options.endpoint).replace(/\/+$/, '');
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.sessionToken = options.sessionToken || null;
    this.region = options.region || 'auto';
    this.service = options.service || 's3';
    this.retries = Number.isInteger(options.retries) ? options.retries : defaultRetries;
    this.timeout = Number.isInteger(options.timeout) ? options.timeout : defaultTimeout;
    this.baseDelay = Number.isInteger(options.baseDelay) ? options.baseDelay : defaultBaseDelay;
    this.fetch = options.fetch || globalThis.fetch;
    if (typeof this.fetch !== 'function') throw new R2Error('R2_INVALID', 'fetch is not available; Node 18 or newer is required');
  }

  async send(options) {
    const method = String(options.method || 'GET').toUpperCase();
    const query = options.query || [];
    const search = query.length ? '?' + canonicalQuery(query) : '';
    const url = new URL(this.endpoint + options.path + search);
    const streamBody = options.streamBody === true;
    const attempts = streamBody ? 1 : (options.retries === undefined ? this.retries : options.retries) + 1;
    let attempt = 0;
    let lastError = null;
    while (attempt < attempts) {
      try {
        return await this.attempt({ ...options, method, url, streamBody });
      } catch (error) {
        lastError = error instanceof R2Error ? error : new R2Error('R2_NETWORK', error.message, { cause: error });
        attempt += 1;
        if (lastError.retryable !== true || attempt >= attempts) break;
        const wait = typeof lastError.retryAfter === 'number'
          ? lastError.retryAfter
          : Math.min(this.baseDelay * 2 ** (attempt - 1), maxDelay) + Math.floor(Math.random() * 100);
        await sleep(wait);
      }
    }
    throw lastError;
  }

  async attempt(options) {
    const payloadHash = options.payloadHash || 'UNSIGNED-PAYLOAD';
    const signed = signRequest({
      method: options.method,
      path: options.path,
      query: options.query || [],
      headers: { ...(options.headers || {}), host: options.url.host, 'x-amz-content-sha256': payloadHash },
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
      region: this.region,
      service: this.service
    });
    const outgoing = { ...(options.headers || {}) };
    outgoing.authorization = signed.headers.authorization;
    outgoing['x-amz-date'] = signed.headers['x-amz-date'];
    outgoing['x-amz-content-sha256'] = signed.headers['x-amz-content-sha256'];
    if (this.sessionToken) outgoing['x-amz-security-token'] = this.sessionToken;
    if (options.extraHeaders) Object.assign(outgoing, options.extraHeaders);
    const timeout = options.timeout === undefined ? this.timeout : options.timeout;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const external = options.signal || null;
    const onAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const response = await this.fetch(options.url, {
        method: options.method,
        headers: outgoing,
        body: options.body === undefined ? null : options.body,
        signal: controller.signal,
        duplex: options.streamBody ? 'half' : undefined
      });
      if (!response.ok) {
        const text = await response.text();
        const error = errorFromResponse(response.status, text, response.headers.get('x-amz-request-id'));
        const retryAfter = retryAfterMilliseconds(response);
        if (retryAfter !== null) error.retryAfter = retryAfter;
        throw error;
      }
      return response;
    } catch (error) {
      if (error instanceof R2Error) throw error;
      if (timedOut) throw new R2Error('R2_TIMEOUT', 'request timed out after ' + timeout + 'ms', { retryable: true, cause: error });
      if (external && external.aborted) throw new R2Error('R2_NETWORK', 'request aborted', { retryable: false, cause: error });
      const reason = error && error.message ? error.message : 'unknown error';
      throw new R2Error('R2_NETWORK', 'network error: ' + reason, { retryable: true, cause: error });
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = { Transport };
