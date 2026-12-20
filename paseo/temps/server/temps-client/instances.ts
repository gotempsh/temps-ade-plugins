// Several Temps instances (personal, staging, a client's server...) and which one each repository
// deploys to. Hosts persist these through an InstanceStore; tokens never leave it except to Temps.
import { normalizeBaseUrl } from "./client";
import { pollDeviceLogin, startDeviceLogin } from "./auth";

export interface TempsInstance {
  id: string;
  /** Shown in pickers; defaults to the server's host name. */
  name: string;
  serverUrl: string;
  /** Who signed in, when the key came from browser sign-in. */
  email: string | null;
  /** True when the plugin created the key through sign-in, so removing the instance revokes it. */
  minted: boolean;
}

/** Which instance and project a repository uses, when the person chose them. */
export interface ProjectBinding {
  instanceId: string;
  /** Null: guess the project from the git remote. */
  projectSlug: string | null;
}

export interface InstanceStore {
  list(): Promise<TempsInstance[]>;
  save(instances: TempsInstance[]): Promise<void>;
  getToken(id: string): Promise<string | null>;
  setToken(id: string, token: string): Promise<void>;
  deleteToken(id: string): Promise<void>;
  bindings(): Promise<Record<string, ProjectBinding>>;
  /** Null removes the binding. Hosts that cannot write from the server side may keep it in memory. */
  bind(repo: string, binding: ProjectBinding | null): Promise<void>;
}

/**
 * Stable key for a repository: its normalized remote, so every worktree and clone of it shares one
 * binding; the checkout path when it has no remote.
 */
export function repoKey(remote: string | null, path: string | null): string | null {
  if (remote) {
    const r = remote
      .trim()
      .replace(/^[a-z+]+:\/\//i, "")
      .replace(/^[^@/]+@/, "")
      .replace(/:(?!\d+\/)/, "/")
      .replace(/\.git$/, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (r) return r;
  }
  return path ? `path:${path}` : null;
}

export function instanceName(serverUrl: string): string {
  try {
    return new URL(normalizeBaseUrl(serverUrl)).host;
  } catch {
    return serverUrl;
  }
}

export function newInstanceId(): string {
  return `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Add an instance, or update the one already pointing at the same server. */
export async function upsertInstance(
  store: InstanceStore,
  input: { serverUrl: string; token: string; name?: string | null; email?: string | null; minted?: boolean },
): Promise<TempsInstance> {
  const serverUrl = normalizeBaseUrl(input.serverUrl);
  const list = await store.list();
  const existing = list.find((i) => normalizeBaseUrl(i.serverUrl) === serverUrl);
  const instance: TempsInstance = {
    id: existing?.id ?? newInstanceId(),
    name: input.name?.trim() || existing?.name || instanceName(serverUrl),
    serverUrl,
    email: input.email ?? existing?.email ?? null,
    minted: input.minted ?? false,
  };
  await store.setToken(instance.id, input.token);
  await store.save(existing ? list.map((i) => (i.id === instance.id ? instance : i)) : [...list, instance]);
  return instance;
}

/** Temps may answer with a path ("/cli-login/ABCD-1234"); browsers need the full URL. */
export function absoluteUrl(link: string, serverUrl: string): string {
  try {
    return new URL(link, `${normalizeBaseUrl(serverUrl)}/`).toString();
  } catch {
    return link;
  }
}

export type LoginState =
  | { status: "pending"; userCode: string; verificationUrl: string; expiresAt: number }
  | { status: "approved"; instance: TempsInstance; apiKey: string }
  | { status: "denied" | "expired"; message: string }
  | { status: "failed"; message: string };

interface Session {
  serverUrl: string;
  deviceCode: string;
  name: string | null;
  intervalMs: number;
  nextPollAt: number;
  state: LoginState;
}

/**
 * Browser sign-ins in progress. The device code stays here; callers get a login id. `poll` is
 * driven by the caller (a panel refreshing every few seconds) and respects Temps' interval, so
 * nothing runs in the background when nobody is watching.
 */
export class LoginSessions {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly store: InstanceStore,
    private readonly opts: { clientName: string; fetch?: typeof fetch; now?: () => number } = { clientName: "temps-plugin" },
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  async start(serverUrl: string, name?: string | null): Promise<{ loginId: string; state: LoginState }> {
    const url = normalizeBaseUrl(serverUrl);
    const s = await startDeviceLogin(url, this.opts.clientName, this.opts.fetch);
    const loginId = newInstanceId();
    const state: LoginState = {
      status: "pending",
      userCode: s.user_code,
      verificationUrl: absoluteUrl(s.verification_uri_complete || s.verification_uri, url),
      expiresAt: this.now() + s.expires_in * 1000,
    };
    const intervalMs = Math.max(1000, (s.interval || 2) * 1000);
    this.sessions.set(loginId, { serverUrl: url, deviceCode: s.device_code, name: name ?? null, intervalMs, nextPollAt: this.now() + intervalMs, state });
    return { loginId, state };
  }

  /** Current state, polling Temps when the interval allows. On approval the instance is saved. */
  async poll(loginId: string): Promise<LoginState> {
    const s = this.sessions.get(loginId);
    if (!s) return { status: "failed", message: "That sign-in is no longer running. Start it again." };
    if (s.state.status !== "pending") return s.state;
    if (this.now() >= s.state.expiresAt) return this.finish(loginId, { status: "expired", message: "The sign-in expired before it was approved. Start it again." });
    if (this.now() < s.nextPollAt) return s.state;

    let r;
    try {
      r = await pollDeviceLogin(s.serverUrl, s.deviceCode, this.opts.fetch);
    } catch (e) {
      s.nextPollAt = this.now() + s.intervalMs;
      if ((e as { status?: number }).status === 404) {
        return this.finish(loginId, { status: "expired", message: "Temps no longer knows this sign-in. Start it again." });
      }
      return s.state; // transient: keep waiting
    }
    if (r.status === "slow_down") s.intervalMs += 5000;
    s.nextPollAt = this.now() + s.intervalMs;
    switch (r.status) {
      case "authorization_pending":
      case "slow_down":
        return s.state;
      case "access_denied":
        return this.finish(loginId, { status: "denied", message: "The sign-in was denied in the browser." });
      case "expired_token":
        return this.finish(loginId, { status: "expired", message: "The sign-in expired before it was approved. Start it again." });
      case "approved": {
        const instance = await upsertInstance(this.store, { serverUrl: s.serverUrl, token: r.api_key, name: s.name, email: r.email, minted: true });
        return this.finish(loginId, { status: "approved", instance, apiKey: r.api_key });
      }
    }
  }

  cancel(loginId: string): void {
    this.sessions.delete(loginId);
  }

  private finish(loginId: string, state: LoginState): LoginState {
    const s = this.sessions.get(loginId);
    if (s) s.state = state;
    // Keep finished sessions briefly so a second panel polling the same id sees the outcome.
    setTimeout(() => this.sessions.delete(loginId), 60_000).unref?.();
    return state;
  }
}

/** An InstanceStore kept in memory: for tests, scripts, and hosts that persist it elsewhere. */
export function memoryStore(
  seed: { instances?: TempsInstance[]; tokens?: Record<string, string>; bindings?: Record<string, ProjectBinding> } = {},
): InstanceStore & { tokens: Map<string, string>; bound: Map<string, ProjectBinding> } {
  let instances = [...(seed.instances ?? [])];
  const tokens = new Map(Object.entries(seed.tokens ?? {}));
  const bound = new Map(Object.entries(seed.bindings ?? {}));
  return {
    tokens,
    bound,
    list: async () => instances.map((i) => ({ ...i })),
    save: async (next) => {
      instances = next.map((i) => ({ ...i }));
    },
    getToken: async (id) => tokens.get(id) ?? null,
    setToken: async (id, t) => void tokens.set(id, t),
    deleteToken: async (id) => void tokens.delete(id),
    bindings: async () => Object.fromEntries(bound),
    bind: async (repo, b) => void (b ? bound.set(repo, b) : bound.delete(repo)),
  };
}
