/** Where the API is served. Requests that cannot go through the axios client (fetch for
 *  large or streamed bodies, keepalive, the session's own routes) build their URLs from it. */
export const API_BASE_URL = '/api';
