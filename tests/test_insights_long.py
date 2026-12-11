"""Insights on long traces: totals stay exact, loops are found wherever they are, and a cap is never silent.

A long-running coding or computer-use agent can make tens of thousands of calls in one trace.
Insights used to load only the newest 5,000, which reported 5,000 as the call count, summed tokens
and spend over that slice, and dropped a loop that happened earlier. These run on SQLite and
PostgreSQL; the caps are lowered so the boundary is reached without generating 50,000 calls.
"""

import json

import pytest

import agentmesh
from agentmesh import analysis
from agentmesh.analysis import trace_insights
from agentmesh.stores import create_store


@agentmesh.observe(kind="tool")
def fetch(url: str) -> str:
    return "same page"


@agentmesh.observe(kind="tool")
def read_file(path: str) -> str:
    return f"body of {path}"


def _record(db_url, loop=12, work=40, llm=6):
    """An agent stuck early (the same fetch, over and over), then a lot of varied, genuine work."""
    agentmesh.init(db_path=db_url, flush_interval=0.05)
    try:
        with agentmesh.trace("long-running agent") as root:
            for _ in range(loop):
                fetch("https://docs.example.com/api")
            for n in range(work):
                read_file(f"src/pkg/file_{n}.py")
            for n in range(llm):
                with agentmesh.span("chat", kind="llm") as call:
                    call.set_model("claude-sonnet-5", "anthropic")
                    call.set_usage(input_tokens=1_000, output_tokens=100)
        agentmesh.flush()
        return root.trace_id
    finally:
        agentmesh.shutdown()


def test_totals_are_exact_even_when_the_load_is_capped(db_url, monkeypatch):
    trace_id = _record(db_url)
    store = create_store(db_url)
    monkeypatch.setattr(analysis, "MAX_LOOP_CALLS", 10)
    monkeypatch.setattr(analysis, "MAX_MODEL_CALLS", 2)
    stats = trace_insights(store, trace_id)["stats"]
    store.close()
    assert stats["tool_calls"] == 52, "the count comes from the database, not from the capped load"
    assert stats["llm_calls"] == 6
    assert stats["input_tokens"] == 6_000 and stats["output_tokens"] == 600
    assert stats["analyzed_tool_calls"] == 10 and stats["analyzed_llm_calls"] == 2


def test_a_capped_analysis_says_so(db_url, monkeypatch):
    trace_id = _record(db_url)
    store = create_store(db_url)
    monkeypatch.setattr(analysis, "MAX_LOOP_CALLS", 10)
    findings = trace_insights(store, trace_id)["findings"]
    store.close()
    notice = [f for f in findings if f["kind"] == "analysis_truncated"]
    assert len(notice) == 1
    assert "the most recent 10 of 52 tool calls" in notice[0]["message"]


def test_an_uncapped_analysis_says_nothing_about_a_cap(db_url):
    trace_id = _record(db_url)
    store = create_store(db_url)
    result = trace_insights(store, trace_id)
    store.close()
    assert not [f for f in result["findings"] if f["kind"] == "analysis_truncated"]
    assert result["stats"]["analyzed_tool_calls"] == result["stats"]["tool_calls"] == 52


def test_a_loop_early_in_a_long_trace_is_found(db_url):
    """It used to fall outside the newest-5,000 window and vanish."""
    trace_id = _record(db_url)
    store = create_store(db_url)
    loops = [f for f in trace_insights(store, trace_id)["findings"] if f["kind"] == "tool_loop"]
    store.close()
    assert [(f["pattern"], f["tool_name"], f["count"]) for f in loops] == [("repeated", "fetch", 12)]
    assert loops[0]["span_id"] == loops[0]["span_ids"][0], "the finding points at where the loop began"


def test_the_light_span_load_gives_the_same_insights_as_the_full_one(db_url):
    """span_tree skips each span's payloads; nothing the insights compute may change because of it."""
    trace_id = _record(db_url)
    store = create_store(db_url)

    class FullSpans:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            if name == "span_tree":
                raise AttributeError(name)
            return getattr(self._inner, name)

    light, full = trace_insights(store, trace_id), trace_insights(FullSpans(store), trace_id)
    store.close()
    for key in ("findings", "slowest_spans", "stats", "summary"):
        assert json.dumps(light[key], sort_keys=True, default=str) == json.dumps(full[key], sort_keys=True, default=str), key


@pytest.mark.parametrize("missing", ["trace_call_stats", "loop_tool_calls", "span_tree"])
def test_a_store_without_the_new_methods_still_gets_insights(db_url, missing):
    """Insights accept any store; older ones fall back to the general loaders."""
    trace_id = _record(db_url)
    store = create_store(db_url)

    class Older:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            if name == missing:
                raise AttributeError(name)
            return getattr(self._inner, name)

    result = trace_insights(Older(store), trace_id)
    store.close()
    assert result["found"] and result["stats"]["tool_calls"] == 52
    assert any(f["kind"] == "tool_loop" for f in result["findings"])
