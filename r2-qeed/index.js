const defaultNamespace = 'r2-index';
const defaultHeadTtl = 60000;
const defaultMaxKeys = 1000;

function fail(message) {
  const error = new Error(message);
  error.code = 'R2_INVALID';
  return error;
}

function createR2Qeed(options = {}) {
  const r2 = options.r2;
  const qeed = options.qeed;
  if (!r2) throw fail('an r2 client is required');
  if (!qeed) throw fail('a qeed handle is required');
  if (typeof qeed.get !== 'function' || typeof qeed.set !== 'function') throw fail('qeed handle is not usable');

  const namespace = options.namespace || defaultNamespace;
  const headTtl = options.headTtl === undefined ? defaultHeadTtl : options.headTtl;

  function readEntry(key) {
    const entry = qeed.get(key, { namespace });
    return entry && typeof entry === 'object' ? entry : null;
  }

  function writeEntry(key, entry) {
    qeed.set(key, entry, { namespace });
  }

  function dropEntry(key) {
    qeed.delete(key, { namespace });
  }

  function byteSize(body) {
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body && typeof body.byteLength === 'number') return body.byteLength;
  return null;
}

function entryFromHead(head) {
    return {
      key: head.key,
      size: head.size,
      etag: head.etag,
      contentType: head.contentType || null,
      lastModified: head.lastModified || null,
      metadata: head.metadata || {},
      checkedAt: Date.now()
    };
  }

  function listPrefix(extra) {
    const base = r2.prefix ? r2.prefix + '/' : '';
    if (!extra) return base;
    return base + extra;
  }

  function keyOptions(prefix) {
    return prefix ? { prefix, namespace } : { namespace };
  }

  async function safeHead(name) {
    try {
      return await r2.head(name, { allowMissing: true });
    } catch (error) {
      return null;
    }
  }

  const index = { r2, qeed, namespace, headTtl };

  index.key = function key(name) {
    return r2.key(name);
  };

  index.get = function get(name, getOptions) {
    return r2.get(name, getOptions);
  };

  index.put = async function put(name, body, putOptions = {}) {
    const fullKey = r2.key(name);
    const stored = await r2.put(name, body, putOptions);
    const head = await safeHead(name);
    const entry = head
      ? entryFromHead(head)
      : {
        key: fullKey,
        size: byteSize(body),
        etag: stored.etag,
        contentType: putOptions.contentType || null,
        lastModified: null,
        metadata: putOptions.metadata || {},
        checkedAt: 0
      };
    entry.key = fullKey;
    writeEntry(entry.key, entry);
    return { key: fullKey, etag: stored.etag, size: entry.size, contentType: entry.contentType };
  };

  index.head = async function head(name, headOptions = {}) {
    const fullKey = r2.key(name);
    const cached = readEntry(fullKey);
    if (cached && headOptions.fresh !== true && Date.now() - cached.checkedAt < headTtl) return cached;
    const head = await r2.head(name, { ...headOptions, allowMissing: headOptions.allowMissing !== false });
    if (!head) {
      dropEntry(fullKey);
      return null;
    }
    const entry = entryFromHead(head);
    writeEntry(fullKey, entry);
    return entry;
  };

  index.refresh = function refresh(name) {
    return index.head(name, { fresh: true });
  };

  index.delete = async function remove(name, deleteOptions = {}) {
    const fullKey = r2.key(name);
    await r2.delete(name, deleteOptions);
    dropEntry(fullKey);
    return { key: fullKey, deleted: true };
  };

  index.deleteMany = async function deleteMany(names, manyOptions = {}) {
    const result = await r2.deleteMany(names, manyOptions);
    for (const key of result.deleted) dropEntry(key);
    return result;
  };

  index.copy = async function copy(from, to, copyOptions = {}) {
    const targetKey = r2.key(to);
    const copied = await r2.copy(from, to, copyOptions);
    const head = await safeHead(to);
    const entry = head
      ? entryFromHead(head)
      : { key: targetKey, size: null, etag: copied.etag, contentType: null, lastModified: null, metadata: {}, checkedAt: 0 };
    entry.key = targetKey;
    writeEntry(entry.key, entry);
    return { key: targetKey, etag: copied.etag, size: entry.size };
  };

  index.move = async function move(from, to, moveOptions = {}) {
    const sourceKey = r2.key(from);
    const targetKey = r2.key(to);
    const moved = await r2.move(from, to, moveOptions);
    dropEntry(sourceKey);
    const head = await safeHead(to);
    const entry = head
      ? entryFromHead(head)
      : { key: targetKey, size: null, etag: moved.etag, contentType: null, lastModified: null, metadata: {}, checkedAt: 0 };
    entry.key = targetKey;
    writeEntry(entry.key, entry);
    return { from: sourceKey, to: targetKey, etag: moved.etag, size: entry.size };
  };

  index.list = function list(listOptions = {}) {
    const prefix = listPrefix(listOptions.prefix);
    const limit = listOptions.maxKeys || defaultMaxKeys;
    const offset = listOptions.cursor ? Number(listOptions.cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw fail('cursor must be a non-negative integer offset');
    const page = qeed.keys({ ...keyOptions(prefix), limit: limit + 1, offset });
    const truncated = page.length > limit;
    const visible = truncated ? page.slice(0, limit) : page;
    const keys = visible.map((key) => {
      const entry = readEntry(key);
      return entry || { key, size: null, etag: null, contentType: null, lastModified: null, metadata: {}, checkedAt: null };
    });
    const prefixes = new Set();
    if (listOptions.delimiter) {
      for (const key of visible) {
        const rest = key.slice(prefix.length);
        const position = rest.indexOf(listOptions.delimiter);
        if (position >= 0) prefixes.add(prefix + rest.slice(0, position + listOptions.delimiter.length));
      }
    }
    return {
      keys: listOptions.delimiter
        ? keys.filter((entry) => ![...prefixes].some((group) => entry.key.startsWith(group)))
        : keys,
      prefixes: [...prefixes].sort(),
      truncated,
      cursor: truncated ? String(offset + limit) : null
    };
  };

  index.sync = async function sync(syncOptions = {}) {
    const prefix = listPrefix(syncOptions.prefix);
    const seen = new Set();
    let indexed = 0;
    for await (const item of r2.listAll({ prefix: syncOptions.prefix || '' })) {
      if (item.prefix) continue;
      seen.add(item.key);
      writeEntry(item.key, {
        key: item.key,
        size: item.size,
        etag: item.etag,
        contentType: null,
        lastModified: item.lastModified || null,
        metadata: {},
        checkedAt: Date.now()
      });
      indexed += 1;
    }
    let removed = 0;
    for (const key of qeed.keys(keyOptions(prefix))) {
      if (!seen.has(key)) {
        dropEntry(key);
        removed += 1;
      }
    }
    return { indexed, removed };
  };

  index.stats = function stats(statsOptions = {}) {
    const prefix = listPrefix(statsOptions.prefix);
    const keys = qeed.keys(keyOptions(prefix));
    let bytes = 0;
    for (const key of keys) {
      const entry = readEntry(key);
      if (entry && typeof entry.size === 'number') bytes += entry.size;
    }
    return { keys: keys.length, bytes };
  };

  return index;
}

module.exports = { createR2Qeed };
module.exports.default = createR2Qeed;
