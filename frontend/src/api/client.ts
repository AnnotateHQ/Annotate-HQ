import axios, { type AxiosError } from 'axios';
import { currentAccessToken } from './refreshAuth';
import { renewAfterRefusal } from './sessionFetch';
import { API_BASE_URL } from './base';

declare module 'axios' {
  interface InternalAxiosRequestConfig {
    /** Set when the interceptor added the session's access token, as opposed
     *  to a token the caller supplied itself. */
    sessionToken?: boolean;
    /** Already resent once, after a refresh. */
    retried?: boolean;
  }
}

export { API_BASE_URL };

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: { 'Content-Type': 'application/json' },
  timeout: 30_000, // 30-second default; upload endpoints override this
});

api.interceptors.request.use(async (config) => {
  // A caller that supplies its own token (to find out whose account it is) keeps it.
  if (config.headers.Authorization) return config;
  const token = await currentAccessToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
    config.sessionToken = true;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const original = error.config;
    // Only a request that sent the session's token is renewed and resent. A 401
    // on a request without a token is a real answer (a wrong password on
    // /auth/login), and a token the caller supplied is not the session's to
    // renew.
    if (error.response?.status === 401 && original?.sessionToken && !original.retried) {
      original.retried = true;
      const token = await renewAfterRefusal();
      if (token) {
        original.headers.Authorization = `Bearer ${token}`;
        return api(original);
      }
    }
    return Promise.reject(error);
  },
);

export default api;
