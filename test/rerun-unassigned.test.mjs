import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";

import { decide, runRerunUnassigned } from "../src/rerun-unassigned.ts";

const NOTE = "The job was not acquired by Runner of type hosted even after multiple attempts";
const PUBLISH = [{ path: `releaseway/homebrew-actions/.github/workflows/publish.yml@${"a".repeat(40)}` }];
let next = 1;
const job = (name, conclusion = "success", extra = {}) => ({ id: next++, name, conclusion, runner_name: "GitHub Actions 1", steps: [{}], notes: [], ...extra });
const lost = (name, extra = {}) => job(name, "cancelled", { runner_name: "", steps: [], notes: [NOTE], ...extra });
const run = (extra = {}) => ({ id: 7, status: "completed", conclusion: "failure", run_attempt: 1, ...extra });
const plan = (jobs, runExtra = {}, options = {}) =>
  decide(run(runExtra), jobs, async (item) => item.notes, { resultJobs: [], maxAttempts: 4, ...options });
const call = (name, validate, extra = []) => [job(`${name} / preflight`), job(`${name} / generate`, "success", { id: 50 }), validate,
  job(`${name} / homebrew-check`, "failure"), job(`${name} / publish`, "skipped"), ...extra];

test("reruns failed jobs when only unassigned jobs and their result jobs did not pass", async () => {
  const jobs = [job("lint"), lost("test (macos-26)"), job("validation", "failure"), job("package", "skipped")];
  assert.equal((await plan(jobs, {}, { resultJobs: ["validation"] })).path, "actions/runs/7/rerun-failed-jobs");
  assert.match((await plan(jobs)).reason, /other jobs did not pass: validation/);
  const nested = [lost("unix / macos"), job("unix / Unix validation", "failure")];
  assert.ok((await plan(nested, {}, { resultJobs: ["Unix validation"] })).path);
});

test("never reruns a real failure, a manual cancellation or a timeout", async () => {
  for (const extra of [job("lint", "failure"), job("lint", "timed_out"), job("lint", "cancelled"), lost("lint", { notes: ["The run was canceled by @someone."] })]) {
    const result = await plan([lost("mac"), extra]);
    assert.equal(result.path, null);
    assert.match(result.reason, /other jobs did not pass: lint/);
  }
  for (const almost of [{ steps: [{}] }, { runner_name: "GitHub Actions 2" }, { notes: [] }])
    assert.equal((await plan([lost("mac", almost)])).path, null);
  // A failed result job alone is a real failure.
  assert.equal((await plan([job("validation", "failure")], {}, { resultJobs: ["validation"] })).path, null);
});

test("leaves running, successful, cancelled and exhausted runs alone", async () => {
  for (const extra of [{ status: "in_progress", conclusion: null }, { conclusion: "success" }, { conclusion: "cancelled" }, { run_attempt: 4 }])
    assert.equal((await plan([lost("mac")], extra)).path, null);
  assert.ok((await plan([lost("mac")], { run_attempt: 3 })).path);
});

test("restarts a Homebrew publish call from its Formula", async () => {
  const used = { referenced_workflows: PUBLISH };
  const jobs = call("homebrew", lost("homebrew / validate (macos-arm64, macos-latest)"));
  assert.equal((await plan(jobs, used)).path, "actions/jobs/50/rerun");
  // The same names without that workflow are ordinary jobs, whose check job is a real failure.
  assert.match((await plan(jobs)).reason, /homebrew \/ homebrew-check/);
  assert.equal((await plan(call("a / brew", lost("a / brew / validate (macos-arm64, x)")), used)).path, "actions/jobs/50/rerun");
  assert.equal((await plan([...jobs, job("other / homebrew-check", "failure")], used)).path, null);
  assert.equal((await plan([...jobs, job("homebrew / generate")], used)).path, null);
  // Homebrew goes first when other jobs also had no runner.
  assert.equal((await plan([...jobs, lost("installer (macos-15)")], used)).path, "actions/jobs/50/rerun");
  // An unassigned job outside the publish call uses the ordinary rerun.
  assert.equal((await plan([job("homebrew / generate"), job("homebrew / homebrew-check"), job("homebrew / publish"), lost("npm check")], used)).path, "actions/runs/7/rerun-failed-jobs");
});

async function execute(t, { env = {}, fail = () => 200, jobs = [lost("mac")] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "rerun-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const request = async (url, { method, headers }) => {
    const path = url.replace("https://api.github.com/repos/owner/repo/", "");
    calls.push(`${method} ${path}`);
    assert.equal(headers.authorization, "Bearer secret");
    const status = fail(method, path, calls.length);
    const page = Number(/&page=(\d+)/.exec(path)?.[1]);
    const body = path === "actions/runs/7" ? run() : page ? { jobs: jobs.slice((page - 1) * 100, page * 100) }
      : jobs.find((item) => path.includes(`check-runs/${item.id}/`))?.notes.map((message) => ({ message }));
    return new Response(method === "POST" ? null : JSON.stringify(body), { status });
  };
  const output = join(directory, "output"), summary = join(directory, "summary");
  const error = await runRerunUnassigned({ GITHUB_REPOSITORY: "owner/repo", GH_TOKEN: "secret", INPUT_RUN_ID: "7", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env }, request, async () => {}).then(() => null, (reason) => reason);
  return { calls, error, output: await readFile(output, "utf8").catch(() => ""), summary: await readFile(summary, "utf8").catch(() => "") };
}
const posts = (result) => result.calls.filter((line) => line.startsWith("POST"));

test("requests one rerun and reports it", async (t) => {
  const result = await execute(t);
  assert.equal(result.error, null);
  assert.deepEqual(posts(result), ["POST actions/runs/7/rerun-failed-jobs"]);
  assert.match(result.output, /^state=requested\nreason=mac had no runner\n$/);
  assert.match(result.summary, /state: requested/);
  const dry = await execute(t, { env: { INPUT_DRY_RUN: "true" } });
  assert.deepEqual(posts(dry), []);
  assert.match(dry.output, /^state=planned\n/);
});

test("reads every page and keeps outputs on one line", async (t) => {
  const jobs = [...Array.from({ length: 120 }, (_, index) => job(`ok ${index}`)), job("bad\nstate=requested", "failure"), lost("mac")];
  const result = await execute(t, { jobs });
  assert.deepEqual(posts(result), []);
  assert.equal(result.output.split("\n").filter((line) => line.startsWith("state=")).length, 1);
});

test("retries reads but never the rerun request", async (t) => {
  assert.equal((await execute(t, { fail: (method, path, count) => method === "GET" && count === 1 ? 502 : 200 })).error, null);
  const refused = await execute(t, { fail: (method) => method === "POST" ? 502 : 200 });
  assert.match(refused.error.message, /refused the rerun: HTTP 502/);
  assert.equal(posts(refused).length, 1);
  const denied = await execute(t, { fail: () => 403 });
  assert.match(denied.error.message, /HTTP 403/);
  assert.equal(denied.calls.length, 1);
});

test("rejects unusable inputs before calling GitHub", async (t) => {
  for (const env of [{ INPUT_RUN_ID: "" }, { INPUT_RUN_ID: "7/x" }, { INPUT_MAX_ATTEMPTS: "0" }, { INPUT_DRY_RUN: "yes" }, { GH_TOKEN: "" }]) {
    const result = await execute(t, { env });
    assert.ok(result.error);
    assert.deepEqual(result.calls, []);
  }
});

test("documents every input and output of the action", async () => {
  const metadata = parse(await readFile(resolve("rerun-unassigned/action.yml"), "utf8"));
  const guide = await readFile(resolve("docs/rerun-unassigned.md"), "utf8");
  for (const name of [...Object.keys(metadata.inputs), ...Object.keys(metadata.outputs)]) assert.ok(guide.includes(`| \`${name}\` |`), name);
  assert.match(metadata.runs.steps[0].uses, /^actions\/setup-node@[0-9a-f]{40}$/);
});
