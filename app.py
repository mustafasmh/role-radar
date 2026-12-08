import html
import os
import re
import secrets
import sqlite3
import tempfile
from contextlib import closing
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse

from authlib.integrations.flask_client import OAuth
from dotenv import load_dotenv
from flask import Flask, current_app, g, jsonify, redirect, request, send_from_directory, session, url_for
from google import genai
from job_importer import JobImportError, import_job_from_url
from psycopg import connect as postgres_connect
from psycopg.rows import dict_row
from werkzeug.middleware.proxy_fix import ProxyFix


BASE_DIR = Path(__file__).parent
DATABASE = BASE_DIR / "instance" / "roleradar.sqlite3"
STATUSES = ("applied", "interviewing", "offer", "rejected", "withdrawn")
load_dotenv(BASE_DIR / ".env")


def create_app():
    gemini_api_key = os.environ.get("GEMINI_API_KEY")
    if not gemini_api_key:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to .env before starting RoleRadar.")

    database_url = os.environ.get("DATABASE_URL")
    flask_secret_key = os.environ.get("FLASK_SECRET_KEY")
    allowed_email = os.environ.get("ALLOWED_EMAIL", "").strip().lower()
    is_deployed_vercel = os.environ.get("VERCEL_ENV") in {"production", "preview"}
    if is_deployed_vercel:
        if not database_url:
            raise RuntimeError("DATABASE_URL is missing. Connect the managed Postgres integration in Vercel.")
        if not flask_secret_key:
            raise RuntimeError("FLASK_SECRET_KEY is missing. Configure it in the Vercel project environment.")
        if os.environ.get("VERCEL_ENV") == "production" and not allowed_email:
            raise RuntimeError("ALLOWED_EMAIL is missing. Set it to the Google account that owns the existing workspace.")

    app = Flask(__name__)
    app.config.from_mapping(
        DATABASE=DATABASE,
        DATABASE_URL=database_url,
        GEMINI_API_KEY=gemini_api_key,
        SECRET_KEY=flask_secret_key or "dev-change-this-in-production",
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SECURE=is_deployed_vercel,
    )
    if is_deployed_vercel:
        app.wsgi_app = ProxyFix(app.wsgi_app, x_proto=1, x_host=1)

    oauth = OAuth(app)
    google_client_id = os.environ.get("GOOGLE_CLIENT_ID")
    google_client_secret = os.environ.get("GOOGLE_CLIENT_SECRET")
    if google_client_id and google_client_secret:
        oauth.register(
            name="google",
            client_id=google_client_id,
            client_secret=google_client_secret,
            server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
            client_kwargs={"scope": "openid email profile"},
        )

    if not database_url:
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
        if path == "/" and (BASE_DIR / "public" / "index.html").exists():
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
        guest_database = guest_database_path(
            app.config["DATABASE_URL"] or app.config["DATABASE"], guest_id
        )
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
        get_db().execute(
            "INSERT INTO user_profiles (user_id, resume_text) VALUES (?, '') "
            "ON CONFLICT (user_id) DO NOTHING",
            (guest_id,),
        )
        get_db().commit()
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
        user_id = str(user_info.get("sub") or "").strip()
        if not email or not user_id:
            session.clear()
            return redirect("/?auth_error=invalid_user_info")
        session.pop("guest_database_id", None)
        session["user"] = {
            "sub": user_id,
            "email": email,
            "name": user_info.get("name"),
            "picture": user_info.get("picture"),
        }
        if (
            allowed_email
            and email.lower() == allowed_email
            and user_info.get("email_verified") is True
        ):
            adopt_legacy_workspace(user_id)
        return redirect("/")

    @app.get("/api/auth/me")
    def auth_me():
        return jsonify({"user": session.get("user")})

    @app.post("/api/auth/logout")
    def auth_logout():
        guest_id = session.pop("guest_database_id", None)
        session.clear()
        guest_database = guest_database_path(
            app.config["DATABASE_URL"] or app.config["DATABASE"], guest_id
        )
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
            "SELECT id, company, role, status, job_description, job_url, applied_date, "
            "notes, ai_draft, created_at, updated_at FROM applications WHERE user_id = ? "
            "ORDER BY applied_date DESC, created_at DESC",
            (current_user_id(),),
        ).fetchall()
        return jsonify([dict(application) for application in applications])

    @app.post("/api/applications")
    def api_create_application():
        application = read_application_json()
        error = validate_application(application)
        if error:
            return jsonify({"error": error}), 400
        application_cursor = get_db().execute(
            """INSERT INTO applications
            (user_id, company, role, status, job_description, job_url, applied_date, notes)
            VALUES (:user_id, :company, :role, :status, :job_description, :job_url, :applied_date, :notes)
            RETURNING id""",
            {**application, "user_id": current_user_id()},
        )
        application_id = application_cursor.fetchone()["id"]
        get_db().commit()
        return jsonify(get_application(application_id)), 201

    @app.route("/api/applications/<int:application_id>", methods=("GET", "PUT", "DELETE"))
    def api_application(application_id):
        application = get_application(application_id)
        if application is None:
            return jsonify({"error": "Application not found"}), 404

        if request.method == "GET":
            return jsonify(application)

        if request.method == "DELETE":
            get_db().execute(
                "DELETE FROM applications WHERE id = ? AND user_id = ?",
                (application_id, current_user_id()),
            )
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
            WHERE id = :id AND user_id = :user_id""",
            {
                **updated_application,
                "id": application_id,
                "user_id": current_user_id(),
            },
        )
        get_db().commit()
        return jsonify(get_application(application_id))

    @app.route("/api/profile", methods=("GET", "PUT"))
    def api_profile():
        if request.method == "GET":
            return jsonify(get_profile())

        resume_text = (request.get_json(silent=True) or {}).get("resume_text", "").strip()
        get_db().execute(
            "INSERT INTO user_profiles (user_id, resume_text) VALUES (?, ?) "
            "ON CONFLICT (user_id) DO UPDATE SET resume_text = excluded.resume_text",
            (current_user_id(), resume_text),
        )
        get_db().commit()
        return jsonify(get_profile())

    @app.post("/api/import-job")
    def api_import_job():
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return jsonify({"error": "Send a job link in a JSON object."}), 400
        job_url = str(payload.get("url", "")).strip()
        try:
            imported = import_job_from_url(job_url)
        except JobImportError as error:
            return jsonify({"error": str(error)}), 422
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
            "UPDATE applications SET ai_draft = ?, updated_at = CURRENT_TIMESTAMP "
            "WHERE id = ? AND user_id = ?",
            (ai_draft, application_id, current_user_id()),
        )
        get_db().commit()
        return jsonify({"ai_draft": ai_draft})

    @app.route("/")
    def dashboard():
        return send_from_directory(BASE_DIR / "public", "index.html")

    @app.route("/assets/<path:filename>")
    def react_assets(filename):
        return send_from_directory(BASE_DIR / "public" / "assets", filename)

    return app


def get_db():
    if "database" not in g:
        database_path = current_app.config["DATABASE"]
        guest_id = session.get("guest_database_id")
        if guest_id is not None:
            guest_database = guest_database_path(
                current_app.config["DATABASE_URL"] or database_path, guest_id
            )
            if guest_database is None:
                session.clear()
                raise RuntimeError("Invalid guest session.")
            database_path = guest_database
            connection = sqlite3.connect(database_path)
            connection.row_factory = sqlite3.Row
            g.database = DatabaseConnection(connection)
        elif current_app.config["DATABASE_URL"]:
            connection = postgres_connect(
                current_app.config["DATABASE_URL"],
                row_factory=dict_row,
            )
            g.database = DatabaseConnection(connection, postgres=True)
        else:
            connection = sqlite3.connect(database_path)
            connection.row_factory = sqlite3.Row
            g.database = DatabaseConnection(connection)
    return g.database


def current_user_id():
    user = session.get("user") or {}
    user_id = user.get("sub")
    if not isinstance(user_id, str) or not user_id:
        raise RuntimeError("Authenticated session is missing its user ID.")
    return user_id


def adopt_legacy_workspace(user_id):
    database = get_db()
    database.execute(
        "UPDATE applications SET user_id = ? WHERE user_id = 'legacy'",
        (user_id,),
    )
    database.execute(
        "INSERT INTO user_profiles (user_id, resume_text) "
        "SELECT ?, resume_text FROM user_profiles WHERE user_id = 'legacy' "
        "ON CONFLICT (user_id) DO NOTHING",
        (user_id,),
    )
    database.execute("DELETE FROM user_profiles WHERE user_id = 'legacy'")
    database.execute("UPDATE profile SET resume_text = '' WHERE id = 1")
    database.commit()


class DatabaseConnection:
    def __init__(self, connection, postgres=False):
        self.connection = connection
        self.postgres = postgres

    def execute(self, query, parameters=()):
        if self.postgres:
            query = re.sub(r"(?<!:):([A-Za-z_]\w*)", r"%(\1)s", query)
            query = query.replace("?", "%s")
        return self.connection.execute(query, parameters)

    def commit(self):
        return self.connection.commit()

    def close(self):
        return self.connection.close()


def guest_database_path(database, guest_id):
    if not isinstance(guest_id, str) or re.fullmatch(r"[a-f0-9]{32}", guest_id) is None:
        return None
    if "://" in str(database):
        directory = Path(tempfile.gettempdir()) / "role-radar" / "guest"
    else:
        directory = Path(database).parent / "guest"
    return directory / f"{guest_id}.sqlite3"


def init_db(app, database_path=None):
    database_path = database_path or app.config["DATABASE"]
    database_url = app.config["DATABASE_URL"] if database_path == app.config["DATABASE"] else None
    if database_url:
        schema = (BASE_DIR / "schema.postgres.sql").read_text()
        with postgres_connect(database_url) as connection:
            for statement in schema.split(";"):
                if statement.strip():
                    connection.execute(statement)
            connection.execute(
                "ALTER TABLE applications ADD COLUMN IF NOT EXISTS "
                "user_id TEXT NOT NULL DEFAULT 'legacy'"
            )
            connection.execute(
                "ALTER TABLE applications ADD COLUMN IF NOT EXISTS ai_draft TEXT"
            )
            legacy_profile = connection.execute(
                "SELECT resume_text FROM profile WHERE id = 1"
            ).fetchone()
            if legacy_profile:
                connection.execute(
                    "INSERT INTO user_profiles (user_id, resume_text) "
                    "VALUES ('legacy', %s) ON CONFLICT (user_id) DO NOTHING",
                    (legacy_profile[0],),
                )
        return

    Path(database_path).parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database_path)) as connection:
        with connection:
            schema = (BASE_DIR / "schema.sql").read_text()
            connection.executescript(schema)
            application_columns = {
                row[1]
                for row in connection.execute("PRAGMA table_info(applications)")
            }
            if "ai_draft" not in application_columns:
                connection.execute("ALTER TABLE applications ADD COLUMN ai_draft TEXT")
            if "user_id" not in application_columns:
                connection.execute(
                    "ALTER TABLE applications ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy'"
                )
            legacy_profile = connection.execute(
                "SELECT resume_text FROM profile WHERE id = 1"
            ).fetchone()
            if legacy_profile:
                connection.execute(
                    "INSERT INTO user_profiles (user_id, resume_text) "
                    "VALUES ('legacy', ?) ON CONFLICT (user_id) DO NOTHING",
                    (legacy_profile[0],),
                )


def get_application(application_id):
    application = get_db().execute(
        "SELECT id, company, role, status, job_description, job_url, applied_date, "
        "notes, ai_draft, created_at, updated_at FROM applications "
        "WHERE id = ? AND user_id = ?",
        (application_id, current_user_id()),
    ).fetchone()
    return dict(application) if application else None


def get_profile():
    profile = get_db().execute(
        "SELECT resume_text FROM user_profiles WHERE user_id = ?",
        (current_user_id(),),
    ).fetchone()
    return dict(profile) if profile else {"resume_text": ""}


def read_application_json():
    payload = request.get_json(silent=True) or {}
    return {
        "company": str(payload.get("company", "")).strip(),
        "role": str(payload.get("role", "")).strip(),
        "status": str(payload.get("status", "applied")).strip(),
        "job_description": sanitize_rich_html(str(payload.get("job_description", "")).strip()),
        "job_url": str(payload.get("job_url", "")).strip(),
        "applied_date": str(payload.get("applied_date") or "").strip() or None,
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
    ALLOWED = {"p", "br", "strong", "b", "em", "i", "u", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "a"}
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


def validate_application(application):
    if not application["company"] or not application["role"]:
        return "Company and role are required."
    if application["status"] not in STATUSES:
        return "Please choose a valid status."
    return None


app = create_app()


if __name__ == "__main__":
    app.run(debug=True)
