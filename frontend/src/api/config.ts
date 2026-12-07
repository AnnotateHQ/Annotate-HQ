import api from './client';

/** Deployment limits the UI needs before it can act. The route requires
 *  authentication like the rest of the API, because its only caller is behind
 *  the auth guard. */
export interface AppConfig {
  /** Largest upload the server will accept, in bytes. */
  max_upload_bytes: number;
}

export async function fetchAppConfig(): Promise<AppConfig> {
  const res = await api.get<AppConfig>('/config');
  return res.data;
}
