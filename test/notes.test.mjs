import assert from "node:assert/strict";
import test from "node:test";

import { classifyChanges } from "../src/classify.ts";
import { parseConfigText, resolveConfig } from "../src/config.ts";
import { parseConventionalCommit } from "../src/conventional.ts";
import { commitRecord } from "../src/model.ts";
import { presetPolicy } from "../src/policy.ts";
import { renderReleaseNotes } from "../src/render.ts";
import { buildNotesReport } from "../src/report.ts";
import {
  assertGitHubBodyLimit,
  assertNotesSize,
  GITHUB_RELEASE_BODY_MAX_CHARACTERS,
  MAX_NOTES_BYTES,
} from "../src/text.ts";
import {
  observeExistingBody,
  prepareNotes,
  verifyReleaseBody,
} from "../src/prepare.ts";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shas = {
  breaking: "1111111111111111111111111111111111111111",
  feature: "2222222222222222222222222222222222222222",
  fix: "3333333333333333333333333333333333333333",
  docs: "4444444444444444444444444444444444444444",
  other: "5555555555555555555555555555555555555555",
};

function evidence(sha, ordinal, message, authorName = "Alice") {
  return { sha, parents: [], message, authorName, ordinal };
}

function fixtureRecords() {
  return [
    commitRecord(
      evidence(
        shas.breaking,
        0,
        "feat(config)!: replace option format\n\nBREAKING CHANGE: use the new field names\nacross all configs",
      ),
    ),
    commitRecord(evidence(shas.feature, 1, "feat(cli): add validation command")),
    commitRecord(evidence(shas.fix, 2, "fix(upload): handle paths with spaces")),
    commitRecord(evidence(shas.docs, 3, "docs: clarify setup")),
    commitRecord(evidence(shas.other, 4, "adjust default message")),
  ];
}

function context() {
  return {
    repository: "releaseway/example",
    targetTag: "v1.5.0",
    targetSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    baseTag: "v1.4.2",
    baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    firstRelease: false,
  };
}

function range() {
  return {
    targetTag: "v1.5.0",
    targetSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    baseTag: "v1.4.2",
    baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    firstRelease: false,
    empty: false,
    strategy: "auto",
    ancestry: "first-parent",
    reason: "fixture",
  };
}

test("Conventional parser preserves scope, body, ! and multiline breaking footer", () => {
  const parsed = parseConventionalCommit(
    "feat(parser)!: change grammar\n\nBackground context\n\nBREAKING-CHANGE: migrate rule A\nthen rule B\nRefs: #123",
  );
  assert.equal(parsed.conventional, true);
  assert.equal(parsed.type, "feat");
  assert.equal(parsed.scope, "parser");
  assert.equal(parsed.description, "change grammar");
  assert.equal(parsed.breaking, true);
  assert.deepEqual(parsed.breakingDescriptions, ["migrate rule A\nthen rule B"]);
  assert.equal(parsed.body, "Background context");
});

test("nonconforming messages remain visible instead of being invented or dropped", () => {
  const record = commitRecord(evidence(shas.other, 0, "adjust default message"));
  const policy = presetPolicy("standard");
  assert.ok(policy);
  const classified = classifyChanges([record], policy);
  assert.equal(classified.included[0].category, "other");
  assert.equal(classified.included[0].title, "adjust default message");
  assert.deepEqual(classified.included[0].provenance, [
    "unclassified-message",
    "category:fallback:other",
  ]);
});

test("strict classification and explicit breaking exclusion are diagnosed", () => {
  const policy = presetPolicy("standard");
  assert.ok(policy);
  policy.classify.unknown = "error";
  assert.throws(
    () => classifyChanges([commitRecord(evidence(shas.other, 0, "plain message"))], policy),
    /could not classify/,
  );

  const filtered = presetPolicy("standard");
  assert.ok(filtered);
  filtered.filter.exclude.types = ["feat"];
  const result = classifyChanges(
    [commitRecord(evidence(shas.breaking, 0, "feat!: break api"))],
    filtered,
  );
  assert.equal(result.included.length, 0);
  assert.match(result.diagnostics[0], /breaking change excluded/);
});

test("configuration replaces arrays, merges fields and rejects unsupported combinations", () => {
  const document = parseConfigText(
    `version: 1
notes:
  source: hybrid
  range:
    strategy: previous-stable
    ancestry: reachable
    first-release: error
  classify:
    by: [labels, conventional]
    categories:
      - id: product
        title: Product
        labels: [product]
        types: [feat]
  filter:
    exclude:
      labels: [skip-changelog]
      types: []
      scopes: []
      authors: []
      bots: false
  render:
    layout: compact
    authors: false
    comparison: false
`,
    ".yml",
  );
  const resolved = resolveConfig("standard", document);
  assert.ok(resolved.policy);
  assert.equal(resolved.policy.source, "hybrid");
  assert.equal(resolved.policy.range.strategy, "previous-stable");
  assert.equal(resolved.policy.range.ancestry, "reachable");
  assert.equal(resolved.policy.range.firstRelease, "error");
  assert.deepEqual(resolved.policy.classify.by, ["labels", "conventional"]);
  assert.deepEqual(resolved.policy.classify.categories.map((c) => c.id), ["product"]);
  assert.deepEqual(resolved.policy.filter.exclude.labels, ["skip-changelog"]);
  assert.equal(resolved.policy.render.layout, "compact");
  assert.equal(resolved.policy.render.comparison, false);

  const invalid = parseConfigText(
    "version: 1\nnotes:\n  source: commits\n  classify:\n    by: [labels]\n",
    ".yml",
  );
  assert.throws(
    () => resolveConfig("standard", invalid),
    /commit-only source cannot use label/,
  );
  assert.throws(
    () => parseConfigText("version: 1\nnotes: {}\nextra: true\n", ".yml"),
    /config.extra is not supported/,
  );
});

test("all six custom layouts render the same selected record identities", () => {
  const records = fixtureRecords();
  const layouts = [
    "standard",
    "compact",
    "conventional",
    "changelog",
    "detailed",
    "scoped",
  ];
  for (const layout of layouts) {
    const policy = presetPolicy(layout);
    assert.ok(policy);
    const changes = classifyChanges(records, policy);
    const body = renderReleaseNotes(changes, policy, context());
    assert.ok(body.endsWith("\n"));
    assert.match(body, /Breaking Changes/);
    assert.match(body, /replace option format/);
    assert.match(body, /adjust default message/);
    for (const sha of Object.values(shas)) {
      assert.match(body, new RegExp(sha.slice(0, 7)));
    }
    assert.match(body, /Full Changelog/);
  }
});

test("standard output is deterministic and does not duplicate breaking changes", () => {
  const policy = presetPolicy("standard");
  assert.ok(policy);
  const changes = classifyChanges(fixtureRecords(), policy);
  const first = renderReleaseNotes(changes, policy, context());
  const second = renderReleaseNotes(changes, policy, context());
  assert.equal(first, second);
  assert.equal((first.match(/replace option format/g) ?? []).length, 1);
  assert.match(first, /## Features/);
  assert.match(first, /## Fixes/);
  assert.match(first, /## Documentation/);
  assert.match(first, /## Other Changes/);
});

test("report records included and excluded identities plus stable body digest", () => {
  const policy = presetPolicy("standard");
  assert.ok(policy);
  policy.filter.exclude.types = ["docs"];
  const changes = classifyChanges(fixtureRecords(), policy);
  const body = renderReleaseNotes(changes, policy, context());
  const report = buildNotesReport({
    body,
    changes,
    policy,
    range: range(),
  });
  assert.equal(report.version, 1);
  assert.equal(report.preset, "standard");
  assert.equal(report.status, "prepared");
  assert.deepEqual(report.metadata, {
    pullRequestMetadataMutable: false,
    rangeSelectionMutable: true,
  });
  assert.equal(report.included.length, 4);
  assert.equal(report.excluded.length, 1);
  assert.equal(report.excluded[0].id, `commit:${shas.docs}`);
  assert.equal(report.body.bytes, Buffer.byteLength(body, "utf8"));
  assert.match(report.body.sha256, /^[0-9a-f]{64}$/);
});

test("Markdown metacharacters are escaped and intentionally empty releases stay byte-empty", () => {
  const policy = presetPolicy("standard");
  assert.ok(policy);
  const record = commitRecord(
    evidence(shas.feature, 0, "feat(ui): add *literal* [text]"),
  );
  const body = renderReleaseNotes(
    classifyChanges([record], policy),
    policy,
    context(),
  );
  assert.match(body, /\\\*literal\\\*/);
  assert.match(body, /\\\[text\\\]/);

  assert.equal(
    renderReleaseNotes(
      classifyChanges([], policy),
      policy,
      { ...context(), intentionallyEmpty: true },
    ),
    "",
  );
});


test("Conventional parser keeps footer-shaped body lines outside the trailing footer block", () => {
  const parsed = parseConventionalCommit(
    "feat: explain config\n\nBackground\nNote: this belongs to the body\n\nRefs: #123",
  );
  assert.equal(parsed.body, "Background\nNote: this belongs to the body");
  assert.equal(parsed.breaking, false);
});

test("nonconforming merge messages preserve explicit breaking footers", () => {
  const parsed = parseConventionalCommit(
    "Merge branch 'next'\n\nBREAKING CHANGE: merge changes the public contract",
  );
  assert.equal(parsed.conventional, false);
  assert.equal(parsed.breaking, true);
  assert.deepEqual(parsed.breakingDescriptions, [
    "merge changes the public contract",
  ]);
});

test("configuration rejects ambiguous fallback ids, non-SHA explicit commits, and non-repository native paths", () => {
  const fallback = parseConfigText(
    `version: 1
notes:
  classify:
    categories:
      - id: other
        title: Duplicate fallback
`,
    ".yml",
  );
  assert.throws(
    () => resolveConfig("standard", fallback),
    /reserved fallback category id/,
  );

  const badCommit = parseConfigText(
    `version: 1
notes:
  range:
    from:
      commit: main
`,
    ".yml",
  );
  assert.throws(
    () => resolveConfig("standard", badCommit),
    /full 40-character commit SHA/,
  );

  const badNativePath = parseConfigText(
    `version: 1
notes:
  github:
    configuration-file: ../release.yml
`,
    ".yml",
  );
  assert.throws(
    () => resolveConfig("github", badNativePath),
    /relative repository path/,
  );
});

test("custom rendering rejects unsupported control data", () => {
  const policy = presetPolicy("standard");
  assert.ok(policy);
  const record = commitRecord(
    evidence(shas.feature, 0, "feat: unsafe \u001btitle"),
  );
  assert.throws(
    () =>
      renderReleaseNotes(
        classifyChanges([record], policy),
        policy,
        context(),
      ),
    /unsupported control characters/,
  );
});


test("release-note text size is bounded before publication", () => {
  assert.doesNotThrow(() => assertNotesSize("x".repeat(MAX_NOTES_BYTES)));
  assert.throws(
    () => assertNotesSize("x".repeat(MAX_NOTES_BYTES + 1)),
    /exceeds maximum size/,
  );
});

test("GitHub body limit counts Unicode code points, not bytes or UTF-16 units", () => {
  assert.equal(GITHUB_RELEASE_BODY_MAX_CHARACTERS, 125_000);
  assert.equal(assertGitHubBodyLimit("x".repeat(125_000), "notes"), 125_000);
  assert.throws(
    () => assertGitHubBodyLimit("x".repeat(125_001), "notes"),
    (error) =>
      error.code === "INVALID_INPUT" &&
      error.remoteState === "unchanged" &&
      /^notes has 125001 characters; .*125000/.test(error.message),
  );
  // 🦊 is one code point, four UTF-8 bytes and two UTF-16 code units.
  const fox = "🦊".repeat(62_500) + "x".repeat(62_500);
  assert.equal(fox.length, 187_500);
  assert.equal(assertGitHubBodyLimit(fox, "notes"), 125_000);
  assert.throws(() => assertGitHubBodyLimit(fox + "🦊", "notes"), /125001 characters/);
});

const simpleInputs = (overrides) => ({
  notes: "none", notesConfig: "", notesFile: "", notesExisting: "auto",
  notesPreview: false, prerelease: false, latest: "automatic", ...overrides,
});

test("prepared file, native and empty reports record characters and the GitHub limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "releaseway-characters-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = "한글 🦊\n";
  await writeFile(join(root, "notes.md"), body);
  const api = { async generateReleaseNotes() { return { name: "", body }; } };
  for (const [inputs, expected] of [
    [simpleInputs({ notes: "file", notesFile: "notes.md" }), body],
    [simpleInputs({ notes: "github" }), body],
    [simpleInputs({ notes: "none" }), ""],
  ]) {
    const prepared = await prepareNotes({
      inputs, repository: "releaseway/example", tag: "v1.0.0",
      commit: "a".repeat(40), workspace: root, runnerTemp: root, api,
    });
    const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
    assert.equal(report.body.characters, [...expected].length);
    assert.equal(report.body.bytes, Buffer.byteLength(expected));
    assert.equal(report.body.characterLimit, 125_000);
  }
  const custom = buildNotesReport({
    body,
    changes: classifyChanges(fixtureRecords(), presetPolicy("standard")),
    policy: presetPolicy("standard"),
    range: range(),
  });
  assert.equal(custom.body.characters, 5);
  assert.equal(custom.body.characterLimit, 125_000);
});

test("oversized native and file bodies fail before any output is written", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "releaseway-oversized-notes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = "x".repeat(125_001);
  await writeFile(join(root, "notes.md"), body);
  const api = { async generateReleaseNotes() { return { name: "", body }; } };
  for (const [inputs, label] of [
    [simpleInputs({ notes: "file", notesFile: "notes.md" }), "notes-file"],
    [simpleInputs({ notes: "github" }), "GitHub-generated release notes"],
  ]) {
    await assert.rejects(
      prepareNotes({
        inputs, repository: "releaseway/example", tag: "v1.0.0",
        commit: "a".repeat(40), workspace: root, runnerTemp: join(root, label), api,
      }),
      (error) =>
        error.code === "INVALID_INPUT" &&
        error.message.startsWith(`${label} has 125001 characters`),
    );
  }
});

test("observed existing bodies keep only the 1 MiB defensive limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "releaseway-observed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = "x".repeat(GITHUB_RELEASE_BODY_MAX_CHARACTERS + 1);
  const preserved = await observeExistingBody({
    mode: "standard", body, runnerTemp: root, releaseId: 42, draft: false,
  });
  const report = JSON.parse(await readFile(preserved.reportPath, "utf8"));
  assert.equal(report.body.characters, 125_001);
  assert.equal("characterLimit" in report.body, false);
  await verifyReleaseBody({
    repository: "releaseway/example",
    releaseId: 42,
    expectedPath: preserved.notesPath,
    api: { async releaseBody() { return body; } },
  });
});


test("report distinguishes mutable tag bases from pinned commit bases", () => {
  const records = fixtureRecords();

  const tagPolicy = presetPolicy("standard");
  assert.ok(tagPolicy);
  tagPolicy.range.from = { tag: "v1.4.0" };
  const tagChanges = classifyChanges(records, tagPolicy);
  const tagBody = renderReleaseNotes(tagChanges, tagPolicy, context());
  const tagReport = buildNotesReport({
    body: tagBody,
    changes: tagChanges,
    policy: tagPolicy,
    range: range(),
  });
  assert.equal(tagReport.metadata.rangeSelectionMutable, true);

  const commitPolicy = presetPolicy("standard");
  assert.ok(commitPolicy);
  commitPolicy.range.from = {
    commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  };
  const commitChanges = classifyChanges(records, commitPolicy);
  const commitBody = renderReleaseNotes(
    commitChanges,
    commitPolicy,
    context(),
  );
  const commitReport = buildNotesReport({
    body: commitBody,
    changes: commitChanges,
    policy: commitPolicy,
    range: range(),
  });
  assert.equal(commitReport.metadata.rangeSelectionMutable, false);
});

test("render.overflow accepts error or summarize and defaults to summarize for every preset", () => {
  for (const value of ["error", "summarize"]) {
    const document = parseConfigText(`version: 1\nnotes:\n  render:\n    overflow: ${value}\n`, ".yml");
    assert.equal(resolveConfig("standard", document).policy.render.overflow, value);
  }
  for (const value of ["truncate", "true", "{mode: summarize}"]) {
    const document = parseConfigText(`version: 1\nnotes:\n  render:\n    overflow: ${value}\n`, ".yml");
    assert.throws(() => resolveConfig("standard", document), /config\.notes\.render\.overflow/);
  }
  for (const preset of ["standard", "compact", "conventional", "changelog", "detailed", "scoped", "pull-requests", "hybrid"]) {
    assert.equal(presetPolicy(preset).render.overflow, "summarize");
    assert.equal(resolveConfig(preset, null).policy.render.overflow, "summarize");
  }
});

function gitIn(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function releaseFixture(t, messages) {
  const root = await mkdtemp(join(tmpdir(), "releaseway-overflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const workspace = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", workspace]);
  for (const [key, value] of [
    ["user.email", "fixture@example.invalid"], ["user.name", "Fixture"],
    ["commit.gpgsign", "false"], ["tag.gpgSign", "false"], ["core.hooksPath", "/dev/null"],
  ]) gitIn(workspace, "config", key, value);
  gitIn(workspace, "remote", "add", "origin", origin);
  gitIn(workspace, "commit", "-q", "--allow-empty", "-m", "chore: base");
  gitIn(workspace, "tag", "v1.0.0");
  for (const message of messages) gitIn(workspace, "commit", "-q", "--allow-empty", "-m", message);
  gitIn(workspace, "tag", "v1.1.0");
  gitIn(workspace, "push", "-q", "origin", "main", "--tags");
  const commit = gitIn(workspace, "rev-parse", "HEAD");
  const prepare = async (name, render) => {
    const runnerTemp = join(root, name);
    await mkdir(runnerTemp);
    const configPath = join(runnerTemp, "notes.yml");
    const entries = Object.entries(render).map(([key, value]) => `    ${key}: ${value}\n`).join("");
    await writeFile(configPath, `version: 1\nnotes:\n${entries ? `  render:\n${entries}` : "  {}\n"}`);
    return prepareNotes({
      inputs: simpleInputs({ notes: "standard", notesConfig: configPath }),
      repository: "releaseway/example", tag: "v1.1.0", commit, workspace, runnerTemp,
      api: { async publishedReleases() { return [{ tag: "v1.0.0", draft: false, prerelease: false }]; } },
    });
  };
  return { prepare };
}

test("summarize keeps bodies within the limit byte-identical to error mode", async (t) => {
  const fixture = await releaseFixture(t, ["feat(cli): add validation", "fix(core): handle spaces"]);
  const error = await fixture.prepare("error", { overflow: "error" });
  const summarize = await fixture.prepare("summarize", { overflow: "summarize" });
  assert.equal(summarize.body, error.body);
  const report = JSON.parse(await readFile(summarize.reportPath, "utf8"));
  assert.deepEqual(report.overflow, { applied: false, fullCharacters: null, summarizedSections: [] });
  assert.equal(report.effectivePolicy.render.overflow, "summarize");
  assert.equal(JSON.parse(await readFile(error.reportPath, "utf8")).effectivePolicy.render.overflow, "error");
});

test("bodies between the 30,000-character reading budget and GitHub's limit are summarized by default only", async (t) => {
  // About 45,000 characters: over the reading budget, far below 125,000.
  const fixture = await releaseFixture(t, [
    `feat(cli): ${"a".repeat(15_000)}`,
    `feat(ui): ${"b".repeat(15_000)}`,
    `fix(core): ${"c".repeat(15_000)}`,
  ]);
  const optOut = await fixture.prepare("opt-out", { overflow: "error" });
  const optOutReport = JSON.parse(await readFile(optOut.reportPath, "utf8"));
  assert.deepEqual(optOutReport.overflow, { applied: false, fullCharacters: null, summarizedSections: [] });
  assert.ok(optOutReport.body.characters > 30_000 && optOutReport.body.characters < 125_000);
  assert.match(optOut.body, /a{200}/);
  const byDefault = await fixture.prepare("default", {});
  const report = JSON.parse(await readFile(byDefault.reportPath, "utf8"));
  assert.equal(report.overflow.applied, true);
  assert.equal(report.overflow.fullCharacters, optOutReport.body.characters);
  assert.ok(report.body.characters < 30_000);
  // Long runs only: a short run such as "cccc" can occur in a commit SHA of the compare link.
  assert.doesNotMatch(byDefault.body, /a{200}|b{200}|c{200}/);
});

test("render.maxCharacters defaults to 30000 and accepts integers from 1 to 125000 only", () => {
  const parse = (value) =>
    resolveConfig("standard", parseConfigText(`version: 1\nnotes:\n  render:\n    maxCharacters: ${value}\n`, ".yml")).policy.render.maxCharacters;
  assert.equal(resolveConfig("standard", null).policy.render.maxCharacters, 30_000);
  for (const value of [1, 50_000, 125_000]) assert.equal(parse(value), value);
  for (const value of ["0", "-1", "1.5", "125001", '"30000"', "true", "null"]) {
    assert.throws(() => parse(value), /config\.notes\.render\.maxCharacters must be an integer from 1 to 125000/, value);
  }
});

test("render.maxCharacters moves the summarization threshold and the notice follows it", async (t) => {
  // About 45,000 characters.
  const fixture = await releaseFixture(t, [
    `feat(cli): ${"a".repeat(15_000)}`,
    `feat(ui): ${"b".repeat(15_000)}`,
    `fix(core): ${"c".repeat(15_000)}`,
  ]);
  const wide = await fixture.prepare("wide", { maxCharacters: 60_000 });
  assert.equal(JSON.parse(await readFile(wide.reportPath, "utf8")).overflow.applied, false);
  assert.match(wide.body, /a{200}/);
  const narrow = await fixture.prepare("narrow", { maxCharacters: 10_000 });
  const report = JSON.parse(await readFile(narrow.reportPath, "utf8"));
  assert.equal(report.overflow.applied, true);
  assert.equal(report.effectivePolicy.render.maxCharacters, 10_000);
  assert.match(narrow.body, /exceed 10000 characters\./);
  // overflow: error never summarizes, whatever the budget.
  const error = await fixture.prepare("error", { overflow: "error", maxCharacters: 10_000 });
  assert.equal(JSON.parse(await readFile(error.reportPath, "utf8")).overflow.applied, false);
});

test("the reading budget boundary is exactly 30,000 characters", async (t) => {
  const subject = async (length) => `feat(cli): ${"a".repeat(length)}`;
  const probe = await releaseFixture(t, [await subject(1000)]);
  const probed = JSON.parse(await readFile((await probe.prepare("probe", { overflow: "error" })).reportPath, "utf8"));
  // The subject appears once, so the body grows one character per character.
  const exact = 1000 + (30_000 - probed.body.characters);
  for (const [extra, applied] of [[0, false], [1, true]]) {
    const fixture = await releaseFixture(t, [await subject(exact + extra)]);
    const prepared = await fixture.prepare("default", {});
    const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
    assert.equal(report.overflow.applied, applied);
    if (!applied) assert.equal(report.body.characters, 30_000);
    else assert.equal(report.overflow.fullCharacters, 30_001);
  }
});

test("summarize replaces ordinary entries with counts while keeping breaking changes and the comparison", async (t) => {
  const fixture = await releaseFixture(t, [
    "feat(api)!: replace the request format\n\nBREAKING CHANGE: migrate every caller",
    `feat(cli): ${"a".repeat(45_000)}`,
    `feat(ui): ${"b".repeat(45_000)}`,
    `fix(core): ${"c".repeat(45_000)}`,
  ]);
  await assert.rejects(fixture.prepare("opt-out", { overflow: "error" }), (error) =>
    error.code === "INVALID_INPUT" &&
    /^release notes has \d+ characters; .*125000.*notes\.render\.overflow: summarize/.test(error.message));
  const byDefault = await fixture.prepare("default", {});
  assert.equal(JSON.parse(await readFile(byDefault.reportPath, "utf8")).overflow.applied, true);
  for (const [layout, sections] of [
    ["standard", [["Features", 2], ["Fixes", 1]]],
    ["changelog", [["Added", 2], ["Fixed", 1]]],
    ["scoped", [["cli", 1], ["core", 1], ["ui", 1]]],
  ]) {
    const prepared = await fixture.prepare(layout, { layout, comparison: false, overflow: "summarize" });
    const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
    assert.equal(report.overflow.applied, true);
    assert.ok(report.overflow.fullCharacters > 125_000, String(report.overflow.fullCharacters));
    assert.deepEqual(report.overflow.summarizedSections, sections.map(([title]) => title));
    assert.equal(report.body.characters, [...prepared.body].length);
    assert.match(prepared.body, /^> \*\*Note:\*\* Some sections list only how many changes they contain because the full release notes exceed 30000 characters\./);
    assert.match(prepared.body, /## Breaking Changes\n\n- \*\*api:\*\* replace the request format .*\n  - migrate every caller\n/);
    for (const [title, count] of sections) {
      assert.match(prepared.body, new RegExp(`## ${title}\\n\\n- ${count} ${count === 1 ? "change" : "changes"} not listed\\n`));
    }
    assert.doesNotMatch(prepared.body, /a{200}|b{200}|c{200}/);
    assert.match(prepared.body, /\*\*Full Changelog:\*\* \[v1\\\.0\\\.0\.\.\.v1\\\.1\\\.0\]/);
  }
});

test("full custom bodies above 1 MiB still reach the character limit and summarization", async (t) => {
  // Nine ~120,000-character subjects render a full body above the 1 MiB guard
  // kept for observed bodies.
  const fixture = await releaseFixture(t, Array.from({ length: 9 }, (_, i) => `feat(cli): ${String(i).repeat(120_000)}`));
  await assert.rejects(fixture.prepare("error", { overflow: "error" }), (error) =>
    error.code === "INVALID_INPUT" &&
    /^release notes has \d{7} characters; .*125000/.test(error.message));
  const prepared = await fixture.prepare("summarize", { overflow: "summarize" });
  const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
  assert.equal(report.overflow.applied, true);
  assert.ok(report.overflow.fullCharacters > 1024 * 1024, String(report.overflow.fullCharacters));
  assert.deepEqual(report.overflow.summarizedSections, ["Features"]);
  assert.match(prepared.body, /## Features\n\n- 9 changes not listed\n/);
});

test("a body of only breaking changes over the budget is kept in full without a false notice", async (t) => {
  const fixture = await releaseFixture(t, [`feat!: ${"z".repeat(40_000)}`]);
  const prepared = await fixture.prepare("default", {});
  const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
  assert.deepEqual(report.overflow, { applied: false, fullCharacters: null, summarizedSections: [] });
  assert.ok(report.body.characters > 30_000 && report.body.characters < 125_000);
  assert.doesNotMatch(prepared.body, /Some sections list only/);
  assert.match(prepared.body, /zzzz/);
});

test("a summary that would not be shorter than the full body is not applied", async (t) => {
  // One ordinary entry: its count line, the notice and the footer outweigh it.
  const small = await releaseFixture(t, [`feat!: ${"z".repeat(40_000)}`, "fix: a"]);
  const prepared = await small.prepare("default", {});
  const report = JSON.parse(await readFile(prepared.reportPath, "utf8"));
  assert.equal(report.overflow.applied, false);
  assert.doesNotMatch(prepared.body, /Some sections list only/);
  assert.match(prepared.body, /fix: a|\ba\b/);
  // Fits GitHub in full, so the default must not fail where overflow: error passes.
  const near = await releaseFixture(t, [`feat!: ${"z".repeat(124_000)}`, "fix: a"]);
  const kept = await near.prepare("default", {});
  const nearReport = JSON.parse(await readFile(kept.reportPath, "utf8"));
  assert.equal(nearReport.overflow.applied, false);
  assert.ok(nearReport.body.characters <= 125_000);
});

test("summarize still fails when breaking changes alone exceed the limit", async (t) => {
  const fixture = await releaseFixture(t, [`feat!: ${"z".repeat(125_001)}`]);
  await assert.rejects(fixture.prepare("breaking", { overflow: "summarize" }), (error) =>
    error.code === "INVALID_INPUT" &&
    /^summarized release notes has \d+ characters; .*125000.*The full release notes had \d+ characters/.test(error.message));
});
