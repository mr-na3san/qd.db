/**
 * Key-value pair interface
 */
export interface KeyValuePair {
  key: string;
  value: any;
}

/**
 * Query operators for filtering
 */
export type QueryOperator =
  | '='
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'in'
  | 'notIn';

/**
 * Error classes
 */
export class InvalidKey extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class InvalidValue extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class ReadError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class WriteError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class NotArrayError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class InvalidNumberError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class TransactionError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

export class TimeoutError extends Error {
  constructor(message?: string, options?: { cause?: any });
}

/**
 * QuantumDB configuration options
 */
export interface QuantumDBOptions {
  cache?: boolean;
  cacheSize?: number;
  cacheTTL?: number;
  cacheMaxMemoryMB?: number;
  batch?: boolean;
  batchSize?: number;
  batchDelay?: number;
  operationTimeout?: number;
  keepConnectionOpen?: boolean;
  timeout?: number;
  walMode?: boolean;
  maxFileSizeMb?: number;
}

export interface CacheStats {
  size: number;
  maxSize: number;
  memoryMB: string;
  maxMemoryMB: string;
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  hitRate: string;
}

export interface DatabaseStats {
  reads: number;
  writes: number;
  deletes: number;
  errors: number;
  uptime: string;
  cache: CacheStats | null;
  batchQueue: number;
  watchers: number;
  performance: {
    avgReadTimeMs: number;
    avgWriteTimeMs: number;
    avgDeleteTimeMs: number;
    totalReadTimeMs: number;
    totalWriteTimeMs: number;
    totalDeleteTimeMs: number;
  };
  throughput: {
    bytesRead: number;
    bytesWritten: number;
    readsPerSecond: string;
    writesPerSecond: string;
  };
}

/**
 * Transaction proxy
 */
export interface TransactionProxy {
  get<T = any>(key: string): Promise<T>;
  set(key: string, value: any, options?: SetOptions): void;
  delete(key: string): void;
}

/**
 * Watcher event
 */
export interface WatcherEvent {
  event: string;
  key: string;
  value: any;
  oldValue?: any;
  timestamp: number;
}

/**
 * Backup metadata
 */
export interface BackupMetadata {
  path: string;
  entries: number;
  timestamp: string;
  size: number;
}

export interface RestoreMetadata {
  entries: number;
  backupVersion: string;
  backupTimestamp: string;
  merged: boolean;
}

export interface BackupInfo {
  file: string;
  path: string;
  version: string;
  timestamp: string;
  entries: number;
  size: number;
}

export interface RestoreOptions {
  merge?: boolean;
  timeout?: number;
}

export type SqlResult<T = any> = { rows: T[] } | { changes: number; lastInsertRowid: number };

export interface SetOptions {
  ttl?: number;
}

export interface DestroyOptions {
  flush?: boolean;
}

export type CacheWarmPattern = string | RegExp;

/**
 * Query builder interface
 */
export interface QueryBuilder<T = any> {
  prefix(prefix: string): this;
  keyMatches(pattern: RegExp): this;

  where(field: string, operator: QueryOperator, value: any): this;

  whereMultiple(
    conditions: Array<{
      field: string;
      operator: QueryOperator;
      value: any;
    }>
  ): this;

  select(fields: string | string[]): this;
  limit(n: number): this;
  offset(n: number): this;
  sort(field: string, order?: 'asc' | 'desc'): this;

  get(): Promise<T[]>;
  count(): Promise<number>;
  first(): Promise<T | null>;
  exists(): Promise<boolean>;
  pluck(field: string): Promise<any[]>;
}

/**
 * QuantumDB class
 */
export class QuantumDB {
  constructor(filename?: string, options?: QuantumDBOptions);

  get<T = any>(key: string): Promise<T | undefined>;
  get<T = any>(key: string, defaultValue: T): Promise<T>;

  set(key: string, value: any, options?: SetOptions): Promise<void>;
  push(key: string, value: any): Promise<void>;
  pull(key: string, value: any): Promise<void>;
  delete(key: string): Promise<void>;

  bulkDelete(keys: string[]): Promise<void>;
  bulkSet(entries: KeyValuePair[]): Promise<void>;

  getAll(): Promise<KeyValuePair[]>;
  clear(): Promise<void>;

  add(key: string, amount?: number): Promise<number>;
  subtract(key: string, amount?: number): Promise<number>;

  has(key: string): Promise<boolean>;
  findKeys(pattern: RegExp): Promise<string[]>;
  startsWith(prefix: string): Promise<string[]>;

  stream(): AsyncIterableIterator<KeyValuePair>;

  transaction<T = any>(callback: (tx: TransactionProxy) => Promise<T> | T): Promise<T>;

  query<T = any>(): QueryBuilder<T>;

  sql<T = any>(query: string, params?: any[]): Promise<SqlResult<T>>;

  watch(pattern: string | RegExp, callback: (event: WatcherEvent) => void): number;
  unwatch(id: number): boolean;

  on(event: string, callback: (data: any) => void): void;
  off(event: string, callback: (data: any) => void): void;

  backup(path: string): Promise<BackupMetadata>;
  restore(path: string, options?: RestoreOptions): Promise<RestoreMetadata>;
  listBackups(dir: string): Promise<BackupInfo[]>;

  warmCache(patterns?: CacheWarmPattern | CacheWarmPattern[] | null): Promise<void>;
  flush(): Promise<void>;

  getStats(): DatabaseStats;
  resetStats(): void;
  clearCache(): void;

  destroy(options?: DestroyOptions): Promise<void>;
}

/**
 * Error namespace
 */
export declare const Errors: {
  InvalidKey: typeof InvalidKey;
  InvalidValue: typeof InvalidValue;
  ReadError: typeof ReadError;
  WriteError: typeof WriteError;
  NotArrayError: typeof NotArrayError;
  InvalidNumberError: typeof InvalidNumberError;
  TransactionError: typeof TransactionError;
  TimeoutError: typeof TimeoutError;
};
