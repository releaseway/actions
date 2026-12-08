"""Copy the shared release files from this releaseway/actions checkout into another action repository."""
import argparse
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys

SHARED = runpy.run_path(str(Path(__file__).with_name('verify-shared.py')))
MANIFEST, LOCK = SHARED['MANIFEST'], SHARED['LOCK']


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True, text=True).stdout.strip()


def blocked(target, name):
    """Links or non-file entries on the path could redirect writes outside the target, so refuse them."""
    path, parts = target, name.split('/')
    for index, part in enumerate(parts):
        path = path / part
        if path.is_symlink() or (index < len(parts) - 1 and path.exists() and not path.is_dir()):
            return True
    return path.exists() and not path.is_file()


def plan(source, target):
    """Return the writes, deletions and lock for target, or raise before anything changes."""
    if not (source / MANIFEST).is_file():
        raise ValueError(f'run from the releaseway/actions root; {MANIFEST} is missing')
    if not (target / '.git').exists():
        raise ValueError(f'--to must be the root of a Git checkout: {target}')
    if target.resolve() == source.resolve() or (target / MANIFEST).exists():
        raise ValueError('--to must be a repository that receives copies, not releaseway/actions')
    files = SHARED['manifest'](source)
    tracked = subprocess.run(['git', '-C', str(source), 'ls-files', '--error-unmatch', '--', MANIFEST, *files],
                             capture_output=True)
    if tracked.returncode or git(source, 'status', '--porcelain', '--', MANIFEST, *files):
        raise ValueError('commit the shared files before syncing so the lock names their commit')
    if blocked(target, LOCK):
        raise ValueError(f'{LOCK} in the target must be a regular file, not a link')
    previous = SHARED['lock'](target)['files'] if (target / LOCK).is_file() else {}
    contents = {name: (source / name).read_bytes() for name in files}
    digests = {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()}
    conflicts, writes, deletes = [], [], []
    for name in files:
        path = target / name
        current = SHARED['digest'](path) if path.is_file() else None
        if blocked(target, name) or current is not None and current not in {digests[name], previous.get(name)}:
            conflicts.append(name)
        elif current != digests[name]:
            writes.append(name)
    for name in sorted(set(previous) - set(files)):
        path = target / name
        if blocked(target, name) or path.is_file() and SHARED['digest'](path) != previous[name]:
            conflicts.append(name)
        elif path.is_file():
            deletes.append(name)
    if conflicts:
        raise ValueError('target files are links or differ from both releaseway/actions and the previous lock; '
                         'nothing was changed. Reconcile them first: ' + ', '.join(conflicts))
    lock = dict(source_commit=git(source, 'rev-parse', 'HEAD'), files=dict(sorted(digests.items())))
    return {name: contents[name] for name in writes}, deletes, lock


def apply(target, writes, deletes, lock):
    for name, data in writes.items():
        (target / name).parent.mkdir(parents=True, exist_ok=True)
        (target / name).write_bytes(data)
    for name in deletes:
        (target / name).unlink()
    (target / LOCK).write_text(json.dumps(lock, indent=2) + '\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--to', required=True, type=Path, help='root of the receiving repository checkout')
    target = parser.parse_args().to
    try:
        writes, deletes, lock = plan(Path.cwd(), target)
        apply(target, writes, deletes, lock)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f'error: {error}')
    for name in writes:
        print(f'updated {name}')
    for name in deletes:
        print(f'deleted {name}')
    print(f'{LOCK} records {lock["source_commit"]} ({len(lock["files"])} files)')
