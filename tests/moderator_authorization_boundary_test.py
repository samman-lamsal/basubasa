"""Offline only. Workspace fixtures; no collector main or database execution."""
import contextlib
import datetime
import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'tools/collect_moderator_catalog_REVIEW_ONLY.py'
spec = importlib.util.spec_from_file_location('boundary_collector', SCRIPT)
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)

class BoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=ROOT / 'evidence', prefix='auth-boundary-')
        self.directory = pathlib.Path(self.temp.name)
        self.path = self.directory / 'approval.json'
        self.approval = dict(approved=True, scope='moderator-catalog-read-only-v1',
            system_identifier=c.SYSTEM_ID, sql_sha256=c.SQL_HASH, preflight_sha256=c.PREFLIGHT_HASH,
            collector_sha256=hashlib.sha256(SCRIPT.read_bytes()).hexdigest(),
            expires_at=(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=10)).isoformat())

    def tearDown(self):
        self.assertTrue(self.directory.resolve().is_relative_to(ROOT))
        self.temp.cleanup()

    def test_duplicate_unknown_and_invalid_fields_refused(self):
        valid = json.dumps(self.approval)
        invalid = [valid[:-1]+',"approved":false}', valid[:-1]+',"reviewer":"self"}',
                   '[]', '{"approved":true}', valid.replace('true', '1', 1),
                   valid.replace('true', 'NaN', 1), b'\xff']
        for data in invalid:
            with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_BINDING_INVALID'):
                c.strict_authorization_json(data if isinstance(data, bytes) else data.encode())

    def test_bounded_regular_snapshot_refuses_oversized_files(self):
        self.path.write_bytes(b'x'*16385)
        with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_FILE_INVALID'):
            c.read_authorization_snapshot(self.path)

    def test_symlinks_and_hardlinks_are_not_authorization(self):
        self.path.write_text(json.dumps(self.approval))
        linked = self.directory / 'linked'
        linked.symlink_to(self.path)
        with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_FILE_INVALID'):
            c.read_authorization_snapshot(linked)
        linked.unlink()
        os.link(self.path, linked)
        with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_FILE_INVALID'):
            c.read_authorization_snapshot(self.path)

    def test_directory_cannot_be_an_approval(self):
        with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_FILE_INVALID'):
            c.read_authorization_snapshot(self.directory)

    def test_invalid_expiry_does_not_consume_approval(self):
        self.approval['expires_at'] = 'invalid'
        self.path.write_text(json.dumps(self.approval))
        with patch.object(c, 'AUTHORIZATION', self.path):
            with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_BINDING_INVALID'):
                c.consume_authorization()
        self.assertFalse(self.path.with_suffix('.consumed').exists())

    def test_failed_marker_flush_blocks_execution_and_retry(self):
        self.path.write_text(json.dumps(self.approval))
        with patch.object(c, 'AUTHORIZATION', self.path):
            with patch.object(c.os, 'fsync', side_effect=OSError('synthetic durability failure')):
                with self.assertRaises(OSError): c.consume_authorization()
            with self.assertRaises(FileExistsError): c.consume_authorization()

    def test_output_publication_uses_same_directory_descriptor(self):
        output = self.directory / 'outcome.json'
        actual_link = os.link
        def link(source, destination, **kwargs):
            self.assertEqual(destination, output.name)
            self.assertNotIn('/', source)
            self.assertEqual(kwargs['src_dir_fd'], kwargs['dst_dir_fd'])
            self.assertIsInstance(kwargs['src_dir_fd'], int)
            self.assertFalse(kwargs['follow_symlinks'])
            return actual_link(source, destination, **kwargs)
        with patch.object(c, 'private_directory', return_value=self.directory.stat()), patch.object(c.os, 'link', link):
            c.write_atomic_outcome(output, {}, None)
        self.assertEqual(json.loads(output.read_text())['acceptance'], 'QUARANTINED')

    def test_execution_fence_still_closed(self):
        self.assertIs(c.COLLECTOR_EXECUTION_RELEASED, False)

    def test_output_directory_replaced_after_validation_refused(self):
        actual = self.directory.stat()
        previous = SimpleNamespace(st_dev=actual.st_dev, st_ino=actual.st_ino+1)
        with patch.object(c, 'private_directory', return_value=previous):
            with self.assertRaisesRegex(RuntimeError, 'OUTPUT_DIRECTORY_CHANGED'):
                c.write_atomic_outcome(self.directory/'outcome.json', {}, None)
        self.assertEqual(list(self.directory.iterdir()), [])

if __name__ == '__main__':
    unittest.main()
