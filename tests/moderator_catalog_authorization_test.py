"""Offline authorization tests. Never runs preflight, subprocess or PostgreSQL."""
import datetime
import hashlib
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'tools/collect_moderator_catalog_REVIEW_ONLY.py'
spec = importlib.util.spec_from_file_location('collector_test', SCRIPT)
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

class AuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='moderator-auth-', dir=ROOT / 'evidence')
        self.directory = pathlib.Path(self.temp.name).resolve()
        self.assertTrue(self.directory.is_relative_to(ROOT))
        collector.AUTHORIZATION = self.directory / 'authorization.json'
        collector.command = lambda *a, **k: self.fail('Subprocess forbidden in offline test')
        self.approval = {
            'approved': True, 'scope': 'moderator-catalog-read-only-v1',
            'system_identifier': collector.SYSTEM_ID, 'sql_sha256': collector.SQL_HASH,
            'collector_sha256': hashlib.sha256(SCRIPT.read_bytes()).hexdigest(),
            'preflight_sha256': hashlib.sha256((ROOT / 'tools/moderator_catalog_preflight.py').read_bytes()).hexdigest(),
            'expires_at': (datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=10)).isoformat()
        }

    def tearDown(self):
        self.assertTrue(self.directory.resolve().is_relative_to(ROOT))
        self.assertFalse(self.directory.is_symlink())
        self.temp.cleanup()

    def save(self):
        collector.AUTHORIZATION.write_text(json.dumps(self.approval))

    def test_missing_authorization_refused(self):
        with self.assertRaisesRegex(RuntimeError, 'INDEPENDENT_AUTHORIZATION_REQUIRED'):
            collector.consume_authorization()

    def test_valid_authorization_single_use(self):
        self.save()
        collector.consume_authorization()
        with self.assertRaises(FileExistsError):
            collector.consume_authorization()

    def test_wrong_binding_refused_before_consumption(self):
        for key in ['scope','system_identifier','sql_sha256','collector_sha256','preflight_sha256','approved']:
            original=self.approval[key]
            self.approval[key]=False if key=='approved' else 'incorrect'
            self.save()
            with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_BINDING_INVALID'):
                collector.consume_authorization()
            self.assertFalse(collector.AUTHORIZATION.with_suffix('.consumed').exists())
            self.approval[key]=original

    def test_expired_and_overlong_authorizations_refused(self):
        for delta in [-1,7200]:
            self.approval['expires_at']=(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(seconds=delta)).isoformat()
            self.save()
            with self.assertRaisesRegex(RuntimeError, 'AUTHORIZATION_BINDING_INVALID'):
                collector.consume_authorization()

    def test_no_execution_without_explicit_flag(self):
        previous=sys.argv
        sys.argv=[str(SCRIPT)]
        try:
            with self.assertRaisesRegex(RuntimeError, 'EXPLICIT_APPROVAL_REQUIRED'):
                collector.main()
        finally:
            sys.argv=previous

    def test_sql_hash_and_preflight_pin_match(self):
        sql=ROOT / 'review_proposals/moderator_catalog_metadata_20261022.sql'
        self.assertEqual(hashlib.sha256(sql.read_bytes()).hexdigest(),collector.SQL_HASH)
        self.assertEqual(self.approval['preflight_sha256'],collector.PREFLIGHT_HASH)
        text=sql.read_text()
        self.assertIn('BEGIN READ ONLY;',text)
        self.assertIn('ROLLBACK;',text)
        self.assertNotIn('FROM public.',text)

    def test_query_covers_public_delivery_dependencies_and_absence(self):
        sql=(ROOT / 'review_proposals/moderator_catalog_metadata_20261022.sql').read_text()
        for name in ['accounts','sessions','media_assets','media_delivery_reviews','media_safety_jobs',
                     'normal_profiles','posts','anonymous_aliases','reels','follows','blocks',
                     'basubasa_reel_audio_cases']:
            self.assertIn("('"+name+"')",sql)
        self.assertIn("'coverage_version',2",sql)
        self.assertIn('LEFT JOIN targets c ON c.relname=q.name',sql)
        self.assertIn("'present',c.oid IS NOT NULL",sql)
        self.assertIn("'kind',c.relkind",sql)

    def test_query_collects_schema_privileges_without_exporting_rows(self):
        sql=(ROOT / 'review_proposals/moderator_catalog_metadata_20261022.sql').read_text()
        self.assertIn("has_schema_privilege(r.oid,n.oid,'USAGE')",sql)
        self.assertIn("has_schema_privilege(r.oid,n.oid,'CREATE')",sql)
        self.assertIn('a.attnum>0 AND NOT a.attisdropped',sql)
        for forbidden in ['pg_authid','rolpassword','FROM public.','JOIN public.']:
            self.assertNotIn(forbidden,sql)

    def test_authorization_marker_binds_exact_validated_snapshot(self):
        self.save()
        original=collector.AUTHORIZATION.read_bytes()
        read_bytes=collector.read_authorization_snapshot
        reads=[]
        def replace_after_read(path):
            data=read_bytes(path)
            if path==collector.AUTHORIZATION:
                reads.append(path)
                path.write_text('{"approved": false}')
            return data
        with patch.object(collector,'read_authorization_snapshot',replace_after_read):
            collector.consume_authorization()
        self.assertEqual(len(reads),1)
        self.assertEqual(collector.AUTHORIZATION.with_suffix('.consumed').read_text().strip(),
                         hashlib.sha256(original).hexdigest())

    def test_provenance_distinguishes_source_sql_and_preflight(self):
        report=collector.initial_report()
        self.assertEqual(report['collector_sha256'],hashlib.sha256(SCRIPT.read_bytes()).hexdigest())
        self.assertEqual(report['sql_sha256'],collector.SQL_HASH)
        self.assertEqual(report['preflight_sha256'],self.approval['preflight_sha256'])
        self.assertFalse(report['independently_reviewed'])
        self.assertEqual(report['collection_status'],'NOT_COMPLETED')

    def test_cleanup_path_rejection_cannot_bypass_manual_review(self):
        self.cleanup_fixture()
        def reject_path(path):
            raise SystemExit(1)
        collector.guard.plain_path=reject_path
        self.assertEqual(collector.cleanup_started_lab(True,'12345','synthetic-pgctl'),
                         'MANUAL_REVIEW_REQUIRED')
        self.assertEqual(self.calls,[])
        self.assertTrue(self.pid_file.exists())

    def cleanup_fixture(self):
        collector.guard = SimpleNamespace(DATA=self.directory, SOCKET=self.directory,
                                          plain_path=lambda path: None)
        self.pid_file = self.directory / 'postmaster.pid'
        self.pid_file.write_text('12345\n')
        self.calls = []
        def fake_stop(arguments, stage, **kwargs):
            self.calls.append((arguments, stage))
            self.pid_file.unlink()
        collector.command = fake_stop

    def test_uncertain_start_never_claims_clean_or_stops_unknown_pid(self):
        self.cleanup_fixture()
        for pid in [None, '', '0', '1', 'invalid']:
            self.assertEqual(collector.cleanup_started_lab(True, pid, 'synthetic-pgctl'),
                             'MANUAL_REVIEW_REQUIRED')
        self.assertEqual(self.calls, [])
        self.assertTrue(self.pid_file.exists())

    def test_no_start_never_stops(self):
        self.cleanup_fixture()
        self.assertEqual(collector.cleanup_started_lab(False, None, 'synthetic-pgctl'),
                         'NOT_STARTED')
        self.assertEqual(self.calls, [])

    def test_changed_pid_refuses_stop(self):
        self.cleanup_fixture()
        self.assertEqual(collector.cleanup_started_lab(True, '54321', 'synthetic-pgctl'),
                         'MANUAL_REVIEW_REQUIRED')
        self.assertEqual(self.calls, [])

    def test_confirmed_instance_stop_and_metadata_cleanup(self):
        self.cleanup_fixture()
        self.assertEqual(collector.cleanup_started_lab(True, '12345', 'synthetic-pgctl'),
                         'STARTED_INSTANCE_STOPPED_DATA_PRESERVED')
        self.assertEqual(self.calls, [(['synthetic-pgctl', '-D', str(self.directory),
                                      '-m', 'fast', '-w', '-t', '30', 'stop'],
                                     'OWNED_LAB_STOP_FAILED')])

    def test_stop_failure_and_residual_socket_require_review(self):
        self.cleanup_fixture()
        def failed_stop(*args, **kwargs):
            raise RuntimeError('synthetic private diagnostic must not escape')
        collector.command = failed_stop
        self.assertEqual(collector.cleanup_started_lab(True, '12345', 'synthetic-pgctl'),
                         'MANUAL_REVIEW_REQUIRED')
        self.cleanup_fixture()
        (self.directory / '.s.PGSQL.58447').write_text('synthetic')
        self.assertEqual(collector.cleanup_started_lab(True, '12345', 'synthetic-pgctl'),
                         'MANUAL_REVIEW_REQUIRED')

if __name__=='__main__':
    unittest.main()
