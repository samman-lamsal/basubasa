"""Offline only: synthetic files, catalog responses and process contention."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'tools/collect_moderator_catalog_REVIEW_ONLY.py'
spec = importlib.util.spec_from_file_location('review_fixes_collector', SCRIPT)
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)

class ReviewFixes(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=ROOT / 'evidence', prefix='review-fixes-')
        self.directory = pathlib.Path(self.temp.name)

    def tearDown(self):
        self.assertTrue(self.directory.resolve().is_relative_to(ROOT))
        self.temp.cleanup()

    def test_sql_replacement_cannot_change_executed_snapshot(self):
        p = self.directory / 'query.sql'
        original = b'BEGIN READ ONLY; SELECT 1; ROLLBACK;'
        p.write_bytes(original)
        with patch.object(c, 'SQL', p), patch.object(c, 'SQL_HASH', hashlib.sha256(original).hexdigest()):
            snapshot = c.sql_snapshot()
            p.write_bytes(b'\\! forbidden-client-command')
            with patch.object(c, 'guard', SimpleNamespace(ENV={})), patch.object(c.subprocess, 'run') as run:
                run.return_value = SimpleNamespace(returncode=0, stdout=b'{}')
                c.command(['synthetic-psql'], 'QUERY_FAILED', snapshot)
                self.assertEqual(run.call_args.kwargs['input'], original)
                self.assertFalse(run.call_args.kwargs['text'])
                self.assertNotIn('-f', run.call_args.args[0])

    def test_psql_metacommands_refused_even_with_matching_hash(self):
        p = self.directory / 'query.sql'
        for data in [b'\\! echo forbidden', b'SELECT 1;\x00']:
            p.write_bytes(data)
            with patch.object(c, 'SQL', p), patch.object(c, 'SQL_HASH', hashlib.sha256(data).hexdigest()):
                with self.assertRaises(RuntimeError):
                    c.sql_snapshot()

    def test_preflight_snapshot_ignores_shadow_and_later_replacement(self):
        p = self.directory / 'moderator_catalog_preflight.py'
        source = b'def main():\n print(\'{"status":"snapshot"}\')\n'
        p.write_bytes(source)
        shadow = SimpleNamespace(main=lambda: self.fail('shadow imported'))
        with patch.dict(sys.modules, {'moderator_catalog_preflight': shadow}), patch.object(c, 'PREFLIGHT_HASH', hashlib.sha256(source).hexdigest()):
            module = c.load_preflight_snapshot(p)
            p.write_bytes(b'raise RuntimeError("replacement executed")')
            (self.directory / 'moderator_catalog_preflight.pyc').write_bytes(b'not trusted bytecode')
            self.assertEqual(c.run_preflight_snapshot(module), {'status': 'snapshot'})

    def test_wrong_snapshot_and_symlink_refused(self):
        p = self.directory / 'source'; p.write_bytes(b'x')
        with self.assertRaisesRegex(RuntimeError, 'SOURCE_HASH_MISMATCH'):
            c.verified_snapshot(p, '0' * 64)
        link = self.directory / 'link'; link.symlink_to(p)
        with self.assertRaisesRegex(RuntimeError, 'SYMLINK_SOURCE_REFUSED'):
            c.verified_snapshot(link, hashlib.sha256(b'x').hexdigest())

    def test_external_pid_file_is_in_preflight_empty_allowlist(self):
        # Execute the actual preflight against a synthetic filesystem, never
        # postgres. Stop at the exact external_pid_file configuration check.
        module = c.load_preflight_snapshot(ROOT / 'tools/moderator_catalog_preflight.py')
        mode = stat.S_IFREG | 0o600
        def info(path):
            directory = path in [module.BASE, module.DATA, module.SOCKET]
            binary = path.parent == module.BIN
            return SimpleNamespace(st_mode=(stat.S_IFDIR | 0o700) if directory else mode,
                                   st_uid=0 if binary else 1000)
        def read(path):
            return '18' if path.name == 'PG_VERSION' else ''
        checks = []
        # Return pinned values by using the source allowlist through a trace
        # at the run call: the caller frame contains expected[key].
        def run(args, stage):
            key = args[-1]; checks.append(key)
            if key == 'external_pid_file': return '/outside/forbidden.pid'
            return sys._getframe(1).f_locals['expected'][key]
        with patch.object(module, 'plain_path'), patch.object(module.os, 'getuid', return_value=1000), patch.object(pathlib.Path, 'stat', info), patch.object(pathlib.Path, 'read_text', read), patch.object(pathlib.Path, 'iterdir', return_value=iter([])), patch.object(module.os.path, 'lexists', return_value=False), patch.object(module, 'run', run), contextlib.redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(SystemExit): module.main()
        self.assertIn('external_pid_file', checks)
        self.assertIn('CONFIG_MISMATCH_external_pid_file', output.getvalue())

    def test_approval_policy_blocks_before_any_source_or_lab_access(self):
        with patch.object(sys, 'argv', [str(SCRIPT), '--separately-approved-moderator-read-only-collection']), patch.object(c, 'load_preflight_snapshot', side_effect=AssertionError('must not load')):
            with self.assertRaisesRegex(RuntimeError, 'REVIEW_AND_AUTHORIZATION_POLICY_REQUIRED'):
                c.main()

    def test_private_output_permissions_are_required(self):
        bad = SimpleNamespace(st_mode=stat.S_IFDIR | 0o777, st_uid=os.getuid())
        with patch.object(pathlib.Path, 'is_symlink', return_value=False), patch.object(pathlib.Path, 'stat', return_value=bad):
            with self.assertRaisesRegex(RuntimeError, 'PRIVATE_DIRECTORY_REQUIRED'):
                c.private_directory(self.directory)

    def test_failed_cleanup_quarantines_catalog_and_refuses_overwrite(self):
        p = self.directory / 'outcome.json'
        with patch.object(c, 'private_directory', return_value=self.directory.stat()):
            c.write_atomic_outcome(p, {'cleanup':'MANUAL_REVIEW_REQUIRED', 'collection_status':'COLLECTED_PENDING_INDEPENDENT_REVIEW'}, {'synthetic':'metadata'})
            record = json.loads(p.read_text())
            self.assertIsNone(record['catalog']); self.assertEqual(record['acceptance'], 'QUARANTINED')
            with self.assertRaises(FileExistsError): c.write_atomic_outcome(p, {}, {})

    def test_provenance_failure_leaves_no_partial_published_result(self):
        p = self.directory / 'outcome.json'
        with patch.object(c, 'private_directory', return_value=self.directory.stat()), patch.object(c.os, 'link', side_effect=OSError('synthetic storage failure')):
            with self.assertRaises(OSError): c.write_atomic_outcome(p, {}, {})
        self.assertFalse(p.exists()); self.assertEqual(list(self.directory.iterdir()), [])

    def test_clean_outcome_is_still_pending_review(self):
        p = self.directory / 'outcome.json'
        with patch.object(c, 'private_directory', return_value=self.directory.stat()):
            c.write_atomic_outcome(p, {'cleanup':'STARTED_INSTANCE_STOPPED_DATA_PRESERVED','collection_status':'COLLECTED_PENDING_INDEPENDENT_REVIEW'}, {'synthetic':True})
        record = json.loads(p.read_text())
        self.assertEqual(record['acceptance'],'PENDING_INDEPENDENT_REVIEW')
        self.assertEqual(record['catalog'],{'synthetic':True})

    def test_actual_process_lock_contention_and_release(self):
        # Windows mount mode bits are not ACL evidence. Mock only permission
        # metadata; exercise real flock on a workspace file in two processes.
        import fcntl
        lock = self.directory / '.moderator-catalog.lifecycle.lock'
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            real_fstat = os.fstat
            def permission_metadata(fd):
                info = real_fstat(fd)
                return SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=os.getuid(), st_nlink=info.st_nlink, st_dev=info.st_dev, st_ino=info.st_ino)
            with patch.object(c, 'private_directory', return_value=self.directory.stat()), patch.object(c.os, 'fstat', permission_metadata):
                with self.assertRaisesRegex(RuntimeError, 'LIFECYCLE_ALREADY_LOCKED'):
                    with c.lifecycle_lock(self.directory): self.fail('lock stolen')
                fcntl.flock(fd, fcntl.LOCK_UN)
                with c.lifecycle_lock(self.directory):
                    code = 'import fcntl,os,sys; f=os.open(sys.argv[1],os.O_RDWR);\ntry: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(23)\n'
                    result = subprocess.run([sys.executable,'-I','-B','-c',code,str(lock)],env={},capture_output=True,timeout=10)
                    self.assertEqual(result.returncode,23)
                with c.lifecycle_lock(self.directory): pass
        finally:
            os.close(fd)

if __name__ == '__main__':
    unittest.main()
