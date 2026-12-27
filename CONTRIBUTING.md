# Develop Releaseway Actions

Clone this repository and use Node.js 24 ([`.node-version`](.node-version)), the
runtime the published Actions use. pnpm stops before installing or running a
script when Node.js is older than 24 or when `node_modules` no longer matches the
lockfile; rerun `corepack pnpm install --frozen-lockfile` after dependency
changes. Run these commands from the repository root. Consumer workflows use the
[published Actions](README.md); no repository clone or npm installation is
needed to call them.

With Corepack available on `PATH`, it selects the pnpm version pinned in `package.json`.
Install GitHub CLI (`gh`) and Bash for the adapter regression tests. They use a
local HTTP fixture and the real CLI's JSON filtering; no GitHub token or external
API access is required.

The deterministic validation suite is:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run typecheck
corepack pnpm test
corepack pnpm run check:dist
python3 test/release-inputs.py
python3 test/release-reuse.py
python3 test/ci-contract.py
python3 test/release-preparation.py
python3 test/release.py
python3 test/release-evidence.py
python3 test/evidence-bundle.py
python3 test/homebrew-feature-evidence.py
python3 test/release-set-evidence.py
python3 test/app-free-evidence.py
python3 scripts/verify-shared.py
python3 test/verify-shared.py
python3 test/shared-sync.py
git diff --check
```

CI runs the full packaged checks on Ubuntu and macOS. The separate `distribution.yml` workflow tests local preparation and prepared fixture scripts on Ubuntu, macOS, and Windows.

Live black-box acceptance lives in `releaseway/release-fixture`. It validates the exact candidate action SHA against real GitHub range/native/PR behavior and an immutable publication + rerun campaign before release readiness.

Full automation releases require `acceptance-runs` for a successful `suite=all`
fixture run and successful branch CI at the tag's exact SHA. Publication consumes
that CI instead of repeating its suites. See the
[candidate guide](https://github.com/releaseway/release-fixture#candidate-release-readiness)
for artifact retention, read permissions and retries. Tags run a lightweight
identity check against branch CI. A newer failure in the required branch workflow
cannot be hidden by an earlier success.

Full actions approvals also require successful exact-SHA
`distribution.yml` push CI and `distribution-run`: a successful
`distribution-acceptance.yml` dispatch with Pages enabled. The current-attempt
legacy artifact must contain all three native platform receipts and all three
Pages source modes with matching candidate, fixture commit, run/attempt and served
digest. A separate release-set aggregate from that same run must also verify,
including both documentation deployments and the original report/docs ZIPs.
Notes-only or public-only acceptance cannot pass this common-version gate. See
the [fixture guide](https://github.com/releaseway/release-fixture/tree/main/distribution-fixtures).
Published releases retain their historical approval policy.

Documentation-only releases can reuse an authenticated full approval when the
remaining Git inputs match. Current document checks and publication authentication
still run. See [approval reuse and forced full checks](docs/release-evidence.md#reuse-a-full-approval-for-documentation).

Read the publication summary to distinguish the reused approval from this candidate:
`original SHA` and `original verification` identify the full campaign, while
`current CI` identifies this candidate's checks. `verification` reports whether the
release used a fresh full approval or an equivalent approval.

To let the release workflow create the tag, dispatch it with the new `tag` and the
candidate's full `commit` SHA on `main`. It checks the CI and acceptance evidence first
and creates the tag only when they pass. The tag never moves: a retry accepts the same
binding and rejects another commit. Omit `commit` to publish a tag you pushed yourself.

The private `package.json` version is build metadata. Published Action versions
come from Git tags, and all entry points share the same release SHA.

The repository release workflow freezes approval into a required
`releaseway-evidence.json` asset before publication and authenticates the immutable
asset afterward. See [preservation, offline verification and retry recovery](docs/release-evidence.md).
That guide also records preserved historical sidecars. These maintainer checks
are separate from the Action's consumer inputs.

## Change shared release files

`releaseway/npm-actions` and `releaseway/homebrew-actions` carry copies of the
release scripts, tests and workflows listed in
[`scripts/shared-manifest.json`](scripts/shared-manifest.json). This repository
is their only source, so edit them here:

1. Commit the change and push it to `main`.
2. From this repository's root, copy the files into a checkout of each receiving
   repository:

   ```sh
   python3 scripts/sync-shared.py --to <npm-actions checkout>
   python3 scripts/sync-shared.py --to <homebrew-actions checkout>
   ```

   The tool copies the listed files, deletes files removed from the manifest and
   records this commit and the file digests in the receiving repository's
   `scripts/shared.lock.json`. It changes nothing when a receiving file matches
   neither this repository nor its previous lock, or when a path contains a link.
3. Commit and push each receiving repository.

CI enforces this. Here, `scripts/verify-shared.py` requires every listed file.
In the receiving repositories, `scripts/verify-shared.py --remote` fails when a
copy differs from its lock, when copies are behind this repository's `main`, or
when the lock records a commit that is not on `main` yet. Until they are synced,
a shared change here therefore blocks their CI and tag releases. Dependabot
updates to the shared workflows here also need a sync after they merge.

[Back to Releaseway Actions](README.md)
