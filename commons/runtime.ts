/** The small Workers storage surface used here, also implemented by celld. */
export type SqlValue = string | number | ArrayBuffer | Uint8Array | null;
export interface Sql {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): Iterable<T>;
}
export interface Storage {
  sql: Sql;
  transactionSync<T>(callback: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
export interface ObjectState {
  storage: Storage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}
export interface Namespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
export type Bindings = {
  COMMONS: Namespace;
  SERVER: string;
  FEDERATION_HOST: string;
  PRIVATE_HOST: string;
  HOME_PIN: string;
  GENERATION: string;
  MAX_TRANSACTION_BYTES: string;
  MAX_PRIVATE_BYTES: string;
  MAX_OBLIGATION_BYTES: string;
  MAX_RESPONSE_BYTES: string;
  MAX_STORED_BYTES: string;
};
export type Limits = {
  transaction: number;
  private: number;
  obligation: number;
  response: number;
  stored: number;
};
export type Config = {
  server: string;
  federationHost: string;
  privateHost: string;
  pin: string;
  generation: string;
  limits: Limits;
};
