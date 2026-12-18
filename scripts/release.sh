#!/usr/bin/env bash
set -euo pipefail

die() {
  echo "::error::$*" >&2
  exit 1
}

die_code() {
  RELEASE_ACTIONS_DIAG_CODE="$1"
  shift
  die "$@"
}

cleanup() {
  local status="$?" path
  if [ -n "${RELEASE_ACTIONS_PHASE:-}" ]; then
    record_phase "$status" || true
  fi
  if [ -n "${RELEASE_ACTIONS_DIAGNOSTICS_STATE:-}" ]; then
    local remote_state="${RELEASE_ACTIONS_DIAG_REMOTE:-unchanged}"
    if [ -n "${RELEASE_ID:-}" ]; then remote_state="present"; fi
    printf '{"code":"%s","phase":"%s","remoteState":"%s","artifacts":"%s"}\n' \
      "${RELEASE_ACTIONS_DIAG_CODE:-PUBLISH_FAILED}" "${RELEASE_ACTIONS_DIAG_PHASE:-input}" "$remote_state" "${RELEASE_ACTIONS_DIAG_ARTIFACTS:-not-checked}" \
      >"$RELEASE_ACTIONS_DIAGNOSTICS_STATE" || true
  fi
  for path in \
    "${RELEASE_ACTIONS_ASSETS_FILE:-}" \
    "${RELEASE_ACTIONS_MISSING_FILE:-}" \
    "${RELEASE_ACTIONS_SEEN_FILE:-}" \
    "${RELEASE_ACTIONS_LOOKUP_ERROR_FILE:-}"; do
    if [ -n "$path" ]; then
      rm -f "$path"
    fi
  done
  exit "$status"
}

trap cleanup EXIT

require_env() {
  local name="$1"
  [ -n "${!name:-}" ] || die "$name is required"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

validate_boolean() {
  case "$2" in
    true|false) ;;
    *) die "$1 must be true or false" ;;
  esac
}

trim_cr() {
  printf '%s' "${1%$'\r'}"
}

lowercase() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

api() {
  gh api \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2026-03-10" \
    "$@"
}

sha256_file() {
  shasum -a 256 "$1" | awk '{print $1}'
}

expand_assets() {
  local output="$1"
  local pattern match name digest
  : >"$output"

  while IFS= read -r pattern || [ -n "$pattern" ]; do
    pattern="$(trim_cr "$pattern")"
    [ -n "$pattern" ] || continue

    local matched=0
    while IFS= read -r match; do
      [ -n "$match" ] || continue
      [ -f "$match" ] || die "release asset is not a regular file: $match"

      case "$match" in
        *$'\t'*|*$'\n'*|*$'\r'*)
          die "release asset path contains unsupported control characters: $match"
          ;;
      esac

      name="${match##*/}"
      case "$name" in
        .*|*.|*[!A-Za-z0-9._+-]*|"")
          die "release asset basename is not stable on GitHub: $name"
          ;;
      esac

      if awk -F '\t' -v name="$name" '$1 == name { found=1 } END { exit !found }' "$output"; then
        die "release asset basename is duplicated: $name"
      fi

      digest="$(sha256_file "$match")"
      printf '%s\t%s\t%s\n' "$name" "$match" "$digest" >>"$output"
      matched=1
    done < <(compgen -G "$pattern" || true)

    [ "$matched" -eq 1 ] || die "release asset pattern matched no files: $pattern"
  done <<<"${INPUT_ASSETS:-}"
}

verify_remote_tag() {
  local tag="$1"
  local expected="$2"
  local object=""
  local target=""
  local sha ref

  while read -r sha ref; do
    case "$ref" in
      "refs/tags/$tag") object="$(lowercase "$sha")" ;;
      "refs/tags/$tag^{}") target="$(lowercase "$sha")" ;;
    esac
  done < <(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}")

  [ -n "$object" ] || die_code TAG_NOT_FOUND "release tag is missing from origin: $tag"
  [ -n "$target" ] || target="$object"
  [ "$target" = "$expected" ] ||
    die_code TAG_COMMIT_MISMATCH "release tag target does not match commit: tag=$target expected=$expected"
}

verify_repository_identity() {
  local origin repository

  origin="$(git remote get-url origin)" ||
    die "could not resolve checkout origin"
  repository="$(
    gh repo view "$origin" --json nameWithOwner --jq '.nameWithOwner'
  )" || die "could not resolve checkout repository identity"

  [ "$repository" = "$GITHUB_REPOSITORY" ] ||
    die "checkout repository does not match GITHUB_REPOSITORY: checkout=$repository expected=$GITHUB_REPOSITORY"
}

find_release() {
  local row error last_error

  : >"$RELEASE_ACTIONS_LOOKUP_ERROR_FILE"
  RELEASE_ID=""
  RELEASE_DRAFT=""
  RELEASE_PRERELEASE=""
  RELEASE_IMMUTABLE=""
  RELEASE_URL=""

  if row="$(
    gh release view "$INPUT_TAG" \
      --repo "$GITHUB_REPOSITORY" \
      --json databaseId \
      --jq '.databaseId' \
      2>"$RELEASE_ACTIONS_LOOKUP_ERROR_FILE"
  )"; then
    RELEASE_ID="$row"
    [ -n "$RELEASE_ID" ] ||
      die "release lookup returned no data for $INPUT_TAG"
    load_release_by_id
    return 0
  fi

  error="$(<"$RELEASE_ACTIONS_LOOKUP_ERROR_FILE")"
  last_error="${error##*$'\n'}"
  [ "$last_error" = "release not found" ] ||
    die "could not look up release $INPUT_TAG: $error"
  return 1
}

load_release_by_id() {
  local row

  [ -n "$RELEASE_ID" ] || die "release id is missing for $INPUT_TAG"
  row="$(
    api \
      "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" \
      --jq '[.id, (.draft|tostring), (.prerelease|tostring), (.immutable|tostring), .html_url] | @tsv'
  )" || die "could not read release $INPUT_TAG by id"

  IFS=$'\t' read -r RELEASE_ID RELEASE_DRAFT RELEASE_PRERELEASE RELEASE_IMMUTABLE RELEASE_URL <<<"$row"
  [ -n "$RELEASE_ID" ] || die "release id lookup returned no data for $INPUT_TAG"
}

expected_asset_row() {
  local name="$1"
  awk -F '\t' -v name="$name" '$1 == name { print; exit }' "$RELEASE_ACTIONS_ASSETS_FILE"
}

verify_release_assets() {
  RELEASE_ACTIONS_DIAG_ARTIFACTS="not-checked"
  local allow_missing="$1"
  local rows name state digest expected expected_name expected_path expected_digest
  local seen_name

  : >"$RELEASE_ACTIONS_MISSING_FILE"
  : >"$RELEASE_ACTIONS_SEEN_FILE"

  rows="$(
    api \
      --paginate \
      "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID/assets?per_page=100" \
      --jq '.[] | [.name, .state, (.digest // "")] | @tsv'
  )" || die "could not list assets for release $INPUT_TAG"

  while IFS=$'\t' read -r name state digest || [ -n "$name" ]; do
    [ -n "$name" ] || continue
    expected="$(expected_asset_row "$name")"
    [ -n "$expected" ] || die "release $INPUT_TAG contains unexpected asset: $name"

    IFS=$'\t' read -r expected_name expected_path expected_digest <<<"$expected"
    [ "$state" = "uploaded" ] ||
      die_code ARTIFACT_MISMATCH "release asset is not fully uploaded: $name (state=$state)"
    [ "$digest" = "sha256:$expected_digest" ] ||
      die_code ARTIFACT_MISMATCH "release asset digest mismatch: $name"

    printf '%s\n' "$name" >>"$RELEASE_ACTIONS_SEEN_FILE"
  done <<<"$rows"

  while IFS=$'\t' read -r expected_name expected_path expected_digest; do
    seen_name="$(
      awk -v name="$expected_name" '$0 == name { print; exit }' "$RELEASE_ACTIONS_SEEN_FILE"
    )"
    if [ -z "$seen_name" ]; then
      if [ "$allow_missing" = "true" ]; then
        printf '%s\t%s\t%s\n' \
          "$expected_name" "$expected_path" "$expected_digest" \
          >>"$RELEASE_ACTIONS_MISSING_FILE"
      else
        die "release $INPUT_TAG is missing required asset: $expected_name"
      fi
    fi
  done <"$RELEASE_ACTIONS_ASSETS_FILE"
  if [ "$allow_missing" = "false" ] && [ -s "$RELEASE_ACTIONS_ASSETS_FILE" ]; then RELEASE_ACTIONS_DIAG_ARTIFACTS="matched"; fi
}

verify_uploaded_asset() {
  local expected_name="$1"
  local expected_digest="$2"
  local rows name state digest

  rows="$(
    api \
      --paginate \
      "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID/assets?per_page=100" \
      --jq '.[] | [.name, .state, (.digest // "")] | @tsv'
  )" || return 1

  while IFS=$'\t' read -r name state digest || [ -n "$name" ]; do
    [ "$name" = "$expected_name" ] || continue
    [ "$state" = "uploaded" ] ||
      die "concurrent release asset is not fully uploaded: $name (state=$state)"
    [ "$digest" = "sha256:$expected_digest" ] ||
      die "concurrent release asset digest mismatch: $name"
    return 0
  done <<<"$rows"

  return 1
}

upload_one_asset() {
  local name="$1" path="$2" digest="$3"
  if ! gh release upload "$INPUT_TAG" "$path" --repo "$GITHUB_REPOSITORY"; then
    if verify_uploaded_asset "$name" "$digest"; then
      echo "release asset was uploaded concurrently: $name"
      return 0
    fi
    die "failed to upload release asset: $name"
  fi
}

wait_upload_batch() {
  local pid failed=0
  for pid in "$@"; do
    if ! wait "$pid"; then failed=1; fi
  done
  return "$failed"
}

upload_missing_assets() {
  local name path digest
  local -a pids=()
  while IFS=$'\t' read -r name path digest; do
    [ -n "$name" ] || continue
    (trap - EXIT; upload_one_asset "$name" "$path" "$digest") &
    pids+=("$!")
    if [ "${#pids[@]}" -eq "${INPUT_UPLOAD_CONCURRENCY:-1}" ]; then
      wait_upload_batch "${pids[@]}" || die "asset upload batch failed; draft retained for retry"
      pids=()
    fi
  done <"$RELEASE_ACTIONS_MISSING_FILE"
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_upload_batch "${pids[@]}" || die "asset upload batch failed; draft retained for retry"
  fi
  return 0
}

record_phase() {
  local status="$1" name="$RELEASE_ACTIONS_PHASE"
  local elapsed=$((SECONDS-RELEASE_ACTIONS_PHASE_STARTED))
  RELEASE_ACTIONS_PHASE=""
  echo "releaseway phase=$name seconds=$elapsed status=$status"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '| %s | %s | %s |\n' "$name" "$elapsed" "$status" >>"$GITHUB_STEP_SUMMARY"
  fi
}

timed_phase() {
  case "$1" in
    upload|publish) RELEASE_ACTIONS_DIAG_PHASE="publish" ;;
    *) RELEASE_ACTIONS_DIAG_PHASE="verify" ;;
  esac
  RELEASE_ACTIONS_PHASE="$1"
  RELEASE_ACTIONS_PHASE_STARTED="$SECONDS"
  shift
  # Keep errexit and release state in the parent shell. EXIT records failures,
  # including verification functions that call die instead of returning.
  "$@"
  record_phase 0
}

verify_draft_metadata() {
  local expected_title actual_title actual_body

  expected_title="${INPUT_TITLE:-$INPUT_TAG}"
  actual_title="$(
    api "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" --jq '.name // ""'
  )" || die "could not read release title for $INPUT_TAG"
  [ "$actual_title" = "$expected_title" ] ||
    die "existing draft release title does not match requested title: $INPUT_TAG"

  if [ "${RELEASE_ACTIONS_PRESERVE_BODY:-false}" = "true" ]; then
    if [ -n "${RELEASE_ACTIONS_ACCEPTED_BODY_FILE:-}" ] &&
      [ -n "${RELEASE_ACTIONS_NODE:-}" ] &&
      [ -n "${RELEASE_ACTIONS_ENGINE:-}" ]; then
      "$RELEASE_ACTIONS_NODE" "$RELEASE_ACTIONS_ENGINE" verify-release-body         "$GITHUB_REPOSITORY" "$RELEASE_ID" "$RELEASE_ACTIONS_ACCEPTED_BODY_FILE" ||
        die "existing draft release notes changed after preservation: $INPUT_TAG"
    fi
    return 0
  fi

  if [ -n "${INPUT_NOTES_FILE:-}" ] &&
    [ -n "${RELEASE_ACTIONS_NODE:-}" ] &&
    [ -n "${RELEASE_ACTIONS_ENGINE:-}" ]; then
    "$RELEASE_ACTIONS_NODE" "$RELEASE_ACTIONS_ENGINE" verify-release-body       "$GITHUB_REPOSITORY" "$RELEASE_ID" "$INPUT_NOTES_FILE" ||
      die "existing draft release notes do not match requested notes: $INPUT_TAG"
    return 0
  fi

  actual_body="$(
    api "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" --jq '.body // ""'
  )" || die "could not read release notes for $INPUT_TAG"
  [ -z "$actual_body" ] ||
    die "existing draft release notes do not match requested empty notes: $INPUT_TAG"
}

create_draft_release() {
  local title row
  local -a args

  title="${INPUT_TITLE:-$INPUT_TAG}"
  args=(
    -X POST
    "repos/$GITHUB_REPOSITORY/releases"
    -f "tag_name=$INPUT_TAG"
    -f "target_commitish=$INPUT_COMMIT"
    -f "name=$title"
    -F "draft=true"
    -F "prerelease=${INPUT_PRERELEASE:-false}"
    -F "generate_release_notes=false"
  )

  if [ -n "${INPUT_NOTES_FILE:-}" ]; then
    args+=(-F "body=@$INPUT_NOTES_FILE")
  fi

  RELEASE_ACTIONS_CREATE_RESPONSE=""
  if ! row="$(
    api \
      "${args[@]}" \
      --jq '[.id, (.draft|tostring), (.prerelease|tostring), (.immutable|tostring), .html_url] | @tsv'
  )"; then
    # On HTTP errors gh prints only the top-level message to stderr and the raw
    # JSON response, including validation details, to stdout.
    RELEASE_ACTIONS_CREATE_RESPONSE="$(
      printf '%s' "$row" | LC_ALL=C tr -d '\r\n' | LC_ALL=C head -c 2000 || true
    )"
    return 1
  fi

  IFS=$'\t' read -r RELEASE_ID RELEASE_DRAFT RELEASE_PRERELEASE RELEASE_IMMUTABLE RELEASE_URL <<<"$row"
  [ -n "$RELEASE_ID" ] || return 1
}

publish_draft_release() {
  local make_latest latest_policy

  latest_policy="${INPUT_LATEST:-automatic}"
  if [ "${INPUT_LATEST:-automatic}" = "current-series" ]; then
    latest_policy="$("$RELEASE_ACTIONS_NODE" "$RELEASE_ACTIONS_ENGINE" resolve-series-latest)" || die "could not determine current series latest release"
  fi

  case "$latest_policy" in
    automatic)
      if [ "${INPUT_PRERELEASE:-false}" = "true" ]; then
        make_latest="false"
      else
        make_latest="legacy"
      fi
      ;;
    true)
      [ "${INPUT_PRERELEASE:-false}" = "false" ] ||
        die "prerelease releases cannot be marked latest"
      make_latest="true"
      ;;
    false) make_latest="false" ;;
  esac

  if ! api \
    -X PATCH \
    "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" \
    -F "draft=false" \
    -F "prerelease=${INPUT_PRERELEASE:-false}" \
    -f "make_latest=$make_latest" \
    --silent >/dev/null; then
    load_release_by_id
    if [ "$RELEASE_DRAFT" = "false" ] &&
      [ "$RELEASE_PRERELEASE" = "${INPUT_PRERELEASE:-false}" ] &&
      [ "$RELEASE_IMMUTABLE" = "true" ]; then
      verify_release_assets "false"
      echo "release was published concurrently: $INPUT_TAG"
      return 0
    fi
    die "failed to publish draft release $INPUT_TAG"
  fi
}

verify_latest_state() {
  local latest_tag latest_policy

  latest_policy="${INPUT_LATEST:-automatic}"
  if [ "${INPUT_LATEST:-automatic}" = "current-series" ]; then
    latest_policy="$("$RELEASE_ACTIONS_NODE" "$RELEASE_ACTIONS_ENGINE" resolve-series-latest)" || die "could not determine current series latest release"
  fi

  case "$latest_policy" in
    automatic) return 0 ;;
    true|false) ;;
  esac

  latest_tag="$(
    gh repo view "$GITHUB_REPOSITORY" \
      --json latestRelease \
      --jq '.latestRelease.tagName // ""'
  )" || die "could not read latest release for $GITHUB_REPOSITORY"

  case "$latest_policy" in
    true)
      [ "$latest_tag" = "$INPUT_TAG" ] ||
        die "release is not latest as requested: $INPUT_TAG"
      ;;
    false)
      [ "$latest_tag" != "$INPUT_TAG" ] ||
        die "release is latest but latest=false was requested: $INPUT_TAG"
      ;;
  esac
}

verify_requested_title() {
  local expected_title actual_title

  [ "${RELEASE_ACTIONS_VERIFY_TITLE:-true}" = "true" ] || return 0
  expected_title="${INPUT_TITLE:-$INPUT_TAG}"
  actual_title="$(
    api "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" --jq '.name // ""'
  )" || die "could not read release title for $INPUT_TAG"
  [ "$actual_title" = "$expected_title" ] ||
    die "release title does not match requested title: $INPUT_TAG"
}

verify_requested_body() {
  local expected_file

  if [ "${RELEASE_ACTIONS_PRESERVE_BODY:-false}" = "true" ]; then
    expected_file="${RELEASE_ACTIONS_ACCEPTED_BODY_FILE:-}"
  else
    expected_file="${INPUT_NOTES_FILE:-}"
  fi
  [ -n "$expected_file" ] || return 0
  [ -n "${RELEASE_ACTIONS_NODE:-}" ] ||
    die "release notes verifier node path is missing"
  [ -n "${RELEASE_ACTIONS_ENGINE:-}" ] ||
    die "release notes verifier bundle path is missing"

  "$RELEASE_ACTIONS_NODE" "$RELEASE_ACTIONS_ENGINE" verify-release-body     "$GITHUB_REPOSITORY" "$RELEASE_ID" "$expected_file" ||
    die "published release notes do not match expected notes: $INPUT_TAG"
}

verify_published_release() {
  load_release_by_id

  [ "$RELEASE_DRAFT" = "false" ] ||
    die "release remained a draft after publish: $INPUT_TAG"
  [ "$RELEASE_PRERELEASE" = "${INPUT_PRERELEASE:-false}" ] ||
    die "release prerelease state does not match requested state: $INPUT_TAG"
  [ "$RELEASE_IMMUTABLE" = "true" ] ||
    die_code ARTIFACT_MISMATCH "published release is not immutable: $INPUT_TAG"

  verify_release_assets "false"
  verify_latest_state
  verify_remote_tag "$INPUT_TAG" "$INPUT_COMMIT"
  verify_requested_title
  verify_requested_body
}

set_outputs() {
  local state="$1"
  {
    echo "state=$state"
    echo "release-url=$RELEASE_URL"
  } >>"$GITHUB_OUTPUT"
}

preflight() {
  require_command git
  require_command gh
  require_command awk
  require_command shasum
  require_command tr

  require_env GITHUB_REPOSITORY
  require_env GITHUB_OUTPUT
  require_env GH_TOKEN
  require_env INPUT_TAG
  require_env INPUT_COMMIT

  case "$GITHUB_REPOSITORY" in
    */*/*|/*|*/|*".."*|*[!A-Za-z0-9._/-]*|"")
      die "GITHUB_REPOSITORY must be owner/name"
      ;;
    */*) ;;
    *) die "GITHUB_REPOSITORY must be owner/name" ;;
  esac

  git check-ref-format "refs/tags/$INPUT_TAG" >/dev/null 2>&1 ||
    die "tag is not a valid Git tag: $INPUT_TAG"

  case "$INPUT_COMMIT" in
    *[!0-9A-Fa-f]*|"") die "commit must be a full 40-character SHA" ;;
  esac
  [ "${#INPUT_COMMIT}" -eq 40 ] || die "commit must be a full 40-character SHA"
  INPUT_COMMIT="$(lowercase "$INPUT_COMMIT")"

  validate_boolean "prerelease" "${INPUT_PRERELEASE:-false}"
  case "${INPUT_UPLOAD_CONCURRENCY:-1}" in
    [1-8]) ;;
    *) die "upload-concurrency must be an integer from 1 to 8" ;;
  esac
  case "${INPUT_LATEST:-automatic}" in
    automatic|true|false|current-series) ;;
    *) die "latest must be automatic, true, false, or current-series" ;;
  esac
  if [ "${INPUT_PRERELEASE:-false}" = "true" ] && [ "${INPUT_LATEST:-automatic}" = "true" ]; then
    die "prerelease releases cannot be marked latest"
  fi

  if [ -n "${INPUT_NOTES_FILE:-}" ]; then
    [ -f "$INPUT_NOTES_FILE" ] || die "notes-file does not exist: $INPUT_NOTES_FILE"
  fi

  RELEASE_ACTIONS_ASSETS_FILE="$(mktemp)"
  RELEASE_ACTIONS_MISSING_FILE="$(mktemp)"
  RELEASE_ACTIONS_SEEN_FILE="$(mktemp)"
  RELEASE_ACTIONS_LOOKUP_ERROR_FILE="$(mktemp)"
  export RELEASE_ACTIONS_ASSETS_FILE RELEASE_ACTIONS_MISSING_FILE RELEASE_ACTIONS_SEEN_FILE
  export RELEASE_ACTIONS_LOOKUP_ERROR_FILE

  expand_assets "$RELEASE_ACTIONS_ASSETS_FILE"
  verify_repository_identity
  verify_remote_tag "$INPUT_TAG" "$INPUT_COMMIT"
}

main() {
  local state

  preflight

  RELEASE_ACTIONS_DIAG_PHASE="verify"
  if find_release; then
    [ "$RELEASE_PRERELEASE" = "${INPUT_PRERELEASE:-false}" ] ||
      die "existing release prerelease state does not match requested state: $INPUT_TAG"

    if [ "$RELEASE_DRAFT" = "false" ]; then
      [ "$RELEASE_IMMUTABLE" = "true" ] ||
        die_code ARTIFACT_MISMATCH "existing published release is not immutable: $INPUT_TAG"
      verify_release_assets "false"
      verify_latest_state
      verify_requested_title
      verify_requested_body
      set_outputs "existing"
      echo "verified existing immutable release $INPUT_TAG"
      exit 0
    fi

    verify_draft_metadata
    verify_release_assets "true"
    state="resumed-draft"
  else
    RELEASE_ACTIONS_DIAG_PHASE="publish"
    RELEASE_ACTIONS_DIAG_REMOTE="unknown"
    if ! create_draft_release; then
      # A concurrent publisher may have created the same release after our lookup.
      find_release ||
        die "failed to create draft release $INPUT_TAG${RELEASE_ACTIONS_CREATE_RESPONSE:+: $RELEASE_ACTIONS_CREATE_RESPONSE}"
      [ "$RELEASE_PRERELEASE" = "${INPUT_PRERELEASE:-false}" ] ||
        die "concurrent release prerelease state does not match requested state: $INPUT_TAG"

      if [ "$RELEASE_DRAFT" = "false" ]; then
        [ "$RELEASE_IMMUTABLE" = "true" ] ||
          die_code ARTIFACT_MISMATCH "concurrent published release is not immutable: $INPUT_TAG"
        verify_release_assets "false"
        verify_latest_state
        verify_requested_title
        verify_requested_body
        set_outputs "existing"
        echo "verified concurrently published immutable release $INPUT_TAG"
        exit 0
      fi

      verify_draft_metadata
      state="resumed-draft"
    else
      state="created"
    fi

    [ "$RELEASE_DRAFT" = "true" ] ||
      die "new release was not created as a draft: $INPUT_TAG"
    verify_release_assets "true"
  fi

  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '\n## Releaseway transfer timing\n\n| Phase | Seconds | Status |\n| --- | ---: | ---: |\n' >>"$GITHUB_STEP_SUMMARY"
  fi
  timed_phase upload upload_missing_assets
  timed_phase verify-assets verify_release_assets "false"
  verify_remote_tag "$INPUT_TAG" "$INPUT_COMMIT"
  verify_draft_metadata
  timed_phase publish publish_draft_release
  timed_phase verify-publication verify_published_release
  set_outputs "$state"
  echo "published immutable release $INPUT_TAG ($state)"
}

main "$@"
