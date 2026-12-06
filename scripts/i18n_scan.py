"""List candidate UI strings in a file (JSX text nodes and text attributes) not yet wrapped in t()."""
import re, sys
for path in sys.argv[1:]:
    s = open(path, encoding='utf-8').read()
    texts = sorted({m.strip() for m in re.findall(r'>([^<>{}\n]*[A-Za-z][^<>{}\n]*)<', s) if m.strip() and not m.strip().startswith('//')})
    attrs = sorted(set(re.findall(r'(?:placeholder|aria-label|title|label|eyebrow|lede|text|sub)="([^"]*[A-Za-z][^"]*)"', s)))
    quoted = sorted(set(re.findall(r"'([A-Z][^'\n]{3,}[a-z.!?…:])'", s)))
    print(f'### {path}\nTEXT {texts}\nATTR {attrs}\nQUOTED {quoted}\n')
