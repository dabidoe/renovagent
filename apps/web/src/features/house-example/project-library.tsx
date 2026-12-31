import { useEffect, useState } from 'react';
import { workspaceSchema, studioDesignSchema, type StudioDesign } from '@renovagent/contracts';
import { workspaceRequest, type SessionInfo } from '../../adapters/http/project-repository.js';
import { SignInChoices } from '../connect/sign-in.js';
import { loadOwnIntake } from './own-intake-draft.js';
import { ownStudioDraftId, ownStudioStore, resumeOwnStudioHash } from './own-studio-route.js';

type Entry = {
  id: string;
  name: string;
  revision?: number;
  rooms?: number;
  folder?: string | null;
};
export function ProjectLibrary() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [importDraft, setImportDraft] = useState<{
    snapshot: StudioDesign;
    requestId: string;
  } | null>(null);
  const [importError, setImportError] = useState('');
  const [importing, setImporting] = useState(false);
  const ownerAccount =
    session?.mode === 'account' && session.signedIn && !!session.user && !session.user.guest;
  async function readImport(file?: File) {
    setImportDraft(null);
    setImportError('');
    if (!file) return;
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error('Project files must be under 8 MB.');
      const snapshot = studioDesignSchema.parse(JSON.parse(await file.text()));
      setImportDraft({ snapshot, requestId: crypto.randomUUID() });
    } catch {
      setImportError('This is not a valid Renovagent studio design JSON file.');
    }
  }
  async function saveImport() {
    if (!importDraft || !ownerAccount || importing) return;
    setImporting(true);
    setImportError('');
    try {
      const current = (await workspaceRequest('/session')) as SessionInfo;
      if (
        current.mode !== 'account' ||
        !current.signedIn ||
        !current.user ||
        current.user.guest ||
        current.user.email !== session?.user?.email
      )
        throw new Error('Your account changed. Sign in again before importing.');
      const result = (await workspaceRequest('/studio-designs', {
        requestId: importDraft.requestId,
        expectedRevision: 0,
        snapshot: importDraft.snapshot,
      })) as { projectId: string; revision: number };
      window.location.hash = `#design/${encodeURIComponent(result.projectId)}/${result.revision}`;
    } catch (e) {
      setImportError(e instanceof Error ? e.message : 'Could not import project.');
    } finally {
      setImporting(false);
    }
  }
  const recoveryHash = resumeOwnStudioHash();
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    void loadOwnIntake(ownStudioDraftId(recoveryHash) ?? undefined)
      .then((value) => {
        if (
          live &&
          value &&
          (value.idea || value.where || value.ceiling || value.photos.length || value.plans.length)
        )
          setDraft(true);
      })
      .catch(() => {});
    try {
      if (localStorage.getItem(ownStudioStore(ownStudioDraftId(recoveryHash) ?? undefined)))
        setDraft(true);
    } catch {
      /* Browser recovery may be unavailable. */
    }
    void workspaceRequest('/session')
      .then(async (s: SessionInfo) => {
        if (!live) return;
        setSession(s);
        if (s.mode === 'account' && !s.signedIn) return;
        if (s.mode === 'account' && s.signedIn && s.user && !s.user.guest) {
          const overview = (await workspaceRequest('/admin/overview')) as {
            projects: {
              id: string;
              name: string;
              rooms: number;
              designRevision?: number;
              folder?: string | null;
              archived?: boolean;
            }[];
          };
          if (live)
            setEntries(
              overview.projects
                .filter((p) => !p.archived)
                .map((p) => ({
                  id: p.id,
                  name: p.name,
                  rooms: p.rooms,
                  revision: p.designRevision,
                  folder: p.folder,
                })),
            );
          return;
        }
        const workspace = workspaceSchema.parse(await workspaceRequest(''));
        if (!live) return;
        setEntries(
          Object.values(workspace.projects)
            .map((project) => {
              const artifact = workspace.artifacts[`${project.id}:studio-design`]?.at(-1);
              return {
                id: project.id,
                name: project.name,
                ...(artifact?.payload.kind === 'studio-design'
                  ? { revision: artifact.revision, rooms: artifact.payload.project.rooms.length }
                  : {}),
              };
            })
            .reverse(),
        );
      })
      .catch(
        (e) => live && setError(e instanceof Error ? e.message : 'Could not load your projects.'),
      )
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [attempt, recoveryHash]);
  const signedOut = session?.mode === 'account' && !session.signedIn;
  return (
    <section className="project-library" aria-labelledby="project-library-title">
      <header>
        <div>
          <h1 id="project-library-title">My projects</h1>
          <p>Pick up where you left off, or explore a different idea.</p>
        </div>
        <div>
          <a href="#new-project">New project</a> · <a href="#notebook">Start project notes</a>
          {ownerAccount && (
            <>
              {' '}
              · <a href="#admin">Admin</a>
            </>
          )}
        </div>
      </header>
      {ownerAccount && (
        <article className="project-library-draft">
          <h2>Import a project</h2>
          <p>
            Open a validated Studio design JSON in your account. Imports create a new private
            project, never overwrite an existing one or create a share link.
          </p>
          <label>
            Studio design file{' '}
            <input
              type="file"
              accept=".json,application/json"
              disabled={importing}
              onChange={(e) => void readImport(e.currentTarget.files?.[0])}
            />
          </label>
          {importDraft && (
            <p>
              {importDraft.snapshot.project.address} · {importDraft.snapshot.project.rooms.length}{' '}
              rooms ·{' '}
              <button disabled={importing} onClick={() => void saveImport()}>
                {importing ? 'Importing…' : 'Import private project'}
              </button>
            </p>
          )}
          {importError && <p role="alert">{importError}</p>}
        </article>
      )}
      {draft && (
        <article className="project-library-draft">
          <h2>Your current studio</h2>
          <p>
            Browser recovery · may include changes waiting to sync. Open this first if you recently
            edited a room.
          </p>
          <a href={recoveryHash}>Resume current studio</a>
        </article>
      )}
      {loading ? (
        <p role="status">Loading saved projects…</p>
      ) : error ? (
        <div role="alert">
          <p>{error} Your saved projects have not been removed.</p>
          <button onClick={() => setAttempt(attempt + 1)}>Try again</button>
          <a href="#workspace/projects">Open project workspace</a>
        </div>
      ) : signedOut ? (
        <div className="project-library-access">
          <h2>Open your saved projects</h2>
          <p>
            Use the Google account you saved with. A new guest workspace won’t contain projects from
            another account.
          </p>
          <SignInChoices
            onSignedIn={async () => {
              setAttempt(attempt + 1);
            }}
          />
        </div>
      ) : (
        <>
          {session?.user?.guest && (
            <p className="project-library-note">
              Limited guest · projects are saved. Use Share project to open a design on another
              device. Keep this browser’s cookies to retain editing access.
            </p>
          )}
          {!entries.length && (
            <p>
              No account projects saved yet. Your own studio saves automatically after upload;
              example designs save when you choose Save project.
            </p>
          )}
          <div className="project-library-grid">
            {entries.map((entry) => (
              <article key={entry.id}>
                <h2>{entry.name}</h2>
                <p>
                  {entry.folder && <>{entry.folder} · </>}
                  {entry.revision
                    ? `${entry.rooms} room${entry.rooms === 1 ? '' : 's'} · saved revision ${entry.revision}`
                    : 'Project notes and planning'}
                </p>
                <a
                  href={
                    entry.revision
                      ? `#design/${encodeURIComponent(entry.id)}/${entry.revision}`
                      : `#project/${encodeURIComponent(entry.id)}/notebook`
                  }
                >
                  {entry.revision ? 'Open design' : 'Open notebook'}
                </a>
                <a href={`#project/${encodeURIComponent(entry.id)}/notebook`}>
                  Notes, photos &amp; links
                </a>
              </article>
            ))}
          </div>
          <a href="#workspace/projects">All project notes & planning</a>
        </>
      )}
      <footer>
        <a href="#studio">Explore example projects</a>
        <span>Examples stay separate from your saved work.</span>
      </footer>
    </section>
  );
}
