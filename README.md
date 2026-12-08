# RoleRadar

[![Tests](https://github.com/mustafasmh/role-radar/actions/workflows/tests.yml/badge.svg)](https://github.com/mustafasmh/role-radar/actions/workflows/tests.yml)

> An AI-powered job application tracker that helps you organize your job search and generate tailored resume and cover-letter drafts for each opportunity.

**Live site:** [role-radar1.vercel.app](https://role-radar1.vercel.app)

## 📌 Overview

Job hunting can quickly become messy.

Applications end up scattered across LinkedIn, company websites, emails, spreadsheets, and random notes. On top of that, tailoring a resume and cover letter for every position can take a significant amount of time.

**RoleRadar** is a personal job-search management tool designed to solve that problem.

It combines a job application tracker with AI-assisted document tailoring. Users can save job opportunities, track their application status, and generate customized resume and cover-letter drafts based on a job description and their base resume.

The project was built around a simple idea:

> **If I'm going to apply for dozens of jobs anyway, I might as well build the tool I'm going to use to manage them.**

---

## ✨ Features

### 📋 Job Application Tracking

- Add and manage job applications
- Store company, role, location, salary, and job posting details
- Track application status
- Add notes and follow-up information
- View applications in an organized dashboard
- Drag application cards between dashboard stages to update their status

### 🤖 AI-Powered Tailoring

- Paste a job description into the application
- Provide a base resume/profile
- Generate an AI-tailored resume draft
- Generate a customized cover-letter draft
- Highlight relevant skills and experience from the candidate's background
- Keep generated content grounded in the information provided by the user

### 📊 Application Dashboard

- View total applications
- Track applications by status
- Monitor interviews and offers
- Quickly identify applications requiring follow-up

### 🔍 Job Details

Each application can contain:

- Job title
- Company
- Location
- Job posting URL
- Job description
- Application date
- Current status
- Salary range
- Notes
- Follow-up date

---

## 🛠️ Tech Stack

**Frontend**

- React 19
- HTML / CSS
- Vite

**Backend**

- Python / Flask
- JSON REST API
- JavaScript API calls from React

**Database**

- SQLite for local development
- Neon Postgres for persistent production data

**AI**

- LLM API
- Prompt-based resume and cover-letter generation

**Development**

- Git & GitHub
- VS Code
- GitHub Copilot

## Product decisions

- **Guest mode is temporary and isolated.** It gives visitors a way to try the
  app without creating an account; each guest gets a separate SQLite workspace
  that is deleted on logout. The trade-off is that guest data is not persistent.
- **Job import scans, but does not scrape through access controls.** It extracts
  details from a submitted listing and lets users review them, but does not sign
  in or bypass blocks. This keeps the feature useful without promising coverage
  for sites that require JavaScript or authentication.
- **AI drafting is user-initiated and grounded.** RoleRadar sends the resume
  text and job details to Gemini only when the user requests a draft, with
  instructions not to invent experience. This trades an external model call
  (and its data-sharing implications) for tailored first drafts.
- **Persistent workspaces are per Google account.** Each Google account gets a
  separate applications list and resume profile. Guest workspaces remain
  temporary and isolated.

## Run locally

### Requirements

- Python 3
- Node.js and npm
- A Gemini API key for AI-generated drafts

### Install

From the project directory, create and activate a Python virtual environment,
install the backend dependencies, and add your Gemini key to `.env`:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
cp .env.example .env
```

Edit `.env` and replace the example value with your key:

```env
GEMINI_API_KEY=your-gemini-api-key
```

### Configure Google sign-in

RoleRadar uses Google OAuth and asks Google to show the account chooser at
sign-in. You can also use **Continue as guest** on the sign-in screen; guest
sessions use a separate workspace, which is deleted when you log out. To enable
Google sign-in:

1. In Google Cloud Console, configure the OAuth consent screen. If the app is
   in Testing mode, add your Google account as a test user.
2. Create an OAuth client ID with application type **Web application**.
3. Add `http://127.0.0.1:5000` as an authorized JavaScript origin and
   `http://127.0.0.1:5000/api/auth/callback` as an authorized redirect URI.
4. Put the client ID and secret in `.env`. Set `ALLOWED_EMAIL` to the Google
   email that owns any existing personal workspace data:

   ```env
   GOOGLE_CLIENT_ID=your-client-id
   GOOGLE_CLIENT_SECRET=your-client-secret
   ALLOWED_EMAIL=you@example.com
   ```

   `ALLOWED_EMAIL` is used only to preserve and migrate the pre-existing
   single-user workspace to that Google account. Other Google accounts receive
   separate workspaces. Keep these values private and do not commit `.env`.
5. Set `FLASK_SECRET_KEY` to a random secret. You can generate one with
   `python -c "import secrets; print(secrets.token_hex(32))"`.

Restart Flask and open <http://127.0.0.1:5000>. Select **Sign in with Google**
and choose your account. If you use `localhost` instead of `127.0.0.1`, add
the matching `http://localhost:5000` origin and callback URI in Google Cloud
Console too.

### Deploy to Vercel

The Vercel project runs the Flask API as a Python function and serves the Vite
build from `public/`. A Neon Postgres database provides persistent application
and profile data; local development continues to use SQLite unless
`DATABASE_URL` is set.
Vercel installs the frontend dependencies with `npm ci` as part of the build.
Local environment files and SQLite data are excluded from deployment uploads.

Configure these production environment variables in the Vercel project:

- `GEMINI_API_KEY`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `FLASK_SECRET_KEY` (use a new random value for production)
- `ALLOWED_EMAIL` (the Google account that owns any existing single-user data;
  other Google accounts get separate workspaces)
- `DATABASE_URL` (provided by the connected Neon integration)

In Google Cloud Console, add `https://role-radar1.vercel.app` as an authorized
JavaScript origin and
`https://role-radar1.vercel.app/api/auth/callback` as an authorized redirect
URI. The redirect URI must match exactly. After changing OAuth credentials or
environment variables, redeploy so the new values are applied.

Guest workspaces remain temporary and are removed on logout. Persistent
application and resume data is stored in Postgres and isolated per Google
account. If the Google OAuth consent screen is in Testing mode, add each
person's account as a test user in Google Cloud Console.

Install the frontend dependencies:

```sh
npm install
```

### Start the production build

Build the React frontend, then start Flask:

```sh
npm run build
python app.py
```

Open <http://127.0.0.1:5000>. Flask serves the built React app and its JSON API.
The local SQLite database is created at `instance/roleradar.sqlite3` on first
start.

### Frontend development mode

Start Flask as above in one terminal. In a second terminal, from the project
directory, start Vite:

```sh
npm run dev
```

Open the Vite URL shown in the terminal (normally <http://localhost:5173>).
Vite proxies `/api` requests to Flask at `http://127.0.0.1:5000`.

Open **Resume settings** to save your resume. From an application's edit page,
select **Generate AI draft** to create a tailored cover letter and 3-5 resume
bullet suggestions with Gemini. `GEMINI_API_KEY` must be set before starting
Flask; the AI provider is only called when generating a draft.

### Import a job link

Paste an individual job posting URL into the application form and select
**Scan listing**. The importer reads structured job data, common description
containers, or sections labeled with job headings. Imported headings, bold text,
and lists are retained; navigation, scripts, and unsafe markup are removed.
Review the fields before saving. If only a short page summary is available, the
form warns you. Login pages, security checks, rate limits, and pages needing
JavaScript may prevent import, including some LinkedIn and Indeed requests.
The importer does not sign in or bypass those restrictions.

After installing Python and Node dependencies (`pip install -r requirements.txt`
and `npm ci`), run the backend and frontend tests:

```sh
python -m unittest discover -s tests -v
npm test
```

### Project files

- `app.py` - Flask server and JSON API
- `src/` - React application and styles
- `schema.sql` - SQLite applications and profile tables
- `schema.postgres.sql` - Postgres applications and profile tables
- `vercel.json` - Vercel Flask function and frontend build configuration
- `requirements.txt` - Python backend dependencies
- `package.json` - React and Vite scripts and dependencies

---

## 🏗️ How It Works

```text
                    ┌─────────────────┐
                    │   Job Posting   │
                    └────────┬────────┘
                             │
                             ▼
                  ┌─────────────────────┐
                  │      RoleRadar      │
                  │                     │
                  │ Job Details         │
                  │        +            │
                  │ Base Resume         │
                  └──────────┬──────────┘
                             │
                             ▼
                    ┌─────────────────┐
                    │     LLM API     │
                    └────────┬────────┘
                             │
                   ┌─────────┴─────────┐
                   ▼                   ▼
          ┌─────────────────┐ ┌─────────────────┐
          │ Tailored Resume │ │ Cover Letter    │
          │      Draft      │ │      Draft      │
          └─────────────────┘ └─────────────────┘
