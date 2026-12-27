<a id="actions"></a>

# Releaseway Actions

Prepare versions, publish immutable GitHub Releases, and distribute existing files
from GitHub Actions. Keep your build and installer-generation commands in your
project; Releaseway handles the release and file-verification steps around them.

## Choose your workflow

- **Create a versioned GitHub Release:** start with the [quick start](#quick-start).
  `prepare` chooses the version and creates its tag; the root action publishes it.
- **Publish an existing tag:** call the root step action with that tag and its
  commit. See the [publishing reference](docs/publishing.md).
- **Control version planning and retries:** use the [`prepare` guide](prepare/README.md)
  for version series, prereleases and saved plans.
- **Prepare files for any static host:** use the [`distribute` step action](distribute/README.md).
  It accepts local files or public Release assets and returns a verified directory.
- **Deploy those files to GitHub Pages:** call the optional
  [Pages reusable workflow](distribute/README.md#optional-github-pages-workflow) at
  job level, using Release assets or a same-run build artifact.
- **Recover from missing runners:** add the
  [`rerun-unassigned` listener](docs/rerun-unassigned.md) to rerun only the jobs that
  GitHub cancelled without a hosted runner.

## One workflow, no additional App

See the [same-run release guide](docs/app-free-release.md) for the
source-tag strategy, explicit npm tag selection, least-permission jobs and recovery.
The template uses full commit SHA pins; review its dependencies before adoption.

<a id="version"></a>

## Choose a release

Select a release from [Releases](https://github.com/releaseway/actions/releases)
and use its full commit SHA for every entry point. Replace `<actions-sha>` and
third-party SHA placeholders before saving the examples below. The root action,
`prepare`, `distribute` and Pages workflow share one release and SHA.

This README describes its checkout. For a published release, read the docs at
that tag or commit; see [reference selection](docs/action-references.md). For
versioned files from several Releases, see
[release-set distribution](distribute/README.md#collect-several-releases) and
check that your selected ref supports schema 2 and `site-artifact-id`.

## Quick start

Publish a versioned Release with generated notes. First enable immutable releases
in your repository settings and allow the workflow to create version tags. Commit
this policy as `.github/releaseway.yml`:

```yaml
strategy: source-tag
```

This uses branch `main` and Conventional Commits to choose the next version. It
tags the original source without adding a release commit. For another release
branch or version policy, see the [prepare guide](prepare/README.md).

Save the workflow below as `.github/workflows/release.yml`, replace the SHA
placeholders, commit it and dispatch it from `main`. The hosted Ubuntu runner
supplies Git, Bash and `gh`; self-hosted runners must also support Node24 Actions.
Releaseway sets up its own Node.js runtime.

```yaml
name: Publish a release

on:
  workflow_dispatch:

permissions:
  contents: write

concurrency:
  group: release-main
  cancel-in-progress: false

jobs:
  release:
    runs-on: ubuntu-24.04

    steps:
      - uses: actions/checkout@<checkout-sha>
        with:
          fetch-depth: 0

      - id: version
        uses: releaseway/actions/prepare@<actions-sha>

      - id: publish
        uses: releaseway/actions@<actions-sha>
        with:
          tag: ${{ steps.version.outputs.tag }}
          commit: ${{ steps.version.outputs.commit }}
          prerelease: ${{ steps.version.outputs.prerelease }}
          latest: ${{ steps.version.outputs.latest }}
```

Success creates a tag and a verified immutable Release; its URL is available as
`steps.publish.outputs.release-url` and in the job summary.

No asset build is
required for this first run.

`notes: standard` is the default: it groups
Conventional Commits, keeps other commits visible, and includes a comparison link
when a base exists. A retry at the same source reuses its release identity.

### Include build assets

Insert your existing build command between `prepare` and the publishing step,
then add `assets: dist/*` to the publisher's inputs. For example, if your project
provides `./build-product.sh` and it writes release files to `dist/`:

```yaml
- run: ./build-product.sh "${{ steps.version.outputs.version }}"
```

Product build, signing and tests stay in your workflow; version and tag handling
stay in Releaseway.

Preparation creates the tag before this build. A failed build
can retry the same identity. To require a successful build before creating any
tag, use the [plan/build/resume workflow](docs/app-free-release.md#order-and-authority).

The default token is `github.token`. Targets that change workflow files relative
to the default branch need an additional credential with workflow-write permission;
see [publication permissions](docs/publishing.md#permissions). For prereleases,
file-based notes, preview without publication, or retries, use the
[publishing reference](docs/publishing.md).

## Distribute files

After your build creates `dist/`, add a step:

```yaml
- id: files
  uses: releaseway/actions/distribute@<actions-sha>
  with:
    files: dist/*
```

Pass `steps.files.outputs.path` to your existing publisher. Preparation preserves
file bytes and returns an inventory and SHA-256 digest. Local files need no GitHub
API permission or `gh`. Add `tag` to read public Release assets instead.

The [distribution guide](distribute/README.md) includes complete local and Pages
workflows, renaming, path prefixes, existing-site merging, permissions and recovery.
Installers, diagnostic scripts, applications, metadata and signatures use the same
file interface. Execution and installation behavior remain with your project.

## Reference

### Publishing

**API:** <a id="inputs"></a>[Inputs](docs/publishing.md#inputs) · <a id="outputs"></a>[Outputs](docs/publishing.md#outputs) · <a id="permissions"></a>[Permissions](docs/publishing.md#permissions)

**Release notes:** <a id="release-note-modes"></a>[Modes](docs/publishing.md#release-note-modes) · <a id="preset-gallery"></a>[Presets](docs/publishing.md#preset-gallery) · <a id="default-classification"></a>[Classification](docs/publishing.md#default-classification) · <a id="configuration"></a>[Configuration](docs/publishing.md#configuration)

**Notes options:** <a id="input-combinations"></a>[Input combinations](docs/publishing.md#input-combinations) · <a id="pull-request-and-hybrid-evidence"></a>[PR and hybrid evidence](docs/publishing.md#pull-request-and-hybrid-evidence) · <a id="preview"></a>[Preview](docs/publishing.md#preview) · <a id="file-notes"></a>[File notes](docs/publishing.md#file-notes)

**Publication policy:** <a id="range-selection"></a>[Range selection](docs/publishing.md#range-selection) · <a id="existing-release-bodies"></a>[Existing release bodies](docs/publishing.md#existing-release-bodies) · <a id="release-lifecycle-guarantees"></a>[Lifecycle guarantees](docs/publishing.md#release-lifecycle-guarantees) · <a id="bounded-execution"></a>[Limits](docs/publishing.md#bounded-execution) · <a id="releases-without-assets"></a>[Releases without assets](docs/publishing.md#releases-without-assets)

**Compatibility:** <a id="early-0x-contract-break"></a>[Early 0.x changes](docs/publishing.md#early-0x-contract-break)

<a id="version-series-and-release-preparation"></a>

### Version preparation

See the [`prepare` guide](prepare/README.md) for automatic versioning, version-series
boundaries, plan/resume, existing-tag resolution and explicit tag binding.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, CI platforms and exact-candidate
release acceptance. The [distribution fixture guide](https://github.com/releaseway/release-fixture/tree/main/distribution-fixtures)
covers public source and Pages acceptance separately.

## License

[MIT](LICENSE)
