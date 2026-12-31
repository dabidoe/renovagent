import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { BrandMark } from '../components/brand-mark.js';
import { AccountAccess } from '../features/connect/account-access.js';
import { Landing } from '../features/landing/landing.js';
import type { OwnStart } from '../features/house-example/own-studio.js';
import { newOwnStudioHash, ownStudioDraftId } from '../features/house-example/own-studio-route.js';
import { canonicalPublicHash, landingAnchors, publicRoute } from './public-routes.js';

const Studio = lazy(() => import('./public-studio.js'));
const Workspace = lazy(() => import('./workspace-entry.js'));

function currentHash() {
  const canonical = canonicalPublicHash(window.location.hash);
  const hash = canonical === '#new-project' ? newOwnStudioHash() : canonical;
  if (hash !== window.location.hash) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  }
  return hash;
}

class RouteBoundary extends Component<{ children: ReactNode }, { error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() {
    return { error: true };
  }
  render() {
    return this.state.error ? (
      <main className="storage-error">
        <h1>This page could not load.</h1>
        <button onClick={() => window.location.reload()}>Retry</button>
        <a href="#">Return home</a>
      </main>
    ) : (
      this.props.children
    );
  }
}

export function PublicApp() {
  const [hash, setHash] = useState(currentHash);
  const [prompt, setPrompt] = useState('');
  const [photos, setPhotos] = useState<File[]>([]);
  const [handoff, setHandoff] = useState<{ hash: string; start: OwnStart } | null>(null);
  const [authError, setAuthError] = useState(
    () => new URLSearchParams(window.location.search).get('auth') === 'error',
  );
  const route = publicRoute(hash);
  const landing = route === 'landing';
  useEffect(() => {
    if (authError) {
      const url = new URL(window.location.href);
      url.searchParams.delete('auth');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [authError]);
  useEffect(() => {
    const sync = () => {
      setHash(currentHash());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (!ownStudioDraftId(hash)) setHandoff(null);
    if (landing && landingAnchors.has(hash)) {
      const frame = requestAnimationFrame(() =>
        document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }),
      );
      return () => cancelAnimationFrame(frame);
    }
  }, [hash, landing]);
  useEffect(() => {
    // Keep the older brief handoff, without opening any saved workspace first.
    if (
      window.location.hash.startsWith('#connect/approve/') ||
      window.location.hash.startsWith('#share/') ||
      window.location.hash.startsWith('#project/') ||
      window.location.hash.startsWith('#design/') ||
      window.location.hash.startsWith('#plan/') ||
      ownStudioDraftId(window.location.hash) ||
      window.location.hash === '#notebook' ||
      window.location.hash === '#admin'
    )
      return;
    try {
      const brief = sessionStorage.getItem('renovagent.project-brief');
      if (brief) {
        sessionStorage.removeItem('renovagent.project-brief');
        const to = newOwnStudioHash();
        setHandoff({ hash: to, start: { idea: brief.slice(0, 300), photos: [] } });
        window.location.hash = to;
      }
    } catch {
      // The public site also works without session storage.
    }
  }, []);
  const open = (to: string) => {
    window.location.hash = to === '#new-project' ? newOwnStudioHash() : to;
    window.scrollTo({ top: 0 });
  };
  const own = (idea?: string) => {
    const brief = idea ?? prompt.trim();
    const to = newOwnStudioHash();
    setHandoff({ hash: to, start: { idea: brief, photos } });
    open(to);
  };
  const errorBanner = authError && (
    <div className="error-banner" role="alert">
      <span>Google sign-in failed. Check the server configuration and try again.</span>
      <button onClick={() => setAuthError(false)}>Dismiss</button>
    </div>
  );
  // Only this explicit route opens the repository or downloads the notes workspace.
  if (route === 'workspace')
    return (
      <>
        {errorBanner}
        <RouteBoundary key="workspace">
          <Suspense fallback={<PageLoading workspace />}>
            <Workspace />
          </Suspense>
        </RouteBoundary>
      </>
    );
  if (
    /^#example\/hutchinson-vanity(?:\/r[12](?:\/scope)?)?(?:\?tile=(?:gray|ivory))?$/.test(hash)
  ) {
    return (
      <RouteBoundary key={hash}>
        <Suspense fallback={<PageLoading />}>
          <Studio hash={hash} start={null} onOpen={open} />
        </Suspense>
      </RouteBoundary>
    );
  }
  return (
    <div
      className={`prompt-workspace ${landing ? 'is-landing' : 'is-example-project is-house-example'}`}
    >
      <header className="prompt-header">
        <button className="prompt-brand" aria-label="Renovagent home" onClick={() => open('')}>
          <BrandMark size={174} lockup compact={landing} tone={landing ? 'light' : 'dark'} />
        </button>
        <nav className="public-navigation" aria-label="Main navigation">
          <a
            href="#studio"
            aria-current={
              hash === '#studio' || hash === '#example-house' || hash.startsWith('#example/')
                ? 'page'
                : undefined
            }
          >
            Studio
          </a>
          <a href="https://materials.renovagent.app" target="_blank" rel="noreferrer">
            Materials
          </a>
          <a href="#connect" aria-current={hash === '#connect' ? 'page' : undefined}>
            Connect
          </a>
          <a href="#projects" aria-current={hash === '#projects' ? 'page' : undefined}>
            My projects
          </a>
          <AccountAccess />
        </nav>
      </header>
      {errorBanner}
      {landing ? (
        <main className="prompt-main landing-main">
          <Landing
            prompt={prompt}
            onPrompt={setPrompt}
            photos={photos}
            onPhotos={setPhotos}
            onOwnProject={own}
            onExamples={() => open('#studio')}
            onDirection={(id) => open(`#example/${id}`)}
            busy={false}
          />
        </main>
      ) : (
        <main className="prompt-main has-room">
          <RouteBoundary key={hash}>
            <Suspense fallback={<PageLoading />}>
              <Studio
                hash={hash}
                start={handoff?.hash === hash ? handoff.start : null}
                onOpen={open}
              />
            </Suspense>
          </RouteBoundary>
        </main>
      )}
    </div>
  );
}

function PageLoading({ workspace = false }: { workspace?: boolean }) {
  return (
    <div className="loading-workspace" role="status">
      <p>{workspace ? 'Opening your saved workspace…' : 'Opening the studio…'}</p>
      <a href="#">Return home</a>
    </div>
  );
}
