import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  requireNode24,
  runAction,
} from "../src/action.ts";

class FakeApi {
  constructor(release = null) {
    this.release = release;
  }

  async releaseByTag() {
    return this.release;
  }

  async publishedReleases() {
    return [];
  }

  async associatedPullRequests() {
    return [];
  }

  async generateReleaseNotes() {
    return { name: "", body: "" };
  }

  async releaseBody() {
    return this.release?.body ?? "";
  }
}

function baseEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: "releaseway/example",
    GITHUB_OUTPUT: "/github/output",
    GITHUB_WORKSPACE: "/workspace",
    RUNNER_TEMP: "/tmp",
    INPUT_TAG: "v1.0.0",
    INPUT_COMMIT: "0123456789abcdef0123456789abcdef01234567",
    INPUT_NOTES: "none",
    INPUT_NOTES_EXISTING: "auto",
    INPUT_NOTES_PREVIEW: "false",
    INPUT_PRERELEASE: "false",
    ...overrides,
  };
}

test("action metadata keeps composite token injection and exposes new notes contract", async () => {
  const metadata = await readFile(resolve("action.yml"), "utf8");

  assert.match(metadata, /using:\s*composite/);
  assert.match(
    metadata,
    /uses:\s*actions\/setup-node@[0-9a-f]{40}(?=\s|$)/,
  );
  assert.match(metadata, /node-version:\s*"24"/);
  assert.match(metadata, /node "\$GITHUB_ACTION_PATH\/dist\/main\.cjs"/);
  assert.match(
    metadata,
    /GH_TOKEN:\s*\$\{\{ inputs\.token != '' && inputs\.token \|\| github\.token \}\}/,
  );
  for (const input of [
    "notes",
    "notes-config",
    "notes-file",
    "notes-existing",
    "notes-preview",
  ]) {
    assert.match(metadata, new RegExp(`^  ${input}:`, "m"));
  }
  assert.doesNotMatch(metadata, /^  generate-notes:/m);
  for (const output of [
    "state",
    "release-url",
    "notes-path",
    "notes-report",
    "notes-state",
  ]) {
    assert.match(metadata, new RegExp(`^  ${output}:`, "m"));
  }
});

test("provenance validation runs before provider reads", async () => {
  const calls = [];
  const api = new FakeApi(null);
  api.releaseByTag = async () => {
    calls.push("provider");
    return null;
  };

  await runAction({
    nodeVersion: "24.0.0",
    actionPath: "/action",
    env: baseEnv({ INPUT_NOTES_PREVIEW: "true" }),
    api,
    provenanceCheck(options) {
      calls.push("provenance");
      assert.equal(options.tag, "v1.0.0");
      assert.equal(
        options.commit,
        "0123456789abcdef0123456789abcdef01234567",
      );
    },
    appendOutput() {},
  });

  assert.deepEqual(calls.slice(0, 2), ["provenance", "provider"]);
});

test("runtime rejects Node versions below 24", () => {
  assert.doesNotThrow(() => requireNode24("24.0.0"));
  assert.doesNotThrow(() => requireNode24("26.1.0"));
  assert.throws(() => requireNode24("23.9.0"), /requires Node\.js 24/);
});

test("none mode prepares an empty body then invokes the publisher", async () => {
  const calls = [];
  const writes = [];
  await runAction({
    nodeVersion: "24.0.0",
    actionPath: "/action",
    env: baseEnv(),
    api: new FakeApi(null),
    provenanceCheck() {},
    appendOutput(path, data, options) {
      writes.push({ path, data, options });
    },
    spawnPublisher(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "bash");
  assert.deepEqual(calls[0].args, ["/action/scripts/release.sh"]);
  assert.equal(calls[0].options.cwd, "/workspace");
  assert.match(calls[0].options.env.INPUT_NOTES_FILE, /releaseway-notes-/);
  assert.equal(calls[0].options.env.RELEASE_ACTIONS_PRESERVE_BODY, "false");
  assert.match(writes[0].data, /notes-state=verified/);
});

test("preview prepares outputs and never invokes the publisher", async () => {
  const writes = [];
  let spawned = false;
  await runAction({
    nodeVersion: "24.0.0",
    actionPath: "/action",
    env: baseEnv({ INPUT_NOTES_PREVIEW: "true" }),
    api: new FakeApi(null),
    provenanceCheck() {},
    appendOutput(_path, data) {
      writes.push(data);
    },
    spawnPublisher() {
      spawned = true;
      return { status: 0 };
    },
  });

  assert.equal(spawned, false);
  assert.match(writes.join(""), /state=preview/);
  assert.match(writes.join(""), /notes-state=prepared/);
  assert.match(writes.join(""), /release-url=\n/);
});

test("published auto mode preserves observed body without generation", async () => {
  const body = "human edited notes\n";
  const release = {
    id: 42,
    tag: "v1.0.0",
    name: "v1.0.0",
    body,
    draft: false,
    prerelease: false,
    immutable: true,
    url: "https://example.invalid/release/42",
  };
  let generated = false;
  const api = new FakeApi(release);
  api.generateReleaseNotes = async () => {
    generated = true;
    return { name: "", body: "should not happen" };
  };
  const calls = [];
  const writes = [];

  await runAction({
    nodeVersion: "24.0.0",
    actionPath: "/action",
    env: baseEnv(),
    api,
    provenanceCheck() {},
    appendOutput(_path, data) {
      writes.push(data);
    },
    spawnPublisher(_command, _args, options) {
      calls.push(options);
      return { status: 0 };
    },
  });

  assert.equal(generated, false);
  assert.equal(calls[0].env.RELEASE_ACTIONS_PRESERVE_BODY, "true");
  assert.equal(calls[0].env.INPUT_NOTES_FILE, "");
  assert.match(
    calls[0].env.RELEASE_ACTIONS_ACCEPTED_BODY_FILE,
    /releaseway-notes-/,
  );
  assert.match(writes.join(""), /notes-state=preserved/);
});

test("existing published title is preserved when title input is omitted", async () => {
  const release = {
    id: 42,
    tag: "v1.0.0",
    name: "Human edited title",
    body: "notes\n",
    draft: false,
    prerelease: false,
    immutable: true,
    url: "https://example.invalid/release/42",
  };
  const calls = [];
  await runAction({
    nodeVersion: "24.0.0",
    actionPath: "/action",
    env: baseEnv(),
    api: new FakeApi(release),
    provenanceCheck() {},
    appendOutput() {},
    spawnPublisher(_command, _args, options) {
      calls.push(options);
      return { status: 0 };
    },
  });

  assert.equal(calls[0].env.RELEASE_ACTIONS_VERIFY_TITLE, "false");
});

test("explicit published title remains a verified invariant", async () => {
  const release = {
    id: 42,
    tag: "v1.0.0",
    name: "Expected title",
    body: "notes\n",
    draft: false,
    prerelease: false,
    immutable: true,
    url: "https://example.invalid/release/42",
  };
  await assert.rejects(
    () =>
      runAction({
        nodeVersion: "24.0.0",
        actionPath: "/action",
        env: baseEnv({ INPUT_TITLE: "Different title" }),
        api: new FakeApi(release),
        provenanceCheck() {},
        appendOutput() {},
      }),
    /published release title does not match/,
  );
});

test("committed engine bundle executes as CommonJS", () => {
  const output = execFileSync(
    process.execPath,
    [resolve("dist/engine.cjs"), "contract"],
    { encoding: "utf8" },
  );
  const contract = JSON.parse(output);
  assert.equal(contract.schemaVersion, 1);
  assert.equal(contract.defaults.notes, "standard");
});

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function oversizedWorkspace(t) {
  const root = await mkdtemp(join(tmpdir(), "releaseway-oversized-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const workspace = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", workspace]);
  for (const [key, value] of [
    ["user.email", "fixture@example.invalid"], ["user.name", "Fixture"],
    ["commit.gpgsign", "false"], ["tag.gpgSign", "false"], ["core.hooksPath", "/dev/null"],
  ]) git(workspace, "config", key, value);
  git(workspace, "remote", "add", "origin", origin);
  // One commit whose subject alone exceeds GitHub's release body limit.
  await writeFile(join(workspace, "notes.md"), "x".repeat(125_001));
  git(workspace, "add", "notes.md");
  git(workspace, "commit", "-q", "-m", `feat: ${"y".repeat(125_001)}`);
  git(workspace, "tag", "v1.0.0");
  git(workspace, "push", "-q", "origin", "main", "--tags");
  // Above the 1 MiB guard kept for observed bodies; the character limit must
  // still be the reported failure.
  await writeFile(join(workspace, "large.md"), "x".repeat(1_100_000));
  // Generated notes are summarized by default; this config opts into failing.
  const errorConfig = join(root, "overflow-error.yml");
  await writeFile(errorConfig, "version: 1\nnotes:\n  render:\n    overflow: error\n");
  return { root, workspace, errorConfig, commit: git(workspace, "rev-parse", "HEAD") };
}

test("oversized file and custom bodies fail before the publisher with input diagnostics", async (t) => {
  const fixture = await oversizedWorkspace(t);
  for (const preview of ["true", "false"]) {
    for (const [notes, label, file, config = ""] of [
      ["file", "notes-file", "notes.md"],
      ["file", "notes-file", "large.md"],
      ["standard", "release notes", "", fixture.errorConfig],
    ]) {
      const writes = [];
      let spawned = false;
      await assert.rejects(
        runAction({
          nodeVersion: "24.0.0",
          actionPath: "/action",
          env: baseEnv({
            GITHUB_WORKSPACE: fixture.workspace,
            RUNNER_TEMP: fixture.root,
            INPUT_COMMIT: fixture.commit,
            INPUT_NOTES: notes,
            INPUT_NOTES_FILE: file,
            INPUT_NOTES_CONFIG: config,
            INPUT_NOTES_PREVIEW: preview,
          }),
          api: new FakeApi(null),
          provenanceCheck() {},
          appendOutput(_path, data) {
            writes.push(data);
          },
          spawnPublisher() {
            spawned = true;
            return { status: 0 };
          },
        }),
        (error) => {
          assert.equal(error.code, "INVALID_INPUT");
          assert.ok(error.message.startsWith(`${label} has `), error.message);
          if (file === "large.md") assert.match(error.message, /has 1100000 characters/);
          assert.match(error.message, /has \d+ characters/);
          assert.match(error.message, /125000/);
          return true;
        },
      );
      assert.equal(spawned, false);
      const diagnosticsPath = writes.join("").match(/diagnostics-path=(.*)\n/)[1];
      const diagnostic = JSON.parse(await readFile(diagnosticsPath, "utf8"));
      assert.deepEqual(diagnostic.error, {
        code: "INVALID_INPUT",
        recovery: "fix-input",
        remoteState: "unchanged",
      });
    }
  }
});
