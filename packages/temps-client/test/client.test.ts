import { describe, expect, test } from "bun:test";
import {
  TempsApiError,
  TempsClient,
  errorHeading,
  extractStack,
  formatBuildFailureForAgent,
  formatErrorForAgent,
  normalizeBaseUrl,
  phaseOf,
  slugFromRemote,
  summarize,
} from "../src";
import { deployment, fakeFetch, prodEnv, previewEnv, project } from "./fixtures";

const base = (fetch: typeof globalThis.fetch) => new TempsClient({ baseUrl: "https://temps.test/", token: "tk_abc", fetch });

describe("helpers", () => {
  test("normalizeBaseUrl strips trailing slash and /api", () => {
    expect(normalizeBaseUrl("https://t.dev/")).toBe("https://t.dev");
    expect(normalizeBaseUrl("https://t.dev/api/")).toBe("https://t.dev");
    expect(() => normalizeBaseUrl("t.dev")).toThrow();
  });

  test("phaseOf maps every Temps status", () => {
    for (const s of ["pending", "queued", "running", "building", "built"]) expect(phaseOf(s)).toBe("building");
    for (const s of ["completed", "deployed"]) expect(phaseOf(s)).toBe("ready");
    expect(phaseOf("failed")).toBe("failed");
    for (const s of ["cancelled", "stopped", "paused"]) expect(phaseOf(s)).toBe("inactive");
    expect(phaseOf(null)).toBe("none");
  });

  test("slugFromRemote", () => {
    expect(slugFromRemote("git@github.com:acme/My_Shop.git")).toBe("my-shop");
    expect(slugFromRemote("https://github.com/acme/shop")).toBe("shop");
    expect(slugFromRemote("")).toBeNull();
  });

  test("pickEnvironment prefers exact branch, then production for main", () => {
    expect(TempsClient.pickEnvironment(project, [prodEnv, previewEnv], "feat/login")?.id).toBe(2);
    expect(TempsClient.pickEnvironment(project, [{ ...prodEnv, branch: null }, previewEnv], "main")?.id).toBe(1);
    expect(TempsClient.pickEnvironment(project, [prodEnv], "other")).toBeNull();
  });

  test("constructor rejects empty token", () => {
    expect(() => new TempsClient({ baseUrl: "https://t.dev", token: "" })).toThrow();
  });
});

describe("getBranchStatus", () => {
  const routes = (deploys: ReturnType<typeof deployment>[]) => ({
    "GET /projects/by-slug/shop": () => project,
    "GET /projects/7/environments": () => [prodEnv, previewEnv],
    "GET /projects/7/deployments": () => ({ deployments: deploys, total: deploys.length, page: 1, per_page: 5 }),
  });

  test("building preview has no URL yet and sends auth + env filter", async () => {
    const f = fakeFetch(routes([deployment({ status: "running" })]));
    const s = await base(f.fetch).getBranchStatus("shop", "feat/login");
    expect(s.phase).toBe("building");
    expect(s.environment?.id).toBe(2);
    expect(s.url).toBeNull();
    expect(s.dashboardUrl).toBe("https://temps.test/projects/shop/deployments/200");
    expect(f.calls.every((c) => c.auth === "Bearer tk_abc")).toBe(true);
    const dep = f.calls.find((c) => c.url.includes("/deployments"))!;
    expect(new URL(dep.url).searchParams.get("environment_id")).toBe("2");
    expect(dep.url.startsWith("https://temps.test/api/")).toBe(true);
  });

  test("ready preview exposes environment URL", async () => {
    const f = fakeFetch(routes([deployment({ status: "completed" })]));
    const s = await base(f.fetch).getBranchStatus("shop", "feat/login");
    expect(s.phase).toBe("ready");
    expect(s.url).toBe("https://feat-login.shop.example.com");
    expect(summarize(s)).toBe("Ready · feat-login @ abcdef1 · https://feat-login.shop.example.com");
  });

  test("branch without environment", async () => {
    const f = fakeFetch(routes([]));
    const s = await base(f.fetch).getBranchStatus("shop", "nope");
    expect(s.phase).toBe("none");
    expect(s.environment).toBeNull();
    expect(summarize(s)).toContain("No Temps environment");
    expect(f.calls.some((c) => c.url.includes("/deployments"))).toBe(false);
  });

  test("API errors surface as TempsApiError with status", async () => {
    const f = fakeFetch({ "GET /projects/by-slug/shop": () => new Response("unauthorized", { status: 401 }) });
    const err = await base(f.fetch).getBranchStatus("shop", "main").catch((e) => e);
    expect(err).toBeInstanceOf(TempsApiError);
    expect(err.status).toBe(401);
  });
});

describe("actions", () => {
  test("triggerDeploy posts branch and environment", async () => {
    const f = fakeFetch({ "POST /projects/7/trigger-pipeline": (_u, b) => ({ message: "ok", project_id: 7, environment_id: 2, ...(b as object) }) });
    const r = await base(f.fetch).triggerDeploy(7, { branch: "feat/login", environmentId: 2 });
    expect(r.environment_id).toBe(2);
    expect(f.calls[0]!.body).toEqual({ branch: "feat/login", environment_id: 2, commit: null });
  });

  test("rollback hits the rollback endpoint", async () => {
    const f = fakeFetch({ "POST /projects/7/deployments/150/rollback": () => deployment({ id: 201, status: "pending" }) });
    expect((await base(f.fetch).rollback(7, 150)).id).toBe(201);
  });

  test("failed build log fetches failed job as plain text and truncates", async () => {
    const f = fakeFetch({
      "GET /projects/by-slug/shop": () => project,
      "GET /projects/7/environments": () => [previewEnv],
      "GET /projects/7/deployments": () => ({ deployments: [deployment({ status: "failed" })], total: 1, page: 1, per_page: 5 }),
      "GET /projects/7/deployments/200/jobs": () => ({
        total: 2,
        jobs: [
          { id: 1, deployment_id: 200, job_id: "download", job_type: "x", name: "Download", status: "completed", log_id: "a" },
          { id: 2, deployment_id: 200, job_id: "build", job_type: "x", name: "Build image", status: "failed", log_id: "b", error_message: "exit 1" },
        ],
      }),
      "GET /projects/7/deployments/200/jobs/build/logs": () => "x".repeat(50) + "\nnpm ERR! missing script: build",
    });
    const c = base(f.fetch);
    const s = await c.getBranchStatus("shop", "feat/login");
    const r = await c.getFailedBuildLog(s, 40);
    expect(r?.job.job_id).toBe("build");
    expect(r?.log.startsWith("…")).toBe(true);
    expect(r?.log).toContain("missing script: build");
    expect(f.calls.at(-1)!.accept).toBe("text/plain");
    const msg = formatBuildFailureForAgent(s, r!.job, r!.log);
    expect(msg).toContain('failed in step "Build image"');
    expect(msg).toContain("Error: exit 1");
  });

  // Shapes below were captured from a real Temps server (local integration run).
  test("real Temps: picks the job with status 'failure', not the cancelled one after it, and renders JSON-line logs", async () => {
    const f = fakeFetch({
      "GET /projects/by-slug/shop": () => project,
      "GET /projects/7/environments": () => [previewEnv],
      "GET /projects/7/deployments": () => ({ deployments: [deployment({ status: "failed" })], total: 1, page: 1, per_page: 5 }),
      "GET /projects/7/deployments/200/jobs": () => ({
        jobs: [
          { id: 8, deployment_id: 200, job_id: "deploy_container", job_type: "DeployImageJob", name: "Deploy Container", status: "cancelled", log_id: "b", error_message: "Required job 'pull_external_image' failed", execution_order: 1 },
          { id: 7, deployment_id: 200, job_id: "pull_external_image", job_type: "PullExternalImageJob", name: "Pull External Image", status: "failure", log_id: "a", error_message: "Failed to pull image", execution_order: 0 },
        ],
      }),
      "GET /projects/7/deployments/200/jobs/pull_external_image/logs": () =>
        '{"level":"info","message":"Pulling external image: x:1","timestamp":"t","line":1}\n' +
        '{"level":"error","message":"Pull error: 404","timestamp":"t","line":2}\n',
    });
    const c = base(f.fetch);
    const r = await c.getFailedBuildLog(await c.getBranchStatus("shop", "feat/login"));
    expect(r?.job.job_id).toBe("pull_external_image");
    expect(r?.log).toBe("Pulling external image: x:1\n[error] Pull error: 404");
  });

  test("real Temps: stack trace inside the `sentry` envelope", () => {
    const stack = extractStack({
      sentry: {
        exception: { values: [{ type: "TypeError", value: "boom", stacktrace: { frames: [
          { filename: "app/api/route.ts", function: "handler", lineno: 10, colno: 3 },
          { filename: "lib/user.ts", function: "getUser", lineno: 42, colno: 17 },
        ] } }] },
      },
    });
    expect(stack).toBe("TypeError: boom\n    at getUser (lib/user.ts:42:17)\n    at handler (app/api/route.ts:10:3)");
  });

  test("real Temps: group titles already include the type", () => {
    expect(errorHeading({ title: "TypeError: boom", error_type: "TypeError" })).toBe("TypeError: boom");
    expect(errorHeading({ title: "boom", error_type: "TypeError" })).toBe("TypeError: boom");
  });

  test("getBranchErrors filters unresolved by environment", async () => {
    const f = fakeFetch({
      "GET /projects/7/error-groups": () => ({ data: [], pagination: { page: 1, page_size: 20, total_count: 0, total_pages: 0 } }),
    });
    await base(f.fetch).getBranchErrors({ project, branch: "feat/login", environment: previewEnv, latest: null, phase: "ready", url: null, dashboardUrl: null });
    const q = new URL(f.calls[0]!.url).searchParams;
    expect(q.get("environment_id")).toBe("2");
    expect(q.get("status")).toBe("unresolved");
    expect(q.get("sort_by")).toBe("last_seen");
  });
});

describe("formatting for agents", () => {
  const sentry = {
    exception: {
      values: [{
        type: "TypeError",
        value: "Cannot read properties of undefined (reading 'id')",
        stacktrace: { frames: [
          { function: "handler", filename: "app/api/route.ts", lineno: 10, colno: 3 },
          { function: "getUser", filename: "lib/user.ts", lineno: 42, colno: 17 },
        ] },
      }],
    },
  };

  test("extractStack renders innermost frame first", () => {
    const s = extractStack(sentry)!;
    expect(s.split("\n")[0]).toBe("TypeError: Cannot read properties of undefined (reading 'id')");
    expect(s.split("\n")[1]).toContain("getUser (lib/user.ts:42:17)");
    expect(extractStack({ stack: "raw" })).toBe("raw");
    expect(extractStack(null)).toBeNull();
  });

  test("formatErrorForAgent includes branch, URL, counts and stack", () => {
    const msg = formatErrorForAgent(
      { project, branch: "feat/login", environment: previewEnv, latest: deployment({ status: "completed" }), phase: "ready", url: previewEnv.main_url, dashboardUrl: null },
      { id: 9, project_id: 7, title: "Cannot read 'id'", error_type: "TypeError", status: "unresolved", total_count: 12, first_seen: "a", last_seen: "b", affected_users: 3 },
      { id: 1, error_group_id: 9, timestamp: "t", created_at: "t", data: sentry },
    );
    expect(msg).toContain("`feat/login`");
    expect(msg).toContain(previewEnv.main_url);
    expect(msg).toContain("Occurrences: 12, users affected: 3");
    expect(msg).toContain("Deployed commit: abcdef123456");
    expect(msg).toContain("getUser (lib/user.ts:42:17)");
  });
});
