// Browser sign-in with Temps' device flow, the one `temps login` uses: start a session, open the
// approval page, poll until the person approves. Approval returns a new API key exactly once.
import { TempsApiError, normalizeBaseUrl } from "./client";

export interface DeviceLoginStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export type DeviceLoginPoll =
  | { status: "authorization_pending" }
  | { status: "slow_down" }
  | { status: "access_denied" }
  | { status: "expired_token" }
  | {
      status: "approved";
      api_key: string;
      email: string;
      role: string;
      key_prefix: string;
      user_id: number;
      expires_at?: string | null;
    };

async function post<T>(fetchImpl: typeof fetch, baseUrl: string, path: string, body: unknown): Promise<T> {
  const res = await fetchImpl(`${normalizeBaseUrl(baseUrl)}/api${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new TempsApiError(res.status, path, text);
  return JSON.parse(text) as T;
}

export function startDeviceLogin(baseUrl: string, clientName: string, fetchImpl: typeof fetch = fetch): Promise<DeviceLoginStart> {
  return post(fetchImpl, baseUrl, "/auth/cli/device/start", { client_name: clientName });
}

export function pollDeviceLogin(baseUrl: string, deviceCode: string, fetchImpl: typeof fetch = fetch): Promise<DeviceLoginPoll> {
  return post(fetchImpl, baseUrl, "/auth/cli/device/poll", { device_code: deviceCode });
}
