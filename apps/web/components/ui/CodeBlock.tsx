'use client';

import { memo, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { CopyButton } from './CopyButton';
import Link from 'next/link';
import 'highlight.js/styles/github.css';
import { highlightSnippet } from './highlight';
import styles from './code-block.module.css';

interface CodeBlockProps {
  code: string;
  language?: string;
  title?: string;
  showLineNumbers?: boolean;
  maxHeight?: string;
  collapsible?: boolean;
}

export const CodeBlock = memo(function CodeBlock({
  code,
  language = 'plaintext',
  title,
  showLineNumbers = false,
  maxHeight,
  collapsible = false,
}: CodeBlockProps) {
  const source = useRef<HTMLElement>(null);
  const panelId = useId();
  const [expanded, setExpanded] = useState(true);
  const highlighted = useMemo(() => highlightSnippet(code, language), [code, language]);
  const lineCount = showLineNumbers || collapsible ? code.split('\n').length : 0;
  const canCollapse = collapsible && lineCount > 10;
  const label = title || language + ' code';
  return (
    <div className={styles.block} data-code-block="">
      <div className={styles.header}>
        <div className={styles.info}>
          <span>{language}</span>
          {title && <strong>{title}</strong>}
        </div>
        <div className={styles.actions}>
          {canCollapse && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? (
                <ChevronUp size={15} aria-hidden />
              ) : (
                <ChevronDown size={15} aria-hidden />
              )}
              {expanded ? 'Collapse' : 'Expand (' + lineCount + ' lines)'}
            </button>
          )}
          {/* Reset feedback and discard pending callbacks when Studio replaces the output. */}
          <CopyButton key={code} code={code} source={source} label={label} />
        </div>
      </div>
      <div id={panelId} hidden={canCollapse && !expanded}>
        <div className={styles.source} style={{ maxHeight }}>
          {showLineNumbers && (
            <span aria-hidden className={styles.numbers}>
              {Array.from({ length: lineCount }, (_, i) => i + 1).join('\n')}
            </span>
          )}
          <pre>
            {highlighted === null ? (
              <code ref={source} className="hljs language-plaintext">
                {code}
              </code>
            ) : (
              <code
                ref={source}
                className={'hljs language-' + language}
                dangerouslySetInnerHTML={{ __html: highlighted }}
              />
            )}
          </pre>
        </div>
      </div>
    </div>
  );
});

interface BreadcrumbItem {
  label: string;
  href?: string;
}

interface BreadcrumbsProps {
  items: BreadcrumbItem[];
}

export function Breadcrumbs({ items }: BreadcrumbsProps) {
  return (
    <nav
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        marginBottom: '1.5rem',
        fontSize: '0.8rem',
        fontFamily: 'var(--font-mono)',
      }}
      aria-label="Breadcrumb"
    >
      {items.map((item, index) => {
        const isLast = index === items.length - 1;
        return (
          <span
            key={index}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            {index > 0 && <span style={{ color: 'var(--text-muted)' }}>/</span>}
            {item.href && !isLast ? (
              <Link
                href={item.href}
                style={{
                  color: 'var(--text-secondary)',
                  textDecoration: 'none',
                  transition: 'color 0.2s',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = 'var(--neo-green)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = 'var(--text-secondary)';
                }}
              >
                {item.label}
              </Link>
            ) : (
              <span
                style={{
                  color: isLast ? 'var(--text-primary)' : 'var(--text-secondary)',
                  fontWeight: isLast ? 600 : 400,
                }}
              >
                {item.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}
