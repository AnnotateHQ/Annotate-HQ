"""Every backend process logs the same way: JSON lines in production, each
with the id of the request it belongs to."""

import json
import logging

from src import logging_config, middleware
from src.logging_config import configure_logging, request_id_ctx
from src.workers import tracker


def test_production_logs_are_json_lines_with_the_request_id(capsys):
    root = logging.getLogger()
    level, handlers = root.level, list(root.handlers)
    try:
        configure_logging(debug=False)
        token = request_id_ctx.set("req-1")
        try:
            logging.getLogger("annotatehq.test").info("hello %s", "there")
        finally:
            request_id_ctx.reset(token)
    finally:
        root.handlers[:] = handlers
        root.setLevel(level)
    entry = json.loads(capsys.readouterr().err.strip().splitlines()[-1])
    assert entry["msg"] == "hello there"
    assert entry["level"] == "INFO"
    assert entry["logger"] == "annotatehq.test"
    assert entry["request_id"] == "req-1"


def test_the_api_and_the_tracking_worker_set_logging_up_alike():
    assert middleware.configure_logging is logging_config.configure_logging
    assert tracker.configure_logging is logging_config.configure_logging
