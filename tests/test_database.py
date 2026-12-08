import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("GEMINI_API_KEY", "test-key")

from app import DatabaseConnection, create_app, init_db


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


if __name__ == "__main__":
    unittest.main()
