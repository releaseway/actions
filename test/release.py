#!/usr/bin/env python3
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "release.sh"

FAKE_GH = r"""#!/usr/bin/env python3
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

state_path = Path(os.environ["FAKE_GH_STATE"])
args = sys.argv[1:]
if args[:2] == ["release", "upload"] and os.environ.get("FAKE_UPLOAD_EVENTS"):
    with open(os.environ["FAKE_UPLOAD_EVENTS"], "a") as events:
        events.write(json.dumps({"event":"start", "name":Path(args[3]).name, "time":time.monotonic()})+"\n")
    time.sleep(0.15)
    with open(os.environ["FAKE_UPLOAD_EVENTS"], "a") as events:
        events.write(json.dumps({"event":"end", "name":Path(args[3]).name, "time":time.monotonic()})+"\n")
# Simulate atomic remote API state updates even when uploads overlap.
state_lock = open(str(state_path)+".lock", "w")
fcntl.flock(state_lock, fcntl.LOCK_EX)
state = json.loads(state_path.read_text())


def save():
    state_path.write_text(json.dumps(state))


def move_remote_tag(target):
    subprocess.run(
        ["git", "tag", "-f", "v1.0.0", target],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["git", "push", "--force", "origin", "v1.0.0"],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def field(name, default=None):
    prefix = name + "="
    for index, arg in enumerate(args):
        if arg in ("-f", "-F") and index + 1 < len(args):
            candidate = args[index + 1]
            if candidate.startswith(prefix):
                value = candidate[len(prefix):]
                if arg == "-F" and value.startswith("@"):
                    return Path(value[1:]).read_text()
                return value
    return default


if not args:
    sys.exit(1)

if args[:2] == ["repo", "view"]:
    if "latestRelease" in args:
        if state.get("latest_lookup_error"):
            sys.exit(1)
        print(state.get("latest_tag", ""))
        sys.exit(0)
    explicit_repository = len(args) > 2 and not args[2].startswith("-")
    if explicit_repository:
        print(state.get("repository", "owner/repo"))
    else:
        print(os.environ.get("GH_REPO", state.get("repository", "owner/repo")))
    sys.exit(0)

if args[:2] == ["release", "view"]:
    if state.get("release_view_error"):
        print(state["release_view_error"], file=sys.stderr)
        sys.exit(1)
    if state.get("release_view_warning"):
        print(state["release_view_warning"], file=sys.stderr)
    tag = args[2]
    release = state.get("release")
    if not release or release["tag"] != tag:
        print("release not found", file=sys.stderr)
        sys.exit(1)
    print(release["id"])
    sys.exit(0)

if args[0] == "api":
    endpoint = next((arg for arg in args[1:] if arg.startswith("repos/")), "")
    if endpoint.endswith("/assets?per_page=100"):
        release = state.get("release")
        for asset in release.get("assets", []) if release else []:
            print("\t".join([asset["name"], asset["state"], asset["digest"]]))
        sys.exit(0)

    if endpoint.endswith("/releases/42") and "-X" not in args:
        release = state.get("release")
        if not release:
            sys.exit(1)
        jq = args[args.index("--jq") + 1] if "--jq" in args else ""
        if jq == '.name // ""':
            print(release.get("name", ""))
            sys.exit(0)
        if jq == '.body // ""':
            print(release.get("body", ""))
            sys.exit(0)
        if not jq:
            print(json.dumps({
                "id": release["id"],
                "tag_name": release["tag"],
                "name": release.get("name", ""),
                "body": release.get("body", ""),
                "draft": release["draft"],
                "prerelease": release["prerelease"],
                "immutable": release["immutable"],
                "html_url": release["url"],
            }))
            sys.exit(0)
        print("\t".join([
            str(release["id"]),
            str(release["draft"]).lower(),
            str(release["prerelease"]).lower(),
            str(release["immutable"]).lower(),
            release["url"],
        ]))
        sys.exit(0)

    if "-X" in args and "POST" in args:
        if state.get("create_validation_error") is not None:
            # Like gh: the raw JSON response goes to stdout (without --jq),
            # only the top-level message to stderr.
            sys.stdout.write(state["create_validation_error"])
            print("gh: Validation Failed (HTTP 422)", file=sys.stderr)
            sys.exit(1)
        if state.get("concurrent_create"):
            state["concurrent_create"] = False
            state["release"] = {
                "id": 42,
                "tag": field("tag_name"),
                "name": field("name", field("tag_name")),
                "body": field("body", ""),
                "draft": True,
                "prerelease": field("prerelease") == "true",
                "immutable": False,
                "url": "https://example.invalid/release/42",
                "assets": [],
            }
            save()
            sys.exit(1)
        if state.get("release"):
            sys.exit(1)
        state["release"] = {
            "id": 42,
            "tag": field("tag_name"),
            "name": field("name", field("tag_name")),
            "body": field("body", ""),
            "draft": True,
            "prerelease": field("prerelease") == "true",
            "immutable": False,
            "url": "https://example.invalid/release/42",
            "assets": [],
        }
        save()
        print("\t".join([
            str(state["release"]["id"]),
            str(state["release"]["draft"]).lower(),
            str(state["release"]["prerelease"]).lower(),
            str(state["release"]["immutable"]).lower(),
            state["release"]["url"],
        ]))
        sys.exit(0)

    if "-X" in args and "PATCH" in args:
        if state.get("fail_publish"):
            sys.exit(1)
        release = state["release"]
        release["draft"] = field("draft") == "true"
        release["prerelease"] = field("prerelease") == "true"
        if not release["draft"]:
            release["immutable"] = state.get("immutable_enabled", True)
            make_latest = field("make_latest")
            if make_latest == "true":
                state["latest_tag"] = release["tag"]
            elif make_latest == "false" and state.get("latest_tag") == release["tag"]:
                state["latest_tag"] = state.get("fallback_latest_tag", "")
            elif make_latest == "legacy" and not release["prerelease"]:
                state["latest_tag"] = release["tag"]
        save()
        if state.get("concurrent_publish"):
            state["concurrent_publish"] = False
            save()
            sys.exit(1)
        moved_target = state.get("move_tag_on_publish")
        if moved_target:
            state["move_tag_on_publish"] = None
            save()
            move_remote_tag(moved_target)
        sys.exit(0)

    sys.exit(1)

if args[:2] == ["release", "upload"]:
    tag = args[2]
    path = Path(args[3])
    release = state["release"]
    if release["tag"] != tag or not release["draft"]:
        sys.exit(1)
    name = path.name
    if state.get("fail_upload_name") == name:
        sys.exit(1)
    if any(asset["name"] == name for asset in release["assets"]):
        sys.exit(1)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if state.get("corrupt_upload_name") == name:
        digest = "0"*64
    release["assets"].append({
        "name": name,
        "state": "uploaded",
        "digest": "sha256:" + digest,
    })
    concurrent = state.get("concurrent_upload_name")
    if concurrent == name:
        state["concurrent_upload_name"] = None
        save()
        sys.exit(1)
    mutation = state.get("mutate_after_upload")
    if mutation and mutation.get("name") == name:
        if "title" in mutation:
            release["name"] = mutation["title"]
        if "body" in mutation:
            release["body"] = mutation["body"]
        state["mutate_after_upload"] = None
        save()
    move = state.get("move_tag_after_upload")
    if move and move["name"] == name:
        state["move_tag_after_upload"] = None
        save()
        move_remote_tag(move["target"])
        sys.exit(0)
    save()
    sys.exit(0)

sys.exit(1)
"""


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def git(*args, cwd=None):
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        text=True,
        capture_output=True,
        check=True,
    )


def setup_source(tmp):
    remote = tmp / "remote.git"
    work = tmp / "work"
    subprocess.run(
        ["git", "init", "--bare", "--initial-branch=main", str(remote)],
        check=True,
        capture_output=True,
    )
    subprocess.run(["git", "clone", str(remote), str(work)], check=True, capture_output=True)
    for key, value in [
        ("user.name", "test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgsign", "false"),
        ("tag.gpgSign", "false"),
        ("core.hooksPath", "/dev/null"),
    ]:
        git("config", key, value, cwd=work)

    (work / "README.md").write_text("fixture\n")
    git("add", "README.md", cwd=work)
    git("commit", "-m", "fixture", cwd=work)
    git("push", "origin", "main", cwd=work)
    git("tag", "v1.0.0", cwd=work)
    git("push", "origin", "v1.0.0", cwd=work)
    commit = git("rev-parse", "HEAD", cwd=work).stdout.strip()

    (work / "NEXT.md").write_text("next\n")
    git("add", "NEXT.md", cwd=work)
    git("commit", "-m", "next fixture", cwd=work)
    git("push", "origin", "main", cwd=work)
    moved_commit = git("rev-parse", "HEAD", cwd=work).stdout.strip()
    return work, commit, moved_commit


def set_remote_tag(work, commit):
    git("tag", "-f", "v1.0.0", commit, cwd=work)
    git("push", "--force", "origin", "v1.0.0", cwd=work)


def run_case(work, fakebin, tmp, commit, assets, state, **overrides):
    state_path = tmp / "state.json"
    state_path.write_text(json.dumps(state))
    output = tmp / "output.txt"
    output.write_text("")

    env = dict(os.environ)
    env.update({
        "PATH": str(fakebin) + os.pathsep + env["PATH"],
        "FAKE_GH_STATE": str(state_path),
        "GITHUB_REPOSITORY": "owner/repo",
        "GITHUB_OUTPUT": str(output),
        "GH_TOKEN": "test-token",
        "INPUT_TAG": "v1.0.0",
        "INPUT_COMMIT": commit,
        "INPUT_ASSETS": assets,
        "INPUT_UPLOAD_CONCURRENCY": "1",
        "INPUT_TITLE": "",
        "INPUT_NOTES": "none",
        "INPUT_NOTES_CONFIG": "",
        "INPUT_NOTES_FILE": "",
        "INPUT_NOTES_EXISTING": "auto",
        "INPUT_NOTES_PREVIEW": "false",
        "INPUT_PRERELEASE": "false",
        "INPUT_LATEST": "automatic",
        "RELEASE_ACTIONS_NODE": shutil.which("node") or "node",
        "RELEASE_ACTIONS_ENGINE": str(ROOT / "dist" / "engine.cjs"),
        "RELEASE_ACTIONS_PRESERVE_BODY": "false",
        "RELEASE_ACTIONS_ACCEPTED_BODY_FILE": "",
    })
    env.update(overrides)

    result = subprocess.run(
        ["bash", str(SCRIPT)],
        cwd=work,
        env=env,
        text=True,
        capture_output=True,
    )
    assert "::notice::" not in result.stdout, result.stdout
    return result, json.loads(state_path.read_text()), output.read_text()


def release_state(a, b, *, draft=False, immutable=True, prerelease=False):
    return {
        "immutable_enabled": True,
        "release": {
            "id": 42,
            "tag": "v1.0.0",
            "name": "v1.0.0",
            "body": "",
            "draft": draft,
            "prerelease": prerelease,
            "immutable": immutable,
            "url": "https://example.invalid/release/42",
            "assets": [
                {"name": a.name, "state": "uploaded", "digest": "sha256:" + digest(a)},
                {"name": b.name, "state": "uploaded", "digest": "sha256:" + digest(b)},
            ],
        },
    }


def assetless_release_state(*, draft=False, immutable=True, prerelease=False):
    return {
        "immutable_enabled": True,
        "release": {
            "id": 42,
            "tag": "v1.0.0",
            "name": "v1.0.0",
            "body": "",
            "draft": draft,
            "prerelease": prerelease,
            "immutable": immutable,
            "url": "https://example.invalid/release/42",
            "assets": [],
        },
    }


def require_failure(result, text):
    assert result.returncode != 0, result.stdout
    assert text in result.stderr, result.stderr
    assert "::error::" in result.stderr, result.stderr


def require_phase(result, summary, phase, status):
    phases = [line for line in result.stdout.splitlines() if f"phase={phase} " in line]
    assert len(phases) == 1, result.stdout
    assert phases[0].endswith(f"status={status}"), phases
    rows = [line for line in summary.read_text().splitlines() if line.startswith(f"| {phase} |")]
    assert len(rows) == 1, summary.read_text()
    assert rows[0].endswith(f"| {status} |"), rows


def main():
    subprocess.run(["bash", "-n", str(SCRIPT)], check=True)

    # A timed command must retain errexit instead of hiding an early failure
    # behind a successful later command. Preserve the original exit status.
    functions = SCRIPT.read_text().rsplit('\nmain "$@"', 1)[0]
    for command, status in (("false", 1), ("return 7", 7), ('die "probe failure"', 1)):
        result = subprocess.run(
            ["bash"], input=functions + '\nprobe() { ' + command + '; echo continued; }\ntimed_phase probe probe\n',
            text=True, capture_output=True,
            env={**os.environ, "GITHUB_STEP_SUMMARY": ""},
        )
        assert result.returncode == status, result
        assert "continued" not in result.stdout, result.stdout
        assert result.stdout.count("phase=probe ") == 1, result.stdout
        assert f"status={status}" in result.stdout, result.stdout

    metadata = (ROOT / "action.yml").read_text()
    assert "using: composite" in metadata
    assert "id: release" in metadata
    for input_name in [
        "tag",
        "commit",
        "assets",
        "title",
        "notes",
        "notes-config",
        "notes-file",
        "notes-existing",
        "notes-preview",
        "prerelease",
        "latest",
        "token",
    ]:
        assert f"  {input_name}:" in metadata
    assert "  generate-notes:" not in metadata
    for output_name in ["state", "release-url", "notes-path", "notes-report", "notes-state"]:
        assert f"  {output_name}:" in metadata
    assets_contract = metadata.split("  assets:", 1)[1].split("  title:", 1)[0]
    assert "required: false" in assets_contract
    assert 'default: ""' in assets_contract
    assert "homebrew" not in metadata.lower()

    release_workflow = (ROOT / ".github/workflows/release.yml").read_text()
    assert "uses: ./release-action" in release_workflow
    assert "gh release create" not in release_workflow
    for line in metadata.splitlines():
        stripped = line.strip()
        if stripped.startswith("description: "):
            value = stripped[len("description: "):]
            if ": " in value:
                assert value.startswith(('"', "'")), line

    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        fakebin = tmp / "bin"
        fakebin.mkdir()
        fake_gh = fakebin / "gh"
        fake_gh.write_text(FAKE_GH)
        fake_gh.chmod(0o755)

        work, commit, moved_commit = setup_source(tmp)
        a = work / "artifact-a.bin"
        b = work / "artifact-b.bin"
        a.write_bytes(b"aaa\n")
        b.write_bytes(b"bbb\n")
        assets = str(work / "artifact-*.bin")

        result, state, output = run_case(
            work, fakebin, tmp, commit, assets, release_state(a, b)
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        automatic_without_lookup = release_state(a, b)
        automatic_without_lookup["latest_lookup_error"] = True
        result, _, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            automatic_without_lookup,
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        latest_true = release_state(a, b)
        latest_true["latest_tag"] = "v1.0.0"
        result, _, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            latest_true,
            INPUT_LATEST="true",
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        latest_lookup_failure = release_state(a, b)
        latest_lookup_failure["latest_lookup_error"] = True
        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            latest_lookup_failure,
            INPUT_LATEST="true",
        )
        require_failure(result, "could not read latest release for owner/repo")

        latest_true_mismatch = release_state(a, b)
        latest_true_mismatch["latest_tag"] = "v0.9.0"
        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            latest_true_mismatch,
            INPUT_LATEST="true",
        )
        require_failure(result, "release is not latest as requested")

        latest_false = release_state(a, b)
        latest_false["latest_tag"] = "v0.9.0"
        result, _, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            latest_false,
            INPUT_LATEST="false",
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        latest_false_mismatch = release_state(a, b)
        latest_false_mismatch["latest_tag"] = "v1.0.0"
        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            latest_false_mismatch,
            INPUT_LATEST="false",
        )
        require_failure(result, "release is latest but latest=false was requested")

        existing_with_warning = release_state(a, b)
        existing_with_warning["release_view_warning"] = "simulated gh warning"
        result, _, output = run_case(
            work, fakebin, tmp, commit, assets, existing_with_warning
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        draft = release_state(a, b, draft=True, immutable=False)
        draft["release"]["assets"] = draft["release"]["assets"][:1]
        result, state, output = run_case(work, fakebin, tmp, commit, assets, draft)
        assert result.returncode == 0, result.stderr
        assert state["release"]["draft"] is False
        assert state["release"]["immutable"] is True
        assert len(state["release"]["assets"]) == 2
        assert "state=resumed-draft" in output

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": True, "release": None},
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["draft"] is False
        assert state["release"]["immutable"] is True
        assert len(state["release"]["assets"]) == 2
        assert "state=created" in output

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": True, "release": None, "latest_tag": "v0.9.0"},
            INPUT_LATEST="true",
        )
        assert result.returncode == 0, result.stderr
        assert state["latest_tag"] == "v1.0.0"
        assert "state=created" in output

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": True, "release": None, "latest_tag": "v0.9.0"},
            INPUT_LATEST="false",
        )
        assert result.returncode == 0, result.stderr
        assert state["latest_tag"] == "v0.9.0"
        assert "state=created" in output

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {
                "immutable_enabled": True,
                "release": None,
                "concurrent_create": True,
            },
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["immutable"] is True
        assert len(state["release"]["assets"]) == 2
        assert "state=resumed-draft" in output
        assert "state=created" not in output

        validation_error = json.dumps({
            "message": "Validation Failed",
            "errors": [{
                "resource": "Release",
                "code": "custom",
                "field": "body",
                "message": "body is too long (maximum is 125000 characters)",
            }],
            "documentation_url": "https://docs.github.com/rest/releases/releases#create-a-release",
            "status": "422",
        })
        result, state, output = run_case(
            work, fakebin, tmp, commit, assets,
            {"immutable_enabled": True, "release": None, "create_validation_error": validation_error},
        )
        require_failure(result, "failed to create draft release v1.0.0: " + validation_error)
        require_failure(result, "body is too long (maximum is 125000 characters)")
        assert state["release"] is None
        assert output == ""

        # Two-byte characters show the limit counts bytes; the 2,000-byte cut
        # falls after a complete character so stderr stays valid UTF-8.
        long_error = '{"message":"Validation Failed",\r\n"errors":["' + "éx\r\n" * 1500 + '"]}\n'
        result, state, _ = run_case(
            work, fakebin, tmp, commit, assets,
            {"immutable_enabled": True, "release": None, "create_validation_error": long_error},
        )
        prefix = "::error::failed to create draft release v1.0.0: "
        lines = [line for line in result.stderr.split("\n") if line.startswith(prefix)]
        assert len(lines) == 1, result.stderr
        response = lines[0][len(prefix):]
        assert "\r" not in response, repr(response)
        assert response.startswith('{"message":"Validation Failed","errors":["'), response[:80]
        assert len(response.encode()) == 2000, len(response.encode())
        assert state["release"] is None

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {
                "immutable_enabled": True,
                "release": None,
                "release_view_warning": "simulated gh warning",
            },
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["immutable"] is True
        assert "state=created" in output

        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {
                "immutable_enabled": True,
                "release": None,
                "release_view_error": "simulated provider failure",
            },
        )
        require_failure(result, "could not look up release v1.0.0: simulated provider failure")

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            "",
            {"immutable_enabled": True, "release": None},
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["assets"] == []
        assert state["release"]["immutable"] is True
        assert "state=created" in output

        result, _, output = run_case(
            work, fakebin, tmp, commit, "", assetless_release_state()
        )
        assert result.returncode == 0, result.stderr
        assert "state=existing" in output

        unexpected_assetless = assetless_release_state()
        unexpected_assetless["release"]["assets"].append({
            "name": "unexpected.bin",
            "state": "uploaded",
            "digest": "sha256:" + ("1" * 64),
        })
        result, _, _ = run_case(
            work, fakebin, tmp, commit, "", unexpected_assetless
        )
        require_failure(result, "unexpected asset")

        mismatch = release_state(a, b)
        mismatch["release"]["assets"][0]["digest"] = "sha256:" + ("0" * 64)
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, mismatch)
        require_failure(result, "digest mismatch")

        unexpected = release_state(a, b)
        unexpected["release"]["assets"].append({
            "name": "unexpected.bin",
            "state": "uploaded",
            "digest": "sha256:" + ("1" * 64),
        })
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, unexpected)
        require_failure(result, "unexpected asset")

        nonimmutable = release_state(a, b, immutable=False)
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, nonimmutable)
        require_failure(result, "existing published release is not immutable")

        prerelease = release_state(a, b, prerelease=True)
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, prerelease)
        require_failure(result, "prerelease state does not match")

        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": False, "release": None},
        )
        require_failure(result, "published release is not immutable")

        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            "0" * 40,
            assets,
            {"immutable_enabled": True, "release": None},
        )
        require_failure(result, "release tag target does not match commit")

        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            str(work / "missing-*"),
            {"immutable_enabled": True, "release": None},
        )
        require_failure(result, "matched no files")

        one = work / "one"
        two = work / "two"
        one.mkdir()
        two.mkdir()
        (one / "same.bin").write_bytes(b"one")
        (two / "same.bin").write_bytes(b"two")
        duplicate_assets = str(one / "same.bin") + "\n" + str(two / "same.bin")
        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            duplicate_assets,
            {"immutable_enabled": True, "release": None},
        )
        require_failure(result, "basename is duplicated")

        identity_mismatch = {"immutable_enabled": True, "release": None, "repository": "other/repo"}
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, identity_mismatch)
        require_failure(result, "checkout repository does not match GITHUB_REPOSITORY")

        result, state, output = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": True, "release": None},
            GH_REPO="other/repo",
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["immutable"] is True
        assert "state=created" in output

        stale_title = release_state(a, b, draft=True, immutable=False)
        stale_title["release"]["name"] = "stale title"
        result, _, _ = run_case(work, fakebin, tmp, commit, assets, stale_title)
        require_failure(result, "draft release title does not match")

        notes = work / "release-notes.md"
        notes.write_text("expected notes\n")
        stale_notes = release_state(a, b, draft=True, immutable=False)
        stale_notes["release"]["body"] = "different notes"
        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            stale_notes,
            INPUT_NOTES_FILE=str(notes),
        )
        require_failure(result, "draft release notes do not match")

        draft_body_race = release_state(a, b, draft=True, immutable=False)
        draft_body_race["release"]["assets"] = draft_body_race["release"]["assets"][:1]
        draft_body_race["release"]["body"] = "expected notes\n"
        draft_body_race["mutate_after_upload"] = {
            "name": b.name,
            "body": "changed concurrently",
        }
        result, state, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            draft_body_race,
            INPUT_NOTES_FILE=str(notes),
        )
        require_failure(result, "draft release notes do not match")
        assert state["release"]["draft"] is True

        draft_title_race = release_state(a, b, draft=True, immutable=False)
        draft_title_race["release"]["assets"] = draft_title_race["release"]["assets"][:1]
        draft_title_race["mutate_after_upload"] = {
            "name": b.name,
            "title": "changed concurrently",
        }
        result, state, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            draft_title_race,
        )
        require_failure(result, "draft release title does not match")
        assert state["release"]["draft"] is True

        concurrent = {
            "immutable_enabled": True,
            "release": None,
            "concurrent_upload_name": a.name,
        }
        result, state, output = run_case(work, fakebin, tmp, commit, assets, concurrent)
        assert result.returncode == 0, result.stderr
        assert state["release"]["immutable"] is True
        assert len(state["release"]["assets"]) == 2
        assert "uploaded concurrently" in result.stdout
        assert "state=created" in output

        concurrent_publish = {
            "immutable_enabled": True,
            "release": None,
            "concurrent_publish": True,
        }
        result, state, output = run_case(
            work, fakebin, tmp, commit, assets, concurrent_publish
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["draft"] is False
        assert state["release"]["immutable"] is True
        assert "published concurrently" in result.stdout
        assert "state=created" in output

        moved_after_upload = {
            "immutable_enabled": True,
            "release": None,
            "move_tag_after_upload": {
                "name": b.name,
                "target": moved_commit,
            },
        }
        result, state, _ = run_case(
            work, fakebin, tmp, commit, assets, moved_after_upload
        )
        require_failure(result, "release tag target does not match commit")
        assert state["release"]["draft"] is True
        set_remote_tag(work, commit)

        moved_on_publish = {
            "immutable_enabled": True,
            "release": None,
            "move_tag_on_publish": moved_commit,
        }
        result, state, _ = run_case(
            work, fakebin, tmp, commit, assets, moved_on_publish
        )
        require_failure(result, "release tag target does not match commit")
        assert state["release"]["draft"] is False
        assert state["release"]["immutable"] is True
        set_remote_tag(work, commit)

        result, _, _ = run_case(
            work,
            fakebin,
            tmp,
            commit,
            assets,
            {"immutable_enabled": True, "release": None},
            INPUT_PRERELEASE="true",
            INPUT_LATEST="true",
        )
        require_failure(result, "prerelease releases cannot be marked latest")

        parallel_assets = []
        for number in range(9):
            path = work / f"parallel-{number}.bin"
            path.write_text(str(number))
            parallel_assets.append(path)
        patterns = "\n".join(str(path) for path in parallel_assets)
        events = tmp / "upload-events.jsonl"
        events.write_text("")
        summary = tmp / "summary.md"
        result, state, _ = run_case(
            work, fakebin, tmp, commit, patterns,
            {"immutable_enabled": True, "release": None},
            INPUT_UPLOAD_CONCURRENCY="4", FAKE_UPLOAD_EVENTS=str(events),
            GITHUB_STEP_SUMMARY=str(summary),
        )
        assert result.returncode == 0, result.stderr
        assert state["release"]["immutable"] is True
        assert len(state["release"]["assets"]) == 9
        active = peak = 0
        for event in sorted((json.loads(line) for line in events.read_text().splitlines()), key=lambda item:item['time']):
            active += 1 if event["event"] == "start" else -1
            peak = max(peak, active)
        assert 1 < peak <= 4, peak
        assert active == 0
        assert "phase=upload" in result.stdout
        assert "| upload |" in summary.read_text()
        for phase in ("upload", "verify-assets", "publish", "verify-publication"):
            require_phase(result, summary, phase, 0)

        # Failure in the last, incomplete batch must propagate; completed peers
        # remain in the draft and the next attempt uploads only the missing file.
        summary.write_text("")
        result, state, output = run_case(
            work, fakebin, tmp, commit, patterns,
            {"immutable_enabled": True, "release": None, "fail_upload_name": parallel_assets[-1].name},
            INPUT_UPLOAD_CONCURRENCY="4",
            GITHUB_STEP_SUMMARY=str(summary),
        )
        require_failure(result, "asset upload batch failed")
        require_phase(result, summary, "upload", 1)
        assert "phase=verify-assets" not in result.stdout
        assert output == ""
        assert state["release"]["draft"] is True
        assert len(state["release"]["assets"]) == 8
        state.pop("fail_upload_name")
        events.write_text("")
        result, state, _ = run_case(work, fakebin, tmp, commit, patterns, state,
            INPUT_UPLOAD_CONCURRENCY="4", FAKE_UPLOAD_EVENTS=str(events))
        assert result.returncode == 0, result.stderr
        assert len(state["release"]["assets"]) == 9
        assert state["release"]["immutable"] is True
        starts = [json.loads(line)["name"] for line in events.read_text().splitlines()
                  if json.loads(line)["event"] == "start"]
        assert starts == [parallel_assets[-1].name], starts

        events.write_text("")
        result, state, _ = run_case(
            work, fakebin, tmp, commit, patterns,
            {"immutable_enabled": True, "release": None, "fail_upload_name": parallel_assets[0].name},
            INPUT_UPLOAD_CONCURRENCY="4",
            FAKE_UPLOAD_EVENTS=str(events),
        )
        require_failure(result, "asset upload batch failed")
        assert state["release"]["draft"] is True
        assert len(state["release"]["assets"]) == 3
        upload_events = [json.loads(line) for line in events.read_text().splitlines()]
        assert {item["name"] for item in upload_events} == {path.name for path in parallel_assets[:4]}
        assert sum(item["event"] == "start" for item in upload_events) == 4
        assert sum(item["event"] == "end" for item in upload_events) == 4

        summary.write_text("")
        result, state, output = run_case(
            work, fakebin, tmp, commit, patterns,
            {"immutable_enabled": True, "release": None, "corrupt_upload_name": parallel_assets[0].name},
            INPUT_UPLOAD_CONCURRENCY="4",
            GITHUB_STEP_SUMMARY=str(summary),
        )
        require_failure(result, "release asset digest mismatch")
        require_phase(result, summary, "verify-assets", 1)
        assert "phase=publish" not in result.stdout
        assert output == ""
        assert state["release"]["draft"] is True

        for failure, phase, message, draft in (
            ({"fail_publish": True}, "publish", "failed to publish draft release", True),
            ({"immutable_enabled": False}, "verify-publication", "published release is not immutable", False),
        ):
            summary.write_text("")
            result, state, output = run_case(
                work, fakebin, tmp, commit, patterns,
                {"immutable_enabled": True, "release": None, **failure},
                INPUT_UPLOAD_CONCURRENCY="4", GITHUB_STEP_SUMMARY=str(summary),
            )
            require_failure(result, message)
            require_phase(result, summary, phase, 1)
            assert state["release"]["draft"] is draft
            assert output == ""
            if phase == "publish":
                assert "phase=verify-publication" not in result.stdout

        for invalid in ("0", "9", "02", "2.0", "unsafe"):
            result, state, _ = run_case(work, fakebin, tmp, commit, assets,
                {"immutable_enabled": True, "release": None}, INPUT_UPLOAD_CONCURRENCY=invalid)
            require_failure(result, "upload-concurrency must be")
            assert state["release"] is None

    print("release-actions regression passed")


if __name__ == "__main__":
    main()
