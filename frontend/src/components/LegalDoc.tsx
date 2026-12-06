import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LEGAL_TOKENS } from '../lib/legalOperator';

/** Minimal, safe Markdown renderer for Basubasa's own legal drafts (legal_drafts_v1/*.md).
 *  Builds React elements only (no dangerouslySetInnerHTML), so text is always escaped.
 *  Supports: # ## ### headings, paragraphs, - and 1. lists, > notes, | tables, **bold**, `code`, [links](/x),
 *  and highlights [OWNER/LEGAL DECISION REQUIRED…] placeholders so reviewers can see every open decision. */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function inline(text: string, key = ''): ReactNode[] {
  const re = /(\{\{[A-Z_]+\}\}|\[OWNER\/LEGAL DECISION REQUIRED[^\]]*\]|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  const out: ReactNode[] = []; let last = 0; let m: RegExpExecArray | null; let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0]; const k = `${key}-${i++}`;
    if (t.startsWith('{{')) {
      // Operator/contact tokens (Legal Decision #1): configured value, else a highlighted pending placeholder.
      const tok = LEGAL_TOKENS[t.slice(2, -2)];
      out.push(tok?.value ? (tok.value.includes('@') ? <a key={k} href={`mailto:${tok.value}`}>{tok.value}</a> : <span key={k}>{tok.value}</span>)
        : <mark key={k} className="legal-todo" title="Pending legal decision">{tok?.pending ?? t}</mark>);
    }
    else if (t.startsWith('[OWNER/')) out.push(<mark key={k} className="legal-todo" title="Decision pending before publication">{t.slice(1, -1)}</mark>);
    else if (t.startsWith('**')) out.push(<strong key={k}>{inline(t.slice(2, -2), k)}</strong>);
    else if (t.startsWith('`')) out.push(<code key={k}>{t.slice(1, -1)}</code>);
    else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      out.push(href.startsWith('/') || href.startsWith('#')
        ? <Link key={k} to={href}>{inline(label, k)}</Link>
        : /^https:\/\//.test(href) ? <a key={k} href={href} target="_blank" rel="noopener noreferrer">{inline(label, k)}</a> : label);
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function LegalDoc({ source, skipTitle }: { source: string; skipTitle?: boolean }) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = []; let i = 0; let n = 0;
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const k = `b${n++}`;
    let h: RegExpExecArray | null;
    if ((h = /^(#{1,3}) (.*)$/.exec(l))) {
      const level = h[1].length; const text = h[2]; i++;
      if (level === 1) { if (!skipTitle) blocks.push(<h1 key={k} className="title">{inline(text, k)}</h1>); continue; }
      blocks.push(level === 2 ? <h2 key={k} id={slug(text)}>{inline(text, k)}</h2> : <h3 key={k} id={slug(text)}>{inline(text, k)}</h3>);
    } else if (l.startsWith('>')) {
      const buf: string[] = []; while (i < lines.length && lines[i].startsWith('>')) buf.push(lines[i++].replace(/^>\s?/, ''));
      blocks.push(<div key={k} className="note warn small legal-note">{inline(buf.join(' '), k)}</div>);
    } else if (l.startsWith('|')) {
      const rows: string[][] = []; while (i < lines.length && lines[i].startsWith('|')) { if (!/^\|[\s|:-]+\|$/.test(lines[i].trim())) rows.push(cells(lines[i])); i++; }
      const [head, ...body] = rows;
      blocks.push(<div key={k} className="legal-table"><table><thead><tr>{head.map((c, j) => <th key={j}>{inline(c, `${k}h${j}`)}</th>)}</tr></thead>
        <tbody>{body.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j} data-label={head[j]?.replace(/[*`]/g, '')}><span>{inline(c, `${k}r${ri}c${j}`)}</span></td>)}</tr>)}</tbody></table></div>);
    } else if (/^(- |\d+\. )/.test(l)) {
      // One level of nesting: lines indented with two or more spaces then "- " are sub-items of the item above.
      const ordered = /^\d+\. /.test(l); const items: { text: string; subs: string[] }[] = [];
      while (i < lines.length) {
        if (ordered ? /^\d+\. /.test(lines[i]) : lines[i].startsWith('- ')) items.push({ text: lines[i++].replace(/^(- |\d+\. )/, ''), subs: [] });
        else if (items.length && /^ {2,}- /.test(lines[i])) items[items.length - 1].subs.push(lines[i++].replace(/^ +- /, ''));
        else break;
      }
      const Tag = ordered ? 'ol' : 'ul';
      blocks.push(<Tag key={k}>{items.map((t, j) => <li key={j}>{inline(t.text, `${k}-${j}`)}
        {t.subs.length > 0 && <ul>{t.subs.map((s, si) => <li key={si}>{inline(s, `${k}-${j}-${si}`)}</li>)}</ul>}</li>)}</Tag>);
    } else {
      const buf: string[] = []; while (i < lines.length && lines[i].trim() && !/^(#{1,3} |>|\||- |\d+\. )/.test(lines[i])) buf.push(lines[i++]);
      blocks.push(<p key={k}>{inline(buf.join(' '), k)}</p>);
    }
  }
  return <div className="legal-doc">{blocks.map((b, j) => <Fragment key={j}>{b}</Fragment>)}</div>;
}
