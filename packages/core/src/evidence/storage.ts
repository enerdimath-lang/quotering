import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { AppConfig } from '../config';
import { tracedFetch, type AdapterOptions } from '../vendorFetch';

/**
 * Where uploaded files are kept. Files are private: nothing here hands out an address a browser
 * can open. A file reaches a person only through the API, which checks a short-lived signature.
 */
export interface FileStorage {
  /** Stored with nothing, shown at start-up: `local`, `s3` or `memory`. */
  readonly name: string;
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Throws `StorageError` with `missing` when there is no such file. */
  get(key: string): Promise<Buffer>;
  /** Removing a file that is not there is not an error. */
  remove(key: string): Promise<void>;
}

export class StorageError extends Error {
  readonly missing: boolean;
  constructor(message: string, options: { missing?: boolean } = {}) {
    super(message);
    this.name = 'StorageError';
    this.missing = options.missing ?? false;
  }
}

/** Keys are built by the application from ids. Anything else is refused before touching storage. */
const KEY = /^[a-z0-9][a-z0-9/_-]*\.[a-z0-9]{2,5}$/;
function checkKey(key: string): void {
  if (!KEY.test(key) || key.includes('//') || key.length > 200) {
    throw new StorageError('The file name is not valid');
  }
}

/** Keeps files in memory. For tests. */
export class MemoryStorage implements FileStorage {
  readonly name = 'memory';
  readonly files = new Map<string, { bytes: Buffer; contentType: string }>();
  /** Set to make the next write fail, to test what happens then. */
  failNextPut = false;

  // Each method settles its promise even for a refused name, like the real stores do.
  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await Promise.resolve();
    checkKey(key);
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new StorageError('Storage is not available');
    }
    this.files.set(key, { bytes, contentType });
  }
  async get(key: string): Promise<Buffer> {
    await Promise.resolve();
    checkKey(key);
    const file = this.files.get(key);
    if (!file) throw new StorageError('File not found', { missing: true });
    return file.bytes;
  }
  async remove(key: string): Promise<void> {
    await Promise.resolve();
    checkKey(key);
    this.files.delete(key);
  }
  clear(): void {
    this.files.clear();
    this.failNextPut = false;
  }
}

/** Keeps files in a folder on this machine. For development and single-server installations. */
export function createLocalStorage(directory: string): FileStorage {
  const root = resolve(directory);
  const pathOf = (key: string): string => {
    checkKey(key);
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw new StorageError('The file name is not valid');
    return path;
  };
  return {
    name: 'local',
    async put(key, bytes) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      // "wx": never write over a file that is already there.
      await writeFile(path, bytes, { flag: 'wx' });
    },
    async get(key) {
      try {
        return await readFile(pathOf(key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new StorageError('File not found', { missing: true });
        }
        throw error;
      }
    },
    async remove(key) {
      await rm(pathOf(key), { force: true });
    },
  };
}

// ---- S3-compatible storage ----

export interface S3Options {
  /** For example https://s3.eu-west-2.amazonaws.com or the address of a compatible service. */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}

const sha256Hex = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();
const encodePath = (path: string): string =>
  path
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');

export interface SignableRequest {
  method: string;
  url: URL;
  /** Headers to sign besides `host`. Names in any case. */
  headers: Record<string, string>;
  payloadHash: string;
}

/**
 * Signs a request the way S3 expects (AWS Signature Version 4) and returns the headers to send.
 * Checked in the tests against the example requests in the S3 documentation.
 */
export function signS3Request(
  request: SignableRequest,
  credentials: { accessKeyId: string; secretAccessKey: string; region: string },
  at: Date,
): Record<string, string> {
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value.trim()]),
    ),
    host: request.url.host,
    'x-amz-content-sha256': request.payloadHash,
    'x-amz-date': stamp,
  };
  const names = Object.keys(headers).sort();
  const query = [...request.url.searchParams.entries()]
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .sort()
    .join('&');
  const canonical = [
    request.method,
    encodePath(decodeURIComponent(request.url.pathname)),
    query,
    ...names.map((name) => `${name}:${headers[name] ?? ''}`),
    '',
    names.join(';'),
    request.payloadHash,
  ].join('\n');
  const scope = `${day}/${credentials.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n');
  const key = ['s3', 'aws4_request'].reduce<Buffer>(
    (current, part) => hmac(current, part),
    hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), credentials.region),
  );
  const signature = hmac(key, toSign).toString('hex');
  const { host: _host, ...toSend } = headers;
  return {
    ...toSend,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

/** Keeps files in a bucket of S3 or a service that speaks its protocol. The bucket stays private. */
export function createS3Storage(options: S3Options): FileStorage {
  const send = options.fetch ?? fetch;
  const base = options.endpoint.replace(/\/+$/, '');
  const call = async (
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    body?: { bytes: Buffer; contentType: string },
  ): Promise<Response> => {
    checkKey(key);
    const url = new URL(`${base}/${options.bucket}/${encodePath(key)}`);
    const headers = signS3Request(
      {
        method,
        url,
        headers: body ? { 'content-type': body.contentType } : {},
        payloadHash: sha256Hex(body?.bytes ?? ''),
      },
      options,
      (options.now ?? (() => new Date()))(),
    );
    try {
      return await send(url, {
        method,
        headers,
        ...(body ? { body: new Uint8Array(body.bytes) } : {}),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      // The cause can quote the request; only the fact is passed on.
      throw new StorageError('File storage could not be reached');
    }
  };
  return {
    name: 's3',
    async put(key, bytes, contentType) {
      const response = await call('PUT', key, { bytes, contentType });
      if (!response.ok)
        throw new StorageError(`File storage refused the file (${response.status})`);
    },
    async get(key) {
      const response = await call('GET', key);
      if (response.status === 404) throw new StorageError('File not found', { missing: true });
      if (!response.ok)
        throw new StorageError(`File storage refused the request (${response.status})`);
      return Buffer.from(await response.arrayBuffer());
    },
    async remove(key) {
      const response = await call('DELETE', key);
      if (!response.ok && response.status !== 404) {
        throw new StorageError(`File storage refused the request (${response.status})`);
      }
    },
  };
}

/** The storage the configuration asks for, and the key that signs links to files. */
export function createFileStorage(
  config: AppConfig,
  options: AdapterOptions = {},
): { storage: FileStorage; fileKey: Buffer } {
  // Without a configured key, links stop working when the process restarts. Production must set one.
  const fileKey = config.FILE_URL_SIGNING_KEY
    ? Buffer.from(config.FILE_URL_SIGNING_KEY, 'base64')
    : randomBytes(32);
  if (
    config.FILE_STORAGE === 's3' &&
    config.S3_ENDPOINT &&
    config.S3_BUCKET &&
    config.S3_ACCESS_KEY_ID &&
    config.S3_SECRET_ACCESS_KEY
  ) {
    return {
      storage: createS3Storage({
        endpoint: config.S3_ENDPOINT,
        region: config.S3_REGION,
        bucket: config.S3_BUCKET,
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
        ...(options.logger ? { fetch: tracedFetch(options.logger, 's3') } : {}),
      }),
      fileKey,
    };
  }
  return { storage: createLocalStorage(config.FILE_STORAGE_DIR), fileKey };
}

// ---- Links to files ----

/** How long a link to a file works. */
export const FILE_URL_SECONDS = 600;

const fileSignature = (key: Buffer, tenantId: string, itemId: string, expires: number): string =>
  createHmac('sha256', key).update(`${tenantId}.${itemId}.${expires}`).digest('base64url');

/** The query string that lets its holder read one file until it expires. */
export function signFileAccess(key: Buffer, tenantId: string, itemId: string, now: Date): string {
  const expires = Math.floor(now.getTime() / 1000) + FILE_URL_SECONDS;
  return `exp=${expires}&sig=${fileSignature(key, tenantId, itemId, expires)}`;
}

export function verifyFileAccess(
  key: Buffer,
  input: { tenantId: string; itemId: string; expires: number; signature: string },
  now: Date,
): boolean {
  if (!Number.isInteger(input.expires) || input.expires * 1000 <= now.getTime()) return false;
  const expected = Buffer.from(fileSignature(key, input.tenantId, input.itemId, input.expires));
  const given = Buffer.from(input.signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
