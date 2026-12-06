"""Check each locale file covers every key and keeps every {placeholder}."""
import json, re, sys
keys = json.load(open('../scripts/i18n_keys.json', encoding='utf-8'))
ph = lambda s: sorted(re.findall(r'\{[a-z]+\}', s))
for code in sys.argv[1:]:
    d = json.load(open(f'src/i18n/locales/{code}.json', encoding='utf-8'))
    missing = [k for k in keys if k not in d]
    extra = [k for k in d if k not in keys]
    badph = [k for k in keys if k in d and ph(k) != ph(d[k])]
    print(f'{code}: {len(d)} entries, missing {len(missing)}, extra {len(extra)}, placeholder errors {len(badph)}')
    for k in (missing + badph)[:8]: print("   ", k)
