import html
import ipaddress
import json
import os
import re
import secrets
import socket
import sqlite3
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from authlib.integrations.flask_client import OAuth
from dotenv import load_dotenv
from flask import Flask, current_app, flash, g, jsonify, redirect, render_template, request, send_from_directory, session, url_for
from google import genai


BASE_DIR = Path(__file__).parent
DATABASE = BASE_DIR / "instance" / "applytrack.sqlite3"
STATUSES = ("applied", "interviewing", "offer", "rejected", "withdrawn")
load_dotenv(BASE_DIR / ".env")


def create_app():
    gemini_api_key = os.environ.get("GEMINI_API_KEY")
    if not gemini_api_key:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to .env before starting ApplyTrack.")

    app = Flask(__name__)
    app.config.from_mapping(
        DATABASE=DATABASE,
        GEMINI_API_KEY=gemini_api_key,
        SECRET_KEY=os.environ.get("FLASK_SECRET_KEY", "dev-change-this-in-production"),
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_HTTPONLY=True,
    )

    oauth = OAuth(app)
    google_client_id = os.environ.get("GOOGLE_CLIENT_ID")
    google_client_secret = os.environ.get("GOOGLE_CLIENT_SECRET")
    allowed_email = os.environ.get("ALLOWED_EMAIL", "").strip().lower()
    if google_client_id and google_client_secret:
        oauth.register(
            name="google",
            client_id=google_client_id,
            client_secret=google_client_secret,
            server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
            client_kwargs={"scope": "openid email profile"},
        )

    Path(app.config["DATABASE"]).parent.mkdir(parents=True, exist_ok=True)
    init_db(app)

    @app.before_request
    def require_login():
        path = request.path
        if (
            path.startswith("/api/auth/")
            or path.startswith("/assets/")
            or path.startswith("/static/")
            or path == "/favicon.ico"
        ):
            return None
        if path == "/" and (BASE_DIR / "dist" / "index.html").exists():
            return None
        if not session.get("user"):
            if path.startswith("/api/"):
                return jsonify({"error": "Authentication required"}), 401
            return redirect(url_for("auth_login"))

    @app.get("/api/auth/login")
    def auth_login():
        google = oauth.create_client("google")
        if google is None:
            return jsonify({"error": "Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env and restart Flask."}), 500
        try:
            redirect_uri = url_for("auth_callback", _external=True)
            return google.authorize_redirect(redirect_uri, prompt="select_account")
        except Exception as error:
            app.logger.exception("Google OAuth login failed")
            return jsonify({"error": f"Google OAuth login failed: {type(error).__name__}: {error}"}), 500

    @app.post("/api/auth/guest")
    def auth_guest():
        guest_id = secrets.token_hex(16)
        guest_database = guest_database_path(app.config["DATABASE"], guest_id)
        guest_database.parent.mkdir(parents=True, exist_ok=True)
        init_db(app, guest_database)

        session.clear()
        session["guest_database_id"] = guest_id
        session["user"] = {
            "sub": guest_id,
            "email": "Guest mode",
            "name": "Guest",
            "guest": True,
        }
        return jsonify({"user": session["user"]})

    @app.get("/api/auth/callback")
    def auth_callback():
        google = oauth.create_client("google")
        if google is None:
            return jsonify({"error": "Google OAuth is not configured."}), 500
        try:
            token = google.authorize_access_token()
            user_info = token.get("userinfo") or google.userinfo()
        except Exception as error:
            app.logger.exception("Google OAuth callback failed")
            return redirect(f"/?auth_error={type(error).__name__}")
        email = (user_info.get("email") or "").strip()
        if allowed_email and email.lower() != allowed_email:
            session.clear()
            return redirect("/?auth_error=unauthorized")
        session.pop("guest_database_id", None)
        session["user"] = {
            "sub": user_info.get("sub"),
            "email": email,
            "name": user_info.get("name"),
            "picture": user_info.get("picture"),
        }
        return redirect("/")

    @app.get("/api/auth/me")
    def auth_me():
        return jsonify({"user": session.get("user")})

    @app.post("/api/auth/logout")
    def auth_logout():
        guest_id = session.pop("guest_database_id", None)
        session.clear()
        guest_database = guest_database_path(app.config["DATABASE"], guest_id)
        if guest_database is not None:
            guest_database.unlink(missing_ok=True)
        return jsonify({"ok": True})

    @app.teardown_appcontext
    def close_db(error=None):
        connection = g.pop("database", None)
        if connection is not None:
            connection.close()

    @app.route("/api/applications")
    def api_applications():
        applications = get_db().execute(
            "SELECT * FROM applications ORDER BY applied_date DESC, created_at DESC"
        ).fetchall()
        return jsonify([dict(application) for application in applications])

    @app.post("/api/applications")
    def api_create_application():
        application = read_application_json()
        error = validate_application(application)
        if error:
            return jsonify({"error": error}), 400
        get_db().execute(
            """INSERT INTO applications
            (company, role, status, job_description, job_url, applied_date, notes)
            VALUES (:company, :role, :status, :job_description, :job_url, :applied_date, :notes)""",
            application,
        )
        get_db().commit()
        application_id = get_db().execute("SELECT last_insert_rowid() AS id").fetchone()["id"]
        return jsonify(get_application(application_id)), 201

    @app.route("/api/applications/<int:application_id>", methods=("GET", "PUT", "DELETE"))
    def api_application(application_id):
        application = get_application(application_id)
        if application is None:
            return jsonify({"error": "Application not found"}), 404

        if request.method == "GET":
            return jsonify(application)

        if request.method == "DELETE":
            get_db().execute("DELETE FROM applications WHERE id = ?", (application_id,))
            get_db().commit()
            return "", 204

        updated_application = read_application_json()
        error = validate_application(updated_application)
        if error:
            return jsonify({"error": error}), 400
        get_db().execute(
            """UPDATE applications
            SET company = :company, role = :role, status = :status,
                job_description = :job_description, job_url = :job_url,
                applied_date = :applied_date, notes = :notes,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = :id""",
            {**updated_application, "id": application_id},
        )
        get_db().commit()
        return jsonify(get_application(application_id))

    @app.route("/api/profile", methods=("GET", "PUT"))
    def api_profile():
        if request.method == "GET":
            return jsonify(get_profile())

        resume_text = (request.get_json(silent=True) or {}).get("resume_text", "").strip()
        get_db().execute(
            "UPDATE profile SET resume_text = ? WHERE id = 1", (resume_text,)
        )
        get_db().commit()
        return jsonify(get_profile())

    @app.post("/api/import-job")
    def api_import_job():
        payload = request.get_json(silent=True) or {}
        job_url = str(payload.get("url", "")).strip()
        try:
            imported = import_job_from_url(job_url)
        except ValueError as error:
            return jsonify({"error": str(error)}), 400
        except (HTTPError, URLError, TimeoutError, OSError) as error:
            status = getattr(error, "code", None)
            if status in (401, 403):
                message = "This site requires a login or blocks automatic importing. You can still paste the job details manually."
            elif status == 404:
                message = "That job page was not found. Check the link and try again."
            else:
                message = "Could not read that page. It may require a login or block automatic importing. You can enter the details manually."
            return jsonify({"error": message}), 422

        if not any(imported.get(field) for field in ("company", "role", "job_description")):
            return jsonify({"error": "The page loaded, but no job details could be identified. You can enter them manually."}), 422
        return jsonify(imported)

    @app.post("/api/applications/<int:application_id>/draft")
    def api_draft_application(application_id):
        application = get_application(application_id)
        if application is None:
            return jsonify({"error": "Application not found"}), 404

        profile = get_profile()
        resume_text = profile["resume_text"].strip()
        if not resume_text:
            return jsonify({"error": "Please add your resume in Settings first."}), 400

        prompt = build_draft_prompt(application, resume_text)
        try:
            client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])
            response = client.models.generate_content(
                model="gemini-3.5-flash-lite",
                contents=prompt,
            )
            ai_draft = (response.text or "").strip()
        except Exception as error:
            print(f"GEMINI ERROR: {type(error).__name__}: {error}")
            return jsonify({"error": "Gemini could not create a draft. Please try again."}), 502

        if not ai_draft:
            return jsonify({"error": "Gemini returned an empty draft. Please try again."}), 502

        get_db().execute(
            "UPDATE applications SET ai_draft = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (ai_draft, application_id),
        )
        get_db().commit()
        return jsonify({"ai_draft": ai_draft})

    @app.route("/")
    def dashboard():
        react_index = BASE_DIR / "dist" / "index.html"
        if react_index.exists():
            return send_from_directory(BASE_DIR / "dist", "index.html")
        applications = get_db().execute(
            "SELECT * FROM applications ORDER BY applied_date DESC, created_at DESC"
        ).fetchall()
        grouped_applications = {status: [] for status in STATUSES}
        for application in applications:
            grouped_applications.setdefault(application["status"], []).append(application)
        return render_template(
            "index.html",
            grouped_applications=grouped_applications,
            statuses=STATUSES,
        )

    @app.route("/assets/<path:filename>")
    def react_assets(filename):
        return send_from_directory(BASE_DIR / "dist" / "assets", filename)

    @app.route("/add", methods=("GET", "POST"))
    def add_application():
        if request.method == "POST":
            application = read_application_form()
            error = validate_application(application)
            if error:
                flash(error, "error")
                return render_template("add.html", application=application, statuses=STATUSES), 400

            # in add_application:
            get_db().execute(
                """INSERT INTO applications
                (company, role, status, job_description, job_url, applied_date, notes)
                VALUES (:company, :role, :status, :job_description, :job_url, :applied_date, :notes)""",
                application,
            )

            get_db().commit()
            flash("Application added.", "success")
            return redirect(url_for("dashboard"))

        return render_template("add.html", application={}, statuses=STATUSES)

    @app.route("/edit/<int:application_id>", methods=("GET", "POST"))
    def edit_application(application_id):
        application = get_application(application_id)
        if application is None:
            return "Application not found", 404

        if request.method == "POST":
            updated_application = read_application_form()
            error = validate_application(updated_application)
            if error:
                flash(error, "error")
                return render_template(
                    "edit.html",
                    application=updated_application | {"id": application_id},
                    statuses=STATUSES,
                ), 400

            get_db().execute(
                    """UPDATE applications
                    SET company = :company, role = :role, status = :status, job_description = :job_description,
                        job_url = :job_url, applied_date = :applied_date, notes = :notes,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = :id""",
                    {**updated_application, "id": application_id},
                )
            
            get_db().commit()
            flash("Application updated.", "success")
            return redirect(url_for("dashboard"))

        return render_template("edit.html", application=application, statuses=STATUSES)

    @app.post("/delete/<int:application_id>")
    def delete_application(application_id):
        get_db().execute("DELETE FROM applications WHERE id = ?", (application_id,))
        get_db().commit()
        flash("Application deleted.", "success")
        return redirect(url_for("dashboard"))

    @app.route("/settings", methods=("GET", "POST"))
    def settings():
        profile = get_profile()
        if request.method == "POST":
            resume_text = request.form.get("resume_text", "").strip()
            get_db().execute(
                "UPDATE profile SET resume_text = ? WHERE id = 1", (resume_text,)
            )
            get_db().commit()
            flash("Resume profile saved.", "success")
            return redirect(url_for("settings"))

        return render_template("settings.html", profile=profile)

    @app.post("/draft/<int:application_id>")
    def draft_application(application_id):
        application = get_application(application_id)
        if application is None:
            return "Application not found", 404

        profile = get_profile()
        resume_text = profile["resume_text"].strip()
        if not resume_text:
            flash("Please fill in your resume in Settings before creating a draft.", "error")
            return redirect(url_for("edit_application", application_id=application_id))

        prompt = f"""Create application materials for this specific job.

Job description:
{strip_markup(application['job_description']) or '(No job description provided)'}

Candidate resume:
{resume_text}

Return exactly two clearly labeled sections:
1. Tailored Cover Letter: a professional draft in 3-4 short paragraphs.
2. Resume Bullet Suggestions: 3-5 concise bullet points tailored to this job.
Use only information supported by the candidate resume. Do not invent experience, employers, or skills.
"""
        try:
            client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])
            response = client.models.generate_content(
                model="gemini-3.5-flash-lite",
                contents=prompt,
            )
            ai_draft = (response.text or "").strip()
        except Exception as e:
            print(f"GEMINI ERROR: {type(e).__name__}: {e}")
            flash("Gemini could not create a draft. Please try again.", "error")
            return redirect(url_for("edit_application", application_id=application_id))

        if not ai_draft:
            flash("Gemini returned an empty draft. Please try again.", "error")
            return redirect(url_for("edit_application", application_id=application_id))

        get_db().execute(
            "UPDATE applications SET ai_draft = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (ai_draft, application_id),
        )
        get_db().commit()
        flash("AI draft generated.", "success")
        return redirect(url_for("edit_application", application_id=application_id))

    return app


def get_db():
    if "database" not in g:
        database_path = current_app.config["DATABASE"]
        guest_id = session.get("guest_database_id")
        if guest_id is not None:
            guest_database = guest_database_path(database_path, guest_id)
            if guest_database is None:
                session.clear()
                raise RuntimeError("Invalid guest session.")
            database_path = guest_database
        g.database = sqlite3.connect(database_path)
        g.database.row_factory = sqlite3.Row
    return g.database


def guest_database_path(database, guest_id):
    if not isinstance(guest_id, str) or re.fullmatch(r"[a-f0-9]{32}", guest_id) is None:
        return None
    return Path(database).parent / "guest" / f"{guest_id}.sqlite3"


def init_db(app, database_path=None):
    database_path = database_path or app.config["DATABASE"]
    Path(database_path).parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(database_path) as connection:
        schema = (BASE_DIR / "schema.sql").read_text()
        connection.executescript(schema)
        application_columns = {
            row[1]
            for row in connection.execute("PRAGMA table_info(applications)")
        }
        if "ai_draft" not in application_columns:
            connection.execute("ALTER TABLE applications ADD COLUMN ai_draft TEXT")


def get_application(application_id):
    application = get_db().execute(
        "SELECT * FROM applications WHERE id = ?", (application_id,)
    ).fetchone()
    return dict(application) if application else None


def get_profile():
    profile = get_db().execute("SELECT * FROM profile WHERE id = 1").fetchone()
    return dict(profile)


def read_application_form():
    return {
        "company": request.form.get("company", "").strip(),
        "role": request.form.get("role", "").strip(),
        "status": request.form.get("status", "applied").strip(),
        "job_description": sanitize_rich_html(request.form.get("job_description", "").strip()),
        "job_url": request.form.get("job_url", "").strip(),
        "applied_date": request.form.get("applied_date", "").strip(),
        "notes": request.form.get("notes", "").strip(),
    }


def read_application_json():
    payload = request.get_json(silent=True) or {}
    return {
        "company": str(payload.get("company", "")).strip(),
        "role": str(payload.get("role", "")).strip(),
        "status": str(payload.get("status", "applied")).strip(),
        "job_description": sanitize_rich_html(str(payload.get("job_description", "")).strip()),
        "job_url": str(payload.get("job_url", "")).strip(),
        "applied_date": str(payload.get("applied_date", "")).strip(),
        "notes": str(payload.get("notes", "")).strip(),
    }


def build_draft_prompt(application, resume_text):
    return f"""Create application materials for this specific job.

Job description:
{strip_markup(application['job_description']) or '(No job description provided)'}

Candidate resume:
{resume_text}

Return exactly two clearly labeled sections:
1. Tailored Cover Letter: a professional draft in 3-4 short paragraphs.
2. Resume Bullet Suggestions: 3-5 concise bullet points tailored to this job.
Use only information supported by the candidate resume. Do not invent experience, employers, or skills.
"""


class RichHtmlSanitizer(HTMLParser):
    ALLOWED = {"p", "br", "strong", "b", "em", "i", "u", "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "a"}
    VOID = {"br"}
    SKIP = {"script", "style", "iframe", "object", "svg"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.output = []
        self.skip_depth = 0
        self.open_tags = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag not in self.ALLOWED:
            return
        if tag == "a":
            href = dict(attrs).get("href", "")
            parsed = urlparse(href)
            if parsed.scheme in ("http", "https") and parsed.netloc:
                self.output.append(f'<a href="{html.escape(href, quote=True)}" rel="noopener noreferrer">')
            else:
                self.output.append("<a>")
        else:
            self.output.append(f"<{tag}>")
        if tag not in self.VOID:
            self.open_tags.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip_depth:
            self.skip_depth -= 1
            return
        if self.skip_depth or tag in self.VOID or tag not in self.open_tags:
            return
        index = len(self.open_tags) - 1 - self.open_tags[::-1].index(tag)
        closing = self.open_tags[index:]
        del self.open_tags[index:]
        self.output.extend(f"</{open_tag}>" for open_tag in reversed(closing))

    def handle_data(self, data):
        if not self.skip_depth:
            self.output.append(html.escape(data, quote=False))

    def result(self):
        self.output.extend(f"</{tag}>" for tag in reversed(self.open_tags))
        self.open_tags.clear()
        return "".join(self.output)


def rich_tag_start(tag, attrs):
    if tag not in RichHtmlSanitizer.ALLOWED:
        return ""
    if tag == "a":
        href = dict(attrs).get("href", "")
        parsed = urlparse(href)
        if parsed.scheme in ("http", "https") and parsed.netloc:
            return f'<a href="{html.escape(href, quote=True)}" rel="noopener noreferrer">'
    return f"<{tag}>"


def sanitize_rich_html(value):
    if not value:
        return ""
    parser = RichHtmlSanitizer()
    parser.feed(value)
    return parser.result()


def plain_text_to_rich_html(value):
    lines = [line.strip() for line in str(value).splitlines()]
    output = []
    in_list = False
    for line in lines:
        is_bullet = line.startswith(("• ", "- ", "* "))
        if is_bullet and not in_list:
            output.append("<ul>")
            in_list = True
        elif not is_bullet and in_list:
            output.append("</ul>")
            in_list = False
        if not line:
            continue
        escaped = html.escape(line[2:] if is_bullet else line)
        output.append(f"<li>{escaped}</li>" if is_bullet else f"<p>{escaped}</p>")
    if in_list:
        output.append("</ul>")
    return "".join(output)


MAX_JOB_PAGE_BYTES = 1_000_000
MAX_JOB_DESCRIPTION_CHARS = 12_000


def validate_public_url(url):
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Enter a valid public http or https job link.")
    if parsed.username or parsed.password:
        raise ValueError("Links with embedded usernames or passwords are not supported.")
    if parsed.port and parsed.port not in (80, 443):
        raise ValueError("Only standard public web links are supported.")

    hostname = parsed.hostname.rstrip(".").lower()
    if hostname == "localhost" or hostname.endswith(".localhost"):
        raise ValueError("Enter a public job posting link.")
    try:
        addresses = [ipaddress.ip_address(hostname)]
    except ValueError:
        try:
            addresses = [
                ipaddress.ip_address(info[4][0])
                for info in socket.getaddrinfo(
                    hostname,
                    parsed.port or (443 if parsed.scheme == "https" else 80),
                    type=socket.SOCK_STREAM,
                )
            ]
        except OSError as error:
            raise ValueError("The link host could not be reached.") from error
    if not addresses or any(not address.is_global for address in addresses):
        raise ValueError("Enter a public job posting link.")
    return parsed.geturl()


class PublicRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        validate_public_url(new_url)
        return super().redirect_request(request, response, code, message, headers, new_url)


class JobPageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title_parts = []
        self.meta = {}
        self.json_ld = []
        self.body_parts = []
        self.description_parts = []
        self.description_html_parts = []
        self._in_title = False
        self._script_type = ""
        self._script_parts = []
        self._skip_tags = []
        self._tag_stack = []
        self._capturing_description = False
        self._description_buffer = []
        self._description_markup_buffer = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        marker = " ".join(
            str(attrs.get(key, ""))
            for key in ("class", "id", "data-testid", "data-test", "aria-label")
        )
        starts_description = bool(
            not self._capturing_description
            and re.search(
                r"jobsearch-jobdescriptiontext|jobdescription|job[-_]?description(?:[-_](?:content|text|body))?|"
                r"description__text|jobs-description__content|show-more-less-html__markup",
                marker,
                re.IGNORECASE,
            )
        )
        self._tag_stack.append((tag, starts_description))
        if starts_description:
            self._capturing_description = True
            self._description_buffer = []
            self._description_markup_buffer = []
        elif self._capturing_description and tag not in ("script", "style", "noscript", "svg"):
            start_markup = rich_tag_start(tag, list(attrs.items()))
            if start_markup:
                self._description_markup_buffer.append(start_markup)
        if tag == "title":
            self._in_title = True
        if tag == "meta":
            key = (attrs.get("property") or attrs.get("name") or "").lower()
            if key and attrs.get("content"):
                self.meta[key] = attrs["content"].strip()
        if tag == "script":
            self._script_type = attrs.get("type", "").lower()
            self._script_parts = []
        if tag in ("script", "style", "noscript", "svg", "header", "footer", "nav"):
            self._skip_tags.append(tag)
        if self._capturing_description and tag in (
            "address", "article", "blockquote", "br", "dd", "div", "dl", "dt",
            "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "section", "ul",
        ):
            if tag == "li":
                self._description_buffer.append("\n• ")
            else:
                self._description_buffer.append("\n")

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag == "script":
            if self._script_type == "application/ld+json":
                raw = "".join(self._script_parts).strip()
                if raw:
                    try:
                        self.json_ld.append(json.loads(raw))
                    except json.JSONDecodeError:
                        pass
            self._script_type = ""
            self._script_parts = []
        if tag in self._skip_tags:
            self._skip_tags.remove(tag)
        if self._capturing_description and tag in (
            "address", "article", "blockquote", "br", "dd", "div", "dl", "dt",
            "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "section", "ul",
        ):
            self._description_buffer.append("\n")
        matching_index = next(
            (index for index in range(len(self._tag_stack) - 1, -1, -1) if self._tag_stack[index][0] == tag),
            None,
        )
        if matching_index is not None:
            closed = self._tag_stack[matching_index:]
            closes_description = any(started_description for _, started_description in closed)
            if self._capturing_description and not closes_description and tag in RichHtmlSanitizer.ALLOWED and tag != "br":
                self._description_markup_buffer.append(f"</{tag}>")
            del self._tag_stack[matching_index:]
            if closes_description:
                self._capturing_description = False
                text = " ".join(self._description_buffer).strip()
                if text:
                    self.description_parts.append(text)
                markup = sanitize_rich_html("".join(self._description_markup_buffer))
                if markup:
                    self.description_html_parts.append(markup)
                self._description_buffer = []
                self._description_markup_buffer = []

    def handle_data(self, data):
        cleaned = " ".join(data.split())
        if self._in_title and cleaned:
            self.title_parts.append(cleaned)
        if self._script_type == "application/ld+json":
            self._script_parts.append(data)
        if self._capturing_description and not self._skip_tags:
            self._description_markup_buffer.append(html.escape(data, quote=False))
        if not self._skip_tags and cleaned:
            self.body_parts.append(cleaned)
            if self._capturing_description:
                if self._description_buffer and not self._description_buffer[-1].endswith((" ", "\n")):
                    self._description_buffer.append(" ")
                self._description_buffer.append(cleaned)


def find_job_posting(value):
    if isinstance(value, list):
        for item in value:
            found = find_job_posting(item)
            if found:
                return found
    elif isinstance(value, dict):
        kind = value.get("@type", "")
        if kind == "JobPosting" or isinstance(kind, list) and "JobPosting" in kind:
            return value
        if value.get("@graph"):
            return find_job_posting(value["@graph"])
    return None


def strip_markup(value):
    if not value:
        return ""
    parser = FormattedDescriptionParser()
    parser.feed(str(value))
    return parser.result() or html.unescape(re.sub(r"<[^>]+>", " ", str(value))).strip()


class FormattedDescriptionParser(HTMLParser):
    BLOCK_TAGS = {
        "address", "article", "blockquote", "br", "dd", "div", "dl", "dt",
        "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "section", "ul",
    }
    SKIP_TAGS = {"script", "style", "noscript", "svg"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP_TAGS:
            self.skip_depth += 1
        if not self.skip_depth and tag in self.BLOCK_TAGS:
            self.parts.append("\n• " if tag == "li" else "\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP_TAGS and self.skip_depth:
            self.skip_depth -= 1
        if not self.skip_depth and tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data):
        if self.skip_depth:
            return
        cleaned = " ".join(data.split())
        if not cleaned:
            return
        if self.parts and not self.parts[-1].endswith((" ", "\n")):
            self.parts.append(" ")
        self.parts.append(cleaned)

    def result(self):
        return normalize_formatted_text("".join(self.parts))


def normalize_formatted_text(value):
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in str(value).splitlines()]
    compacted = []
    for line in lines:
        if line or (compacted and compacted[-1]):
            compacted.append(line)
    return "\n".join(compacted).strip()


def import_job_from_url(job_url):
    job_url = validate_public_url(job_url)
    opener = build_opener(PublicRedirectHandler())
    request = Request(
        job_url,
        headers={"User-Agent": "RoleRadarJobImporter/1.0", "Accept": "text/html,application/xhtml+xml"},
    )
    with opener.open(request, timeout=8) as response:
        content_type = response.headers.get_content_type()
        if content_type not in ("text/html", "application/xhtml+xml"):
            raise ValueError("That link does not point to a readable job webpage.")
        page = response.read(MAX_JOB_PAGE_BYTES + 1)
        if len(page) > MAX_JOB_PAGE_BYTES:
            raise ValueError("The job page is too large to import automatically.")
        charset = response.headers.get_content_charset() or "utf-8"
        page_text = page.decode(charset, errors="replace")

    parser = JobPageParser()
    parser.feed(page_text)
    if parser._capturing_description:
        captured_text = " ".join(parser._description_buffer).strip()
        if captured_text:
            parser.description_parts.append(captured_text)
    posting = next((found for item in parser.json_ld if (found := find_job_posting(item))), {})
    company = posting.get("hiringOrganization") or {}
    if isinstance(company, dict):
        company = company.get("name", "")
    title = (
        posting.get("title")
        or parser.meta.get("og:title")
        or parser.meta.get("twitter:title")
        or " ".join(parser.title_parts)
    )
    description_html = ""
    if posting.get("description"):
        description_html = sanitize_rich_html(str(posting["description"]))
        description = strip_markup(posting["description"])
    elif parser.description_html_parts:
        description_html = max(parser.description_html_parts, key=len)
        description = max(parser.description_parts, key=len, default="")
    elif parser.description_parts:
        description = normalize_formatted_text("\n".join(parser.description_parts))
    else:
        description = strip_markup(parser.meta.get("description") or parser.meta.get("og:description") or "")
    title = re.sub(r"\s*[|–—-]\s*(LinkedIn|Indeed)\s*$", "", str(title), flags=re.IGNORECASE).strip()
    role = title
    if not company:
        match = re.search(r"\bat\s+(.+?)(?:\s*[|–—-]\s*(?:LinkedIn|Indeed))?$", role, flags=re.IGNORECASE)
        if match:
            company = match.group(1).strip()
            role = role[:match.start()].strip()

    return {
        "company": str(company).strip(),
        "role": role,
        "job_description": description_html or plain_text_to_rich_html(normalize_formatted_text(description)[:MAX_JOB_DESCRIPTION_CHARS]),
        "job_url": job_url,
    }


def validate_application(application):
    if not application["company"] or not application["role"]:
        return "Company and role are required."
    if application["status"] not in STATUSES:
        return "Please choose a valid status."
    return None


app = create_app()


if __name__ == "__main__":
    app.run(debug=True)
