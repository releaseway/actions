"""Shared-file sync copies from a committed releaseway/actions checkout and never overwrites unknown edits."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SYNC = Path(__file__).resolve().parents[1] / 'scripts/sync-shared.py'
VERIFY = Path(__file__).resolve().parents[1] / 'scripts/verify-shared.py'
LOCK = 'scripts/shared.lock.json'


class SharedSyncTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.source = Path(self.temp.name, 'source')
        self.target = Path(self.temp.name, 'target')
        for root in (self.source, self.target):
            root.mkdir()
            self.git(root, 'init', '-q', '-b', 'main')
            for name, value in [('user.name', 'test'), ('user.email', 'test@example.invalid'),
                                ('commit.gpgsign', 'false'), ('core.hooksPath', '/dev/null')]:
                self.git(root, 'config', name, value)
        self.write(self.source, 'scripts/a.py', 'a = 1\n')
        self.write(self.source, '.github/workflows/tag.yml', 'name: tag\n')
        self.write(self.source, 'scripts/local.py', 'not shared\n')
        self.manifest(['.github/workflows/tag.yml', 'scripts/a.py'])

    def tearDown(self):
        self.temp.cleanup()

    def env(self):
        return {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}

    def git(self, root, *args):
        return subprocess.check_output(['git', '-C', str(root), *args], stderr=subprocess.DEVNULL, text=True,
                                       env=self.env()).strip()

    def write(self, root, name, text):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)

    def manifest(self, files):
        self.write(self.source, 'scripts/shared-manifest.json', json.dumps(dict(files=files)))
        self.git(self.source, 'add', '-A')
        self.git(self.source, 'commit', '-q', '-m', 'fixture')

    def run_script(self, script, cwd, *args):
        return subprocess.run([sys.executable, str(script), *args], cwd=cwd, env=self.env(), capture_output=True, text=True)

    def sync(self, target=None):
        return self.run_script(SYNC, self.source, '--to', str(target or self.target))

    def test_requires_explicit_target(self):
        result = self.run_script(SYNC, self.source)
        self.assertEqual(result.returncode, 2)
        self.assertIn('--to', result.stderr)

    def test_copies_manifest_files_and_records_source_commit(self):
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.target / 'scripts/a.py').read_text(), 'a = 1\n')
        self.assertEqual((self.target / '.github/workflows/tag.yml').read_text(), 'name: tag\n')
        self.assertFalse((self.target / 'scripts/local.py').exists())
        lock = json.loads((self.target / LOCK).read_text())
        self.assertEqual(lock['source_commit'], self.git(self.source, 'rev-parse', 'HEAD'))
        self.assertEqual(sorted(lock['files']), ['.github/workflows/tag.yml', 'scripts/a.py'])
        self.assertEqual(self.run_script(VERIFY, self.target).returncode, 0)
        self.assertEqual(self.sync().returncode, 0)

    def test_one_byte_change_in_copy_fails_verification_and_blocks_sync(self):
        self.assertEqual(self.sync().returncode, 0)
        self.write(self.target, 'scripts/a.py', 'a = 2\n')
        verified = self.run_script(VERIFY, self.target)
        self.assertEqual(verified.returncode, 1)
        self.assertIn('scripts/a.py', verified.stderr)
        result = self.sync()
        self.assertEqual(result.returncode, 1)
        self.assertIn('scripts/a.py', result.stderr)
        self.assertEqual((self.target / 'scripts/a.py').read_text(), 'a = 2\n')

    def test_first_sync_reports_existing_differences_without_changes(self):
        self.write(self.target, 'scripts/a.py', 'a = 0\n')
        result = self.sync()
        self.assertEqual(result.returncode, 1)
        self.assertIn('nothing was changed', result.stderr)
        self.assertIn('scripts/a.py', result.stderr)
        self.assertEqual((self.target / 'scripts/a.py').read_text(), 'a = 0\n')
        self.assertFalse((self.target / '.github/workflows/tag.yml').exists())
        self.assertFalse((self.target / LOCK).exists())

    def test_first_sync_accepts_identical_existing_files(self):
        self.write(self.target, 'scripts/a.py', 'a = 1\n')
        self.assertEqual(self.sync().returncode, 0)

    def test_updates_and_deletes_files_recorded_by_previous_lock(self):
        self.assertEqual(self.sync().returncode, 0)
        self.write(self.target, 'scripts/own.py', 'target only\n')
        self.write(self.source, 'scripts/a.py', 'a = 3\n')
        self.manifest(['scripts/a.py'])
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('deleted .github/workflows/tag.yml', result.stdout)
        self.assertFalse((self.target / '.github/workflows/tag.yml').exists())
        self.assertEqual((self.target / 'scripts/a.py').read_text(), 'a = 3\n')
        self.assertEqual((self.target / 'scripts/own.py').read_text(), 'target only\n')
        self.assertEqual(list(json.loads((self.target / LOCK).read_text())['files']), ['scripts/a.py'])

    def test_refuses_to_delete_an_edited_file_dropped_from_the_manifest(self):
        self.assertEqual(self.sync().returncode, 0)
        self.write(self.target, '.github/workflows/tag.yml', 'name: edited\n')
        self.manifest(['scripts/a.py'])
        result = self.sync()
        self.assertEqual(result.returncode, 1)
        self.assertIn('.github/workflows/tag.yml', result.stderr)
        self.assertEqual((self.target / '.github/workflows/tag.yml').read_text(), 'name: edited\n')

    def test_refuses_links_and_non_files_that_could_redirect_writes(self):
        outside = Path(self.temp.name, 'outside')
        outside.mkdir()
        (outside / 'a.py').write_text('a = 1\n')
        (self.target / 'scripts').mkdir()
        (self.target / 'scripts/a.py').symlink_to(outside / 'a.py')
        self.assertIn('scripts/a.py', self.sync().stderr)
        (self.target / 'scripts/a.py').unlink()
        (self.target / '.github').symlink_to(outside)
        self.assertIn('.github/workflows/tag.yml', self.sync().stderr)
        (self.target / '.github').unlink()
        (self.target / 'scripts/a.py').mkdir()
        self.assertIn('scripts/a.py', self.sync().stderr)
        self.assertEqual(sorted(path.name for path in outside.iterdir()), ['a.py'])
        self.assertFalse((self.target / '.github').exists())
        self.assertFalse((self.target / LOCK).exists())

    def test_rejects_malformed_target_lock(self):
        self.write(self.target, LOCK, '[]')
        result = self.sync()
        self.assertEqual(result.returncode, 1)
        self.assertIn('JSON object', result.stderr)
        self.write(self.target, LOCK, json.dumps(dict(source_commit='a' * 40, files={'.git/HEAD': '0' * 64})))
        self.assertIn('unsafe', self.sync().stderr)
        self.assertFalse((self.target / 'scripts/a.py').exists())

    def test_refuses_uncommitted_source_and_invalid_targets(self):
        self.write(self.source, 'scripts/a.py', 'a = 4\n')
        self.assertIn('commit the shared files', self.sync().stderr)
        self.git(self.source, 'checkout', '--', 'scripts/a.py')
        self.write(self.source, '.gitignore', 'scripts/ignored.py\n')
        self.write(self.source, 'scripts/ignored.py', 'never committed\n')
        self.manifest(['scripts/a.py', 'scripts/ignored.py'])
        self.assertIn('commit the shared files', self.sync().stderr)
        self.manifest(['scripts/a.py'])
        self.assertIn('not releaseway/actions', self.sync(self.source).stderr)
        self.write(self.target, 'scripts/shared-manifest.json', '{"files": []}')
        self.assertIn('not releaseway/actions', self.sync().stderr)
        (self.target / 'scripts/shared-manifest.json').unlink()
        plain = Path(self.temp.name, 'plain')
        plain.mkdir()
        self.assertIn('root of a Git checkout', self.sync(plain).stderr)
        self.assertFalse((self.target / LOCK).exists())


if __name__ == '__main__':
    unittest.main()
