import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeBlock } from '../components/ui/CodeBlock';
import { MarkdownRenderer } from '../components/ui/MarkdownRenderer';
import { highlightSnippet } from '../components/ui/highlight';

function render(content: string) {
  return renderToStaticMarkup(<MarkdownRenderer content={content} />);
}

describe('Extended developer documentation', () => {
  it('keeps inline values as text inside headings, paragraphs, links and tables', () => {
    const html = render(
      [
        '## `zkp.public_signal_hash`',
        'Use `input` with [`compute`](/docs/compute).',
        '',
        '| field |',
        '| --- |',
        '| `mode` |',
      ].join('\n')
    );
    expect(html).toContain(
      '<h2 id="zkppublic_signal_hash"><code>zkp.public_signal_hash</code></h2>'
    );
    expect(html).toContain('<p>Use <code>input</code>');
    expect(html).toContain('<code>compute</code></a>');
    expect(html).toContain('<code>mode</code></td>');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('node="[object Object]"');
  });
  it('makes a single copy panel per code block and does not nest pre elements', () => {
    const html = render(
      [
        '### Example',
        '',
        '```json',
        '{"mode":"builtin"}',
        '```',
        '',
        '### Example',
        '',
        '    ## A comment, not a heading',
        '',
        '```custom-lang',
        '<module>&',
        '```',
      ].join('\n')
    );
    expect(html.match(/title="Copy code"/g)).toHaveLength(3);
    expect(html.match(/<pre\b/g)).toHaveLength(3);
    expect(html).toContain('class="hljs-attr"');
    expect(html).toContain('id="example-1"');
    expect(html).toContain('## A comment, not a heading');
    expect(html).toContain('&lt;module&gt;&amp;');
    expect(html).toContain('custom-lang');
  });
  it('preserves non-code preformatted markup', () => {
    const html = render('<pre>Level <strong>one</strong></pre>');
    expect(html).toContain('<pre>Level <strong>one</strong></pre>');
    expect(html).not.toContain('<button');
  });
});

describe('Code examples', () => {
  it.each([
    'bash',
    'sh',
    'powershell',
    'json',
    'js',
    'javascript',
    'ts',
    'typescript',
    'csharp',
    'cs',
    'rust',
    'yaml',
  ])('recognizes %s and highlights without changing the contents', (language) => {
    const result = highlightSnippet('42', language);
    expect(result).not.toBeNull();
    expect(result?.replace(/<[^>]*>/g, '')).toBe('42');
  });
  it('treats unsupported formats as literal text', () => {
    const code = '<sample>\nvalue & next';
    expect(highlightSnippet(code, 'unknown')).toBeNull();
    const html = renderToStaticMarkup(<CodeBlock code={code} language="unknown" />);
    expect(html).toContain('&lt;sample&gt;\nvalue &amp; next');
    expect(html).not.toContain('<sample>');
  });
  it('associates long snippets with their disclosure controls and keeps line numbers out of the code', () => {
    const code = Array.from({ length: 11 }, (_, i) => 'entry ' + i).join('\n');
    const markup = renderToStaticMarkup(
      <CodeBlock title="Invocation" code={code} collapsible showLineNumbers />
    );
    const panelId = markup.match(/aria-controls="([^"]+)"/)?.[1];
    expect(markup).toContain('id="' + panelId + '"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('aria-label="Copy Invocation"');
    expect(markup).toContain('>' + code + '</code>');
  });
});
