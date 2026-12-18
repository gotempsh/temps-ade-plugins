import type { BranchStatus, DeploymentJob, ErrorEvent, ErrorGroup } from "./types";

/** Pull a readable stack trace out of a Sentry-style or custom event payload. */
export function extractStack(data: unknown): string | null {
  if (!data || typeof data !== "object") return typeof data === "string" ? data : null;
  let d = data as Record<string, any>;
  // Temps stores ingested Sentry events under a `sentry` key.
  if (d.sentry && typeof d.sentry === "object" && !d.exception) d = d.sentry;
  if (typeof d.stack === "string") return d.stack;
  if (typeof d.stacktrace === "string") return d.stacktrace;

  const values: any[] = d.exception?.values ?? (Array.isArray(d.exception) ? d.exception : []);
  const out: string[] = [];
  for (const ex of values) {
    out.push(`${ex.type ?? "Error"}: ${ex.value ?? ""}`.trim());
    const frames: any[] = ex.stacktrace?.frames ?? [];
    // Sentry orders frames oldest-first; show innermost first like a normal stack.
    for (const f of [...frames].reverse().slice(0, 25)) {
      const where = [f.filename ?? f.abs_path ?? f.module, f.lineno, f.colno].filter((x) => x !== undefined && x !== null).join(":");
      out.push(`    at ${f.function ?? "<anonymous>"} (${where})`);
    }
  }
  return out.length ? out.join("\n") : null;
}

/** Temps titles already read "Type: message"; don't repeat the type. */
export function errorHeading(group: Pick<ErrorGroup, "title" | "error_type">): string {
  const title = group.title ?? "";
  return !group.error_type || title.startsWith(group.error_type) ? title : `${group.error_type}: ${title}`;
}

/** One error group as Markdown: heading, counts, dates and the latest stack trace. */
export function formatErrorDetails(group: ErrorGroup, event?: ErrorEvent | null, commit?: string | null): string {
  const lines = [
    `**${errorHeading(group)}** (Temps error #${group.id})`,
    `- Occurrences: ${group.total_count}${group.affected_users ? `, users affected: ${group.affected_users}` : ""}`,
    `- First seen: ${group.first_seen} — last seen: ${group.last_seen}`,
  ];
  if (commit) lines.push(`- Deployed commit: ${commit.slice(0, 12)}`);
  const stack = event ? extractStack(event.data) : null;
  if (stack) lines.push("", "Stack trace:", "```", stack, "```");
  return lines.join("\n");
}

/** Markdown message that a coding agent can act on directly. */
export function formatErrorForAgent(status: BranchStatus, group: ErrorGroup, event?: ErrorEvent | null): string {
  return [
    `A runtime error is happening on the Temps preview for branch \`${status.branch}\`` +
      (status.url ? ` (${status.url})` : "") + ". Please find the cause and fix it.",
    "",
    formatErrorDetails(group, event, status.latest?.commit_hash),
  ].join("\n");
}

/** A task for a new agent: fix several errors, one commit per root cause, and check with Temps tools. */
export function formatFixTask(
  status: BranchStatus,
  details: string[],
  opts: { tools?: boolean; where?: string; intro?: string; maxChars?: number } = {},
): string {
  const where = opts.where ?? `branch \`${status.branch}\`${status.url ? `, ${status.url}` : ""}`;
  const head = [
    ...(opts.intro ? [opts.intro, ""] : []),
    `These ${details.length === 1 ? "error is" : `${details.length} errors are`} happening on ${status.project.name}` +
      ` (${where}), as reported by Temps.`,
    "",
    "Fix them:",
    "1. Find the root cause of each in this repository. Several may share one cause; say so.",
    "2. Fix the cause, not the symptom. Add or update a test when the code has tests.",
    "3. Commit each fix separately with a message that names the error.",
    "4. If an error comes from outside this code (a browser extension, a third-party script, bots), do not change code for it; explain why instead.",
    ...(opts.tools !== false ? ["5. Use the temps_* tools to read more (temps_error_details, temps_traces, temps_status) when you need it."] : []),
    "",
    "Finish with a short list: each error, its cause, and what you changed or why you changed nothing.",
    "",
  ].join("\n");
  const full = (ds: string[]) => ds.flatMap((d, i) => [`## Error ${i + 1}`, "", d, ""]).join("\n");
  if (!opts.maxChars || head.length + full(details).length <= opts.maxChars) return head + full(details);
  return clipPrompt(head + fitDetails(details, opts.maxChars - head.length), opts.maxChars);
}

/** Least room an error keeps for its stack trace before the rest are listed by name only. */
const MIN_DETAIL = 700;

/**
 * Error details that fit in `budget` characters: as many as fit in full or trimmed (stack traces
 * cut, code fences closed); the others as one line each.
 */
function fitDetails(details: string[], budget: number): string {
  const listed = (ds: string[]) =>
    ds.length ? ["## Also open", "", ...ds.map((d) => `- ${clipLine(d.split("\n")[0]!.replace(/\*\*/g, ""), 140)}`), ""].join("\n") : "";
  for (let k = details.length; k >= 1; k--) {
    const rest = listed(details.slice(k));
    const room = Math.floor((budget - rest.length) / k) - 20;
    if (room < MIN_DETAIL && k > 1) continue;
    const kept = details.slice(0, k).flatMap((d, i) => [`## Error ${i + 1}`, "", clipBlock(d, Math.max(room, 200)), ""]);
    return [kept.join("\n"), rest].filter(Boolean).join("\n");
  }
  return "";
}

function clipLine(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

/** Cut markdown to `n` characters at a line end, closing an open code fence. */
function clipBlock(s: string, n: number): string {
  if (s.length <= n) return s;
  let out = s.slice(0, Math.max(0, n - 16));
  const nl = out.lastIndexOf("\n");
  if (nl > out.length / 2) out = out.slice(0, nl);
  const open = (out.match(/^```/gm) ?? []).length % 2 === 1;
  return out + (open ? "\n…\n```" : "\n…");
}

/** A prompt no longer than `max` characters, for agents that cap their first prompt (Orca: 4096). */
export function clipPrompt(text: string, max?: number): string {
  if (!max || text.length <= max) return text;
  return clipBlock(text, max - 40) + "\n(The rest was cut to fit.)";
}

export function formatBuildFailureForAgent(status: BranchStatus, job: DeploymentJob, log: string, maxChars?: number): string {
  const make = (l: string) =>
    [
      `The Temps deployment for branch \`${status.branch}\` failed in step "${job.name}"` +
        (status.latest?.commit_hash ? ` at commit ${status.latest.commit_hash.slice(0, 12)}` : "") +
        ". Please fix the build.",
      ...(job.error_message ? ["", `Error: ${clipLine(job.error_message, 600)}`] : []),
      "",
      "Build log (tail):",
      "```",
      l,
      "```",
    ].join("\n");
  const text = make(log);
  if (!maxChars || text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - make("").length - 2);
  return clipPrompt(make("…" + log.slice(-room)), maxChars);
}

const LABEL: Record<BranchStatus["phase"], string> = {
  building: "Building",
  ready: "Ready",
  failed: "Failed",
  inactive: "Stopped",
  none: "No deployment",
};

export function phaseLabel(phase: BranchStatus["phase"]): string {
  return LABEL[phase];
}

/** One-line summary, used for timeline entries and status bar text. */
export function summarize(status: BranchStatus): string {
  if (!status.environment) return `No Temps environment for \`${status.branch}\` yet`;
  const d = status.latest;
  const commit = d?.commit_hash ? ` @ ${d.commit_hash.slice(0, 7)}` : "";
  return `${LABEL[status.phase]} · ${status.environment.name}${commit}${status.url ? ` · ${status.url}` : ""}`;
}

// ---- web vitals ---------------------------------------------------------------

/** Google's Core Web Vitals thresholds (good up to the first, poor from the second). */
const VITAL_LIMITS = { LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25], FCP: [1800, 3000], TTFB: [800, 1800] } as const;
export type VitalName = keyof typeof VITAL_LIMITS;
export const VITAL_NAMES = Object.keys(VITAL_LIMITS) as VitalName[];

export function rateVital(name: VitalName, value: number): "good" | "fair" | "poor" {
  const [good, poor] = VITAL_LIMITS[name];
  return value <= good ? "good" : value <= poor ? "fair" : "poor";
}

export function showVital(name: VitalName, value: number): string {
  if (name === "CLS") return value.toFixed(2);
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

// ---- tasks for agents -----------------------------------------------------------

export interface SpeedFacts {
  project: string;
  where: string;
  url: string | null;
  overall: { name: string; display: string; rating: string }[];
  pages: { path: string; events: number; vitals: { name: string; display: string; rating: string }[] }[];
}

export function formatSpeedTask(f: SpeedFacts, opts: { tools?: boolean } = {}): string {
  const line = (v: { name: string; display: string; rating: string }[]) => v.map((x) => `${x.name} ${x.display} (${x.rating})`).join(", ");
  return [
    `Real visitors of ${f.project} (${f.where}${f.url ? `, ${f.url}` : ""}) see these Core Web Vitals at p75, measured by Temps over the last day.`,
    "",
    `Overall: ${line(f.overall) || "no data"}.`,
    "",
    "Make the slowest pages faster:",
    "1. For each page below, find what makes its worst vital slow in this repository (large images, render-blocking scripts or CSS, slow data fetching, layout shifts from images or fonts without size, heavy client JavaScript).",
    "2. Fix the biggest causes first. Prefer changes you can explain and measure; do not rewrite unrelated code.",
    "3. Commit each improvement separately with a message naming the page and the vital.",
    ...(opts.tools !== false ? ["4. Use temps_performance and temps_traces to check details when you need them."] : []),
    "",
    "Finish with a short list: each page, the cause you found, and what you changed.",
    "",
    "## Slowest pages",
    "",
    ...(f.pages.length ? f.pages.map((p) => `- \`${p.path}\` (${p.events} samples): ${line(p.vitals)}`) : ["No per-page data yet."]),
  ].join("\n");
}

export interface TraceFacts {
  project: string;
  where: string;
  failed: { id: string; name: string; service: string; durationMs: number; errors: number; spans: number }[];
  slowest: { id: string; name: string; service: string; durationMs: number; errors: number; spans: number }[];
  spans: { traceId: string; lines: string[] }[];
}

export function formatTracesTask(f: TraceFacts, opts: { tools?: boolean } = {}): string {
  const row = (t: TraceFacts["failed"][number]) =>
    `- \`${t.name}\` on ${t.service}: ${Math.round(t.durationMs)} ms, ${t.spans} spans${t.errors ? `, ${t.errors} with errors` : ""} (trace ${t.id})`;
  return [
    `Temps recorded these OpenTelemetry traces for ${f.project} (${f.where}) over the last day.`,
    "",
    "Investigate them:",
    "1. For failing traces, find the span that failed and the code behind it; fix the cause.",
    "2. For slow traces, find where the time goes (slow queries, N+1 calls, sequential requests that could run together, missing caches) and fix the biggest cost.",
    "3. Commit each fix separately with a message naming the operation.",
    ...(opts.tools !== false ? ["4. Use temps_trace with a trace id to read every span, and temps_traces to look for more."] : []),
    "",
    "Finish with a short list: each operation, the cause, and what you changed.",
    "",
    "## Failing traces",
    "",
    ...(f.failed.length ? f.failed.map(row) : ["None in the last day."]),
    "",
    "## Slowest traces",
    "",
    ...(f.slowest.length ? f.slowest.map(row) : ["None in the last day."]),
    ...f.spans.flatMap((s) => ["", `### Spans of ${s.traceId}`, "", "```", ...s.lines, "```"]),
  ].join("\n");
}
