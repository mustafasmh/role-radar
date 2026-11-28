import React, { useEffect, useState } from "react";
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
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function App() {
  const [applications, setApplications] = useState([]);
  const [profile, setProfile] = useState({ resume_text: "" });
  const [view, setView] = useState("dashboard");
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyApplication);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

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
      setError(reason.message);
    }
  }

  useEffect(() => {
    loadData();
  }, []);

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

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={() => setView("dashboard")}>RoleRadar</button>
        <nav>
          <button className="nav-button" onClick={() => setView("settings")}>Resume settings</button>
          <button className="primary-button" onClick={openAdd}>Add application</button>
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
                  <div className="board-column" key={status}>
                    <div className="column-heading">
                      <h2>{status}</h2><span>{items.length}</span>
                    </div>
                    {items.map((application) => (
                      <article className="application-card" key={application.id}>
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
                <button type="button" className="secondary-button" onClick={() => setView("dashboard")}>Cancel</button>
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
                <Field label="Job posting URL" name="job_url" type="url" value={form.job_url || ""} onChange={(value) => setForm({ ...form, job_url: value })} />
              </div>
              <div className="full-width">
                <label htmlFor="job_description">Job description</label>
                <textarea id="job_description" rows="6" value={form.job_description || ""} onChange={(event) => setForm({ ...form, job_description: event.target.value })} />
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

createRoot(document.getElementById("root")).render(<App />);
