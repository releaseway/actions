# Rerun jobs that never got a runner

GitHub cancels a job after about 15 minutes when no hosted runner picks it up. The run
fails and dependent jobs are skipped. This action reruns such jobs, so nobody has to
watch for them. It leaves every other failure alone.

It does not add capacity. During a long shortage the run still fails at the attempt limit.

## Add a listener

Save this workflow on the default branch, for example as
`.github/workflows/rerun-unassigned.yml`. List the names of the workflows to follow.

```yaml
name: Rerun jobs without a runner
on:
  workflow_run:
    workflows: [CI, Release]
    types: [completed]

permissions: {}

concurrency:
  group: rerun-unassigned-${{ github.event.workflow_run.id }}
  cancel-in-progress: false

jobs:
  rerun:
    if: github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: write
      checks: read
    steps:
      - uses: releaseway/actions/rerun-unassigned@<actions-sha>
        with:
          result-jobs: |
            validation
```

GitHub starts the listener again after each attempt, so one short job per attempt is
enough. The action needs no checkout. Do not check out or run code from the run it
follows, because this job can write to Actions.

## When it reruns

A job counts as unassigned only when it was cancelled, has no runner and no steps, and
carries GitHub's `was not acquired by Runner` annotation. If GitHub changes that text,
the action does nothing.

The action skips the run if any other job failed, timed out or was cancelled. Jobs
listed in `result-jobs` are the exception: they fail only because an earlier job did.

Otherwise it chooses the rerun:

- **Ordinary jobs:** the same as "Re-run failed jobs".
- **A [Homebrew Actions](https://github.com/releaseway/homebrew-actions) `publish.yml`
  call:** its `generate` job, which also reruns the native checks and publication after
  it. "Re-run failed jobs" cannot finish such a call. You do not need to list its
  `homebrew-check` job.
- **Both:** the Homebrew call first. The next attempt handles the other jobs if GitHub
  still reports them as unassigned; otherwise the action stops and you rerun them.

A rerun repeats the jobs' side effects. Follow a release workflow only if its jobs can
run again safely.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `run-id` | Run of the `workflow_run` event | Workflow run to check in this repository |
| `result-jobs` | Empty | Names of jobs that only report earlier results, one per line. The last part of a reusable workflow's job name also matches |
| `max-attempts` | `4` | Stop when the run has reached this many attempts, counting the first |
| `dry-run` | `false` | Report the decision without requesting a rerun |
| `token` | `github.token` | Token with `actions: write` and `checks: read` |

## Outputs

| Output | Description |
| --- | --- |
| `state` | `requested`, `planned` for a dry run, or `skipped` |
| `reason` | Why the run was rerun or left alone |

The action fails when it cannot read the run or GitHub refuses the rerun. It repeats
failed reads, but never the rerun request.
