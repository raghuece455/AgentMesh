"""The loop_detected alert, on the loops it used to miss.

It grouped tool calls by identical arguments, so an agent rephrasing a failing search or a tool
failing the same way with different ids never raised it, and polling spaced out by real work did.
It now uses the same detector as trace insights, on the calls inside its window.
"""

from datetime import UTC, datetime, timedelta

import agentmesh
from agentmesh.stores import create_store


@agentmesh.observe(kind="tool")
def search(query: str) -> dict:
    return {"results": []}


@agentmesh.observe(kind="tool")
def fetch_url(url: str) -> str:
    raise RuntimeError("404 Not Found")


@agentmesh.observe(kind="tool")
def check_status(job: str) -> str:
    return "running"


@agentmesh.observe(kind="tool")
def read_file(path: str) -> str:
    return f"body of {path}"


def _run(db_url, body):
    agentmesh.init(db_path=db_url, flush_interval=0.05)
    try:
        with agentmesh.trace("agent") as root:
            body()
        agentmesh.flush()
        return root.trace_id
    finally:
        agentmesh.shutdown()


def _fired(db_url, now=None):
    store = create_store(db_url)
    store.create_alert_rule({"name": "loops", "kind": "loop_detected", "threshold": 3, "window": "15m"})
    events = [event for event in store.check_alerts(deliver=False, now=now) if event["rule_name"] == "loops"]
    store.close()
    return events


def _rephrase():
    for query in ["refund policy", "refund policy 2024", "refund policy details", "company refund policy", "how do refunds work"]:
        search(query)


def test_a_rephrased_search_that_never_succeeds_raises_the_alert(db_url):
    trace_id = _run(db_url, _rephrase)
    [event] = _fired(db_url)
    [loop] = event["details"]["traces"]
    assert (loop["trace_id"], loop["pattern"], loop["repeats"]) == (trace_id, "no_progress", 5)
    assert "came back empty every time" in event["message"]


def test_an_error_storm_with_different_ids_raises_the_alert(db_url):
    def storm():
        for n in range(4):
            try:
                fetch_url(f"https://api.example.com/item?id={n}")
            except RuntimeError:
                pass

    _run(db_url, storm)
    [event] = _fired(db_url)
    assert event["details"]["traces"][0]["pattern"] == "error_storm"
    assert "404 not found" in event["message"].lower()


def test_polling_spaced_out_by_real_work_does_not(db_url):
    def poll():
        for step in range(3):
            check_status("job-1")
            for k in range(6):
                read_file(f"src/module_{step}_{k}.py")

    _run(db_url, poll)
    assert _fired(db_url) == []


def test_a_loop_that_ended_before_the_window_is_not_reported(db_url):
    _run(db_url, _rephrase)
    assert _fired(db_url, now=datetime.now(UTC) + timedelta(hours=1)) == []
