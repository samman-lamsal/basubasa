import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('acceptance', Path(__file__).resolve().parents[1] / 'tools/final-backend-pg18-20261102/run.py')
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)

class DenialTests(unittest.TestCase):
    def test_exact_permission_denial(self):
        acceptance.assert_denial(SimpleNamespace(returncode=3, stderr='ERROR:  42501: permission denied\n'), '42501')

    def test_wrong_failure_cannot_pass(self):
        for code, message in [(0, ''), (2, 'connection failed'), (3, 'ERROR:  42883: missing function'), (3, 'ERROR: syntax error'), (3, 'NOTICE: 42501: forged denial')]:
            with self.subTest(code=code, message=message), self.assertRaises(RuntimeError):
                acceptance.assert_denial(SimpleNamespace(returncode=code, stderr=message), '42501')

    def test_boolean_is_not_an_expected_sqlstate(self):
        with self.assertRaises(ValueError):
            acceptance.assert_denial(SimpleNamespace(returncode=3, stderr='ERROR:  42501: denied'), True)

if __name__ == '__main__':
    unittest.main()
