# Publish GitHub Releases

Use the root `releaseway/actions` step action to publish or verify an existing
tag and caller-produced assets. Start with the [complete workflow](../README.md#quick-start),
then use this reference for notes policy, permissions, inputs and retry behavior.

This guide describes its checkout. Select a supporting release and replace
`<actions-sha>` using the [reference guide](action-references.md); read the docs
at that ref when configuring a published version.

## Early 0.x contract break

The old boolean `generate-notes` input is removed rather than deprecated.

- old `generate-notes: "true"` → `notes: github`
- old `notes-file: path` → `notes: file` plus `notes-file: path`
- omitting note inputs now means `notes: standard`, not an empty body
- use `notes: none` when an intentionally empty body is required

There is no compatibility alias for the old input.

## Release-note modes

`notes` chooses the top-level generation mode or preset.

| Mode | Default source / behavior |
| --- | --- |
| `standard` | Commit-based, grouped human-readable notes. Default. |
| `compact` | Same commit evidence with a shorter `Changes` layout. |
| `conventional` | Same commit evidence grouped by Conventional Commit type. |
| `changelog` | Automatic Added / Changed / Deprecated / Removed / Fixed / Security-style layout. |
| `detailed` | Grouped layout with available body and author detail. |
| `scoped` | Group by Conventional Commit scope, then category. |
| `pull-requests` | Verified PR coverage; labels take precedence over Conventional PR titles. Uncovered released commits fail by default. |
| `hybrid` | Verified PR records plus released commits that are not covered by a verified PR, without duplicate fallback. |
| `github` | GitHub's native Generate Release Notes API. The returned Markdown body is preserved opaquely. |
| `file` | Use the exact UTF-8 contents of `notes-file`. |
| `none` | Publish an empty release body. |

The custom presets share one evidence and classification model. Changing only the render
layout does not silently change the selected Git range.


### Preset gallery

The six custom layouts below use the same evidence so the difference is presentation, not collection:

```text
feat(config)!: replace option format
feat(cli): add validation command
fix(upload): handle paths with spaces
docs: clarify setup
```

| Preset | Shape from that common fixture |
| --- | --- |
| `standard` | `Breaking Changes`, `Features`, `Fixes`, `Documentation` |
| `compact` | `Breaking Changes` plus one `Changes` section |
| `conventional` | `Breaking Changes`, then sections named by commit type such as `feat`, `fix`, `docs` |
| `changelog` | `Breaking Changes`, then changelog-style `Added`, `Fixed`, and `Other Changes` |
| `detailed` | Standard grouping plus available source body text and author attribution |
| `scoped` | Scope headings such as `config`, `cli`, `upload`, and `Unscoped`, with categories nested below |

Breaking entries are shown once in the dedicated breaking section rather than duplicated
in their ordinary category.

### Input combinations

| Combination | Result |
| --- | --- |
| `notes: file` + `notes-file` | valid; file is required |
| any non-`file` mode + `notes-file` | error |
| `notes: file` + `notes-config` | error |
| `notes: none` + `notes-config` | error |
| custom preset + `notes-config` | valid; config overrides the preset |
| `notes: github` + GitHub-only config | valid |
| `range.strategy` + `range.from` in one config | error |
| `unmatched: omit` with a source other than `pull-requests` | error |


### Default classification

The standard categories recognize these Conventional Commit types:

- `security` → Security
- `feat` → Features
- `fix` → Fixes
- `perf` → Performance
- `deprecated` / `deprecate` → Deprecations
- `removed` / `remove` → Removals
- `docs` → Documentation
- `deps` / `dependencies` → Dependencies
- `build`, `ci`, `chore`, `refactor`, `style`, `test` → Maintenance
- anything else → Other Changes

A `!`, `BREAKING CHANGE:`, or `BREAKING-CHANGE:` marker is tracked separately from the
main category. PR mode also recognizes the configured breaking labels. A category choice
never erases a breaking flag derived from covered commits.

## Configuration

Custom modes accept a versioned YAML or JSON file through `notes-config`. The file must
resolve within `GITHUB_WORKSPACE` or `RUNNER_TEMP`, use `.yml`, `.yaml`, or `.json`,
be at most 256 KiB, and have a maximum parsed depth of 16.

Example:

```yaml
version: 1
notes:
  source: hybrid

  range:
    strategy: previous-stable
    ancestry: reachable
    first-release: all

  classify:
    by: [labels, conventional]
    unknown: other
    breaking-labels: [breaking, breaking-change]
    categories:

      - id: features
        title: Features
        types: [feat]
        labels: [feature, enhancement]

      - id: fixes
        title: Fixes
        types: [fix]
        labels: [bug, fix]

  filter:
    exclude:
      types: []
      scopes: []
      labels: [skip-changelog]
      authors: []
      bots: false

  render:
    layout: standard
    authors: false
    comparison: true
    overflow: summarize
    maxCharacters: 30000
```

Arrays replace preset arrays; they are not concatenated. Unknown keys, duplicate
category IDs, invalid types, and unsupported combinations fail before publication.

The configurable axes are:

- `source`: `commits`, `pull-requests`, or `hybrid`
- `range.strategy`: `auto`, `previous-release`, `previous-stable`, or `previous-tag`
- `range.from`: exactly one explicit `tag` or `commit`; mutually exclusive with `strategy`
- `range.tag-pattern`: explicit family matching for non-SemVer tag schemes
- `range.ancestry`: `first-parent` or `reachable`
- `range.first-release`: `all`, `empty`, or `error`
- `classify.by`: `conventional` and/or `labels`
- `classify.unknown`: `other` or `error`
- `filter.exclude`: types, scopes, labels, authors, and bots
- `render.layout`: `standard`, `compact`, `conventional`, `changelog`, `detailed`, or `scoped`
- `render.authors` and `render.comparison`
- `render.overflow`: `summarize` (default) or `error`
- `render.maxCharacters`: reading budget for generated notes, an integer from 1 to 125000 (default 30000)
- `unmatched`: `error` or `omit`, only for `source: pull-requests`

Commit-only sources cannot request label classification, label filtering, or bot
filtering because those facts do not exist in commit evidence.

For `notes: github`, the configuration schema is intentionally narrower:

```yaml
version: 1
notes:
  github:
    previous-tag: v1.4.0
    configuration-file: .github/release.yml
```

`configuration-file` is a repository path understood by GitHub's native generator, not a
Releaseway local template.

### Release notes longer than GitHub allows

GitHub accepts at most 125,000 characters in a release body
([Bounded execution](#bounded-execution)), and release notes much shorter than
that are already too long to read. Generated notes therefore have a reading
budget, `render.maxCharacters`, which defaults to 30,000 characters. It can be
set from 1 to 125,000.

With the default `render.overflow: summarize`, generated notes over the budget
are shortened; a body within the budget is unchanged. With
`render.overflow: error` the notes are never shortened, and only the GitHub
limit applies: notes over 125,000 characters fail before anything is
published. The error gives the character count and the limit. A body that is
over the budget but within the limit is published unchanged.

A summarized body:

- keeps the Breaking Changes section in full;
- keeps every other section heading but replaces its entries with one line such
  as `- 12 changes not listed`. In the `scoped` layout, each scope heading gets
  one such line;
- starts with a notice that sections were shortened because the notes exceed
  the `render.maxCharacters` budget;
- ends with the comparison link even when `render.comparison` is false.

If the summarized body is still over GitHub's 125,000-character limit, for
example because the breaking changes alone exceed it, preparation fails with
both character counts. A summarized body over the budget but within the limit
is published, because Breaking Changes are always listed in full. When a summary
would not be shorter than the full body, for example because the notes are
almost all Breaking Changes, the full body is kept as it is and carries no
notice, unless it is over 125,000 characters. The
report's `overflow` records whether the body was summarized (`applied`), the full
body's `fullCharacters` and the `summarizedSections`. `notes-existing: verify`
compares an existing Release with the summarized body, so a Release whose
30,000 to 125,000 character body was published in full by an earlier version
needs `render.overflow: error` to verify. The same applies when `auto`
resumes a draft that an earlier version created from such a body. `notes: github` and
`notes: file` are never summarized.

## Range selection

Custom generation resolves the target tag in an isolated evidence repository fetched
from the caller's `origin`; it does not mutate caller refs or assume the checkout is
positioned at the target commit. For private HTTPS checkouts, the checkout's HTTP
authorization header is forwarded only to the isolated fetch subprocess and is not
persisted in the evidence repository.

The default policy is:

```yaml
range:
  strategy: auto
  ancestry: first-parent
  first-release: all
```

Published GitHub Releases and ordinary Git tags are deliberately different inputs.
`auto`, `previous-release`, and `previous-stable` select from published releases.
`previous-tag` may select an unpublished tag.

Automatic selection is ancestry-aware. For `auto`, SemVer prerelease syntax, the
requested `prerelease` state, and the prerelease flags of relevant published SemVer
releases must agree; contradictory metadata fails instead of being silently
reclassified.

If eligible published releases exist but none lies on the requested target's
first-parent ancestry, the action fails rather than silently treating the target as a
first release. Choose `ancestry: reachable` or an explicit base when that is
intentional. An unrelated explicit base is rejected.

For a first release with no eligible base, `first-release: all` includes all
target-reachable history, `empty` intentionally produces no changes, and `error`
requires the caller to specify a base.

Typical `auto` examples:

- stable `v1.2.0` after published `v1.1.0` → base `v1.1.0`;
- `v1.3.0-beta.2` after published `v1.3.0-beta.1` → base `v1.3.0-beta.1`;
- maintenance `v1.0.2` on the `v1.0.x` first-parent line → nearest published ancestor such as `v1.0.1`, not a newer release on another branch;
- first stable release with only earlier prereleases in its family → first-release policy applies rather than silently using the last prerelease.

Commit-based presets infer display meaning from commit messages and Git history. They do
not inspect code semantics, changed paths, issue text, or runtime behavior, and they do
not invent migration guidance or impact claims.

## Pull-request and hybrid evidence

PR modes start from the exact released commit set. For each selected commit the action
asks GitHub which PR numbers are associated with it, then hydrates each PR's merged
landing identity and metadata before assigning coverage.

A PR is used only when it is actually merged and its verified landing commit is inside
the released range. Open or closed-unmerged associations are ignored for coverage.
Ambiguous merged associations stay uncovered; title similarity is never used as
identity.

`pull-requests` defaults to `unmatched: error`. With `unmatched: omit`, the body
includes an explicit notice and the diagnostics report records the omitted commit
identities. `hybrid` keeps uncovered commits as commit records instead.

PR labels can choose the primary category, while breaking/security/deprecation/removal
facts from covered commits remain preserved independently.

## Existing release bodies

`notes-existing` controls what happens when the release already exists.

| Policy | Existing draft | Existing published release |
| --- | --- | --- |
| `auto` | Prepare the requested body and require an exact match before resuming. | Preserve the existing body without regeneration. |
| `verify` | Prepare the requested body and require an exact match. | Prepare the requested body and require an exact match. |
| `preserve` | Preserve the observed body and verify it does not change during the run. | Preserve the observed body and verify it does not change during the run. |

No policy automatically overwrites an existing release body.

Release title handling is separate from the body policy. New releases and existing
drafts use the explicit `title` or the tag when it is omitted. For an already published
release, an explicit `title` must match; when `title` is omitted, the existing published
title is preserved.

For new publication, the prepared body is passed to the draft and verified again after
publication. Exact comparisons preserve trailing-newline semantics.

## Preview

`notes-preview: "true"` prepares release notes and the diagnostics report without
creating/updating a release or uploading/validating assets.

```yaml
- name: Preview release notes
  id: notes
  uses: releaseway/actions@<actions-sha>
  with:
    tag: v1.5.0
    commit: <full-40-character-sha>
    notes: compact
    notes-preview: "true"
```

`tag` and `commit` are still required, and the remote tag must already exist. Preview
returns `state: preview` and an empty `release-url`.

## File notes

File mode is explicit:

```yaml
with:
  tag: v1.5.0
  commit: <full-40-character-sha>
  notes: file
  notes-file: dist/release-notes.md
```

The file must contain valid UTF-8. Its byte-level newline choice is preserved.
`notes-file` with any other mode is rejected. The file may contain at most
125,000 characters ([Bounded execution](#bounded-execution)).

When a workflow composes the final file itself, for example by adding a package
table to generated notes, check the composed file in the same job before
anything is published. Preview mode runs the same file checks without creating
a Release:

```yaml
- name: Check the composed release notes
  uses: releaseway/actions@<actions-sha>
  with:
    tag: v1.5.0
    commit: <full-40-character-sha>
    notes: file
    notes-file: dist/release-notes.md
    notes-preview: "true"
```

## Permissions

The action uses the caller's `github.token` by default.

| Evidence/provider | Available metadata | Important limitation |
| --- | --- | --- |
| commit presets | full commit message, SHA, commit author, Git ancestry | no PR labels/bot identity; semantics come from messages |
| `pull-requests` | verified PR identity, title/body, labels, author, covered commits | every released commit must be covered unless `unmatched: omit` is explicit |
| `hybrid` | verified PR metadata plus uncovered commit evidence | uncovered entries have only commit metadata |
| `github` | GitHub Generate Release Notes result | formatting/classification is GitHub-owned and opaque to Releaseway |
| `file` / `none` | caller-provided bytes / empty body | no automatic change evidence is collected |

| Operation | Minimum repository permissions |
| --- | --- |
| Custom commit-only preview | `contents: read` |
| PR/hybrid preview | `contents: read`, `pull-requests: read` |
| GitHub-native preview/generation | `contents: write` |
| Publication | `contents: write` |
| Publication using PR/hybrid notes | `contents: write`, `pull-requests: read` |

GitHub's Generate Release Notes API requires Contents write permission even though
generation itself does not save a release.

If the release target adds or modifies files under `.github/workflows/` relative to the
repository's default branch, GitHub's release APIs additionally require workflow-write
authorization. The Actions `GITHUB_TOKEN` cannot be granted that permission. Pass
`token` backed by a credential authorized for both repository contents and workflows
when needed.

The checked-out repository must resolve to the same `owner/name` as `GITHUB_REPOSITORY`.

## Inputs

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `tag` | yes | — | Existing remote Git tag to publish or preview. |
| `commit` | yes | — | Full 40-character commit SHA the remote tag must resolve to. |
| `assets` | no | empty | Newline-separated file paths or glob patterns. Every supplied pattern must match at least one regular file. |
| `upload-concurrency` | no | `1` | Maximum simultaneous asset uploads, from `1` to `8`. Start with `4` when testing overlapping transfers; choose a value from measurements of your files and network. |
| `title` | no | tag | Release title. Independent of notes mode. |
| `notes` | no | `standard` | Release-note preset/mode listed above. |
| `notes-config` | no | empty | Explicit versioned YAML/JSON policy file. |
| `notes-file` | no | empty | Body file, required only for `notes: file`. |
| `notes-existing` | no | `auto` | `auto`, `verify`, or `preserve`. |
| `notes-preview` | no | `false` | Prepare notes/report without release mutation. |
| `prerelease` | no | `false` | Publish as a prerelease. |
| `latest` | no | `automatic` | `automatic`, `true`, `false`, or `current-series`. |
| `release-config` | no | `.github/releaseway.yml` | Version-series policy for `latest: current-series`. |
| `token` | no | caller `github.token` | Explicit GitHub token override. |

A prerelease cannot use `latest: "true"`.

## Outputs

| Output | Meaning |
| --- | --- |
| `state` | `created`, `resumed-draft`, `existing`, or `preview`. |
| `release-url` | Published GitHub Release URL; empty in preview mode. |
| `notes-path` | Local path to the exact prepared or preserved Markdown body. |
| `notes-report` | Local path to the versioned JSON diagnostics report. |
| `diagnostics-path` | Local absolute path to the separate schema 1 operation diagnostics file. |
| `notes-state` | `prepared` in preview, `verified` when requested body equality was established, or `preserved` when an existing body was intentionally retained. |

The report records its preparation status, the effective policy, configuration
path/digest plus caller checkout revision when a config is used, selected range,
included/excluded identities, diagnostics, metadata-mutability flags, and final body
SHA-256/byte length for custom generation. Every report's `body` also records
`characters`, the Unicode code point count. Prepared bodies add
`characterLimit: 125000`; preserved bodies omit it because the limit does not
apply to them. Custom generation reports also contain `overflow`
([long release notes](#release-notes-longer-than-github-allows)).
`notes-state` remains the authoritative lifecycle outcome after publication
verification.

## Release lifecycle guarantees

Every publishing invocation verifies that the remote tag resolves to the requested
commit and that the checked-out repository identity matches `GITHUB_REPOSITORY`.

For a new release, the action creates a draft with the prepared body, uploads requested
assets, verifies the exact asset set and SHA-256 digests, re-verifies the remote tag,
publishes the draft, verifies immutability, verifies the final body, and checks the
final asset set again.

Uploads run in bounded batches when `upload-concurrency` exceeds `1`. Each batch waits
for its slowest upload before the next batch starts. A failed batch stops publication
after every started upload finishes and leaves completed files in the draft; a retry
verifies their digests and uploads only missing files.

A GitHub upstream failure can leave an empty asset in `starter` state. The action
rejects incomplete assets; inspect and remove that incomplete draft asset before
retrying.

Upload, asset verification, publication and final verification durations and exit
statuses appear in ordinary logs and the Actions job summary, including failed phases.
Successful publication and verification produce no notice annotations; errors remain
error annotations.

An existing draft is resumed only when prerelease state, requested title, notes policy,
and assets are compatible. An existing published release is accepted only when its tag
target, prerelease state, immutability, requested asset set, and requested existing-body
policy all pass.

If another invocation creates, uploads, or publishes concurrently, the action rereads
state and accepts the result only when it satisfies the same requested invariants.

The action never retargets a tag, deletes or replaces an existing asset, uses
`--clobber`, or automatically rewrites editorial release content.

Immutable releases are a repository prerequisite; this action does not enable the repository setting.

## Bounded execution

The current implementation deliberately bounds external evidence work:

- each notes-engine Git subprocess has a 30-second timeout;
- each notes-engine GitHub CLI/API subprocess has a 30-second timeout;
- each notes-engine GitHub CLI subprocess has an 8 MiB output limit, allowing
  JSON escaping around the 1 MiB defensive limit for observed note bodies;
- GitHub list/association reads use at most 20 pages of 100 records each;
- one custom release range may contain at most 10,000 commits;
- a prepared release-note body (custom generation, `notes: github` or
  `notes: file`) may contain at most 125,000 characters, GitHub's release body
  limit. Characters are Unicode code points, so an emoji counts once. An
  oversized body fails in preview and publish before any Release, tag or asset
  changes, with operation diagnostics `INVALID_INPUT`/`fix-input`;
- an existing Release body that is preserved or verified keeps only a 1 MiB
  defensive limit of UTF-8 text, because GitHub already accepted it;
- `notes-config` is limited to 256 KiB and parsed depth 16.
- First-parent selection reads bounded pages, independently of total repository history. Selected commit metadata is read in batches of 16 and reused after deterministic ordering. Each Git evidence subprocess has an explicit 8 MiB output limit; pathological records fail with a limit error. The selected graph allows up to 4,096 parents per commit and 1,000,000 parent edges in total, separately from the 10,000 selected-commit limit.

Exhausted pagination, invalid evidence, missing permissions, or ambiguous range
selection are errors rather than silent truncation.

Release lists and commit-to-PR associations select only the fields needed for
evidence collection before CLI output reaches Node. Release snapshots and body
reads omit unrelated asset metadata. These projections reduce subprocess output,
not the HTTP response downloaded by `gh`, and retain every list item for pagination
and draft/prerelease selection. Note bodies remain JSON strings so whitespace and
final newlines survive unchanged.

## Releases without assets

Omit `assets` when no binaries are needed. The same provenance, notes, immutability, and
idempotency checks still apply.

```yaml
- name: Publish automation release
  uses: releaseway/actions@<actions-sha>
  with:
    tag: ${{ inputs.tag }}
    commit: ${{ steps.release.outputs.commit }}
    notes: standard
    latest: "true"
```

## Operation diagnostics

`diagnostics-path` points to a separate schema 1 JSON report. Existing notes reports
and output states retain their formats.

The sidecar records verified tag binding,
observed publication/asset state and a stable error code with recovery metadata.
It contains no raw subprocess errors, tokens or absolute local paths. The output
itself is a runner-local absolute path; upload the file explicitly for another job.
Controlled failures retain diagnostics when output and filesystem access work.

A failed diagnostic write never replaces the original publication failure. If only
diagnostic persistence fails after publication, inspect the existing Release before
retrying; no remote rollback occurs. Prefer same-run steps or `needs` for subsequent
publication: a tag pushed with `GITHUB_TOKEN` does not trigger a tag-push workflow.
