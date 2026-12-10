"""Finding the loops agents get stuck in, from the order their tool calls happened.

Counting identical calls across a whole trace — what AgentMesh did before — misses the loops agents
actually get into and flags work that is fine:

* an agent that rephrases a failing search ("refund policy", "refund policy 2024", ...) never sends
  the same arguments twice, so it is never caught;
* a tool that fails the same way five times in a row with different ids is never caught;
* an agent that reads a file, edits it, reads it again, edits it again is caught only by accident;
* a job polled three times, with real work in between, is flagged although nothing is wrong.

So this looks at calls *in order*, and asks of each call whether it made progress over the one
before it. A call is **stuck** relative to the previous call to the same tool when it

* asked for exactly the same thing (identical arguments), or
* failed the same way (both failed, same error once ids and numbers are masked), or
* came back empty again (same empty result — no results, nothing found), or
* asked for nearly the same thing and got nothing new back.

A constant success such as ``"ok"`` from writing several different files is progress, not a loop:
the same *non-empty* result only counts when the arguments were also near-duplicates. And asks that
differ only in a number — page 2 after page 1, item 4 after item 3 — are working through a list, so
they are never near-duplicates; rephrasing changes words.

Two shapes come out of that:

* **runs** — the same tool, back to back, stuck at every step: ``repeated`` (identical arguments),
  ``error_storm`` (the same failure), ``no_progress`` (different asks, nothing came back), or
  ``rephrased`` (near-identical asks, nothing new);
* **cycles** — a short pattern of tools repeating back to back (read, edit, read, edit, ...) where
  at least one step of the pattern is stuck every time around.

Content-blind traces (``AGENTMESH_CAPTURE_CONTENT=false``) carry no arguments or results, so only
failures can be judged; nothing is flagged on tool names alone. Everything here is pure and linear
in the number of calls, so it runs on long traces and on every call of a live one.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

# Calls in a row before a run is reported. Identical asks and identical failures are near-certain
# loops; the fuzzier shapes need one more call before they are worth a warning.
REPEATED_THRESHOLD = 3
FUZZY_THRESHOLD = 4
CYCLE_REPEATS = 3
MAX_CYCLE_PERIOD = 4
# Token-set Jaccard similarity of argument values at which two asks count as the same question.
NEAR_DUPLICATE = 0.5
MAX_SPANS_PER_LOOP = 20

_WORD = re.compile(r"[a-z0-9]+")
_NUMBER = re.compile(r"\d+")
_SPACE = re.compile(r"\s+")


@dataclass(frozen=True)
class Call:
    """One tool call, reduced to what loop detection needs. ``arguments``/``output`` are ``None``
    when content capture is off."""

    tool: str
    arguments: Any = None
    output: Any = None
    failed: bool = False
    error: str | None = None
    span_id: str | None = None
    started_at: str | None = None


@dataclass
class Loop:
    pattern: str  # repeated | error_storm | no_progress | rephrased | cycle
    tool: str  # for a cycle, the tools in order: "read_file -> edit_file"
    count: int  # calls in the loop
    message: str
    span_ids: list[str] = field(default_factory=list)
    started_at: str | None = None
    period: int = 1


@dataclass(frozen=True)
class Facts:
    """What a call asked for and what it got, normalised once. Build one with :func:`facts_of`."""

    args_key: str | None
    tokens: frozenset[str] | None
    result_key: str | None
    empty: bool
    failed: bool
    error_key: str | None


def facts_of(call: Call) -> Facts:
    """What a call asked for and what it got, for comparing it with the next call to the same tool."""
    return _facts(call)


def no_progress(previous: Facts, current: Facts) -> bool:
    """True when ``current`` made no progress over the previous call to the same tool. The judgement
    every loop here is built from, and what the ``max_stuck_calls`` guardrail counts live."""
    return _stuck(previous, current)


def find_loops(calls: Sequence[Call]) -> list[Loop]:
    """Every loop in ``calls``, which must be in the order they happened."""
    facts = [_facts(call) for call in calls]
    loops = _runs(calls, facts) + _cycles(calls, facts)
    loops.sort(key=lambda loop: (loop.started_at or "", -loop.count))
    return loops


# -- whether one call made progress over the previous one ---------------------------------------


def _stuck(prev: Facts, cur: Facts) -> bool:
    if prev.args_key is not None and prev.args_key == cur.args_key:
        return True  # asked for exactly the same thing
    if prev.failed and cur.failed and prev.error_key == cur.error_key:
        return True  # failed the same way
    same_result = cur.result_key is not None and cur.result_key == prev.result_key
    if same_result and cur.empty:
        return True  # came back empty again
    # Asked for nearly the same thing and got nothing new. A repeated *non-empty* result counts only
    # here, so writing different files that each return "ok" is not mistaken for a loop.
    return _near_duplicate(prev, cur) and (same_result or cur.empty)


def _near_duplicate(a: Facts, b: Facts) -> bool:
    if a.tokens is None or b.tokens is None:
        return False
    union = a.tokens | b.tokens
    if not union:
        return True
    changed = a.tokens ^ b.tokens
    if changed and all(token.isdigit() for token in changed):
        # Only numbers changed: page 2 after page 1, item 4 after item 3, file 1 after file 0. That
        # is working through a list, not asking the same question again.
        return False
    return len(a.tokens & b.tokens) / len(union) >= NEAR_DUPLICATE


def _facts(call: Call) -> Facts:
    known_args = call.arguments is not None
    args_key = _canonical(call.arguments) if known_args else None
    tokens = frozenset(_WORD.findall(" ".join(_scalars(call.arguments)).lower())) if known_args else None
    if call.failed:
        text = call.error or (call.output if isinstance(call.output, str) else _canonical(call.output)) or ""
        # Mask numbers so "timeout after 3012ms" and "timeout after 2987ms" are the same failure.
        error_key = _NUMBER.sub("#", _SPACE.sub(" ", str(text)).strip().lower())
        return Facts(args_key, tokens, f"error:{error_key}", False, True, error_key)
    if call.output is None:
        return Facts(args_key, tokens, None, False, False, None)
    return Facts(args_key, tokens, "ok:" + _SPACE.sub(" ", _canonical(call.output)), _is_empty(call.output), False, None)


def _canonical(value: Any) -> str:
    try:
        return json.dumps(value, sort_keys=True, default=str, ensure_ascii=False)
    except (TypeError, ValueError):
        return str(value)


def _scalars(value: Any, depth: int = 0) -> Iterable[str]:
    """The values in an argument structure, not its keys: ``{"query": x}`` should not make every
    query look alike because they share the word "query"."""
    if depth > 6 or value is None:
        return
    if isinstance(value, dict):
        for nested in value.values():
            yield from _scalars(nested, depth + 1)
    elif isinstance(value, (list, tuple)):
        for nested in value:
            yield from _scalars(nested, depth + 1)
    else:
        yield str(value)


def _is_empty(value: Any) -> bool:
    """No content at all: ``None``, ``""``, ``[]``, ``{}``, or containers holding only those."""
    if value is None or value == "" or value is False:
        return True
    if isinstance(value, str):
        return value.strip() in {"", "[]", "{}", "null", "none"}
    if isinstance(value, dict):
        return all(_is_empty(nested) for nested in value.values())
    if isinstance(value, (list, tuple)):
        return all(_is_empty(nested) for nested in value)
    return False


# -- runs: one tool, back to back ------------------------------------------------------------------


def _runs(calls: Sequence[Call], facts: Sequence[Facts]) -> list[Loop]:
    loops: list[Loop] = []
    start = 0
    for index in range(1, len(calls) + 1):
        continues = (
            index < len(calls)
            and calls[index].tool == calls[index - 1].tool
            and _stuck(facts[index - 1], facts[index])
        )
        if continues:
            continue
        loop = _classify_run(calls[start:index], facts[start:index])
        if loop is not None:
            loops.append(loop)
        start = index
    return loops


def _classify_run(calls: Sequence[Call], facts: Sequence[Facts]) -> Loop | None:
    count = len(calls)
    if count < REPEATED_THRESHOLD:
        return None
    tool = calls[0].tool
    if all(fact.args_key is not None and fact.args_key == facts[0].args_key for fact in facts):
        pattern, threshold = "repeated", REPEATED_THRESHOLD
        failing = ", failing each time" if all(fact.failed for fact in facts) else ""
        message = f"Tool '{tool}' was called {count} times in a row with identical arguments{failing}; the agent may be looping."
    elif all(fact.failed and fact.error_key == facts[0].error_key for fact in facts):
        pattern, threshold = "error_storm", REPEATED_THRESHOLD
        error = calls[0].error or "the same error"
        message = f"Tool '{tool}' failed {count} times in a row with the same error ({_short(error)}); retrying is not helping."
    elif all(fact.empty for fact in facts):
        pattern, threshold = "no_progress", FUZZY_THRESHOLD
        message = f"Tool '{tool}' was called {count} times in a row with different arguments and came back empty every time; the agent is not making progress."
    else:
        pattern, threshold = "rephrased", FUZZY_THRESHOLD
        message = f"Tool '{tool}' was called {count} times in a row with near-identical arguments and nothing new came back; the agent may be rephrasing the same request."
    if count < threshold:
        return None
    return Loop(pattern, tool, count, message, _span_ids(calls), calls[0].started_at)


# -- cycles: a short pattern of tools, repeating ---------------------------------------------------


def _cycles(calls: Sequence[Call], facts: Sequence[Facts]) -> list[Loop]:
    names = [call.tool for call in calls]
    candidates: list[tuple[int, int, int]] = []  # (start, length, period)
    for period in range(2, MAX_CYCLE_PERIOD + 1):
        start = 0
        for index in range(period, len(names) + 1):
            if index < len(names) and names[index] == names[index - period]:
                continue
            # [start, index) repeats with this period; find where it is stuck.
            found = _stuck_stretch(facts, names, start, index, period)
            if found is not None:
                candidates.append(found)
            start = max(start, index - period + 1)
    # The longest first, then drop any that overlap one already kept.
    candidates.sort(key=lambda item: -item[1])
    kept: list[tuple[int, int, int]] = []
    for start, length, period in candidates:
        if all(start + length <= other or other + other_length <= start for other, other_length, _ in kept):
            kept.append((start, length, period))
    loops = []
    for start, length, period in sorted(kept):
        segment = calls[start : start + length]
        tools = " -> ".join(call.tool for call in segment[:period])
        repeats = length // period
        stuck_tool = _stuck_tool(segment, facts[start : start + length], period)
        message = (
            f"The agent cycled through {tools} {repeats} times in a row, repeating the same "
            f"'{stuck_tool}' step each round; it may be stuck."
        )
        loops.append(Loop("cycle", tools, length, message, _span_ids(segment), segment[0].started_at, period))
    return loops


def _stuck_stretch(
    facts: Sequence[Facts], names: Sequence[str], start: int, end: int, period: int
) -> tuple[int, int, int] | None:
    """Within a stretch that repeats with ``period``, the longest part where some step of the
    pattern is stuck every time around. ``None`` if no such part repeats often enough."""
    if end - start < period * CYCLE_REPEATS or len(set(names[start : start + period])) < 2:
        return None
    best: tuple[int, int, int] | None = None
    for residue in range(period):
        chain_start = start + residue
        index = chain_start + period
        while index < end:
            if not _stuck(facts[index - period], facts[index]):
                chain_start = index
            index += period
            # Repeats covered by the stuck chain ending at the previous step of this residue.
            repeats = (index - period - chain_start) // period + 1
            if repeats >= CYCLE_REPEATS:
                # Align to whole periods so the reported stretch starts at a pattern boundary.
                first = chain_start - residue
                length = repeats * period
                if first >= start and first + length <= end and (best is None or length > best[1]):
                    best = (first, length, period)
    return best


def _stuck_tool(segment: Sequence[Call], facts: Sequence[Facts], period: int) -> str:
    for residue in range(period):
        positions = range(residue + period, len(segment), period)
        if positions and all(_stuck(facts[index - period], facts[index]) for index in positions):
            return segment[residue].tool
    return segment[0].tool


# -- helpers ---------------------------------------------------------------------------------------


def _span_ids(calls: Sequence[Call]) -> list[str]:
    return [call.span_id for call in calls if call.span_id][:MAX_SPANS_PER_LOOP]


def _short(text: str, limit: int = 80) -> str:
    text = _SPACE.sub(" ", str(text)).strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"
