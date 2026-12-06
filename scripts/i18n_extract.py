"""Collect every t("...") source string used in src/ into scripts/i18n_keys.json (sorted). Run from frontend/."""
import glob
import json
import re

PATTERN = re.compile(r"""\b(?:t|tr)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')""")

keys = set()
for p in glob.glob('src/**/*.ts*', recursive=True):
    s = open(p, encoding='utf-8').read()
    for m in PATTERN.finditer(s):
        lit = m.group(1)
        keys.add(json.loads(lit) if lit[0] == '"' else lit[1:-1].replace("\\'", "'"))
keys = sorted(keys)
json.dump(keys, open('../scripts/i18n_keys.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=0)
print(len(keys), 'keys,', sum(len(k) for k in keys), 'characters')
