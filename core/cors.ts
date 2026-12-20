import { CORS_PREFLIGHT_MAX_AGE_SEC } from './constants';

/** 允許瀏覽器跨來源呼叫的 HTTP 路徑；`/ws` 不在其中。 */
export const CORS_PATHS: ReadonlySet<string> = new Set(['/presence', '/turn-token']);

/** CORS 路徑的每個回應都帶的標頭：任何來源可讀，不帶 `Access-Control-Allow-Credentials`。 */
export const CORS_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
};

/** CORS 路徑的 OPTIONS 預檢回應（204）標頭。 */
export const CORS_PREFLIGHT_HEADERS: Readonly<Record<string, string>> = {
  ...CORS_RESPONSE_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': String(CORS_PREFLIGHT_MAX_AGE_SEC),
};
