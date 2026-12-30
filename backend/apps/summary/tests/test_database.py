"""Which database driver the summary service connects with."""

import pytest

from ci.summary.database import _with_our_driver, db


def test_a_plain_postgresql_url_uses_the_driver_we_install():
    # conftest.py sets DATABASE_URL without a driver, as docker-compose.yml does.
    assert db.engine is not None
    assert db.engine.dialect.driver == "psycopg2"


@pytest.mark.parametrize(
    ("given", "driver"),
    [
        ("postgresql://u:p%40ss@db:5432/ci", "postgresql+psycopg2"),
        ("postgresql+psycopg://u:p%40ss@db:5432/ci", "postgresql+psycopg"),
    ],
)
def test_the_rest_of_the_url_is_kept(given: str, driver: str):
    url = _with_our_driver(given)

    assert url.drivername == driver
    assert (url.username, url.password, url.host, url.port, url.database) == (
        "u",
        "p@ss",
        "db",
        5432,
        "ci",
    )
