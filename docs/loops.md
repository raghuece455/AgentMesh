# Agent loops

An agent stuck in a loop rarely repeats itself exactly. It rephrases a search that never finds
anything, retries a call that fails the same way with a different id each time, or reads a file,
edits it, reads it again, and edits it again. Counting identical calls catches almost none of that,
and flags a job polled three times with real work in between as a loop.

AgentMesh looks at tool calls **in the order they happened** and asks of each one whether it made
progress over the previous call to the same tool. The same judgement drives three things:

- **trace insights** — the loop shows up on the trace, and clicking it jumps to the call where it began;
- the **`loop_detected` alert** — a notification while it is happening ([alerts.md](alerts.md));
- the **`max_stuck_calls` limit** — the next call is stopped before it runs ([guardrails.md](guardrails.md)).

---

## When a call made no progress

A call is *stuck* relative to the previous call to the same tool when it

| | Example |
|---|---|
| asked for exactly the same thing | `issue_refund({"order": "A-1001"})` four times |
| failed the same way | `fetch_url` → `404 Not Found`, for id 1, 2, 3, 4 — numbers in the error are masked, so `timeout after 3012ms` and `timeout after 2987ms` are the same failure |
| came back empty again | five searches, all `{"results": []}` |
| asked for nearly the same thing and got nothing new | `"order A-1001 status"`, `"status of order A-1001"`, ... returning the same order |

Two things are deliberately **not** a loop:

- **A repeated success.** Writing ten different files that each return `"ok"` is progress. The same
  non-empty result only counts when the requests were also near-duplicates.
- **Asks that differ only in a number.** Page 2 after page 1, item 4 after item 3, file 1 after
  file 0 is working through a list. Rephrasing changes words. (Empty pages are still caught: they
  came back empty again.)

Without captured content (`AGENTMESH_CAPTURE_CONTENT=false`) there are no arguments or results to
compare, so only repeated failures are judged. Tool names alone never make a loop.

## What gets reported

| Pattern | Means | Reported at |
|---|---|---|
| `repeated` | the same call, back to back | 3 calls |
| `error_storm` | the same tool failing the same way | 3 calls |
| `no_progress` | different requests, nothing came back | 4 calls |
| `rephrased` | near-identical requests, nothing new | 4 calls |
| `cycle` | a short pattern of 2–4 tools repeating back to back, with one step stuck every round (read → edit → read → edit) | 3 rounds |

Runs and cycles are only counted **back to back**: another tool in between breaks a run, which is
why polling spaced out by real work is left alone. LLM calls in between do not — an agent thinks
between tool calls.

## Long traces

Totals on a trace — calls, tokens, spend — are counted in the database, so they are exact however
long the trace is. Loop detection reads the most recent 50,000 tool calls, which covers almost every
trace; when a trace is longer, the insights say so with an `analysis_truncated` finding rather than
reporting a partial count as the whole.

## Stopping one while it runs

```yaml
name: loop-breakers
mode: enforce
limits:
  max_repeated_calls: 3   # identical calls
  max_stuck_calls: 4      # any of the above, back to back
```

`max_stuck_calls: N` stops the next call to a tool once N calls to it in a row made no progress.
Whether a call makes progress is only known when it returns, so it counts finished calls. Calls a model issues together in one turn run in parallel and are all checked before any returns, so they never make a stuck run on their own; a loop shows up across turns, which is where agents get stuck. Start in
`monitor` mode, or run `agentmesh policy simulate` against recorded traces — simulation counts stuck
calls exactly as enforcement does.

It is enforced by the Python SDK and the AgentMesh runtime. The TypeScript SDK evaluates policies
but does not enforce them yet, so it does not apply this limit. Cycles are reported by insights and
the alert, but not stopped by this limit, which counts calls to one tool.
