"""Compare file-level failures of two `node --test --test-reporter=tap` outputs. Usage: compare_suite.py BASE.tap NOW.tap"""
import re
import sys


def fails(path):
    out = set()
    for line in open(path, encoding='utf-8', errors='replace'):
        m = re.match(r'^not ok \d+ - (.*)$', line.rstrip('\n'))
        if m:
            out.add(m.group(1).replace('\\\\', '\\').replace('/', '\\'))
    return out


base, now = fails(sys.argv[1]), fails(sys.argv[2])
print('baseline failures:', len(base), '| now:', len(now))
print('NEW failures:', sorted(now - base) or 'none')
print('no longer failing / not run:', sorted(base - now) or 'none')
