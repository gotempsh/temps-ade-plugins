import type { Deployment, Environment, Project } from "../src/types";

export const project: Project = {
  id: 7,
  slug: "shop",
  name: "Shop",
  main_branch: "main",
  enable_preview_environments: true,
};

export const prodEnv: Environment = {
  id: 1, project_id: 7, name: "Production", slug: "production",
  main_url: "https://shop.example.com", subdomain: "shop", branch: "main",
  is_preview: false, protected: true, sleeping: false, current_deployment_id: 100,
  created_at: 0, updated_at: 0,
};

export const previewEnv: Environment = {
  id: 2, project_id: 7, name: "feat-login", slug: "feat-login",
  main_url: "https://feat-login.shop.example.com", subdomain: "feat-login", branch: "feat/login",
  is_preview: true, protected: false, sleeping: false, current_deployment_id: null,
  created_at: 0, updated_at: 0,
};

export function deployment(over: Partial<Deployment>): Deployment {
  return {
    id: 200, project_id: 7, environment_id: 2, status: "running",
    url: "https://d200.example.com", is_current: false, branch: "feat/login",
    commit_hash: "abcdef1234567890", created_at: 0, ...over,
  };
}

export interface Call { method: string; url: string; auth: string | null; accept: string | null; body: unknown }

/** Minimal fake fetch that routes by "METHOD path" (path without /api and query). */
export function fakeFetch(routes: Record<string, (url: URL, body: unknown) => unknown>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: url.toString(), auth: headers.get("authorization"), accept: headers.get("accept"), body });
    const key = `${method} ${url.pathname.replace(/^\/api/, "")}`;
    const handler = routes[key];
    if (!handler) return new Response(`no route ${key}`, { status: 404 });
    const out = handler(url, body);
    if (out instanceof Response) return out;
    return typeof out === "string"
      ? new Response(out, { status: 200, headers: { "content-type": "text/plain" } })
      : Response.json(out);
  }) as typeof fetch;
  return { fetch: fn, calls };
}
