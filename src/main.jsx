import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CursorEffectLayer, CursorEffectsSettings, useCursorEffects } from "./cursorEffects.jsx";
import { applicationTimestamp, layoutRadarApplications } from "./radarLayout.js";
import "./styles.css";

const STATUSES = ["applied", "interviewing", "offer", "rejected", "withdrawn"];
const STATUS_LABELS = {
  applied: "Applied",
  interviewing: "Interview",
  offer: "Offer",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

const emptyApplication = {
  company: "",
  role: "",
  status: "applied",
  job_description: "",
  job_url: "",
  applied_date: "",
  notes: "",
};

function statusClass(status) {
  return `status-${STATUSES.includes(status) ? status : "applied"}`;
}

function formatSignalTime(application) {
  const timestamp = applicationTimestamp(application);
  if (!timestamp) return "TIME UNKNOWN";
  return new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit" }).format(timestamp);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || "Request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}

function App() {
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [applications, setApplications] = useState([]);
  const [profile, setProfile] = useState({ resume_text: "" });
  const [view, setView] = useState("dashboard");
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyApplication);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState("");
  const [draggedApplicationId, setDraggedApplicationId] = useState(null);
  const [dropTargetStatus, setDropTargetStatus] = useState(null);
  const [updatingApplicationIds, setUpdatingApplicationIds] = useState(() => new Set());
  const updatingApplicationIdsRef = useRef(new Set());
  const [radarSignal, setRadarSignal] = useState(null);
  const { preferences: cursorPreferences, updatePreferences: updateCursorPreferences, resetPreferences: resetCursorPreferences, storageError: cursorStorageError } = useCursorEffects();
  const activeCursorEffect = cursorPreferences.enabled ? cursorPreferences.effect : "off";

  useEffect(() => {
    if (!radarSignal) return undefined;
    const timeout = window.setTimeout(() => setRadarSignal(null), 2600);
    return () => window.clearTimeout(timeout);
  }, [radarSignal]);

  async function loadData() {
    try {
      const [items, resume] = await Promise.all([
        api("/api/applications"),
        api("/api/profile"),
      ]);
      setApplications(items);
      setProfile(resume);
      setError("");
    } catch (reason) {
      if (reason.status === 401) {
        setUser(null);
        return;
      }
      setError(reason.message);
    }
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authError = params.get("auth_error");
    if (authError) {
      setError(
        authError === "unauthorized"
          ? "This Google account is not authorized to access RoleRadar."
          : `Google sign-in failed (${authError}). Check your Flask terminal and Google OAuth redirect URI.`
      );
      window.history.replaceState({}, "", "/");
    }

    async function checkSession() {
      try {
        const data = await api("/api/auth/me");
        if (data?.user) {
          setUser(data.user);
          await loadData();
        }
      } catch (reason) {
        setError(reason.message);
      } finally {
        setAuthChecked(true);
      }
    }

    checkSession();
  }, []);

  async function logout() {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // Clear local session state even if the request fails
    }
    setUser(null);
    setView("dashboard");
    setMessage("");
  }

  function recordSignal(application, fromStatus, kind) {
    setRadarSignal({
      id: application.id,
      status: application.status,
      fromStatus,
      kind,
      nonce: Date.now(),
    });
  }

  async function loginAsGuest() {
    setError("");
    try {
      const data = await api("/api/auth/guest", { method: "POST" });
      setUser(data.user);
      await loadData();
    } catch (reason) {
      setError(reason.message);
    }
  }

  function openAdd() {
    setEditing(null);
    setForm(emptyApplication);
    setView("form");
  }

  function openEdit(application) {
    setEditing(application);
    setForm({ ...emptyApplication, ...application });
    setView("form");
  }

  async function saveApplication(event) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      let saved;
      if (editing) {
        saved = await api(`/api/applications/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify(form),
        });
      } else {
        saved = await api("/api/applications", {
          method: "POST",
          body: JSON.stringify(form),
        });
      }
      await loadData();
      if (!editing) {
        recordSignal(saved, null, "new");
        setMessage(`New signal detected: ${saved.role}.`);
      } else if (editing.status !== saved.status) {
        recordSignal(saved, editing.status, saved.status);
        setMessage(`${saved.role} moved to ${STATUS_LABELS[saved.status] || saved.status}.`);
      } else {
        setMessage("Application updated.");
      }
      setView("dashboard");
    } catch (reason) {
      setError(reason.message);
    } finally {
      setLoading(false);
    }
  }

  async function deleteApplication(id) {
    if (!window.confirm("Delete this application?")) return;
    try {
      await api(`/api/applications/${id}`, { method: "DELETE" });
      await loadData();
      setMessage("Application signal removed.");
      setView("dashboard");
    } catch (reason) {
      setError(reason.message);
    }
  }

  async function moveApplication(applicationId, status) {
    const application = applications.find((item) => String(item.id) === String(applicationId));
    if (!application || application.status === status || updatingApplicationIdsRef.current.has(application.id)) return;

    updatingApplicationIdsRef.current.add(application.id);
    setUpdatingApplicationIds(new Set(updatingApplicationIdsRef.current));
    setApplications((current) =>
      current.map((item) => item.id === application.id ? { ...item, status } : item)
    );
    setError("");

    try {
      const updated = await api(`/api/applications/${application.id}`, {
        method: "PUT",
        body: JSON.stringify({
          company: application.company,
          role: application.role,
          status,
          job_description: application.job_description || "",
          job_url: application.job_url || "",
          applied_date: application.applied_date || "",
          notes: application.notes || "",
        }),
      });
      setApplications((current) =>
        current.map((item) => item.id === updated.id ? updated : item)
      );
      recordSignal(updated, application.status, status);
      setMessage(`${application.role} moved to ${STATUS_LABELS[status] || status}.`);
    } catch (reason) {
      setApplications((current) =>
        current.map((item) => item.id === application.id ? { ...item, status: application.status } : item)
      );
      setError(reason.message);
    } finally {
      updatingApplicationIdsRef.current.delete(application.id);
      setUpdatingApplicationIds(new Set(updatingApplicationIdsRef.current));
    }
  }

  async function saveResume(event) {
    event.preventDefault();
    setLoading(true);
    try {
      const saved = await api("/api/profile", {
        method: "PUT",
        body: JSON.stringify(profile),
      });
      setProfile(saved);
      setMessage("Resume profile saved.");
      setError("");
    } catch (reason) {
      setError(reason.message);
    } finally {
      setLoading(false);
    }
  }

  async function generateDraft() {
    setLoading(true);
    setError("");
    try {
      const result = await api(`/api/applications/${editing.id}/draft`, {
        method: "POST",
      });
      setForm((current) => ({ ...current, ai_draft: result.ai_draft }));
      setEditing((current) => ({ ...current, ai_draft: result.ai_draft }));
      await loadData();
      setMessage("AI draft generated.");
    } catch (reason) {
      setError(reason.message);
    } finally {
      setLoading(false);
    }
  }

  async function importJobDetails() {
    if (!form.job_url?.trim()) {
      setError("Paste a job posting link first.");
      return;
    }
    setImporting(true);
    setImportMessage("");
    setError("");
    try {
      const imported = await api("/api/import-job", {
        method: "POST",
        body: JSON.stringify({ url: form.job_url.trim() }),
      });
      setForm((current) => ({
        ...current,
        company: imported.company || current.company,
        role: imported.role || current.role,
        job_description: imported.job_description || current.job_description,
        job_url: imported.job_url || current.job_url,
      }));
      setImportMessage(
        imported.warnings?.length
          ? `Review the imported details. ${imported.warnings.join(" ")}`
          : "Job details imported. Review them before saving."
      );
    } catch (reason) {
      setError(reason.message);
    } finally {
      setImporting(false);
    }
  }

  const activeApplications = applications.filter((application) =>
    ["applied", "interviewing"].includes(application.status)
  );
  const interviews = applications.filter((application) => application.status === "interviewing");
  const offers = applications.filter((application) => application.status === "offer");
  const recentApplications = [...applications]
    .sort((left, right) => applicationTimestamp(right) - applicationTimestamp(left))
    .slice(0, 4);
  const signalRatio = applications.length
    ? Math.round((activeApplications.length / applications.length) * 100)
    : 0;

  if (!authChecked) {
    return (
      <div className="app-shell auth-shell">
        <CursorEffectLayer effect={activeCursorEffect} />
        <main className="auth-layout auth-loading">
          <span className="brand"><span className="brand-mark">RR</span> ROLE<span>//</span>RADAR</span>
          <div className="auth-loading-state">
            <span className="signal-indicator" />
            <p className="eyebrow">Verifying operator clearance</p>
            <p className="mono">ESTABLISHING SECURE LINK...</p>
          </div>
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="app-shell auth-shell">
        <CursorEffectLayer effect={activeCursorEffect} />
        <header className="auth-topbar">
          <span className="brand"><span className="brand-mark">RR</span> ROLE<span>//</span>RADAR</span>
          <span className="mono">CAREER OPERATIONS SYSTEM <span className="build-tag">LOCAL CONSOLE</span></span>
        </header>
        <main className="auth-layout">
          <section className="auth-brief">
            <div className="eyebrow"><span className="signal-indicator" /> PRIVATE CAREER NETWORK</div>
            <h1>Every opportunity<br />leaves a <em>signal.</em></h1>
            <p className="auth-description">
              A focused operations console for tracking the roles that move your career forward.
            </p>
            <div className="auth-radar-wrap">
              <RadarDisplay applications={[]} compact />
              <div className="auth-radar-readout mono">
                <span>PASSIVE SCAN</span><span>AWAITING OPERATOR</span>
              </div>
            </div>
            <div className="auth-coordinates mono">
              <span>SECTOR 03 / RANGE 100</span><span>LOCAL CONSOLE</span>
            </div>
          </section>
          <section className="auth-card">
            <div className="auth-card-header">
              <span className="eyebrow">OPERATOR ACCESS</span>
              <span className="mono">AUTH / 01</span>
            </div>
            <div className="auth-card-copy">
              <h2>Sign in to your console</h2>
              <p>Resume your search exactly where you left it.</p>
            </div>
            {error && (
              <div className="notice error auth-notice" role="alert">
                <span>{error}</span>
                <button aria-label="Dismiss error" onClick={() => setError("")}>×</button>
              </div>
            )}
            <a className="primary-button google-button" href="/api/auth/login">
              <GoogleGlyph />
              <span>Continue with Google</span>
              <span className="button-arrow">↗</span>
            </a>
            <div className="auth-divider"><span>OR ENTER THE FIELD</span></div>
            <button className="secondary-button guest-button" onClick={loginAsGuest}>
              <span className="guest-button-icon">G</span>
              <span>Continue as guest</span>
              <span className="button-arrow">→</span>
            </button>
            <p className="guest-note">A private, temporary workspace. Your guest data is removed when you log out.</p>
            <div className="auth-security mono"><span>●</span> SIGNED SESSION <span>LOCAL SESSION</span></div>
          </section>
        </main>
        <footer className="auth-footer mono"><span>ROLE//RADAR</span><span>MAKE YOUR NEXT MOVE COUNT</span><span>© 2026</span></footer>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <CursorEffectLayer effect={activeCursorEffect} />
      <header className="topbar">
        <div className="brand-group">
          <button className="brand" onClick={() => setView("dashboard")} aria-label="RoleRadar command deck">
            <span className="brand-mark"><BrandGlyph /></span>
            <span>ROLE<span>//</span>RADAR</span>
          </button>
          <span className="brand-caption mono">CAREER OPERATIONS</span>
        </div>
        <nav className="topbar-nav" aria-label="Main navigation">
          <button className={`nav-button${view === "dashboard" ? " is-active" : ""}`} onClick={() => setView("dashboard")}>
            <span className="nav-index mono">01</span> Command deck
          </button>
          <button className={`nav-button${view === "settings" ? " is-active" : ""}`} onClick={() => setView("settings")}>
            <span className="nav-index mono">02</span> Resume file
          </button>
        </nav>
        <div className="topbar-utilities">
          <span className="connection-status mono"><span className="signal-indicator" /> SYSTEM READY</span>
          <span className={`operator-badge${user.guest ? " is-guest" : ""}`} title={user.email}>
            <span className="operator-avatar">{user.guest ? "G" : (user.name || user.email || "O").slice(0, 1).toUpperCase()}</span>
            <span className="operator-name">{user.guest ? "GUEST OPERATOR" : user.name || user.email}</span>
          </span>
          <button className="logout-button mono" onClick={logout}>LOG OUT <span>↗</span></button>
        </div>
      </header>

      <main className="app-main">
        {(message || error) && (
          <div className={`notice ${error ? "error" : "success"}`} role={error ? "alert" : "status"}>
            <span className="notice-marker">{error ? "!" : ">"}</span>
            <span>{error || message}</span>
            <button aria-label="Dismiss notification" onClick={() => { setError(""); setMessage(""); }}>×</button>
          </div>
        )}

        {view === "dashboard" && (
          <div className="dashboard-view">
            <section className="page-heading">
              <div className="heading-copy">
                <p className="eyebrow mono"><span className="signal-indicator" /> CAREER OPERATIONS / COMMAND DECK</p>
                <h1>Mission control<span className="heading-period">.</span></h1>
                <p>Your search, in focus. Every move moves you closer.</p>
              </div>
              <div className="heading-controls">
                <div className="scan-state mono"><span className="scan-state-label">TRACKING</span><strong>{String(applications.length).padStart(2, "0")} SIGNALS</strong></div>
                <button className="primary-button add-button" onClick={openAdd}><span>+</span> Log opportunity</button>
              </div>
            </section>

            <section className="metrics-grid" aria-label="Application statistics">
              <MetricCard label="Total signals" value={applications.length} note="Across all sectors" tone="green" />
              <MetricCard label="In motion" value={activeApplications.length} note={`${signalRatio}% of your pipeline`} tone="cyan" />
              <MetricCard label="Interviews" value={interviews.length} note="At interview stage" tone="amber" />
              <MetricCard label="Offers" value={offers.length} note="At offer stage" tone="offer" />
            </section>

            <section className="dashboard-intel">
              <RadarPanel applications={applications} signal={radarSignal} onSelect={openEdit} />
              <aside className="intel-stack">
                <section className="console-panel activity-panel">
                  <div className="panel-heading">
                    <div><p className="eyebrow mono">RECENT CONTACTS</p><h2>Signal log</h2></div>
                    <span className="panel-index mono">FEED / LATEST</span>
                  </div>
                  {recentApplications.length ? (
                    <div className="activity-list">
                      {recentApplications.map((application, index) => (
                        <button className="activity-row" key={application.id} onClick={() => openEdit(application)}>
                          <span className={`activity-marker ${statusClass(application.status)}`}>{String(index + 1).padStart(2, "0")}</span>
                          <span className="activity-copy">
                            <strong>{application.role}</strong>
                            <span>{application.company}</span>
                          </span>
                          <span className="activity-meta">
                            <StatusBadge status={application.status} compact />
                            <time>{formatSignalTime(application)}</time>
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="activity-empty">
                      <span className="empty-wave" />
                      <p>NO TRANSMISSIONS YET</p>
                      <span>Your first opportunity will appear here.</span>
                    </div>
                  )}
                  <div className="panel-foot mono"><span>LAST UPDATED</span><span>{String(applications.length).padStart(2, "0")} RECORDS</span></div>
                </section>

                <section className="console-panel distribution-panel">
                  <div className="panel-heading">
                    <div><p className="eyebrow mono">SEARCH COMPOSITION</p><h2>Stage distribution</h2></div>
                    <span className="panel-index mono">STATUS / COUNTS</span>
                  </div>
                  <div className="distribution-list">
                    {STATUSES.map((status) => {
                      const count = applications.filter((item) => item.status === status).length;
                      const width = applications.length ? (count / applications.length) * 100 : 0;
                      return (
                        <div className="distribution-row" key={status}>
                          <div className="distribution-label"><StatusBadge status={status} compact /><span>{count}</span></div>
                          <div className="distribution-track"><span className={statusClass(status)} style={{ width: `${width}%` }} /></div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="panel-foot mono"><span>PIPELINE ACTIVITY</span><span>{signalRatio}% ACTIVE</span></div>
                </section>
              </aside>
            </section>

            <section className="board-section">
              <div className="board-section-heading">
                <div><p className="eyebrow mono">OPPORTUNITY TRACKING</p><h2>Active sectors</h2></div>
                <p className="board-hint mono"><span>DRAG</span> A SIGNAL TO UPDATE ITS STATUS</p>
              </div>
              <div className="board">
              {STATUSES.map((status) => {
                const items = applications.filter((item) => item.status === status);
                return (
                  <div
                    className={`board-column${dropTargetStatus === status ? " is-drop-target" : ""}`}
                    key={status}
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDropTargetStatus(status);
                    }}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) setDropTargetStatus(null);
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const applicationId = event.dataTransfer.getData("text/plain");
                      setDropTargetStatus(null);
                      setDraggedApplicationId(null);
                      if (applicationId) moveApplication(applicationId, status);
                    }}
                  >
                    <div className="column-heading">
                      <div className="column-title"><span className={`column-signal ${statusClass(status)}`} /><h3>{STATUS_LABELS[status]}</h3></div>
                      <span className="column-count mono">{String(items.length).padStart(2, "0")}</span>
                    </div>
                    {items.map((application) => (
                      <article
                        className={`application-card ${statusClass(application.status)}${draggedApplicationId === application.id ? " is-dragging" : ""}${radarSignal?.id === application.id && radarSignal.kind === "new" ? " is-new-signal" : ""}`}
                        key={application.id}
                        draggable={!updatingApplicationIds.has(application.id)}
                        onDragStart={(event) => {
                          event.dataTransfer.effectAllowed = "move";
                          event.dataTransfer.setData("text/plain", String(application.id));
                          setDraggedApplicationId(application.id);
                        }}
                        onDragEnd={() => {
                          setDraggedApplicationId(null);
                          setDropTargetStatus(null);
                        }}
                      >
                        <div className="application-card-top">
                          <StatusBadge status={application.status} compact />
                          <span className="drag-grip" aria-hidden="true">⠿</span>
                        </div>
                        <button className="application-card-title" onClick={() => openEdit(application)}>{application.role}</button>
                        <p className="application-company">{application.company}</p>
                        {application.applied_date && <p className="application-date mono">FILED {application.applied_date}</p>}
                        <div className="card-actions">
                          <button onClick={() => openEdit(application)}>Open dossier <span>↗</span></button>
                          <button className="card-delete" aria-label={`Delete ${application.role} at ${application.company}`} onClick={() => deleteApplication(application.id)}>×</button>
                        </div>
                      </article>
                    ))}
                    {items.length === 0 && (
                      <div className="empty-card">
                        <span className="empty-card-crosshair">+</span>
                        <span>Sector quiet</span>
                        <small>No active signals</small>
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </section>
          </div>
        )}

        {view === "settings" && (
          <section className="settings-view page-transition">
            <PageHeading eyebrow="PERSONNEL FILE / SOURCE MATERIAL" title="Resume settings" description="Your experience is the signal behind every tailored draft." />
            <div className="settings-layout">
              <aside className="console-panel settings-aside">
                <div className="settings-emblem"><BrandGlyph /></div>
                <p className="eyebrow mono">OPERATOR PROFILE</p>
                <h2>Source file</h2>
                <p className="settings-aside-copy">Keep your base resume current. RoleRadar uses this text only when you request an AI draft.</p>
                <div className="settings-stat mono"><span>PROFILE STATUS</span><strong className={profile.resume_text?.trim() ? "is-ready" : ""}>{profile.resume_text?.trim() ? "READY FOR BRIEFING" : "AWAITING SOURCE FILE"}</strong></div>
                <div className="settings-stat mono"><span>CHARACTERS STORED</span><strong>{(profile.resume_text || "").length.toLocaleString()}</strong></div>
                <p className="settings-privacy mono">PRIVATE TO THIS WORKSPACE</p>
              </aside>
              <form className="console-panel resume-form" onSubmit={saveResume}>
                <div className="panel-heading">
                  <div><p className="eyebrow mono">RESUME INGEST</p><h2>Career source material</h2></div>
                  <span className="panel-index mono">TXT / 01</span>
                </div>
                <label htmlFor="resume">Resume text</label>
                <textarea id="resume" rows="18" value={profile.resume_text || ""} onChange={(event) => setProfile({ resume_text: event.target.value })} placeholder="Paste your resume text here. Include your experience, skills, education, and accomplishments." />
                <div className="resume-form-foot"><span className="mono">{(profile.resume_text || "").length.toLocaleString()} CHARACTERS</span><span className="mono">AUTOSAVE DISABLED</span></div>
                <div className="form-actions">
                  <button type="button" className="secondary-button" onClick={() => setView("dashboard")}>Return to command deck</button>
                  <button className="primary-button" disabled={loading}>{loading ? "Saving file..." : "Save source file"}</button>
                </div>
              </form>
            </div>
            <CursorEffectsSettings
              preferences={cursorPreferences}
              onChange={updateCursorPreferences}
              onReset={resetCursorPreferences}
              error={cursorStorageError}
            />
          </section>
        )}

        {view === "form" && (
          <section className="application-editor page-transition">
            <div className="editor-heading">
              <button type="button" className="back-button mono" onClick={() => setView("dashboard")}>← COMMAND DECK</button>
              <PageHeading
                eyebrow={editing ? "DOSSIER UPDATE / EXISTING SIGNAL" : "NEW CONTACT / SIGNAL ACQUISITION"}
                title={editing ? "Edit opportunity" : "Log an opportunity"}
                description={editing ? `${form.company || "Company"} · ${form.role || "Role"}` : "Capture a promising role and get it on the board."}
              />
            </div>
            {editing && (
              <div className="draft-panel console-panel">
                <div className="draft-panel-copy">
                  <p className="eyebrow mono">AI BRIEFING / GEMINI</p>
                  <h2>{form.ai_draft ? "Draft on file" : "Prepare a tailored draft"}</h2>
                  <p>Grounded in your resume source file and this opportunity.</p>
                </div>
                <button className="secondary-button" onClick={generateDraft} disabled={loading}>
                  {loading ? "Generating..." : form.ai_draft ? "Regenerate draft" : "Generate AI draft"} <span>↗</span>
                </button>
                {form.ai_draft && <textarea className="draft-output" readOnly rows="16" value={form.ai_draft} />}
              </div>
            )}
            <form className="console-panel form-grid application-form" onSubmit={saveApplication}>
              <div className="form-section-label full-width"><span className="mono">01</span><div><strong>Signal identity</strong><small>Who is hiring, and for what mission?</small></div></div>
              <Field label="Company *" name="company" value={form.company} onChange={(value) => setForm({ ...form, company: value })} required />
              <Field label="Role *" name="role" value={form.role} onChange={(value) => setForm({ ...form, role: value })} required />
              <div className="field-group">
                <label htmlFor="status">Status</label>
                <select id="status" value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
                  {STATUSES.map((status) => <option value={status} key={status}>{STATUS_LABELS[status]}</option>)}
                </select>
              </div>
              <Field label="Applied date" name="applied_date" type="date" value={form.applied_date || ""} onChange={(value) => setForm({ ...form, applied_date: value })} />
              <div className="field-group full-width">
                <label htmlFor="job_url">Job posting URL</label>
                <div className="import-row">
                  <input id="job_url" name="job_url" type="url" value={form.job_url || ""} onChange={(event) => setForm({ ...form, job_url: event.target.value })} />
                  <button type="button" className="secondary-button import-button" onClick={importJobDetails} disabled={importing || loading}>
                    {importing ? "Scanning..." : "Scan listing"}
                  </button>
                </div>
                <p className="field-hint">We will try to retrieve public listing details. Review them before saving.</p>
                {importMessage && <p className="import-feedback"><span className="signal-indicator" /> {importMessage}</p>}
              </div>
              <div className="form-section-label full-width"><span className="mono">02</span><div><strong>Mission intelligence</strong><small>Details that help you prepare your next move.</small></div></div>
              <div className="field-group full-width">
                <label htmlFor="job_description">Job description</label>
                <RichTextEditor id="job_description" value={form.job_description || ""} onChange={(value) => setForm({ ...form, job_description: value })} />
              </div>
              <div className="field-group full-width">
                <label htmlFor="notes">Notes</label>
                <textarea id="notes" rows="4" value={form.notes || ""} onChange={(event) => setForm({ ...form, notes: event.target.value })} placeholder="Contacts, follow-up, interview prep..." />
              </div>
              <div className="form-actions full-width">
                {editing && <button type="button" className="delete-button" onClick={() => deleteApplication(editing.id)}>Delete signal</button>}
                <button type="button" className="secondary-button" onClick={() => setView("dashboard")}>Cancel</button>
                <button className="primary-button" disabled={loading}>{loading ? "Writing to board..." : editing ? "Save dossier" : "Add to radar"}</button>
              </div>
            </form>
          </section>
        )}
      </main>
    </div>
  );
}

function PageHeading({ eyebrow, title, description }) {
  return (
    <div className="page-heading">
      <div className="heading-copy">
        <p className="eyebrow mono">{eyebrow}</p>
        <h1>{title}<span className="heading-period">.</span></h1>
        <p>{description}</p>
      </div>
    </div>
  );
}

function MetricCard({ label, value, note, tone }) {
  return (
    <article className={`metric-card tone-${tone}`}>
      <div className="metric-card-top"><span className="metric-label mono">{label}</span><span className="metric-spark" /></div>
      <div className="metric-value"><AnimatedNumber value={value} /><span className="metric-unit">FILED</span></div>
      <p>{note}</p>
    </article>
  );
}

function AnimatedNumber({ value }) {
  const [displayValue, setDisplayValue] = useState(value);
  const previousValue = useRef(value);

  useEffect(() => {
    const from = previousValue.current;
    previousValue.current = value;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || from === value) {
      setDisplayValue(value);
      return undefined;
    }

    let frame = 0;
    const started = performance.now();
    const tick = (now) => {
      const progress = Math.min((now - started) / 550, 1);
      const eased = 1 - (1 - progress) ** 3;
      setDisplayValue(Math.round(from + (value - from) * eased));
      if (progress < 1) frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [value]);

  return <>{displayValue}</>;
}

function StatusBadge({ status, compact = false }) {
  return (
    <span className={`status-chip ${statusClass(status)}${compact ? " is-compact" : ""}`}>
      <span className="status-dot" />
      {STATUS_LABELS[status] || status}
    </span>
  );
}

function RadarPanel({ applications, signal, onSelect }) {
  return (
    <section className="console-panel radar-panel">
      <div className="panel-heading radar-panel-heading">
        <div><p className="eyebrow mono">SEARCH TELEMETRY</p><h2>Opportunity radar</h2></div>
        <span className="radar-live mono"><span className="signal-indicator" /> SWEEP ACTIVE</span>
      </div>
      <RadarDisplay applications={applications} signal={signal} onSelect={onSelect} />
      <div className="radar-legend mono">
        {STATUSES.map((status) => <span key={status}><i className={statusClass(status)} />{STATUS_LABELS[status].toUpperCase()}</span>)}
      </div>
      <div className="radar-panel-foot panel-foot mono"><span>RANGE 00—100</span><span>CONTACTS {String(applications.length).padStart(2, "0")}</span><span>SCAN AUTO</span></div>
    </section>
  );
}

function RadarDisplay({ applications, signal, onSelect, compact = false }) {
  const [hoveredId, setHoveredId] = useState(null);
  const [plotDiameter, setPlotDiameter] = useState(compact ? 343 : 442);
  const [activeClusterKey, setActiveClusterKey] = useState(null);
  const plotRef = useRef(null);
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return undefined;
    const updatePlotDiameter = () => setPlotDiameter(plot.clientWidth);
    updatePlotDiameter();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updatePlotDiameter);
      return () => window.removeEventListener("resize", updatePlotDiameter);
    }

    const resizeObserver = new ResizeObserver(updatePlotDiameter);
    resizeObserver.observe(plot);
    return () => resizeObserver.disconnect();
  }, []);

  const placements = useMemo(
    () => layoutRadarApplications(applications, plotDiameter),
    [applications, plotDiameter],
  );
  const placementById = useMemo(
    () => new Map(placements.flatMap((placement) => (
      placement.type === "cluster"
        ? placement.applications.map((application) => [application.id, placement])
        : [[placement.application.id, placement]]
    ))),
    [placements],
  );
  const hoveredApplication = applications.find((application) => application.id === hoveredId);
  const signalApplication = applications.find((application) => application.id === signal?.id);
  const activeCluster = placements.find((placement) => placement.key === activeClusterKey && placement.type === "cluster");
  const oldSignalPosition = useMemo(() => {
    if (!signalApplication || !signal?.fromStatus || signal.fromStatus === signal.status) return null;
    const previousApplications = applications.map((application) => (
      application.id === signalApplication.id
        ? { ...application, status: signal.fromStatus }
        : application
    ));
    const previousPlacements = layoutRadarApplications(previousApplications, plotDiameter);
    const previousPlacement = previousPlacements.find((placement) => (
      placement.type === "cluster"
        ? placement.applications.some((application) => application.id === signalApplication.id)
        : placement.application.id === signalApplication.id
    ));
    return previousPlacement?.point || null;
  }, [applications, plotDiameter, signal?.fromStatus, signal?.status, signalApplication]);
  const currentSignalPosition = signalApplication ? placementById.get(signalApplication.id)?.point : null;
  const hoveredPosition = hoveredApplication ? placementById.get(hoveredApplication.id)?.point : null;
  const tooltipAlignment = hoveredPosition
    ? `${Number.parseFloat(hoveredPosition.left) < 43 ? "is-left" : Number.parseFloat(hoveredPosition.left) > 57 ? "is-right" : "is-center"} ${Number.parseFloat(hoveredPosition.top) > 50 ? "is-above" : "is-below"}`
    : "";

  return (
    <div className={`radar-display${compact ? " is-compact" : ""}`} role="group" aria-label="Application status radar">
      <div className="radar-plot" ref={plotRef}>
        <svg className="radar-grid" viewBox="0 0 400 400" aria-hidden="true">
          <defs>
            <radialGradient id={compact ? "auth-radar-gradient" : "main-radar-gradient"}>
              <stop offset="0%" stopColor="#0d3d34" stopOpacity=".22" />
              <stop offset="100%" stopColor="#020c10" stopOpacity=".96" />
            </radialGradient>
          </defs>
          <circle className="radar-ground" cx="200" cy="200" r="196" fill={`url(#${compact ? "auth-radar-gradient" : "main-radar-gradient"})`} />
          {[48, 96, 144, 192].map((radius) => <circle className="radar-ring" key={radius} cx="200" cy="200" r={radius} />)}
          {[0, 45, 90, 135].map((angle) => (
            <line
              className="radar-axis"
              key={angle}
              x1="200"
              y1="8"
              x2="200"
              y2="392"
              transform={`rotate(${angle} 200 200)`}
            />
          ))}
          <line className="radar-crosshair" x1="8" y1="200" x2="392" y2="200" />
          <line className="radar-crosshair" x1="200" y1="8" x2="200" y2="392" />
          <circle className="radar-center-ring" cx="200" cy="200" r="4" />
          <text className="radar-coordinate" x="202" y="23">N 000</text>
          <text className="radar-coordinate" x="344" y="204">090 E</text>
          <text className="radar-coordinate" x="186" y="385">S 180</text>
          <text className="radar-coordinate" x="15" y="204">270 W</text>
        </svg>
        <div className="radar-sweep" aria-hidden="true" />
        <div className="radar-sweep-line" aria-hidden="true" />
        {placements.map((placement) => {
          if (placement.type === "cluster") {
            const count = placement.applications.length;
            return (
              <button
                className="radar-blip radar-cluster"
                key={placement.key}
                style={placement.point}
                aria-label={`${count} applications grouped in a radar cluster. Activate to select one.`}
                aria-expanded={activeClusterKey === placement.key}
                onClick={() => setActiveClusterKey((current) => current === placement.key ? null : placement.key)}
              >
                <span>{count}</span>
              </button>
            );
          }

          const { application } = placement;
          const isSignal = signal?.id === application.id;
          const tone = signal?.status === "offer" ? "is-offer" : signal?.status === "rejected" ? "is-lost" : "";
          return (
            <button
              className={`radar-blip ${statusClass(application.status)}${isSignal ? ` is-pinging ${tone}` : ""}`}
              key={placement.key}
              style={placement.point}
              aria-label={`${application.role} at ${application.company}, ${STATUS_LABELS[application.status] || application.status}`}
              onMouseEnter={() => setHoveredId(application.id)}
              onMouseLeave={() => setHoveredId(null)}
              onFocus={() => setHoveredId(application.id)}
              onBlur={() => setHoveredId(null)}
              onClick={() => onSelect(application)}
            >
              <span />
            </button>
          );
        })}
        {activeCluster && (
          <div className="radar-cluster-panel" role="dialog" aria-label={`${activeCluster.applications.length} applications in this radar cluster`}>
            <div className="radar-cluster-heading">
              <span className="mono">CONTACT CLUSTER · {activeCluster.applications.length}</span>
              <button type="button" aria-label="Close cluster list" onClick={() => setActiveClusterKey(null)}>×</button>
            </div>
            <div className="radar-cluster-list">
              {activeCluster.applications.map((application) => (
                <button
                  type="button"
                  className="radar-cluster-item"
                  key={application.id}
                  onClick={() => {
                    setActiveClusterKey(null);
                    onSelect(application);
                  }}
                >
                  <span className={`radar-cluster-status ${statusClass(application.status)}`} />
                  <span className="radar-cluster-copy"><strong>{application.role}</strong><small>{application.company}</small></span>
                  <span className="radar-cluster-open" aria-hidden="true">↗</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {oldSignalPosition && <span className={`radar-trail ${statusClass(signal.status)}`} key={`trail-${signal.nonce}`} style={oldSignalPosition} aria-hidden="true" />}
        {signal && currentSignalPosition && (
          <span className={`radar-ping ${statusClass(signal.status)} ${signal.kind === "new" ? "is-new" : ""} ${signal.status === "offer" ? "is-offer" : ""} ${signal.status === "rejected" ? "is-lost" : ""}`} key={`ping-${signal.nonce}`} style={currentSignalPosition} aria-hidden="true" />
        )}
        {applications.length === 0 && (
          <div className="radar-empty-center"><span className="radar-center-dot" /><span className="mono">{compact ? "STANDBY" : "AWAITING SIGNAL"}</span></div>
        )}
        {hoveredApplication && (
          <div className={`radar-tooltip ${statusClass(hoveredApplication.status)} ${tooltipAlignment}`} style={hoveredPosition}>
            <span className="mono">{STATUS_LABELS[hoveredApplication.status]?.toUpperCase() || "CONTACT"}</span>
            <strong>{hoveredApplication.role}</strong>
            <small>{hoveredApplication.company}</small>
            <span className="tooltip-prompt mono">OPEN DOSSIER ↗</span>
          </div>
        )}
      </div>
    </div>
  );
}

function BrandGlyph() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="16" cy="16" r="12" />
      <circle cx="16" cy="16" r="7" />
      <path d="M16 16 24 8M16 4v24M4 16h24" />
      <circle className="brand-glyph-blip" cx="22" cy="10" r="2" />
    </svg>
  );
}

function GoogleGlyph() {
  return (
    <svg className="google-glyph" viewBox="0 0 20 20" aria-hidden="true">
      <path fill="#4285F4" d="M19.6 10.23c0-.68-.06-1.36-.18-2.03H10v3.84h5.39a4.62 4.62 0 0 1-2 3.03v2.48h3.24c1.9-1.75 2.97-4.33 2.97-7.32Z" />
      <path fill="#34A853" d="M10 20c2.7 0 4.97-.9 6.63-2.45l-3.24-2.48c-.9.61-2.04.97-3.39.97-2.6 0-4.8-1.76-5.59-4.13H1.07v2.55A10 10 0 0 0 10 20Z" />
      <path fill="#FBBC05" d="M4.41 11.91a6 6 0 0 1 0-3.82V5.54H1.07a10 10 0 0 0 0 8.92l3.34-2.55Z" />
      <path fill="#EA4335" d="M10 3.96c1.47 0 2.79.51 3.83 1.52l2.87-2.87A9.6 9.6 0 0 0 10 0a10 10 0 0 0-8.93 5.54l3.34 2.55C5.2 5.72 7.4 3.96 10 3.96Z" />
    </svg>
  );
}

function Field({ label, name, value, onChange, type = "text", required = false }) {
  return (
    <div className="field-group">
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} type={type} value={value} onChange={(event) => onChange(event.target.value)} required={required} />
    </div>
  );
}

const RICH_TAGS = new Set(["P", "BR", "STRONG", "B", "EM", "I", "U", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "BLOCKQUOTE", "A"]);

function cleanRichNode(source, destination) {
  for (const child of source.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      destination.appendChild(document.createTextNode(child.nodeValue || ""));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    if (!RICH_TAGS.has(child.tagName)) {
      cleanRichNode(child, destination);
      continue;
    }
    const safe = document.createElement(child.tagName.toLowerCase());
    if (child.tagName === "A") {
      try {
        const url = new URL(child.getAttribute("href") || "");
        if (url.protocol === "http:" || url.protocol === "https:") safe.href = url.href;
      } catch {}
      safe.rel = "noopener noreferrer";
    }
    cleanRichNode(child, safe);
    destination.appendChild(safe);
  }
}

function richHtml(value) {
  const content = String(value || "");
  if (/<[a-z][^>]*>/i.test(content)) {
    const parsed = new DOMParser().parseFromString(content, "text/html");
    const clean = document.createElement("div");
    cleanRichNode(parsed.body, clean);
    return clean.innerHTML;
  }
  const escaped = content.split("\n").map((line) => line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")).filter(Boolean);
  return escaped.map((line) => line.startsWith("• ") || line.startsWith("- ") ? `<p>• ${line.slice(2)}</p>` : `<p>${line}</p>`).join("");
}

function RichTextEditor({ id, value, onChange }) {
  const editor = useRef(null);
  useEffect(() => {
    if (!editor.current) return;
    const safe = richHtml(value);
    if (richHtml(editor.current.innerHTML) !== safe) editor.current.innerHTML = safe;
  }, [value]);

  return (
    <div className="rich-editor">
      <div
        id={id}
        ref={editor}
        className="rich-text-input"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        onInput={(event) => onChange(event.currentTarget.innerHTML)}
      />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
