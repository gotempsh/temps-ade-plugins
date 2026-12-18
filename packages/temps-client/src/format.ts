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
export function formatFixTask(status: BranchStatus, details: string[]): string {
  return [
    `These ${details.length === 1 ? "error is" : `${details.length} errors are`} happening on ${status.project.name}` +
      ` (branch \`${status.branch}\`${status.url ? `, ${status.url}` : ""}), as reported by Temps.`,
    "",
    "Fix them:",
    "1. Find the root cause of each in this repository. Several may share one cause; say so.",
    "2. Fix the cause, not the symptom. Add or update a test when the code has tests.",
    "3. Commit each fix separately with a message that names the error.",
    "4. If an error comes from outside this code (a browser extension, a third-party script, bots), do not change code for it; explain why instead.",
    "5. Use the temps_* tools to read more (temps_error_details, temps_traces, temps_status) when you need it.",
    "",
    "Finish with a short list: each error, its cause, and what you changed or why you changed nothing.",
    "",
    ...details.flatMap((d, i) => [`## Error ${i + 1}`, "", d, ""]),
  ].join("\n");
}

export function formatBuildFailureForAgent(status: BranchStatus, job: DeploymentJob, log: string): string {
  return [
    `The Temps deployment for branch \`${status.branch}\` failed in step "${job.name}"` +
      (status.latest?.commit_hash ? ` at commit ${status.latest.commit_hash.slice(0, 12)}` : "") +
      ". Please fix the build.",
    ...(job.error_message ? ["", `Error: ${job.error_message}`] : []),
    "",
    "Build log (tail):",
    "```",
    log,
    "```",
  ].join("\n");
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
