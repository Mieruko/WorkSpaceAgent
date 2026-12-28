import { Fragment, type ReactNode } from 'react'
import './markdown.css'

/** Turns [[slug]] / [[slug|label]] into note chips (shared memory); without it they stay plain text. */
export interface WikiLinks {
  exists: (slug: string) => boolean
  open: (slug: string) => void
}

/**
 * A deliberately small markdown renderer for agent replies: paragraphs, headings, lists, fenced code,
 * inline code, bold, italics, links and, given `wiki`, [[note]] links. It builds React nodes, so model output
 * is never parsed as HTML.
 */
export function Markdown({
  text,
  wiki,
  headingId
}: {
  text: string
  wiki?: WikiLinks
  /** Gives each heading an id, e.g. for a table of contents. */
  headingId?: (text: string) => string
}): JSX.Element {
  return <div className="markdown">{blocks(text, wiki, headingId)}</div>
}

type Block =
  | { kind: 'code'; lang: string; body: string }
  | { kind: 'heading'; text: string; level: number }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'para'; text: string }

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  // This parser receives individual lines. React escapes the text of every visible line.
  const comment = (line: string): boolean => {
    const value = line.trim()
    return value.length >= 7 && value.startsWith('<!--') && value.endsWith('-->')
  }
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++])
      i++
      out.push({ kind: 'code', lang: fence[2], body: body.join('\n') })
      continue
    }
    if (!line.trim() || comment(line)) {
      i++
      continue
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      out.push({ kind: 'heading', text: heading[2], level: heading[1].length })
      i++
      continue
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+/
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line)
      const items: string[] = []
      while (i < lines.length && lines[i].trim()) {
        if (comment(lines[i])) { i++; continue }
        if (bullet.test(lines[i])) items.push(lines[i].replace(bullet, ''))
        else if (items.length) items[items.length - 1] += ' ' + lines[i].trim()
        i++
      }
      out.push({ kind: 'list', ordered, items })
      continue
    }
    if (line.startsWith('>')) {
      const body: string[] = []
      while (i < lines.length && lines[i].startsWith('>')) body.push(lines[i++].replace(/^>\s?/, ''))
      out.push({ kind: 'quote', text: body.join(' ') })
      continue
    }
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !comment(lines[i]) &&
      !/^\s*(```|~~~)/.test(lines[i]) &&
      !/^#{1,6}\s/.test(lines[i]) &&
      !bullet.test(lines[i])
    )
      para.push(lines[i++])
    out.push({ kind: 'para', text: para.join('\n') })
  }
  return out
}

function blocks(src: string, wiki?: WikiLinks, headingId?: (text: string) => string): ReactNode[] {
  return parse(src).map((b, k) => {
    switch (b.kind) {
      case 'code':
        return (
          <pre key={k} className="markdown__code" data-lang={b.lang || undefined}>
            <code>{b.body}</code>
          </pre>
        )
      case 'heading':
        return (
          <p key={k} className="markdown__heading" data-level={b.level} id={headingId?.(b.text)}>
            {inline(b.text, wiki)}
          </p>
        )
      case 'list': {
        const List = b.ordered ? 'ol' : 'ul'
        return (
          <List key={k}>
            {b.items.map((item, j) => (
              <li key={j}>{inline(item, wiki)}</li>
            ))}
          </List>
        )
      }
      case 'quote':
        return <blockquote key={k}>{inline(b.text, wiki)}</blockquote>
      default:
        return (
          <p key={k}>
            {b.text.split('\n').map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l, wiki)}
              </Fragment>
            ))}
          </p>
        )
    }
  })
}

// Underscore emphasis is left out on purpose: it would mangle snake_case identifiers.
const INLINE =
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[\[([^\[\]|\n]{1,100})(?:\|([^\[\]\n]{0,200}))?\]\])|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/

function inline(text: string, wiki?: WikiLinks): ReactNode[] {
  const out: ReactNode[] = []
  let rest = text
  let key = 0
  while (rest) {
    const m = INLINE.exec(rest)
    if (!m) {
      out.push(rest)
      break
    }
    if (m.index > 0) out.push(rest.slice(0, m.index))
    const [token] = m
    if (m[1]) out.push(<code key={key++}>{token.slice(1, -1)}</code>)
    else if (m[2]) out.push(<strong key={key++}>{inline(token.slice(2, -2), wiki)}</strong>)
    else if (m[3]) out.push(<em key={key++}>{inline(token.slice(1, -1), wiki)}</em>)
    else if (m[4]) {
      const slug = m[5].trim()
      const label = m[6]?.trim() || slug
      if (!wiki) out.push(label)
      else {
        const exists = wiki.exists(slug)
        out.push(
          <button
            key={key++}
            type="button"
            className={`md-wiki${exists ? '' : ' md-wiki--missing'}`}
            title={exists ? `Open ${slug}` : `No note "${slug}" yet. Click to create it`}
            onClick={() => wiki.open(slug)}
          >
            {label}
          </button>
        )
      }
    } else {
      const label = token.slice(1, token.indexOf(']'))
      out.push(
        <a key={key++} href={m[8]} target="_blank" rel="noreferrer">
          {label}
        </a>
      )
    }
    rest = rest.slice(m.index + token.length)
  }
  return out
}
