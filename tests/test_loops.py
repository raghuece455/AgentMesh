"""Loop detection, on the shapes agents actually get stuck in and the work that only looks like it.

The old detector counted identical arguments across a whole trace. On these cases it found nothing
for a rephrasing loop or an error storm, half of an oscillation, and flagged spaced-out polling as a
loop. Each case below is one it got wrong, or a false positive the new one has to avoid.
"""

from itertools import count

import pytest

from agentmesh.loops import Call, find_loops

_ids = count()


def call(tool, arguments=None, output=None, failed=False, error=None):
    return Call(tool, arguments, output, failed, error, span_id=f"s{next(_ids)}", started_at=f"t{next(_ids):06d}")


def patterns(calls):
    return [(loop.pattern, loop.tool, loop.count) for loop in find_loops(calls)]


# -- loops the old detector missed or half-saw ---------------------------------------------------


def test_a_rephrased_search_that_never_finds_anything():
    queries = ["refund policy", "refund policy 2024", "refund policy details", "company refund policy", "how do refunds work"]
    assert patterns([call("search", {"query": q}, {"results": []}) for q in queries]) == [("no_progress", "search", 5)]


def test_a_tool_that_fails_the_same_way_with_different_ids():
    calls = [call("fetch_url", {"url": f"https://api.example.com/item?id={n}"}, failed=True, error="404 Not Found") for n in range(5)]
    assert patterns(calls) == [("error_storm", "fetch_url", 5)]


def test_read_edit_oscillation_is_one_cycle_not_a_count_of_reads():
    calls = []
    for attempt in range(4):
        calls.append(call("read_file", {"path": "app.py"}, "def f(): pass"))
        calls.append(call("edit_file", {"path": "app.py", "patch": f"fix attempt {attempt}"}, "ok"))
    loops = find_loops(calls)
    assert [(loop.pattern, loop.tool, loop.count, loop.period) for loop in loops] == [("cycle", "read_file -> edit_file", 8, 2)]
    assert "'read_file' step" in loops[0].message, "it names the step that keeps repeating"


def test_identical_calls_back_to_back_are_still_caught():
    calls = [call("issue_refund", {"order": "A-1001"}, "refund queued") for _ in range(4)]
    loops = find_loops(calls)
    assert patterns(calls) == [("repeated", "issue_refund", 4)]
    assert "identical arguments" in loops[0].message


def test_identical_retries_that_keep_failing_say_so():
    loops = find_loops([call("pay", {"amount": 5}, failed=True, error="card declined") for _ in range(3)])
    assert loops[0].pattern == "repeated" and "failing each time" in loops[0].message


def test_a_rephrase_that_keeps_getting_the_same_answer():
    asks = ["order A-1001 status", "status of order A-1001", "A-1001 order status please", "what is order A-1001 status"]
    calls = [call("lookup", {"q": q}, {"order": "A-1001", "status": "shipped"}) for q in asks]
    assert patterns(calls) == [("rephrased", "lookup", 4)]


def test_paging_through_empty_pages_is_caught_although_only_the_page_number_changes():
    assert patterns([call("list_orders", {"page": page}, []) for page in range(1, 6)]) == [("no_progress", "list_orders", 5)]


@pytest.mark.parametrize(
    "error",
    ["timeout after 3012ms", "timeout after 2987ms", "timeout after 3105ms"],
)
def test_failures_that_differ_only_by_a_number_are_the_same_failure(error):
    errors = ["timeout after 3012ms", "timeout after 2987ms", error]
    calls = [call("slow_api", {"n": n}, failed=True, error=e) for n, e in enumerate(errors)]
    assert patterns(calls) == [("error_storm", "slow_api", 3)]


# -- work that only looks like a loop --------------------------------------------------------------


def test_polling_spaced_out_by_real_work_is_not_a_loop():
    calls = []
    for step in range(3):
        calls.append(call("check_status", {"job": "job-1"}, "running"))
        calls.extend(call("read_file", {"path": f"src/module_{step}_{k}.py"}, f"content {step} {k}") for k in range(6))
    assert patterns(calls) == []


def test_writing_different_files_that_each_return_ok_is_progress():
    """Arguments that differ only in a number are working through a list, not rephrasing."""
    calls = [call("write_file", {"path": f"out/{n}.txt", "text": f"row {n}"}, "ok") for n in range(5)]
    assert patterns(calls) == []


def test_alternating_tools_on_different_things_is_not_a_cycle():
    calls = []
    for n in range(5):
        calls.append(call("search", {"q": f"topic {n} alpha"}, [f"doc{n}"]))
        calls.append(call("read", {"id": f"doc{n}"}, f"text {n}"))
    assert patterns(calls) == []


def test_without_captured_content_tool_names_alone_never_make_a_loop():
    assert patterns([call("search") for _ in range(6)]) == []


def test_without_captured_content_repeated_failures_still_do():
    calls = [call("search", failed=True, error="rate limited (429)") for _ in range(4)]
    assert patterns(calls) == [("error_storm", "search", 4)]


def test_short_runs_are_below_the_threshold():
    assert patterns([call("search", {"q": "x"}, []) for _ in range(2)]) == []
    assert patterns([call("search", {"query": q}, []) for q in ["a b", "a b c", "a b d"]]) == []  # 3 < 4 for fuzzy


# -- what a finding carries ------------------------------------------------------------------------


def test_a_loop_points_at_where_it_started():
    calls = [call("warmup", {"k": 1}, "fine")] + [call("search", {"q": "same"}, []) for _ in range(3)]
    loop = find_loops(calls)[0]
    assert loop.span_ids == [c.span_id for c in calls[1:]]
    assert loop.started_at == calls[1].started_at


def test_two_separate_loops_in_one_trace_are_both_reported_in_order():
    first = [call("search", {"q": "same"}, []) for _ in range(3)]
    middle = [call("summarize", {"text": "x"}, "summary")]
    second = [call("fetch", {"url": f"https://x/{n}"}, failed=True, error="503") for n in range(3)]
    assert [loop.pattern for loop in find_loops(first + middle + second)] == ["repeated", "error_storm"]


def test_a_long_trace_is_handled_in_linear_time():
    """A coding agent can make tens of thousands of calls; this must stay fast."""
    import time

    calls = [call("read", {"path": f"f{n % 500}.py"}, f"body {n}") for n in range(30_000)]
    started = time.perf_counter()
    find_loops(calls)
    assert time.perf_counter() - started < 5.0
