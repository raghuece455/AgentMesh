"""max_stuck_calls: stop a tool that keeps making no progress, while the agent is still running.

max_repeated_calls only counts identical arguments, so an agent rephrasing a search that never finds
anything, or retrying a call that fails the same way with different ids, ran until it hit a spend or
step limit. max_stuck_calls counts calls in a row to one tool that made no progress, judged by the
same test (agentmesh.loops.no_progress) trace insights and the loop_detected alert use.
"""

import pytest

import agentmesh
from agentmesh import PolicyViolation
from agentmesh.loops import Call
from agentmesh.policy import ActionContext, Policy, PolicyEngine, PolicyError, RunState, simulate

STUCK = {"name": "stuck", "limits": {"max_stuck_calls": 3}}


def search_context(query):
    return ActionContext(kind="tool", name="search", trace_id="t1", arguments={"query": query})


def test_the_next_call_is_stopped_once_a_tool_has_made_no_progress_n_times():
    engine, state = PolicyEngine([Policy.from_spec(STUCK)]), RunState()
    for query in ["refund policy", "refund policy 2024", "refund policy details"]:
        assert engine.evaluate(search_context(query), state) == []
        state.record(search_context(query))
        state.record_outcome(Call("search", {"query": query}, {"results": []}))
    assert state.stuck_calls("search") == 3
    verdict = PolicyEngine.verdict(engine.evaluate(search_context("company refund policy"), state))
    assert verdict is not None and verdict.rule == "limit:max_stuck_calls"
    assert "made no progress 3 calls in a row" in verdict.reason


def test_progress_resets_the_count():
    state = RunState()
    state.record_outcome(Call("search", {"query": "a"}, []))
    state.record_outcome(Call("search", {"query": "a"}, []))
    state.record_outcome(Call("search", {"query": "totally different"}, ["found it"]))
    assert state.stuck_calls("search") == 1


def test_another_tool_in_between_breaks_the_run():
    state = RunState()
    for _ in range(2):
        state.record_outcome(Call("search", {"query": "a"}, []))
    state.record_outcome(Call("read", {"id": 1}, "text"))
    assert state.stuck_calls("search") == 0, "search was not the last tool called"
    state.record_outcome(Call("search", {"query": "a"}, []))
    assert state.stuck_calls("search") == 1


def test_the_same_failure_with_different_ids_counts():
    state = RunState()
    for n in range(3):
        state.record_outcome(Call("fetch", {"id": n}, None, True, "404 Not Found"))
    assert state.stuck_calls("fetch") == 3


def test_writing_different_files_is_never_stuck():
    state = RunState()
    for n in range(10):
        state.record_outcome(Call("write_file", {"path": f"out/{n}.txt"}, "ok"))
    assert state.stuck_calls("write_file") == 1


def test_a_limit_below_two_is_refused():
    with pytest.raises(PolicyError, match="max_stuck_calls must be at least 2"):
        Policy.from_spec({"name": "x", "limits": {"max_stuck_calls": 1}})


# -- a real agent ------------------------------------------------------------------------------------


@agentmesh.observe(kind="tool")
def search(query: str) -> dict:
    return {"results": []}


@agentmesh.observe(kind="tool")
def write_file(path: str) -> str:
    return "ok"


def _agent(policy, calls):
    """Run ``calls`` in one trace under ``policy``; return how many ran before one was stopped."""
    agentmesh.init(exporter=agentmesh.InMemoryExporter(), policies=[policy], guardrails=True)
    ran = 0
    try:
        with agentmesh.trace("agent"):
            for fn, argument in calls:
                fn(argument)
                ran += 1
    except PolicyViolation as stopped:
        return ran, stopped
    finally:
        agentmesh.shutdown()
    return ran, None


def test_a_rephrasing_agent_is_stopped_before_its_fourth_empty_search():
    queries = ["refund policy", "refund policy 2024", "refund policy details", "company refund policy", "refunds"]
    ran, stopped = _agent(STUCK, [(search, q) for q in queries])
    assert ran == 3 and stopped is not None
    assert "made no progress 3 calls in a row" in str(stopped)


def test_an_agent_writing_many_files_is_left_alone():
    ran, stopped = _agent(STUCK, [(write_file, f"out/{n}.txt") for n in range(10)])
    assert (ran, stopped) == (10, None)


def test_monitor_mode_records_but_does_not_stop():
    ran, stopped = _agent({**STUCK, "mode": "monitor"}, [(search, f"refund {w}") for w in ["a", "b", "c", "d", "e"]])
    assert (ran, stopped) == (5, None)


# -- simulation --------------------------------------------------------------------------------------


def test_simulation_stops_the_same_call_enforcement_would():
    """Replaying a recorded loop must predict exactly what enforcing the limit would have done."""
    spans = []
    for n, query in enumerate(["refund policy", "refund policy 2024", "refund policy details", "company refund policy"]):
        spans.append({
            "span_id": f"s{n}", "parent_span_id": None, "event_type": "tool.execute", "tool_name": "search",
            "name": "search", "status": "succeeded", "started_at": f"2026-12-10T00:00:0{n}+00:00",
            "input": '{"query": "%s"}' % query, "output": '{"results": []}',
        })
    trace = {"trace_id": "t1", "workflow_name": "agent", "status": "succeeded", "started_at": spans[0]["started_at"]}
    result = simulate([Policy.from_spec(STUCK)], [(trace, spans)])
    assert result["blocked_calls"] == 1
    assert result["traces"][0]["first"]["span_id"] == "s3", "the fourth search, as live enforcement stops it"
    assert result["traces"][0]["first"]["rule"] == "limit:max_stuck_calls"


# -- the AgentMesh runtime ---------------------------------------------------------------------------


async def test_the_runtime_stops_a_stuck_tool_too(tmp_path, monkeypatch):
    """The runtime checks policies before a tool runs; it must also report what happened after."""
    from agentmesh import Agent, MockModelProvider, PermissionLevel, SQLiteStore, Task, ToolCallRequest, ToolRegistry, Workflow, tool

    monkeypatch.setenv("AGENTMESH_GUARDRAILS_REFRESH_SECONDS", "0")
    store = SQLiteStore(tmp_path / "runtime.db")
    store.create_policy({"spec": STUCK})
    ran = []

    @tool("search_kb", "Search the knowledge base")
    def search_kb(arguments, context):
        ran.append(arguments["query"])
        return {"results": []}

    queries = ["refund policy", "refund policy 2024", "refund policy details", "company refund policy", "refunds"]
    agent = Agent("support", "Support", "Answer.", MockModelProvider(["done"]), ToolRegistry([search_kb]), {PermissionLevel.READ})
    flow = Workflow("stuck-runtime", store=store)
    flow.add_agent(agent)
    # One call per step, each waiting for the last, as an agent's turns do. Calls issued together in
    # one step run concurrently and are all checked before any of them returns, so they are never a
    # stuck run: the model chose them at once, without seeing a result.
    previous: tuple[str, ...] = ()
    for n, query in enumerate(queries):
        step = f"search-{n}"
        flow.add_step("support", Task("answer", tool_calls=[ToolCallRequest("search_kb", {"query": query})]), depends_on=previous, step_id=step)
        previous = (step,)

    with pytest.raises(PolicyViolation, match="made no progress 3 calls in a row"):
        await flow.run()
    assert ran == queries[:3]
    store.close()
