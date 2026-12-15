'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NetworkObserver } from '@/components/ui/NetworkView';
import { getSelectedNetworkKey } from '@/lib/networks';
import { ReactNode, useState, useEffect } from 'react';
import {
  Activity,
  ArrowLeft,
  Book,
  Boxes,
  Briefcase,
  CheckCircle,
  ChevronRight,
  ClipboardList,
  Code2,
  Cpu,
  Fingerprint,
  Github,
  HelpCircle,
  Layers,
  LineChart,
  Shield,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import {
  DOCS_NAVIGATION_SECTIONS,
  flattenDocsNavigation,
  type DocsNavigationIcon,
} from '@/lib/docs-navigation';

const docsNavigationIcons: Record<DocsNavigationIcon, LucideIcon> = {
  activity: Activity,
  book: Book,
  boxes: Boxes,
  briefcase: Briefcase,
  'check-circle': CheckCircle,
  'clipboard-list': ClipboardList,
  code: Code2,
  cpu: Cpu,
  fingerprint: Fingerprint,
  'help-circle': HelpCircle,
  layers: Layers,
  'line-chart': LineChart,
  shield: Shield,
  zap: Zap,
};

export default function DocsLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [network, setNetwork] = useState(getSelectedNetworkKey);
  const docsHref = (href: string) =>
    network === getSelectedNetworkKey()
      ? href
      : href + (href.includes('?') ? '&' : '?') + 'network=' + network;
  useEffect(() => {
    if (!isSidebarOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsSidebarOpen(false);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [isSidebarOpen]);
  const sections = DOCS_NAVIGATION_SECTIONS;

  return (
    <div className="min-h-screen flex flex-col relative">
      <NetworkObserver onChange={setNetwork} />
      <div className="bg-grid"></div>

      <div
        className="container flex-1"
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          padding: '0',
          width: '100%',
          maxWidth: '1440px',
          margin: '0 auto',
          paddingTop: '72px',
        }}
      >
        {isSidebarOpen && (
          <button
            className="show-mobile docs-backdrop"
            aria-label="Dismiss documentation"
            onClick={() => setIsSidebarOpen(false)}
          />
        )}
        {/* The offscreen mobile sidebar also intersects the prefetch margin. Keep article links eager and the index on demand. */}
        <aside
          className={`docs-sidebar ${isSidebarOpen ? 'open' : ''}`}
          style={{
            width: '280px',
            flexShrink: 0,
            position: 'sticky',
            top: '72px',
            height: 'calc(100vh - 72px)',
            overflowY: 'auto',
            borderRight: '1px solid var(--border-dim)',
            padding: '2.5rem 1.5rem',
            background: 'var(--bg-main)',
            zIndex: 900,
          }}
        >
          <button
            type="button"
            className="show-mobile docs-menu-link"
            onClick={() => setIsSidebarOpen(false)}
          >
            <X size={16} /> Close menu
          </button>
          {sections.map((section, idx) => (
            <div key={idx} style={{ marginBottom: '2.5rem' }}>
              <span
                style={{
                  fontSize: '0.65rem',
                  fontWeight: 800,
                  color: 'var(--text-secondary)',
                  textTransform: 'uppercase',
                  letterSpacing: 0,
                  fontFamily: 'var(--font-mono)',
                  paddingLeft: '1rem',
                  display: 'block',
                  marginBottom: '1rem',
                }}
              >
                {section.title}
              </span>
              <nav style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                {section.items.map((item) => {
                  const Icon = docsNavigationIcons[item.icon];
                  const isActive = pathname === item.href;
                  return (
                    <Link
                      prefetch={false}
                      key={item.href}
                      href={docsHref(item.href)}
                      onClick={() => setIsSidebarOpen(false)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        padding: '0.65rem 1rem',
                        borderRadius: 'var(--ns-radius-xs)',
                        color: isActive ? '#05684a' : 'var(--text-secondary)',
                        background: isActive ? 'var(--neo-green-dim)' : 'transparent',
                        fontWeight: isActive ? 700 : 500,
                        fontSize: '0.85rem',
                        transition: 'all 0.2s',
                        textDecoration: 'none',
                        borderLeft: isActive
                          ? '2px solid var(--neo-green)'
                          : '2px solid transparent',
                      }}
                    >
                      <Icon size={14} color={isActive ? 'var(--neo-green)' : 'currentColor'} />
                      <span style={{ flex: 1 }}>{item.label}</span>
                    </Link>
                  );
                })}
              </nav>
            </div>
          ))}

          <div
            style={{
              marginTop: '2rem',
              padding: '1.25rem',
              background: 'rgba(83, 58, 253, 0.045)',
              border: '1px solid var(--border-dim)',
              borderRadius: 'var(--ns-radius-md)',
            }}
          >
            <h4
              style={{
                fontSize: '0.65rem',
                fontWeight: 800,
                marginBottom: '0.5rem',
                color: 'var(--text-primary)',
                textTransform: 'uppercase',
              }}
            >
              Resources
            </h4>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <a
                href="https://github.com/r3e-network/neo-os-services"
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--text-secondary)',
                  textDecoration: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
                className="hover-link"
              >
                <Github size={12} /> Source Code
              </a>
              <a
                href="https://github.com/r3e-network/neo-os-services/issues"
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--text-secondary)',
                  textDecoration: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
                className="hover-link"
              >
                <HelpCircle size={12} /> Support
              </a>
            </div>
          </div>
        </aside>

        {/* Main Content */}
        <main
          className="docs-content fade-up"
          style={{
            flex: 1,
            padding: '4rem clamp(1.5rem, (100vw - 1120px) / 2, 6rem)',
            minWidth: 0,
            width: '100%',
          }}
        >
          <div className="docs-content-inner" style={{ maxWidth: '840px' }}>
            <button
              type="button"
              aria-expanded={isSidebarOpen}
              className="show-mobile docs-menu-link"
              onClick={() => setIsSidebarOpen(true)}
            >
              <Book size={16} /> Documentation <ChevronRight size={14} />
            </button>
            {children}

            {/* Next/Prev Navigation */}
            {(() => {
              const flatItems = flattenDocsNavigation(sections);
              const currentIndex = flatItems.findIndex((i) => i.href === pathname);
              const prevItem = currentIndex > 0 ? flatItems[currentIndex - 1] : null;
              const nextItem =
                currentIndex !== -1 && currentIndex < flatItems.length - 1
                  ? flatItems[currentIndex + 1]
                  : null;

              if (!prevItem && !nextItem) return null;

              return (
                <nav className="docs-pager" aria-label="Related documentation">
                  {prevItem ? (
                    <Link
                      href={docsHref(prevItem.href)}
                      className="card-industrial"
                      style={{
                        padding: '1.5rem',
                        textDecoration: 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        transition: 'border-color 0.2s',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--neo-green)')}
                      onMouseLeave={(e) =>
                        (e.currentTarget.style.borderColor = 'var(--border-dim)')
                      }
                    >
                      <span
                        style={{
                          fontSize: '0.65rem',
                          color: 'var(--text-muted)',
                          fontWeight: 800,
                          textTransform: 'uppercase',
                          letterSpacing: 0,
                          marginBottom: '0.5rem',
                        }}
                      >
                        Previous
                      </span>
                      <span
                        style={{
                          fontSize: '1rem',
                          color: 'var(--text-primary)',
                          fontWeight: 700,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <ArrowLeft size={16} color="var(--neo-green)" /> {prevItem.label}
                      </span>
                    </Link>
                  ) : (
                    <div></div>
                  )}

                  {nextItem ? (
                    <Link
                      href={docsHref(nextItem.href)}
                      className="card-industrial"
                      style={{
                        padding: '1.5rem',
                        textDecoration: 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-end',
                        transition: 'border-color 0.2s',
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--neo-green)')}
                      onMouseLeave={(e) =>
                        (e.currentTarget.style.borderColor = 'var(--border-dim)')
                      }
                    >
                      <span
                        style={{
                          fontSize: '0.65rem',
                          color: 'var(--text-muted)',
                          fontWeight: 800,
                          textTransform: 'uppercase',
                          letterSpacing: 0,
                          marginBottom: '0.5rem',
                        }}
                      >
                        Next
                      </span>
                      <span
                        style={{
                          fontSize: '1rem',
                          color: 'var(--text-primary)',
                          fontWeight: 700,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        {nextItem.label} <ChevronRight size={16} color="var(--neo-green)" />
                      </span>
                    </Link>
                  ) : (
                    <div></div>
                  )}
                </nav>
              );
            })()}

            {/* Footer Navigation */}
            <div
              style={{
                marginTop: '4rem',
                paddingTop: '3rem',
                borderTop: '1px solid var(--border-dim)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <span
                  style={{
                    fontSize: '0.6rem',
                    color: 'var(--text-muted)',
                    fontWeight: 800,
                    letterSpacing: 0,
                  }}
                >
                  CURRENT DESIGN
                </span>
                <span
                  style={{
                    fontSize: '0.75rem',
                    color: 'var(--text-dim)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  UPDATED FOR DUAL-CVM ARCHITECTURE
                </span>
              </div>
              <div>
                <a
                  href="https://github.com/r3e-network/neo-os-services"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary btn-sm"
                  style={{ fontSize: '0.7rem' }}
                >
                  <Github size={14} /> EDIT ON GITHUB
                </a>
              </div>
            </div>
          </div>
        </main>
      </div>

      <style>{`
 .docs-sidebar::-webkit-scrollbar { width: 3px; }
 .docs-sidebar::-webkit-scrollbar-thumb { background: var(--border-dim); }

 .hover-link:hover { color: var(--neo-green) !important; }

 @media (max-width: 1024px) {
 .docs-menu-link {display:inline-flex;align-items:center;gap:7px;min-height:44px;margin-bottom:12px;padding:0;background:none;border:none;font:inherit;font-size:.9rem;font-weight:650;color:#5142aa;cursor:pointer;}
 .docs-backdrop {position:fixed;inset:72px 0 0;background:#17172b44;border:none;z-index:899;}
 .docs-sidebar {
 visibility:hidden;
 position: fixed !important;
 left: 0;
 top: 72px;
 bottom: 0;
 width: min(320px, 86vw) !important;
 height: calc(100vh - 72px) !important;
 transform: translateX(-100%);
 transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
 background: var(--bg-card);
 }
 .docs-sidebar.open {
 visibility:visible;
 padding-top:1rem !important;
 box-shadow:20px 0 50px rgba(50,50,93,0.18);
 transform: translateX(0);
 }
	 .docs-content {
	 padding: 1rem 1rem 2rem !important;
	 width: 100% !important;
	 max-width: 100vw !important;
	 box-sizing: border-box;
	 overflow-x: hidden;
	 }
 .docs-content-inner {
 max-width: 100% !important;
 width: 100%;
 }
 .docs-content p,
 .docs-content li,
 .docs-content blockquote,
 .docs-content table,
 .docs-content code {
 overflow-wrap: anywhere;
 word-break: break-word;
 }
 .docs-content h1 {
 font-size: clamp(2rem, 11vw, 2.65rem);
 }
 .hide-mobile { display: none; }
 }
 @media (min-width: 1025px) {
 .show-mobile { display: none; }
 }
 `}</style>
    </div>
  );
}
