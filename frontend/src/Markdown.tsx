import type { ReactNode } from 'react'
import { useState } from 'react'
import { Icon } from './Icon'

function safeHttpUrl(href: string): string | null {
  try {
    const url = new URL(href)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

function InlineMarkdown({ value }: { value: string }) {
  const pattern = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*]+\*|_[^_]+_|\[[^\]]+\]\([^)]+\))/g
  const nodes: ReactNode[] = []
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = pattern.exec(value))) {
    if (match.index > cursor) nodes.push(value.slice(cursor, match.index))
    const token = match[0]
    const key = `${match.index}-${token}`
    if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('`')) {
      nodes.push(<code className="inline-code" key={key}>{token.slice(1, -1)}</code>)
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      const href = link ? safeHttpUrl(link[2]) : null
      nodes.push(href && link ? (
        <a href={href} key={key} target="_blank" rel="noreferrer">{link[1]}</a>
      ) : token)
    } else {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    }
    cursor = match.index + token.length
  }
  if (cursor < value.length) nodes.push(value.slice(cursor))
  return <>{nodes}</>
}

function isTableDivider(line: string) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

function tableCells(line: string) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
}

function startsBlock(lines: string[], index: number) {
  const line = lines[index]
  return /^\s{0,3}(#{1,3})\s/.test(line)
    || /^\s*[-*+]\s+/.test(line)
    || /^\s*\d+\.\s+/.test(line)
    || (line.trim().startsWith('|') && lines[index + 1] && isTableDivider(lines[index + 1]))
}

export function Markdown({ value, onCopy }: { value: string; onCopy: (text: string) => void }) {
  const [copied, setCopied] = useState(false)
  const lines = value.split('\n')
  const blocks: ReactNode[] = []
  let index = 0
  let blockKey = 0

  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index += 1
      continue
    }

    if (/^\s*```/.test(line)) {
      const language = line.trim().slice(3).trim()
      const codeLines: string[] = []
      index += 1
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        codeLines.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      const code = codeLines.join('\n')
      const key = `code-${blockKey++}`
      blocks.push(
        <div className="code-block" key={key}>
          <div className="code-block-header">
            <span>{language || 'code'}</span>
            <button className="code-copy" type="button" onClick={async () => {
              try {
                await navigator.clipboard.writeText(code)
                setCopied(true)
                window.setTimeout(() => setCopied(false), 1500)
              } catch {
                onCopy('Clipboard access is unavailable. Select the code to copy it.')
              }
            }}>
              <Icon name="copy" size={14} /> Copy code
            </button>
          </div>
          <pre><code>{code}</code></pre>
        </div>,
      )
      continue
    }

    if (/^\s{0,3}#{1,3}\s/.test(line)) {
      const heading = /^\s{0,3}(#{1,3})\s+(.*)$/.exec(line)!
      const Tag = `h${heading[1].length}` as 'h1' | 'h2' | 'h3'
      blocks.push(<Tag key={`heading-${blockKey++}`}><InlineMarkdown value={heading[2]} /></Tag>)
      index += 1
      continue
    }

    const listMatch = /^\s*([-*+] |\d+\. )/.exec(line)
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[1])
      const ListTag = ordered ? 'ol' : 'ul'
      const items: ReactNode[] = []
      while (index < lines.length) {
        const item = /^\s*(?:[-*+] |\d+\. )(.*)$/.exec(lines[index])
        if (!item) break
        items.push(<li key={`${index}-${item[1]}`}><InlineMarkdown value={item[1]} /></li>)
        index += 1
      }
      blocks.push(<ListTag key={`list-${blockKey++}`}>{items}</ListTag>)
      continue
    }

    if (line.trim().startsWith('|') && lines[index + 1] && isTableDivider(lines[index + 1])) {
      const headers = tableCells(line)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        rows.push(tableCells(lines[index]))
        index += 1
      }
      blocks.push(
        <div className="table-wrap" key={`table-${blockKey++}`}>
          <table>
            <thead><tr>{headers.map((cell, cellIndex) => <th key={`${cellIndex}-${cell}`}><InlineMarkdown value={cell} /></th>)}</tr></thead>
            <tbody>{rows.map((row, rowIndex) => (
              <tr key={`row-${rowIndex}`}>
                {headers.map((_, cellIndex) => <td key={`${rowIndex}-${cellIndex}`}><InlineMarkdown value={row[cellIndex] ?? ''} /></td>)}
              </tr>
            ))}</tbody>
          </table>
        </div>,
      )
      continue
    }

    const paragraph = [line]
    index += 1
    while (index < lines.length && lines[index].trim() && !startsBlock(lines, index) && !/^\s*```/.test(lines[index])) {
      paragraph.push(lines[index])
      index += 1
    }
    blocks.push(<p key={`paragraph-${blockKey++}`}><InlineMarkdown value={paragraph.join('\n')} /></p>)
  }

  return (
    <div className="markdown-body" data-testid="assistant-content">
      {blocks.length ? blocks : <p>{value}</p>}
      <span className="sr-only" aria-live="polite">{copied ? 'Code copied' : ''}</span>
    </div>
  )
}
