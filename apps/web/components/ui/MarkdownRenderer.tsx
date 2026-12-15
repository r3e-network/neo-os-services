import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSlug from 'rehype-slug';
import { CodeBlock } from './CodeBlock';
import { publicDocSlugs } from '@/lib/docs-navigation';

const articles = new Set(publicDocSlugs());

function documentLink(href?: string) {
  const match = href?.match(/^(?:\.\/)?([A-Za-z0-9_-]+)\.md(#.*)?$/);
  return match && articles.has(match[1]) ? '/docs/r/' + match[1] + (match[2] ?? '') : href;
}

interface MarkdownRendererProps {
  content: string;
}

export function MarkdownRenderer({ content }: MarkdownRendererProps) {
  return (
    <div className="fade-in">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, rehypeSlug]}
        components={{
          // react-markdown represents a fenced block as pre > code. Inline
          // code must remain phrasing content inside headings, links and text.
          pre({ node, children, ...props }) {
            const child = node?.children[0];
            if (
              node?.children.length === 1 &&
              child?.type === 'element' &&
              child.tagName === 'code'
            ) {
              const text = child.children[0];
              if (text?.type === 'text' && child.children.length === 1) {
                const classes = child.properties.className;
                const language = Array.isArray(classes)
                  ? classes.find((value) => String(value).startsWith('language-'))
                  : undefined;
                return (
                  <CodeBlock
                    code={text.value.replace(/\n$/, '')}
                    language={language ? String(language).slice(9) : 'text'}
                  />
                );
              }
            }
            return <pre {...props}>{children}</pre>;
          },
          table({ node: _node, children, ...props }) {
            return (
              <div
                style={{
                  overflowX: 'auto',
                  marginBottom: '2.5rem',
                  border: '1px solid var(--border-dim)',
                  borderRadius: 'var(--ns-radius-sm)',
                }}
              >
                <table
                  style={{ width: '100%', borderCollapse: 'collapse', background: 'transparent' }}
                  {...props}
                >
                  {children}
                </table>
              </div>
            );
          },
          th({ node: _node, children, ...props }) {
            return (
              <th
                style={{
                  padding: '0.75rem 1rem',
                  textAlign: 'left',
                  borderBottom: '1px solid var(--border-dim)',
                  background: 'rgba(83, 58, 253, 0.06)',
                  color: 'var(--text-primary)',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: 0,
                }}
                {...props}
              >
                {children}
              </th>
            );
          },
          td({ node: _node, children, ...props }) {
            return (
              <td
                style={{
                  padding: '0.75rem 1rem',
                  borderBottom: '1px solid var(--border-dim)',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
                {...props}
              >
                {children}
              </td>
            );
          },
          a({ node: _node, children, href, ...props }) {
            return (
              <a
                href={documentLink(href)}
                style={{
                  color: 'var(--neo-green)',
                  textDecoration: 'none',
                  borderBottom: '1px solid var(--neo-green)',
                }}
                {...props}
              >
                {children}
              </a>
            );
          },
          img({ node: _node, src, alt, ...props }) {
            return (
              <img
                src={src}
                alt={alt}
                style={{
                  maxWidth: '100%',
                  borderRadius: 'var(--ns-radius-xs)',
                  border: '1px solid var(--border-dim)',
                  margin: '2rem 0',
                }}
                {...props}
              />
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
