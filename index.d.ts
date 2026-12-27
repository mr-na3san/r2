import type { Readable } from 'node:stream';

export type R2ErrorCode =
  | 'R2_INVALID'
  | 'R2_NOT_FOUND'
  | 'R2_FORBIDDEN'
  | 'R2_PRECONDITION'
  | 'R2_RATE_LIMITED'
  | 'R2_CHECKSUM'
  | 'R2_IO'
  | 'R2_NETWORK'
  | 'R2_TIMEOUT'
  | 'R2_SERVER';

export interface R2ErrorOptions {
  status?: number | null;
  requestId?: string | null;
  retryable?: boolean;
  cause?: unknown;
}

export declare class R2Error extends Error {
  constructor(code: R2ErrorCode | string, message: string, options?: R2ErrorOptions);
  code: R2ErrorCode | string;
  status: number | null;
  requestId: string | null;
  retryable: boolean;
  cause?: unknown;
  toJSON(): {
    code: R2ErrorCode | string;
    message: string;
    status: number | null;
    requestId: string | null;
    retryable: boolean;
  };
}

export interface R2Options {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  accountId?: string;
  endpoint?: string;
  sessionToken?: string;
  prefix?: string;
  region?: string;
  publicBaseUrl?: string;
  retries?: number;
  timeout?: number;
  baseDelay?: number;
  fetch?: typeof globalThis.fetch;
}

export type R2Body = Buffer | string | Uint8Array | { path: string } | Readable;

export interface RequestOptions {
  timeout?: number;
  retries?: number;
  signal?: AbortSignal;
}

export interface PutOptions extends RequestOptions {
  contentType?: string;
  metadata?: Record<string, unknown>;
  ifMatch?: string;
  ifNoneMatch?: string;
  sha256?: boolean | string;
  size?: number;
}

export interface GetOptions extends RequestOptions {
  asBuffer?: boolean;
}

export interface HeadOptions extends RequestOptions {
  allowMissing?: boolean;
}

export interface ListOptions extends RequestOptions {
  prefix?: string;
  delimiter?: string;
  cursor?: string | null;
  maxKeys?: number;
}

export interface DeleteManyOptions extends RequestOptions {
  batchSize?: number;
}

export interface CopyOptions extends RequestOptions {
  metadataDirective?: 'COPY' | 'REPLACE';
  contentType?: string;
  ifMatch?: string;
  ifNoneMatch?: string;
}

export type DownloadOptions = RequestOptions;

export interface PresignOptions {
  expiresIn?: number;
}

export interface CreateMultipartOptions extends RequestOptions {
  contentType?: string;
  metadata?: Record<string, unknown>;
}

export interface UploadBigOptions extends RequestOptions {
  partSize?: number;
  concurrency?: number;
  contentType?: string;
  metadata?: Record<string, unknown>;
  manifestPath?: string;
  resume?: boolean;
}

export interface ObjectMeta {
  key: string;
  etag: string | null;
  size: number | null;
  contentType: string | null;
  lastModified: string | null;
}

export type ObjectStream = Readable & ObjectMeta;

export type ObjectBuffer = Buffer & ObjectMeta;

export interface PutResult {
  key: string;
  etag: string | null;
  versionId: string | null;
}

export interface HeadResult extends ObjectMeta {
  checksumSha256: string | null;
  metadata: Record<string, string>;
}

export interface ListKey {
  key: string;
  size: number;
  etag: string | null;
  lastModified: string | null;
  storageClass: string | null;
}

export interface ListResult {
  keys: ListKey[];
  prefixes: string[];
  truncated: boolean;
  cursor: string | null;
}

export interface ListAllPrefix {
  prefix: string;
}

export interface DeleteManyError {
  key: string | null;
  code: string | null;
  message: string | null;
}

export interface DeleteManyResult {
  deleted: string[];
  errors: DeleteManyError[];
}

export interface DeleteResult {
  key: string;
  deleted: true;
}

export interface CopyResult {
  key: string;
  etag: string | null;
}

export interface MoveResult {
  from: string;
  to: string;
  etag: string | null;
}

export interface DownloadResult {
  key: string;
  path: string;
  size: number;
  etag: string | null;
}

export interface MultipartUpload {
  key: string;
  uploadId: string;
}

export interface UploadPartResult {
  partNumber: number;
  etag: string;
  size: number;
}

export interface CompletePart {
  partNumber: number;
  etag: string;
}

export interface CompleteResult {
  key: string;
  etag: string | null;
  location: string | null;
}

export interface ListPartsResult {
  parts: UploadPartResult[];
}

export interface AbortResult {
  key: string;
  uploadId: string;
  aborted: true;
}

export interface UploadBigResult {
  key: string;
  etag: string | null;
  parts: number;
  partSize: number;
  size: number;
  uploadId: string | null;
}

export interface R2Client {
  bucket: string;
  prefix: string;
  endpoint: string;
  region: string;
  publicBaseUrl: string | null;
  key(name: string): string;
  publicUrl(name: string): string;
  put(name: string, body: R2Body, options?: PutOptions): Promise<PutResult>;
  get(name: string, options: GetOptions & { asBuffer: true }): Promise<ObjectBuffer>;
  get(name: string, options?: GetOptions): Promise<ObjectStream>;
  head(name: string, options: HeadOptions & { allowMissing: true }): Promise<HeadResult | null>;
  head(name: string, options?: HeadOptions): Promise<HeadResult>;
  delete(name: string, options?: RequestOptions): Promise<DeleteResult>;
  list(options?: ListOptions): Promise<ListResult>;
  listAll(options?: ListOptions): AsyncGenerator<ListKey | ListAllPrefix, void, unknown>;
  deleteMany(names: string[], options?: DeleteManyOptions): Promise<DeleteManyResult>;
  copy(from: string, to: string, options?: CopyOptions): Promise<CopyResult>;
  move(from: string, to: string, options?: CopyOptions): Promise<MoveResult>;
  rename(from: string, to: string, options?: CopyOptions): Promise<MoveResult>;
  presign(method: 'GET' | 'PUT', name: string, options?: PresignOptions): string;
  presignPut(name: string, options?: PresignOptions): string;
  presignGet(name: string, options?: PresignOptions): string;
  download(name: string, destination: string, options?: DownloadOptions): Promise<DownloadResult>;
  createMultipartUpload(name: string, options?: CreateMultipartOptions): Promise<MultipartUpload>;
  uploadPart(
    name: string,
    uploadId: string,
    partNumber: number,
    body: Buffer | Uint8Array | string,
    options?: RequestOptions
  ): Promise<UploadPartResult>;
  completeMultipartUpload(
    name: string,
    uploadId: string,
    parts: CompletePart[],
    options?: RequestOptions
  ): Promise<CompleteResult>;
  listParts(name: string, uploadId: string, options?: RequestOptions): Promise<ListPartsResult>;
  abortMultipartUpload(name: string, uploadId: string, options?: RequestOptions): Promise<AbortResult>;
  uploadBig(name: string, source: R2Body, options?: UploadBigOptions): Promise<UploadBigResult>;
  transport: unknown;
}

export declare function createR2(options: R2Options): R2Client;

export default createR2;
