// The portability check maps undici-types here, so the model SDK's typings do not pull in Node's.
export type Agent = unknown;
export type Dispatcher = unknown;
export type RequestInit = globalThis.RequestInit;
export type Response = globalThis.Response;
