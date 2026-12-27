import Qeed = require('@na3san/qeed');

export interface R2Head {
  key: string;
  size: number;
  etag: string;
  contentType?: string | null;
  lastModified?: string | number | null;
  metadata?: Record<string, unknown>;
}

export interface R2ListedItem {
  key: string;
  size?: number;
  etag?: string;
  lastModified?: string | number | null;
  prefix?: string;
}

export interface R2Client {
  prefix?: string;
  key(name: string): string;
  get(name: string, options?: Record<string, unknown>): Promise<unknown>;
  put(name: string, body: unknown, options?: Record<string, unknown>): Promise<{ etag?: string }>;
  head(name: string, options?: { allowMissing?: boolean }): Promise<R2Head | null>;
  delete(name: string, options?: Record<string, unknown>): Promise<unknown>;
  deleteMany(names: string[], options?: Record<string, unknown>): Promise<{ deleted: string[] }>;
  copy(from: string, to: string, options?: Record<string, unknown>): Promise<{ etag?: string }>;
  move(from: string, to: string, options?: Record<string, unknown>): Promise<{ etag?: string }>;
  listAll(options?: { prefix?: string }): AsyncIterable<R2ListedItem>;
}

export interface R2QeedOptions {
  r2: R2Client;
  qeed: Qeed;
  namespace?: string;
  headTtl?: number;
}

export interface R2QeedEntry {
  key: string;
  size: number | null;
  etag: string | null;
  contentType: string | null;
  lastModified: string | number | null;
  metadata: Record<string, unknown>;
  checkedAt: number | null;
}

export interface R2QeedPutOptions {
  contentType?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface R2QeedListOptions {
  prefix?: string;
  delimiter?: string;
  cursor?: string;
  maxKeys?: number;
}

export interface R2QeedListResult {
  keys: R2QeedEntry[];
  prefixes: string[];
  truncated: boolean;
  cursor: string | null;
}

export interface R2QeedStats {
  keys: number;
  bytes: number;
}

export interface R2QeedSyncResult {
  indexed: number;
  removed: number;
}

export interface R2QeedIndex {
  r2: R2Client;
  qeed: Qeed;
  namespace: string;
  headTtl: number;
  key(name: string): string;
  get(name: string, options?: Record<string, unknown>): Promise<unknown>;
  put(name: string, body: unknown, options?: R2QeedPutOptions): Promise<{ key: string; etag?: string; size: number | null; contentType: string | null }>;
  head(name: string, options?: { fresh?: boolean; allowMissing?: boolean }): Promise<R2QeedEntry | null>;
  refresh(name: string): Promise<R2QeedEntry | null>;
  delete(name: string, options?: Record<string, unknown>): Promise<{ key: string; deleted: true }>;
  deleteMany(names: string[], options?: Record<string, unknown>): Promise<{ deleted: string[] }>;
  copy(from: string, to: string, options?: Record<string, unknown>): Promise<{ key: string; etag?: string; size: number | null }>;
  move(from: string, to: string, options?: Record<string, unknown>): Promise<{ from: string; to: string; etag?: string; size: number | null }>;
  list(options?: R2QeedListOptions): R2QeedListResult;
  sync(options?: { prefix?: string }): Promise<R2QeedSyncResult>;
  stats(options?: { prefix?: string }): R2QeedStats;
}

export function createR2Qeed(options: R2QeedOptions): R2QeedIndex;

export default createR2Qeed;
