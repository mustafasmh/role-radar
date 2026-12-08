import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from flask import session

os.environ.setdefault("GEMINI_API_KEY", "test-key")

from app import (
    DatabaseConnection,
    adopt_legacy_workspace,
    create_app,
    get_db,
    init_db,
)


class RecordingConnection:
    def __init__(self):
        self.query = None
        self.parameters = None

    def execute(self, query, parameters):
        self.query = query
        self.parameters = parameters
        return "cursor"


class DatabaseConnectionTests(unittest.TestCase):
    def test_postgres_named_parameters_are_converted(self):
        connection = RecordingConnection()
        database = DatabaseConnection(connection, postgres=True)

        result = database.execute(
            "UPDATE applications SET company = :company WHERE id = :id",
            {"company": "Example", "id": 3},
        )

        self.assertEqual(result, "cursor")
        self.assertEqual(
            connection.query,
            "UPDATE applications SET company = %(company)s WHERE id = %(id)s",
        )
        self.assertEqual(connection.parameters, {"company": "Example", "id": 3})

    def test_postgres_positional_parameters_are_converted(self):
        connection = RecordingConnection()
        database = DatabaseConnection(connection, postgres=True)

        database.execute("DELETE FROM applications WHERE id = ?", (3,))

        self.assertEqual(connection.query, "DELETE FROM applications WHERE id = %s")
        self.assertEqual(connection.parameters, (3,))

    def test_guest_api_uses_sqlite_and_returns_created_application(self):
        with tempfile.TemporaryDirectory() as directory:
            application = create_app()
            application.config.update(
                DATABASE=Path(directory) / "applications.sqlite3",
                DATABASE_URL=None,
                TESTING=True,
            )
            init_db(application)
            client = application.test_client()

            guest_response = client.post("/api/auth/guest")
            self.assertEqual(guest_response.status_code, 200)

            auth_response = client.get("/api/auth/me")
            self.assertEqual(auth_response.status_code, 200)
            self.assertTrue(auth_response.get_json()["user"]["guest"])

            response = client.post(
                "/api/applications",
                json={"company": "Example", "role": "Engineer"},
            )

            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.get_json()["company"], "Example")
            self.assertEqual(response.get_json()["id"], 1)

    def test_persistent_accounts_have_separate_applications_and_profiles(self):
        with tempfile.TemporaryDirectory() as directory:
            application = create_app()
            application.config.update(
                DATABASE=Path(directory) / "applications.sqlite3",
                DATABASE_URL=None,
                TESTING=True,
            )
            init_db(application)
            first_client = application.test_client()
            second_client = application.test_client()

            with first_client.session_transaction() as user_session:
                user_session["user"] = {"sub": "google-user-1"}
            with second_client.session_transaction() as user_session:
                user_session["user"] = {"sub": "google-user-2"}

            created = first_client.post(
                "/api/applications",
                json={"company": "First user's company", "role": "Engineer"},
            )
            self.assertEqual(created.status_code, 201)
            application_id = created.get_json()["id"]
            first_client.put("/api/profile", json={"resume_text": "First resume"})

            self.assertEqual(second_client.get("/api/applications").get_json(), [])
            self.assertEqual(
                second_client.get(f"/api/applications/{application_id}").status_code,
                404,
            )
            self.assertEqual(
                second_client.get("/api/profile").get_json()["resume_text"], ""
            )
            second_client.put("/api/profile", json={"resume_text": "Second resume"})

            self.assertEqual(
                first_client.get("/api/profile").get_json()["resume_text"],
                "First resume",
            )
            self.assertEqual(
                second_client.get("/api/profile").get_json()["resume_text"],
                "Second resume",
            )

    def test_existing_workspace_is_assigned_to_legacy_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            database_path = Path(directory) / "applications.sqlite3"
            with closing(sqlite3.connect(database_path)) as connection:
                with connection:
                    connection.executescript(
                        """
                        CREATE TABLE applications (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            company TEXT NOT NULL,
                            role TEXT NOT NULL,
                            status TEXT NOT NULL DEFAULT 'applied',
                            job_description TEXT,
                            job_url TEXT,
                            applied_date DATE,
                            notes TEXT,
                            ai_draft TEXT,
                            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                        );
                        INSERT INTO applications (company, role)
                        VALUES ('Existing company', 'Existing role');
                        CREATE TABLE profile (
                            id INTEGER PRIMARY KEY CHECK (id = 1),
                            resume_text TEXT NOT NULL DEFAULT ''
                        );
                        INSERT INTO profile (id, resume_text) VALUES (1, 'Existing resume');
                        """
                    )

            application = create_app()
            application.config.update(
                DATABASE=database_path,
                DATABASE_URL=None,
                TESTING=True,
            )
            init_db(application)

            with application.test_request_context("/"):
                session["user"] = {"sub": "existing-google-user"}
                adopt_legacy_workspace("existing-google-user")
                existing_application = get_db().execute(
                    "SELECT company FROM applications WHERE user_id = ?",
                    ("existing-google-user",),
                ).fetchone()
                self.assertEqual(existing_application["company"], "Existing company")

            with closing(sqlite3.connect(database_path)) as connection:
                user_profile = connection.execute(
                    "SELECT resume_text FROM user_profiles "
                    "WHERE user_id = 'existing-google-user'"
                ).fetchone()
                self.assertEqual(user_profile[0], "Existing resume")


if __name__ == "__main__":
    unittest.main()
