"""Wrap exact English UI strings in t("...") for one file. Usage (from frontend/):
   python ../scripts/i18n_wrap.py <file> <spec.json>
spec: {"text": [...], "attrs": [...], "raw": [[old, new], ...]}
 - text: JSX text nodes: >TEXT< becomes >{t("TEXT")}<
 - attrs: placeholder/aria-label/title/label="TEXT" become ={t("TEXT")}
 - raw: exact replacements (each must occur at least once)
Adds `import { t } from '<rel>/i18n';` if missing. Prints anything not found (nothing is silently skipped)."""
import json, os, re, sys
path, spec = sys.argv[1], json.load(open(sys.argv[2], encoding='utf-8'))
s = open(path, encoding='utf-8').read(); missing = []
q = lambda x: json.dumps(x, ensure_ascii=False)
for txt in spec.get('text', []):
    a = '>' + txt + '<'
    if a not in s: missing.append('text: ' + txt); continue
    s = s.replace(a, '>{t(' + q(txt) + ')}<')
for txt in spec.get('attrs', []):
    hit = False
    for attr in ('placeholder', 'aria-label', 'title', 'label', 'eyebrow', 'lede', 'text', 'sub'):
        a = f'{attr}="{txt}"'
        if a in s: s = s.replace(a, f'{attr}={{t({q(txt)})}}'); hit = True
    if not hit: missing.append('attr: ' + txt)
for txt in spec.get('quoted', []):
    hit = False
    for qa in ("'", '"'):
        a = qa + txt + qa
        # never re-wrap an already wrapped t("...") literal
        pat = re.compile(r'(?<!t\()' + re.escape(a))
        if pat.search(s): s = pat.sub(lambda m: 't(' + q(txt) + ')', s); hit = True
    if not hit: missing.append('quoted: ' + txt)
for old, new in spec.get('raw', []):
    if old not in s: missing.append('raw: ' + old[:70]); continue
    s = s.replace(old, new)
if "from '../i18n'" not in s and "from './i18n'" not in s and "from '../../i18n'" not in s:
    depth = os.path.relpath(os.path.dirname(os.path.abspath(path)), os.path.abspath('src')).count(os.sep) + (0 if os.path.dirname(os.path.abspath(path)) == os.path.abspath('src') else 1)
    rel = './i18n' if depth == 0 else '../' * depth + 'i18n'
    lines = s.split('\n'); i = max(n for n, l in enumerate(lines) if l.startswith('import ')) + 1
    lines.insert(i, f"import {{ t }} from '{rel}';"); s = '\n'.join(lines)
open(path, 'w', encoding='utf-8', newline='\n').write(s)
print(f'{path}: done' + ('' if not missing else '  MISSING -> ' + ' | '.join(missing)))
