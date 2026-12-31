import { useEffect, useRef, useState, type FormEvent } from 'react';
import { workspaceRequest, type SessionInfo } from '../../adapters/http/project-repository.js';
import { SignInChoices } from '../connect/sign-in.js';
import './admin-panel.css';

type ProjectRow = {
  id: string;
  name: string;
  createdAt: string;
  rooms: number;
  designRevision?: number;
  folder?: string | null;
  archived?: boolean;
};

export function isOwnerSession(session: SessionInfo | null) {
  return (
    session?.mode === 'local-single-owner' ||
    (session?.mode === 'account' &&
      session.signedIn === true &&
      !!session.user &&
      !session.user.guest)
  );
}

export function AdminPanel() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [ownerId, setOwnerId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [q, setQ] = useState('');
  const [archiveView, setArchiveView] = useState(false);
  const [folderFilter, setFolderFilter] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [folderDraft, setFolderDraft] = useState('');
  const [privateNameDraft, setPrivateNameDraft] = useState('');
  const [organizeBusy, setOrganizeBusy] = useState(false);
  const [organizeError, setOrganizeError] = useState('');
  const [name, setName] = useState('');
  const [brief, setBrief] = useState('');
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState('');
  const request = useRef<{ fingerprint: string; id: string } | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let active = true;
    const reload = () => {
      // Clear private rows before checking a changed sign-in session.
      setProjects([]);
      setOwnerId('');
      setSession(null);
      setLoading(true);
      setError('');
      void workspaceRequest('/session')
        .then(async (s: SessionInfo) => {
          if (!active) return;
          setSession(s);
          if (!isOwnerSession(s)) return;
          const overview = (await workspaceRequest('/admin/overview')) as {
            ownerId: string;
            projects: ProjectRow[];
          };
          if (!active) return;
          if (!overview.ownerId || !Array.isArray(overview.projects))
            throw new Error('Invalid admin response.');
          setOwnerId(overview.ownerId);
          setProjects(overview.projects);
        })
        .catch((e) => {
          if (active) setError(e instanceof Error ? e.message : 'Could not load workspace.');
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    };
    reload();
    return () => {
      active = false;
    };
  }, [refresh]);

  useEffect(() => {
    const changed = () => {
      setProjects([]);
      setOwnerId('');
      setSession(null);
      setLoading(true);
      setName('');
      setBrief('');
      setCreateError('');
      request.current = null;
      setRefresh((n) => n + 1);
    };
    window.addEventListener('renovagent-session', changed);
    return () => window.removeEventListener('renovagent-session', changed);
  }, []);

  const owner = isOwnerSession(session);
  async function createProject(e: FormEvent) {
    e.preventDefault();
    if (!owner || !ownerId || busyRef.current || !name.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setCreateError('');
    try {
      const current = (await workspaceRequest('/session')) as SessionInfo;
      if (
        !isOwnerSession(current) ||
        current.mode !== session?.mode ||
        current.user?.email !== session?.user?.email
      )
        throw new Error('Account changed. Refresh and sign in again.');
      const payload = {
        name: name.trim(),
        brief: brief.trim() || 'Scope, measurements, materials and budget are not yet specified.',
      };
      const fingerprint = JSON.stringify({ ownerId, ...payload });
      if (request.current?.fingerprint !== fingerprint)
        request.current = { fingerprint, id: crypto.randomUUID() };
      const result = (await workspaceRequest('/admin/projects/start', {
        ...payload,
        ownerId,
        requestId: request.current.id,
      })) as { projectId: string };
      if (!result.projectId)
        throw new Error('Project creation not confirmed. Retry with the same details.');
      request.current = null;
      window.location.hash = `#project/${encodeURIComponent(result.projectId)}/notebook`;
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : 'Could not create project.');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  const activeProjects = projects.filter((p) => !p.archived);
  const folders = [
    ...new Set(projects.map((p) => p.folder).filter((f): f is string => !!f)),
  ].sort();
  const visible = projects.filter(
    (p) =>
      Boolean(p.archived) === archiveView &&
      (!folderFilter || p.folder === folderFilter) &&
      p.name.toLowerCase().includes(q.trim().toLowerCase()),
  );
  async function organize(
    p: ProjectRow,
    change: { folder?: string | null; archived?: boolean; privateName?: string | null },
  ) {
    if (!ownerId || organizeBusy) return;
    setOrganizeBusy(true);
    setOrganizeError('');
    try {
      const result = await workspaceRequest('/admin/projects/organize', {
        ownerId,
        projectId: p.id,
        ...change,
      });
      setProjects((rows) =>
        rows.map((row) =>
          row.id === p.id
            ? {
                ...row,
                name: result.name ?? row.name,
                folder: result.folder,
                archived: result.archived,
              }
            : row,
        ),
      );
      setEditing(null);
    } catch (e) {
      setOrganizeError(e instanceof Error ? e.message : 'Could not organize project.');
    } finally {
      setOrganizeBusy(false);
    }
  }
  return (
    <section className="ra-admin" aria-labelledby="admin-title">
      <header className="ra-admin-head">
        <div>
          <p className="ra-admin-kicker">RenovAgent · private workspace</p>
          <h1 id="admin-title">Admin</h1>
          <p>Projects, sourcing and tools in one place.</p>
        </div>
        <a className="ra-admin-text" href="#projects">
          My Projects ↗
        </a>
      </header>
      {loading ? (
        <p role="status">Checking your workspace…</p>
      ) : error ? (
        <div className="ra-admin-box" role="alert">
          <p>{error}</p>
          <button onClick={() => setRefresh((n) => n + 1)}>Try again</button>
        </div>
      ) : !owner ? (
        <div className="ra-admin-box ra-admin-access">
          <h2>Sign in to manage projects</h2>
          <p>This area is private to your account. Guest sessions cannot use it.</p>
          <SignInChoices
            providers={session?.providers}
            showGuest={false}
            onSignedIn={() => setRefresh((n) => n + 1)}
          />
        </div>
      ) : (
        <>
          <div className="ra-admin-metrics" aria-label="Workspace summary">
            <div>
              <b>{activeProjects.length}</b>
              <span>Projects</span>
            </div>
            <div>
              <b>{activeProjects.filter((p) => p.designRevision).length}</b>
              <span>Saved designs</span>
            </div>
            <div>
              <b>{activeProjects.filter((p) => !p.designRevision).length}</b>
              <span>Planning projects</span>
            </div>
          </div>
          <div className="ra-admin-grid">
            <section className="ra-admin-box">
              <div className="ra-admin-section-head">
                <h2>Projects</h2>
                <label>
                  <span className="ra-admin-sr">Search projects</span>
                  <input
                    type="search"
                    placeholder="Search projects"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                  />
                </label>
              </div>
              <div className="ra-admin-filters">
                <div className="ra-admin-tabs" aria-label="Projects filter">
                  <button
                    aria-pressed={!archiveView}
                    onClick={() => {
                      setArchiveView(false);
                      setFolderFilter('');
                    }}
                  >
                    Active
                  </button>
                  <button
                    aria-pressed={archiveView}
                    onClick={() => {
                      setArchiveView(true);
                      setFolderFilter('');
                    }}
                  >
                    Archive ({projects.length - activeProjects.length})
                  </button>
                </div>
                {folders.length > 0 && (
                  <label>
                    <span className="ra-admin-sr">Folder</span>
                    <select value={folderFilter} onChange={(e) => setFolderFilter(e.target.value)}>
                      <option value="">All folders</option>
                      {folders.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {organizeError && <p role="alert">{organizeError}</p>}
              <datalist id="ra-admin-folders">
                {folders.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
              {visible.length ? (
                <div className="ra-admin-list">
                  {visible.map((p) => (
                    <article key={p.id}>
                      <div>
                        <h3>{p.name}</h3>
                        <small>
                          {p.folder && <span className="ra-admin-folder">{p.folder} · </span>}
                          {p.designRevision
                            ? `${p.rooms} rooms · Design rev ${p.designRevision}`
                            : 'Planning · Notebook'}
                        </small>
                      </div>
                      <div className="ra-admin-row-actions">
                        {p.designRevision && (
                          <a href={`#design/${encodeURIComponent(p.id)}/${p.designRevision}`}>
                            Design
                          </a>
                        )}
                        <a href={`#project/${encodeURIComponent(p.id)}/notebook`}>Open ↗</a>
                        <button
                          className="ra-admin-text"
                          onClick={() => {
                            setEditing(editing === p.id ? null : p.id);
                            setFolderDraft(p.folder ?? '');
                            setPrivateNameDraft(p.name);
                          }}
                          aria-label={`Edit ${p.name} name and folder`}
                        >
                          Edit
                        </button>
                        <button
                          className="ra-admin-text"
                          disabled={organizeBusy}
                          onClick={() => void organize(p, { archived: !p.archived })}
                          aria-label={`${p.archived ? 'Restore' : 'Archive'} ${p.name}`}
                        >
                          {p.archived ? 'Restore' : 'Archive'}
                        </button>
                        {editing === p.id && (
                          <div className="ra-admin-folder-edit">
                            <label>
                              <span className="ra-admin-sr">Private project name</span>
                              <input
                                value={privateNameDraft}
                                maxLength={300}
                                placeholder="Private project name"
                                onChange={(e) => setPrivateNameDraft(e.target.value)}
                              />
                            </label>
                            <label>
                              <span className="ra-admin-sr">Folder name</span>
                              <input
                                placeholder="Folder name (blank = none)"
                                list="ra-admin-folders"
                                maxLength={80}
                                value={folderDraft}
                                onChange={(e) => setFolderDraft(e.target.value)}
                              />
                            </label>
                            <button
                              disabled={organizeBusy}
                              onClick={() =>
                                void organize(p, {
                                  folder: folderDraft.trim() || null,
                                  privateName: privateNameDraft.trim() || null,
                                })
                              }
                            >
                              Save
                            </button>
                          </div>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <p>{q ? 'No matching projects.' : 'No projects yet. Start with a name.'}</p>
              )}
            </section>
            <section className="ra-admin-box">
              <h2>New project</h2>
              <p>Start from scratch. No photos, measurements or estimates are assumed.</p>
              <form className="ra-admin-form" onSubmit={createProject}>
                <label>
                  Project name
                  <input
                    value={name}
                    required
                    maxLength={300}
                    placeholder="e.g. House renovation"
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label>
                  What needs doing? (optional)
                  <textarea
                    value={brief}
                    maxLength={4000}
                    rows={5}
                    placeholder="Describe the rooms, priorities and work you have in mind."
                    onChange={(e) => setBrief(e.target.value)}
                  />
                </label>
                <button className="ra-admin-primary" disabled={busy || !ownerId || !name.trim()}>
                  {busy ? 'Creating…' : 'Create private project'}
                </button>
                {createError && <p role="alert">{createError}</p>}
              </form>
            </section>
          </div>
          <section className="ra-admin-box">
            <h2>Tools</h2>
            <div className="ra-admin-tools">
              <a href="#new-project">
                <b>Photo Studio</b>
                <span>Upload photos, room design and swaps</span>
              </a>
              <a href="#workspace/projects">
                <b>Project workspace</b>
                <span>Planning, scope and technical review</span>
              </a>
              <a href="https://materials.renovagent.app/browse">
                <b>Materials catalog</b>
                <span>Supplier prices and product comparisons</span>
              </a>
              <a href="#connect">
                <b>Agent connections</b>
                <span>Connect or manage your MCP clients</span>
              </a>
            </div>
          </section>
          <section className="ra-admin-box">
            <div className="ra-admin-section-head">
              <h2>Configured services</h2>
              <button className="ra-admin-text" onClick={() => setRefresh((n) => n + 1)}>
                Refresh
              </button>
            </div>
            <div className="ra-admin-services">
              {(
                [
                  ['Workspace', true],
                  ['Muse', session?.muse],
                  ['Jev', session?.jev],
                  ['HD render', session?.render],
                ] as const
              ).map(([label, configured]) => (
                <span key={label}>
                  <i className={configured ? 'on' : ''} />
                  {label} <small>{configured ? 'Configured' : 'Not configured'}</small>
                </span>
              ))}
            </div>
            <p className="ra-admin-footnote">
              Configuration only; no inference calls or external health checks run here. This
              dashboard only manages your account.
            </p>
          </section>
        </>
      )}
    </section>
  );
}
