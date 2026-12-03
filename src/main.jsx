import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

const STATUSES = ["applied", "interviewing", "offer", "rejected", "withdrawn"];

const emptyApplication = {
  company: "",
  role: "",
  status: "applied",
  job_description: "",
  job_url: "",
  applied_date: "",
  notes: "",
};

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
      if (editing) {
        await api(`/api/applications/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify(form),
        });
      } else {
        await api("/api/applications", {
          method: "POST",
          body: JSON.stringify(form),
        });
      }
      await loadData();
      setMessage(editing ? "Application updated." : "Application added.");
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
      setMessage("Application deleted.");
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
      setMessage(`Moved ${application.role} to ${status}.`);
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
      setImportMessage("Job details imported. Review them before saving.");
    } catch (reason) {
      setError(reason.message);
    } finally {
      setImporting(false);
    }
  }

  if (!authChecked) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">RoleRadar</span>
        </header>
        <main className="auth-main">
          <div className="panel auth-card">
            <p className="subtitle">Checking session...</p>
          </div>
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <span className="brand">RoleRadar</span>
        </header>
        <main className="auth-main">
          <section className="panel auth-card">
            <p className="eyebrow">Private workspace</p>
            <h1>Sign in to RoleRadar</h1>
            <p className="subtitle">
              Track your job applications and generate tailored resume and cover-letter drafts.
            </p>
            {error && (
              <div className="notice error auth-notice">
                {error}
                <button onClick={() => setError("")}>x</button>
              </div>
            )}
            <a className="primary-button google-button" href="/api/auth/login">
              Sign in with Google
            </a>
            <button className="secondary-button guest-button" onClick={loginAsGuest}>
              Continue as guest
            </button>
            <p className="guest-note">Guest applications are separate from your Google account.</p>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={() => setView("dashboard")}>RoleRadar</button>
        <nav>
          <button className="nav-button" onClick={() => setView("settings")}>Resume settings</button>
          <button className="primary-button" onClick={openAdd}>Add application</button>
          <span className="user-email" title={user.email}>{user.email}</span>
          <button className="secondary-button" onClick={logout}>Log out</button>
        </nav>
      </header>

      <main>
        {message && <div className="notice success">{message}<button onClick={() => setMessage("")}>x</button></div>}
        {error && <div className="notice error">{error}<button onClick={() => setError("")}>x</button></div>}

        {view === "dashboard" && (
          <>
            <section className="page-heading">
              <div>
                <p className="eyebrow">Job search overview</p>
                <h1>Your applications</h1>
                <p>Keep every opportunity and next step in one place.</p>
              </div>
              <span className="total">{applications.length} total</span>
            </section>
            <section className="board">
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
                      <h2>{status}</h2><span>{items.length}</span>
                    </div>
                    {items.map((application) => (
                      <article
                        className={`application-card${draggedApplicationId === application.id ? " is-dragging" : ""}`}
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
                        <h3>{application.role}</h3>
                        <p>{application.company}</p>
                        {application.applied_date && <small>Applied {application.applied_date}</small>}
                        <div className="card-actions">
                          <button onClick={() => openEdit(application)}>Edit</button>
                          <button className="danger" onClick={() => deleteApplication(application.id)}>Delete</button>
                        </div>
                      </article>
                    ))}
                    {items.length === 0 && <div className="empty-card">No applications</div>}
                  </div>
                );
              })}
            </section>
          </>
        )}

        {view === "settings" && (
          <section className="content-column">
            <p className="eyebrow">AI profile</p>
            <h1>Settings</h1>
            <p className="subtitle">Your resume is used to tailor drafts for each application.</p>
            <form className="panel" onSubmit={saveResume}>
              <label htmlFor="resume">Resume text</label>
              <textarea id="resume" rows="20" value={profile.resume_text || ""} onChange={(event) => setProfile({ resume_text: event.target.value })} />
              <div className="form-actions">
                <button type="button" className="secondary-button cancel-button" onClick={() => setView("dashboard")}>Cancel</button>
                <button className="primary-button" disabled={loading}>{loading ? "Saving..." : "Save resume"}</button>
              </div>
            </form>
          </section>
        )}

        {view === "form" && (
          <section className="content-column">
            <p className="eyebrow">{editing ? "Update opportunity" : "New opportunity"}</p>
            <h1>{editing ? "Edit application" : "Add application"}</h1>
            {editing && (
              <div className="draft-panel">
                <div>
                  <h2>{form.ai_draft ? "AI draft" : "Create an AI draft"}</h2>
                  <p>Uses your resume from Settings</p>
                </div>
                <button className="secondary-button" onClick={generateDraft} disabled={loading}>
                  {loading ? "Generating..." : form.ai_draft ? "Regenerate draft" : "Generate AI draft"}
                </button>
                {form.ai_draft && <textarea className="draft-output" readOnly rows="16" value={form.ai_draft} />}
              </div>
            )}
            <form className="panel form-grid" onSubmit={saveApplication}>
              <Field label="Company *" name="company" value={form.company} onChange={(value) => setForm({ ...form, company: value })} required />
              <Field label="Role *" name="role" value={form.role} onChange={(value) => setForm({ ...form, role: value })} required />
              <div>
                <label htmlFor="status">Status</label>
                <select id="status" value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
                  {STATUSES.map((status) => <option value={status} key={status}>{status}</option>)}
                </select>
              </div>
              <Field label="Applied date" name="applied_date" type="date" value={form.applied_date || ""} onChange={(value) => setForm({ ...form, applied_date: value })} />
              <div className="full-width">
                <label htmlFor="job_url">Job posting URL</label>
                <div className="import-row">
                  <input id="job_url" name="job_url" type="url" value={form.job_url || ""} onChange={(event) => setForm({ ...form, job_url: event.target.value })} />
                  <button type="button" className="secondary-button import-button" onClick={importJobDetails} disabled={importing || loading}>
                    {importing ? "Importing..." : "Import from link"}
                  </button>
                </div>
                <p className="field-hint">We’ll try to fill the company, role, and description from the public page.</p>
                {importMessage && <p className="import-feedback">{importMessage}</p>}
              </div>
              <div className="full-width">
                <label htmlFor="job_description">Job description</label>
                <RichTextEditor id="job_description" value={form.job_description || ""} onChange={(value) => setForm({ ...form, job_description: value })} />
              </div>
              <div className="full-width">
                <label htmlFor="notes">Notes</label>
                <textarea id="notes" rows="4" value={form.notes || ""} onChange={(event) => setForm({ ...form, notes: event.target.value })} />
              </div>
              <div className="form-actions full-width">
                {editing && <button type="button" className="delete-button" onClick={() => deleteApplication(editing.id)}>Delete</button>}
                <button type="button" className="secondary-button" onClick={() => setView("dashboard")}>Cancel</button>
                <button className="primary-button" disabled={loading}>{loading ? "Saving..." : "Save changes"}</button>
              </div>
            </form>
          </section>
        )}
      </main>
    </div>
  );
}

function Field({ label, name, value, onChange, type = "text", required = false }) {
  return (
    <div>
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} type={type} value={value} onChange={(event) => onChange(event.target.value)} required={required} />
    </div>
  );
}

const RICH_TAGS = new Set(["P", "BR", "STRONG", "B", "EM", "I", "U", "H1", "H2", "H3", "H4", "UL", "OL", "LI", "BLOCKQUOTE", "A"]);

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
