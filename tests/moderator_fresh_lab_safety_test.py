"""Offline checks of fresh-cluster boundary; no database processes."""
import importlib.util
import pathlib
import unittest
from unittest.mock import patch
ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('fresh_lab',ROOT/'tools/run_moderator_fresh_pg.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class Safety(unittest.TestCase):
    def test_existing_lab_and_workspace_are_not_disposable_targets(self):
        for path in [ROOT,pathlib.Path('/home/samman/basubasa-security-lab-ghjHddEn'),pathlib.Path('/tmp'),pathlib.Path('/tmp/unrelated')]:
            self.assertFalse(m.owned_directory(path))
    def test_launch_requires_exact_explicit_mode(self):
        with patch.object(m.sys,'argv',['runner']),patch.object(m,'verified_inputs',side_effect=AssertionError('must not inspect or run')):
            with self.assertRaisesRegex(RuntimeError,'EXPLICIT_FRESH_CLUSTER_MODE_REQUIRED'): m.main()
    def test_current_source_pins_match(self):
        pins=m.verified_inputs()
        self.assertIn('tools/run_moderator_fresh_pg.py',pins['sources'])
        self.assertIn('backend/routes/mediaReview.js',pins['sources'])
    def test_no_existing_cluster_or_historical_collector_invocation(self):
        source=(ROOT/'tools/run_moderator_fresh_pg.py').read_text()
        self.assertIn("tempfile.mkdtemp(prefix=PREFIX, dir='/tmp')",source)
        self.assertIn("listen_addresses=''",source)
        self.assertIn("'--auth-host=reject'",source)
        self.assertNotIn('collect_moderator_catalog_REVIEW_ONLY',source)
        self.assertNotIn('basubasa-security-lab-ghjHddEn',source)

if __name__=='__main__':unittest.main()
