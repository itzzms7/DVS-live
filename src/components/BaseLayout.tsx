import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { AuthUser } from '../types/dvs';
import { DvsWordmarkSvg } from './Dvs3dLogo';
import { WaterRect, measureWaterRect, animateWaterCapsuleFlow } from '../utils/waterFlow';

let lastActiveNavRect: WaterRect | null = null;

interface BaseLayoutProps {
  title?: string;
  containerClass?: string;
  navElectionsActive?: boolean;
  navAdminActive?: boolean;
  isControlPortal?: boolean;
  activeAdminSection?: 'create-elections' | 'officials' | 'candidates' | 'security';
  user: AuthUser | null;
  onNavigate: (path: string) => void;
  onLogout: () => void;
  hero?: React.ReactNode;
  hideFooter?: boolean;
  children: React.ReactNode;
}

export const BaseLayout: React.FC<BaseLayoutProps> = ({
  title = 'DVS — Decentralized Civic Election Platform',
  containerClass = '',
  navElectionsActive = false,
  navAdminActive = false,
  isControlPortal = false,
  activeAdminSection,
  user,
  onNavigate,
  onLogout,
  hero,
  hideFooter = false,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [appearTick, setAppearTick] = useState(0);
  const [appVersion, setAppVersion] = useState<string>(() => {
    if (typeof document === 'undefined') return '9.7.0';
    return document.querySelector('meta[name="dvs-version"]')?.getAttribute('content') || '9.7.0';
  });
  const navLinksRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const handleVersionUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (detail) setAppVersion(detail);
    };
    window.addEventListener('dvs:version', handleVersionUpdate);
    return () => window.removeEventListener('dvs:version', handleVersionUpdate);
  }, []);

  useEffect(() => {
    document.title = title;
  }, [title]);

  useEffect(() => {
    const replayAppear = () => setAppearTick((prev) => prev + 1);
    const handlePageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) replayAppear();
    };
    window.addEventListener('dvs:navigate', replayAppear);
    window.addEventListener('popstate', replayAppear);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      window.removeEventListener('dvs:navigate', replayAppear);
      window.removeEventListener('popstate', replayAppear);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, []);

  useLayoutEffect(() => {
    const navEl = navLinksRef.current;
    if (!navEl) return;
    const activeLink = navEl.querySelector<HTMLElement>('.nav-link.is-active');
    if (!activeLink) {
      lastActiveNavRect = null;
      return;
    }
    const nextRect = measureWaterRect(activeLink);
    if (!nextRect) return;
    const prevRect = lastActiveNavRect;
    lastActiveNavRect = nextRect;
    animateWaterCapsuleFlow(activeLink, prevRect, nextRect, {
      duration: 680,
      bloomDuration: 480,
    });
  }, [navElectionsActive, navAdminActive, isControlPortal, activeAdminSection, mobileNavOpen, user?.is_superuser]);

  useEffect(() => {
    const navEl = navLinksRef.current;
    if (!navEl) return;
    let cancelled = false;
    const syncNavRect = () => {
      if (cancelled) return;
      const activeLink = navEl.querySelector<HTMLElement>('.nav-link.is-active');
      lastActiveNavRect = measureWaterRect(activeLink);
    };
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncNavRect);
      observer.observe(navEl);
    }
    window.addEventListener('resize', syncNavRect, { passive: true });
    document.fonts?.ready.then(syncNavRect).catch(() => {});
    return () => {
      cancelled = true;
      observer?.disconnect();
      window.removeEventListener('resize', syncNavRect);
    };
  }, [navElectionsActive, navAdminActive, isControlPortal, activeAdminSection, mobileNavOpen, user?.is_superuser]);

  useEffect(() => {
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && mobileNavOpen) {
        setMobileNavOpen(false);
        const toggleBtn = document.getElementById('btn-mobile-nav-toggle');
        if (toggleBtn) toggleBtn.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileNavOpen]);

  const handleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    e.preventDefault();
    setMobileNavOpen(false);
    onNavigate(path);
  };

  const handleSignOutClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setMobileNavOpen(false);
    onLogout();
  };

  return (
    <>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <header className="navbar" role="banner">
        <a
          href="/"
          className="logo"
          aria-label="DVS"
          onClick={(e) => handleLinkClick(e, '/')}
        >
          <DvsWordmarkSvg className="logo-svg" />
        </a>

        <button
          type="button"
          id="btn-mobile-nav-toggle"
          className="mobile-nav-toggle"
          aria-expanded={mobileNavOpen ? 'true' : 'false'}
          aria-controls="primary-navigation"
          aria-label="Toggle navigation menu"
          onClick={() => setMobileNavOpen((prev) => !prev)}
        >
          {mobileNavOpen ? 'Close' : 'Menu'}
        </button>

        <nav
          id="primary-navigation"
          ref={navLinksRef}
          className={`nav-links${mobileNavOpen ? ' is-open' : ''}`}
          aria-label="Primary navigation"
        >
          {user ? (
            user.is_superuser ? (
              <>
                <a
                  href="/events/"
                  className={`nav-link ${navElectionsActive ? 'is-active' : ''}`}
                  aria-current={navElectionsActive ? 'page' : undefined}
                  onClick={(e) => handleLinkClick(e, '/events/')}
                >
                  Events
                </a>
                <a
                  href="/control/?section=create-elections"
                  className={`nav-link ${
                    isControlPortal && activeAdminSection === 'create-elections' ? 'is-active' : ''
                  }`}
                  aria-current={
                    isControlPortal && activeAdminSection === 'create-elections' ? 'page' : undefined
                  }
                  onClick={(e) => handleLinkClick(e, '/control/?section=create-elections')}
                >
                  Create
                </a>
                <a
                  href="/control/?section=officials"
                  className={`nav-link ${
                    isControlPortal && activeAdminSection === 'officials' ? 'is-active' : ''
                  }`}
                  aria-current={
                    isControlPortal && activeAdminSection === 'officials' ? 'page' : undefined
                  }
                  onClick={(e) => handleLinkClick(e, '/control/?section=officials')}
                >
                  Officials
                </a>
                <a
                  href="/control/?section=security"
                  className={`nav-link ${
                    isControlPortal && activeAdminSection === 'security' ? 'is-active' : ''
                  }`}
                  aria-current={
                    isControlPortal && activeAdminSection === 'security' ? 'page' : undefined
                  }
                  onClick={(e) => handleLinkClick(e, '/control/?section=security')}
                >
                  Security
                </a>
              </>
            ) : (
              <>
                <a
                  href="/events/"
                  className={`nav-link ${navElectionsActive ? 'is-active' : ''}`}
                  aria-current={navElectionsActive ? 'page' : undefined}
                  onClick={(e) => handleLinkClick(e, '/events/')}
                >
                  Events
                </a>
                <a
                  href="/control/?section=candidates"
                  className={`nav-link ${
                    isControlPortal && activeAdminSection === 'candidates' ? 'is-active' : ''
                  }`}
                  aria-current={
                    isControlPortal && activeAdminSection === 'candidates' ? 'page' : undefined
                  }
                  onClick={(e) => handleLinkClick(e, '/control/?section=candidates')}
                >
                  Add Candidates
                </a>
                <a
                  href="/control/?section=security"
                  className={`nav-link ${
                    isControlPortal && activeAdminSection === 'security' ? 'is-active' : ''
                  }`}
                  aria-current={
                    isControlPortal && activeAdminSection === 'security' ? 'page' : undefined
                  }
                  onClick={(e) => handleLinkClick(e, '/control/?section=security')}
                >
                  Security
                </a>
              </>
            )
          ) : (
            <>
              <a
                href="/events/"
                className={`nav-link ${navElectionsActive ? 'is-active' : ''}`}
                aria-current={navElectionsActive ? 'page' : undefined}
                onClick={(e) => handleLinkClick(e, '/events/')}
              >
                Events
              </a>
              <a
                href="/Admin.html"
                className={`nav-link ${navAdminActive ? 'is-active' : ''}`}
                aria-current={navAdminActive ? 'page' : undefined}
                onClick={(e) => handleLinkClick(e, '/Admin.html')}
              >
                Sign In
              </a>
            </>
          )}
        </nav>

        <div className="nav-cta">
          {(user || isControlPortal) && (
            <a
              href="/AdminLogout"
              className="btn btn-secondary btn-nav"
              onClick={handleSignOutClick}
            >
              Sign Out
            </a>
          )}
        </div>
      </header>

      <div
        id="global-toast-region"
        className="toast-region"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      />

      <main id="main-content" key={appearTick} className="page-main">
        {hero}

        <div className={`page-container ${containerClass}`.trim()}>
          {children}
        </div>
      </main>

      {!hideFooter && (
        <footer className="footer" role="contentinfo">
          <div className="footer-inner">
            <div className="footer-meta">
              <h2 className="footer-subheading">
                <a
                  href="/"
                  className="footer-brand"
                  onClick={(e) => handleLinkClick(e, '/')}
                >
                  DVS version v{appVersion}
                </a>
              </h2>
              <p className="footer-copy">
                &copy; 2026 Decentralised E-Voting System
              </p>
            </div>
          </div>
        </footer>
      )}
    </>
  );
};
