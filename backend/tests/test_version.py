"""The API gives the package's version (pyproject.toml), the one the login
page shows (frontend/package.json, checked against it in LoginPage.test.tsx)."""

import tomllib
from pathlib import Path

from src.main import app


def test_the_api_version_is_the_packages():
    pyproject = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())
    assert app.version == pyproject["project"]["version"]
