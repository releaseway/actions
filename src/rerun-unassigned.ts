import { appendFileSync } from "node:fs";

// GitHub cancels a job that never got a hosted runner. It has no steps, no runner and this annotation.
const NOT_ACQUIRED = "was not acquired by Runner";
const PASSED = new Set(["success", "skipped", "neutral"]);
// This workflow's native checks accept only a Formula generated in the same attempt.
const PUBLISH_WORKFLOW = /^releaseway\/homebrew-actions\/\.github\/workflows\/publish\.yml@/;

export interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  referenced_workflows?: { path: string }[];
}

export interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  runner_name?: string | null;
  steps?: unknown[];
}

export interface Decision {
  /** API path below the repository to POST, or null to leave the run alone. */
  path: string | null;
  reason: string;
}

export interface Options {
  resultJobs: readonly string[];
  maxAttempts: number;
}

type Messages = (job: Job) => Promise<string[]>;

const leaf = (job: Job) => job.name.split(" / ").at(-1)!;
const caller = (job: Job) => job.name.includes(" / ") ? job.name.slice(0, job.name.lastIndexOf(" / ")) : null;
const names = (jobs: readonly Job[]) => jobs.map((job) => job.name).sort().join(", ");

export async function decide(run: Run, jobs: readonly Job[], messages: Messages, options: Options): Promise<Decision> {
  const skip = (reason: string): Decision => ({ path: null, reason });
  if (run.status !== "completed") return skip(`the run is ${run.status}`);
  if (run.conclusion !== "failure") return skip(`the run ended with ${run.conclusion}`);

  const ended = jobs.filter((job) => !PASSED.has(job.conclusion ?? ""));
  const unassigned: Job[] = [];
  for (const job of ended) {
    if (job.conclusion !== "cancelled" || job.runner_name || job.steps?.length) continue;
    if ((await messages(job)).some((message) => message.includes(NOT_ACQUIRED))) unassigned.push(job);
  }
  if (!unassigned.length) return skip("no job was left without a runner");

  // Publish calls are recognized by the workflow the run used, never by job names alone.
  const publishes = (run.referenced_workflows ?? []).some((workflow) => PUBLISH_WORKFLOW.test(workflow.path));
  const inCall = (name: string | null) => jobs.filter((job) => caller(job) === name);
  const isPublishCall = (name: string | null) => publishes && name !== null
    && ["generate", "homebrew-check", "publish"].every((role) => inCall(name).some((job) => leaf(job) === role));
  const homebrew = unassigned.filter((job) => isPublishCall(caller(job)));
  const homebrewCalls = new Set(homebrew.map(caller));

  const other = ended.filter((job) => !unassigned.includes(job)
    && !options.resultJobs.includes(job.name) && !options.resultJobs.includes(leaf(job))
    && !(leaf(job) === "homebrew-check" && homebrewCalls.has(caller(job))));
  if (other.length) return skip(`other jobs did not pass: ${names(other)}`);
  if (run.run_attempt >= options.maxAttempts) return skip(`the limit of ${options.maxAttempts} attempts is reached`);

  if (homebrew.length) {
    // Rerunning failed jobs would keep the old Formula, so start one call again from its Formula.
    // Anything else without a runner waits for the next completed attempt.
    const call = [...homebrewCalls].sort()[0]!;
    const generate = inCall(call).filter((job) => leaf(job) === "generate");
    if (generate.length !== 1) return skip(`the generate job of ${call} was not found exactly once`);
    return { path: `actions/jobs/${generate[0]!.id}/rerun`, reason: `${names(homebrew)} had no runner; restarting ${generate[0]!.name}` };
  }
  return { path: `actions/runs/${run.id}/rerun-failed-jobs`, reason: `${names(unassigned)} had no runner` };
}

function input(env: NodeJS.ProcessEnv): { runId: number; dryRun: boolean; options: Options } {
  const runId = (env.INPUT_RUN_ID || "").trim();
  if (!/^[1-9][0-9]*$/.test(runId)) throw new Error("run-id must be a workflow run ID; it defaults to the run of a workflow_run event");
  const limit = (env.INPUT_MAX_ATTEMPTS || "4").trim();
  if (!/^[1-9][0-9]?$/.test(limit)) throw new Error("max-attempts must be a whole number from 1 to 99");
  const dryRun = (env.INPUT_DRY_RUN || "false").trim();
  if (!["true", "false"].includes(dryRun)) throw new Error("dry-run must be true or false");
  const resultJobs = (env.INPUT_RESULT_JOBS || "").split("\n").map((line) => line.trim()).filter(Boolean);
  return { runId: Number(runId), dryRun: dryRun === "true", options: { resultJobs, maxAttempts: Number(limit) } };
}

export async function runRerunUnassigned(
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
  wait: (milliseconds: number) => Promise<unknown> = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
): Promise<void> {
  const { runId, dryRun, options } = input(env);
  const repository = env.GITHUB_REPOSITORY || "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("GITHUB_REPOSITORY is missing");
  if (!env.GH_TOKEN) throw new Error("token is missing");
  const send = (path: string, method: string) => request(`${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}/${path}`, {
    method,
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${env.GH_TOKEN}`, "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(30_000),
  });
  const read = async <T>(path: string): Promise<T> => {
    for (const delay of [2_000, 10_000, 0]) {
      let failure: string;
      try {
        const response = await send(path, "GET");
        if (response.ok) return await response.json() as T;
        failure = `HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 429) throw new Error(`GitHub refused to read ${path}: ${failure}`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("GitHub refused")) throw error;
        failure = error instanceof Error ? error.message : String(error);
      }
      if (!delay) throw new Error(`GitHub could not read ${path}: ${failure}`);
      await wait(delay);
    }
    throw new Error("unreachable");
  };

  const run = await read<Run>(`actions/runs/${runId}`);
  const jobs: Job[] = [];
  for (let page = 1; ; page++) {
    const part = (await read<{ jobs: Job[] }>(`actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`)).jobs;
    jobs.push(...part);
    if (part.length < 100) break;
  }
  const decision = await decide(run, jobs, async (job) =>
    (await read<{ message?: string | null }[]>(`check-runs/${job.id}/annotations?per_page=100`)).map((note) => note.message ?? ""), options);

  let state = "skipped";
  if (decision.path && dryRun) state = "planned";
  else if (decision.path) {
    // Never repeat this request: a lost response may already have started the attempt.
    const response = await send(decision.path, "POST");
    if (!response.ok) throw new Error(`GitHub refused the rerun: HTTP ${response.status}. The job needs actions: write`);
    state = "requested";
  }
  const line = `Run ${runId}, attempt ${run.run_attempt}: ${state} (${decision.reason})`;
  console.log(line);
  // Job names can hold any text; keep each value on one line.
  const reason = decision.reason.replace(/[\r\n]+/g, " ");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${state}\nreason=${reason}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Rerun jobs without a runner\n\n- run: ${runId}, attempt ${run.run_attempt}\n- state: ${state}\n- reason: ${reason.replace(/[<>`|\\[\]*_]/g, "\\$&")}\n`);
}
