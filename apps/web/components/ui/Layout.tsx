'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Boxes, Github, Menu, X, Wifi, WifiOff } from 'lucide-react';
import { useState, useEffect, useRef } from 'react';
import { getSelectedNetworkKey } from '@/lib/networks';
import { NetworkObserver } from './NetworkView';
import { NetworkSelector } from './NetworkSelector';

type NavItem = {
  label: string;
  href: string;
  external?: boolean;
};

const mainNavItems: NavItem[] = [
  { label: 'Workbench', href: '/explorer' },
  { label: 'Launchpad', href: '/launchpad' },
  { label: 'Feeds', href: '/docs/feed-status' },
  { label: 'Docs', href: '/docs' },
  { label: 'Status', href: '/status' },
];

function withNetworkQuery(href: string, selectedNetworkKey: string) {
  if (selectedNetworkKey === getSelectedNetworkKey()) return href;
  const separator = href.includes('?') ? '&' : '?';
  return `${href}${separator}network=${encodeURIComponent(selectedNetworkKey)}`;
}

type LayoutProps = {
  children: React.ReactNode;
  showNav?: boolean;
  showFooter?: boolean;
  navbarContent?: React.ReactNode;
  navbarRight?: React.ReactNode;
};

export function Layout({
  children,
  showNav = true,
  showFooter = true,
  navbarContent,
  navbarRight,
}: LayoutProps) {
  const pathname = usePathname();
  // The feeds route is nested under docs. Only mark the most specific link.
  const activeHref = mainNavItems
    .filter((item) => pathname === item.href || pathname.startsWith(item.href + '/'))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const closeOnOutside = (event: Event) => {
      if (!navigation.current?.contains(event.target as Node)) setMobileMenuOpen(false);
    };
    const desktop = window.matchMedia('(min-width: 60rem)');
    const closeMenu = () => setMobileMenuOpen(false);
    desktop.addEventListener('change', closeMenu);
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('focusin', closeOnOutside);
    return () => {
      desktop.removeEventListener('change', closeMenu);
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('focusin', closeOnOutside);
    };
  }, [mobileMenuOpen]);

  const [networkStatus, setNetworkStatus] = useState<'online' | 'offline'>('online');
  const [selectedNetworkKey, setSelectedNetworkKey] = useState(getSelectedNetworkKey);

  useEffect(() => {
    setNetworkStatus(window.navigator.onLine ? 'online' : 'offline');
    const handleOnline = () => setNetworkStatus('online');
    const handleOffline = () => setNetworkStatus('offline');
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Shared navigation appears on every page. Load other routes only on navigation.
  const networkHref = (href: string) => withNetworkQuery(href, selectedNetworkKey);

  return (
    <div className="min-h-screen flex flex-col relative">
      <NetworkObserver onChange={setSelectedNetworkKey} />
      <a className="skip-services-nav" href="#main-content">
        Skip to content
      </a>

      {showNav && (
        <nav
          ref={navigation}
          className="navbar"
          aria-label="Main navigation"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && mobileMenuOpen) {
              setMobileMenuOpen(false);
              menuToggle.current?.focus();
            }
          }}
        >
          <Link
            prefetch={false}
            href={networkHref('/')}
            aria-label="NeoOS Services home"
            className="services-brand"
            onClick={() => setMobileMenuOpen(false)}
          >
            <Boxes size={23} strokeWidth={2.25} aria-hidden />
            NeoOS
          </Link>
          <button
            ref={menuToggle}
            type="button"
            className="mobile-menu-btn"
            aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-controls="services-destinations"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
          >
            {mobileMenuOpen ? <X size={22} /> : <Menu size={22} />}
          </button>
          <div id="services-destinations" className="nav-links" data-open={mobileMenuOpen}>
            {mainNavItems.map((item) => (
              <Link
                prefetch={false}
                key={item.href}
                href={networkHref(item.href)}
                aria-current={activeHref === item.href ? 'page' : undefined}
                className="nav-link"
                onClick={() => setMobileMenuOpen(false)}
              >
                {item.label}
              </Link>
            ))}
            <a
              className="services-source nav-link"
              href="https://github.com/r3e-network/neo-os-services"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setMobileMenuOpen(false)}
            >
              <Github size={17} aria-hidden /> GitHub
            </a>
          </div>
          <NetworkSelector
            selectedKey={selectedNetworkKey}
            onOpen={() => setMobileMenuOpen(false)}
          />
          {navbarRight}
          {navbarContent && <div className="navbar-content">{navbarContent}</div>}
        </nav>
      )}

      <main id="main-content" tabIndex={-1} style={{ flex: 1, zIndex: 1 }}>
        {children}
      </main>

      {showFooter && (
        <footer
          style={{
            padding: '40px 0',
            borderTop: '1px solid var(--border-dim)',
            background: 'var(--bg-panel)',
            marginTop: 'auto',
          }}
        >
          <div className="container">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                flexWrap: 'wrap',
                gap: '2rem',
              }}
            >
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    marginBottom: '1rem',
                  }}
                >
                  <Boxes size={18} color="var(--text-muted)" />
                  <span
                    style={{
                      color: 'var(--text-muted)',
                      fontWeight: 800,
                      fontSize: '0.9rem',
                      letterSpacing: 0,
                    }}
                  >
                    NEOOS
                  </span>
                </div>
                <div
                  style={{
                    color: 'var(--text-muted)',
                    fontSize: '0.75rem',
                    fontFamily: 'var(--font-mono)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  {networkStatus === 'online' ? (
                    <Wifi size={12} color="var(--neo-green)" />
                  ) : (
                    <WifiOff size={12} color="var(--error)" />
                  )}
                  <span>{networkStatus === 'online' ? 'Browser online' : 'Browser offline'}</span>©{' '}
                  {new Date().getFullYear()} NeoOS.
                </div>
              </div>
              <div style={{ display: 'flex', gap: '2.5rem', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <span
                    style={{
                      color: 'var(--text-muted)',
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      letterSpacing: 0,
                      textTransform: 'uppercase',
                      marginBottom: '0.25rem',
                    }}
                  >
                    Product
                  </span>
                  {mainNavItems.map((item) => (
                    <Link
                      prefetch={false}
                      key={item.href}
                      href={networkHref(item.href)}
                      className="nav-link"
                      style={{ fontSize: '0.8rem' }}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <span
                    style={{
                      color: 'var(--text-muted)',
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      letterSpacing: 0,
                      textTransform: 'uppercase',
                      marginBottom: '0.25rem',
                    }}
                  >
                    Resources
                  </span>
                  <Link
                    prefetch={false}
                    href={networkHref('/docs/api-reference')}
                    className="nav-link"
                    style={{ fontSize: '0.8rem' }}
                  >
                    API Reference
                  </Link>
                  <Link
                    prefetch={false}
                    href={networkHref('/docs/networks')}
                    className="nav-link"
                    style={{ fontSize: '0.8rem' }}
                  >
                    Networks
                  </Link>
                  <Link
                    prefetch={false}
                    href={networkHref('/verifier')}
                    className="nav-link"
                    style={{ fontSize: '0.8rem' }}
                  >
                    Verifier
                  </Link>
                  <a
                    href="https://github.com/r3e-network/neo-os-services"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="nav-link"
                    style={{ fontSize: '0.8rem' }}
                  >
                    GitHub
                  </a>
                </div>
              </div>
            </div>
          </div>
        </footer>
      )}
    </div>
  );
}
