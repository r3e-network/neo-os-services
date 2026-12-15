'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import styles from './document.module.css';

interface TocItem {
  id: string;
  text: string;
  level: number;
}

export function TableOfContents({ children }: { children: ReactNode }) {
  const article = useRef<HTMLElement>(null);
  const navId = useId();
  const [activeId, setActiveId] = useState('');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TocItem[] | null>(null);

  useEffect(() => {
    // Read the actual rehype-slug IDs. Re-parsing raw Markdown loses underscores
    // in function names and mistakes comments inside code blocks for headings.
    const headings = Array.from(article.current?.querySelectorAll('h2[id],h3[id],h4[id]') ?? []);
    setItems(
      headings.map((h) => ({
        id: h.id,
        text: h.textContent ?? '',
        level: Number(h.tagName.slice(1)),
      }))
    );
    if (!headings.length || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActiveId(entry.target.id);
        }
      },
      { rootMargin: '-72px 0px -65% 0px' }
    );
    headings.forEach((h) => observer.observe(h));
    return () => observer.disconnect();
  }, [children]);

  return (
    <div className={styles.layout}>
      <article className={styles.article} ref={article}>
        {children}
      </article>
      {(items === null || items.length > 0) && (
        <aside className={'toc-container ' + styles.outline}>
          <span className={styles.title}>On this page</span>
          <button
            type="button"
            disabled={items === null}
            aria-expanded={open}
            aria-controls={navId}
            onClick={() => setOpen((value) => !value)}
          >
            On this page <ChevronDown aria-hidden size={16} />
          </button>
          <nav id={navId} aria-label="On this page" data-open={open}>
            {items?.map((item) => (
              <a
                key={item.id}
                href={'#' + encodeURIComponent(item.id)}
                aria-current={activeId === item.id ? 'location' : undefined}
                style={{ paddingLeft: Math.max(0, item.level - 2) * 0.8 + 0.6 + 'rem' }}
                onClick={() => {
                  setActiveId(item.id);
                  setOpen(false);
                }}
              >
                {item.text}
              </a>
            ))}
          </nav>
        </aside>
      )}
    </div>
  );
}
