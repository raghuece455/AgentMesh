import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import OpenAI from "openai";

import { flush, getGuardrails, InMemoryExporter, init, instrumentOpenAI, observe, PolicyViolation, shutdown, span, trace, uninstrumentOpenAI } from "../dist/esm/index.js";

let exporter;

function start(policies) {
  exporter = new InMemoryExporter();
  init({ exporter, policies, flushIntervalMs: 60_000 });
}

afterEach(async () => {
  await shutdown();
  init({ exporter: new InMemoryExporter() });
});

const NO_DELETES = { name: "no-deletes", rules: [{ name: "no-prod-deletes", match: { tool: "delete_*", arguments: { environment: "production" } }, action: "deny", reason: "Deleting production data needs a person." }] };

test("a denied tool call throws before it runs, and the span records why", async () => {
  start([NO_DELETES]);
  const ran = [];
  const deleteRecord = observe((args) => ran.push(args), { kind: "tool", name: "delete_record" });

  trace("cleanup", () => {
    assert.throws(() => deleteRecord({ id: "r-1", environment: "production" }), (error) => {
      assert.ok(error instanceof PolicyViolation);
      assert.equal(error.message, "Deleting production data needs a person.");
      assert.equal(error.decision.rule, "no-prod-deletes");
      return true;
    });
    deleteRecord({ id: "r-2", environment: "staging" });
  });
  assert.deepEqual(ran, [{ id: "r-2", environment: "staging" }]);

  await flush();
  const blocked = exporter.spans.find((s) => s.name === "delete_record" && s.attributes["agentmesh.policy.blocked"]);
  assert.ok(blocked, "the blocked call is still traced");
  assert.equal(blocked.status, "error");
  const recorded = blocked.events.find((e) => e.name === "agentmesh.policy.decision");
  assert.equal(recorded.attributes["agentmesh.policy.rule"], "no-prod-deletes", "so the server lists it on the Guardrails page");
  assert.equal(recorded.attributes["agentmesh.policy.target"], "delete_record");
});

test("async functions are stopped the same way", async () => {
  start([NO_DELETES]);
  const deleteRecord = observe(async () => "deleted", { kind: "tool", name: "delete_record" });
  await trace("cleanup", async () => {
    assert.throws(() => deleteRecord({ environment: "production" }), PolicyViolation);
    assert.equal(await deleteRecord({ environment: "dev" }), "deleted");
  });
});

test("limits count per trace: the fourth identical call is stopped", () => {
  start([{ name: "loops", limits: { max_repeated_calls: 3 } }]);
  const search = observe(() => [], { kind: "tool", name: "search" });
  trace("agent", () => {
    for (let n = 0; n < 3; n++) search({ q: "refund policy" });
    assert.throws(() => search({ q: "refund policy" }), /already called 3 times/);
    search({ q: "something else" });
  });
  trace("another run", () => search({ q: "refund policy" }));
});

test("agents nested too deep are stopped, counting through plain spans in between", () => {
  start([{ name: "depth", limits: { max_agent_depth: 2 } }]);
  trace("root", () => {
    span("planner", { kind: "agent" }, () => {
      span("step", () => {
        span("researcher", { kind: "agent" }, () => {
          assert.throws(() => span("summarizer", { kind: "agent" }, () => "never"), PolicyViolation);
        });
      });
    });
  });
});

test("monitor mode records the decision but lets the call run", async () => {
  start([{ ...NO_DELETES, mode: "monitor" }]);
  const deleteRecord = observe(() => "deleted", { kind: "tool", name: "delete_record" });
  assert.equal(trace("cleanup", () => deleteRecord({ environment: "production" })), "deleted");
  await flush();
  const traced = exporter.spans.find((s) => s.name === "delete_record");
  const decision = traced.events.find((e) => e.name === "agentmesh.policy.decision");
  assert.equal(decision.attributes["agentmesh.policy.action"], "deny");
  assert.equal(decision.attributes["agentmesh.policy.enforced"], false);
  assert.equal(decision.attributes["agentmesh.policy.rule"], "no-prod-deletes");
});

test("a call that needs approval is denied, with a reason that says why", () => {
  start([{ name: "refunds", rules: [{ match: { tool: "issue_refund" }, action: "require_approval" }] }]);
  const refund = observe(() => "refunded", { kind: "tool", name: "issue_refund" });
  trace("support", () => assert.throws(() => refund({ amount: 10 }), /only async functions can wait for approval/));
});

test("without policies nothing is checked", () => {
  start(undefined);
  assert.equal(getGuardrails(), undefined);
  const deleteRecord = observe(() => "deleted", { kind: "tool", name: "delete_record" });
  assert.equal(trace("cleanup", () => deleteRecord({ environment: "production" })), "deleted");
});

// -- LLM calls through the OpenAI integration ----------------------------------------------------

function openai() {
  const sent = [];
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body);
    sent.push(body.model);
    const response = {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 600, completion_tokens: 100 },
    };
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = instrumentOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: "https://api.openai.com/v1", fetch, maxRetries: 0 }));
  return { client, sent };
}

test("an unapproved model is refused before the request is sent", async () => {
  start([{ name: "models", rules: [{ name: "approved-models-only", match: { kind: "llm" }, except: { model: ["gpt-5*"] }, action: "deny", reason: "Only approved models" }] }]);
  const { client, sent } = openai();
  try {
    await trace("agent", async () => {
      await assert.rejects(client.chat.completions.create({ model: "o-experimental", messages: [{ role: "user", content: "hi" }] }), PolicyViolation);
      await client.chat.completions.create({ model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }] });
    });
    assert.deepEqual(sent, ["gpt-5-mini"], "the refused request never reached the provider");
  } finally {
    uninstrumentOpenAI(client);
  }
});

test("token usage counts toward max_tokens: the call after the budget is spent is stopped", async () => {
  start([{ name: "budget", limits: { max_tokens: 1000 } }]);
  const { client, sent } = openai();
  const ask = () => client.chat.completions.create({ model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }] });
  try {
    await trace("agent", async () => {
      await ask(); // 700 tokens
      await ask(); // 1400: the call that crosses the limit completes
      await assert.rejects(ask(), PolicyViolation);
    });
    assert.equal(sent.length, 2);
  } finally {
    uninstrumentOpenAI(client);
  }
});

// -- policies and halts from the AgentMesh server -------------------------------------------------

import { createServer } from "node:http";

import { AgentHalted, getGuardrails as currentGuardrails } from "../dist/esm/index.js";

async function server(config) {
  const seen = [];
  const http = createServer((request, response) => {
    seen.push({ path: request.url, auth: request.headers.authorization });
    if (request.url === "/api/guardrails/runtime" && config.current) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(config.current));
    } else if (request.url === "/api/guardrails/runtime") {
      response.writeHead(404).end();
    } else {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${http.address().port}`, seen, close: () => new Promise((resolve) => http.close(resolve)) };
}

test("policies and halts set on the server are enforced once loaded", async () => {
  const config = { current: { policies: [{ policy_id: "pol_1", spec: NO_DELETES }], halts: [] } };
  const remote = await server(config);
  try {
    init({ endpoint: remote.endpoint, apiKey: "secret", flushIntervalMs: 60_000 });
    await currentGuardrails().refresh();
    assert.equal(remote.seen[0].path, "/api/guardrails/runtime");
    assert.equal(remote.seen[0].auth, "Bearer secret");

    const deleteRecord = observe(() => "deleted", { kind: "tool", name: "delete_record" });
    trace("cleanup", () => assert.throws(() => deleteRecord({ environment: "production" }), PolicyViolation));

    config.current = { policies: [], halts: [{ halt_id: "halt_1", scope: "all", reason: "Incident 42: everything stopped" }] };
    await currentGuardrails().refresh();
    trace("cleanup", () =>
      assert.throws(() => deleteRecord({ environment: "dev" }), (error) => {
        assert.ok(error instanceof AgentHalted && error instanceof PolicyViolation);
        assert.equal(error.message, "Incident 42: everything stopped");
        return true;
      }),
    );
  } finally {
    await shutdown();
    await remote.close();
  }
});

test("a server without guardrails, or one that is down, blocks nothing", async () => {
  const remote = await server({ current: undefined });
  const deleteRecord = observe(() => "deleted", { kind: "tool", name: "delete_record" });
  try {
    init({ endpoint: remote.endpoint, flushIntervalMs: 60_000 });
    await currentGuardrails().refresh();
    assert.equal(trace("t", () => deleteRecord({ environment: "production" })), "deleted");
  } finally {
    await shutdown();
    await remote.close();
  }
  const warn = console.warn;
  console.warn = () => {};
  try {
    init({ endpoint: remote.endpoint, flushIntervalMs: 60_000 }); // closed: connection refused
    await currentGuardrails().refresh();
    assert.equal(trace("t", () => deleteRecord({ environment: "production" })), "deleted");
  } finally {
    console.warn = warn;
    await shutdown();
  }
});

test("guardrails: false never asks the server", async () => {
  const remote = await server({ current: { policies: [], halts: [{ scope: "all" }] } });
  try {
    init({ endpoint: remote.endpoint, guardrails: false, flushIntervalMs: 60_000 });
    assert.equal(currentGuardrails(), undefined);
    assert.ok(!remote.seen.some((request) => request.path === "/api/guardrails/runtime"));
  } finally {
    await shutdown();
    await remote.close();
  }
});

test("a server that never answers is given up on, keeping the policies already loaded", async () => {
  const silent = createServer(() => {}); // accepts, never responds
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { Guardrails } = await import("../dist/esm/index.js");
    const guardrails = new Guardrails([NO_DELETES], { remote: { endpoint: `http://127.0.0.1:${silent.address().port}`, timeoutSeconds: 0.2 } });
    const started = Date.now();
    await guardrails.refresh();
    assert.ok(Date.now() - started < 3000, "refresh gave up instead of waiting forever");
    assert.throws(() => guardrails.check({ kind: "tool", name: "delete_record", traceId: "t", arguments: { environment: "production" } }), PolicyViolation);
  } finally {
    console.warn = warn;
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
  }
});

// -- approvals -------------------------------------------------------------------------------------

import { ApprovalDenied } from "../dist/esm/index.js";

const REFUNDS = { name: "refunds", rules: [{ name: "refunds-need-a-person", match: { tool: "issue_refund" }, action: "require_approval", reason: "Refunds need a person" }], approval: { timeout_seconds: 2 } };

/** An AgentMesh server with policies and the Approvals API. `decide(id, status)` answers a pending approval. */
async function approvalServer(policies) {
  const approvals = new Map();
  const http = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const reply = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url === "/api/guardrails/runtime") return reply(200, { policies: policies.map((spec, n) => ({ policy_id: `pol_${n}`, spec })), halts: [] });
      if (request.url === "/api/approvals" && request.method === "POST") {
        const id = `appr_${approvals.size + 1}`;
        approvals.set(id, { approval_id: id, status: "pending", ...JSON.parse(body) });
        return reply(201, { approval_id: id });
      }
      const match = request.url.match(/^\/api\/approvals\/(.+)$/);
      if (match && approvals.has(match[1])) return reply(200, approvals.get(match[1]));
      reply(200, {});
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${http.address().port}`;
  const pending = async () => {
    for (let i = 0; i < 100; i++) {
      const found = [...approvals.values()].find((item) => item.status === "pending");
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("no approval was requested");
  };
  const decide = (id, status, reason) => Object.assign(approvals.get(id), { status, reason });
  return { endpoint, approvals, pending, decide, close: () => new Promise((resolve) => http.close(resolve)) };
}

async function withApprovals(fn) {
  const server = await approvalServer([REFUNDS]);
  try {
    init({ endpoint: server.endpoint, flushIntervalMs: 60_000 });
    await currentGuardrails().refresh();
    await fn(server);
  } finally {
    await shutdown();
    await server.close();
  }
}

test("an async call that needs approval waits for a person, then runs once approved", async () => {
  await withApprovals(async (server) => {
    const ran = [];
    const refund = observe(async (args) => (ran.push(args), "refunded"), { kind: "tool", name: "issue_refund" });
    await trace("support", async () => {
      const call = refund({ order: "A-1001", amount: 40 });
      const asked = await server.pending();
      assert.equal(ran.length, 0, "nothing runs while waiting");
      assert.equal(asked.tool, "issue_refund");
      assert.equal(asked.arguments.order, "A-1001");
      assert.equal(asked.arguments._policy.rule, "refunds-need-a-person");
      server.decide(asked.approval_id, "approved");
      assert.equal(await call, "refunded");
    });
    assert.deepEqual(ran, [{ order: "A-1001", amount: 40 }]);
  });
});

test("a rejected call never runs and says who stopped it", async () => {
  await withApprovals(async (server) => {
    const ran = [];
    const refund = observe(async () => ran.push(1), { kind: "tool", name: "issue_refund" });
    await trace("support", async () => {
      const call = refund({ order: "A-1002" });
      const asked = await server.pending();
      server.decide(asked.approval_id, "rejected", "Over the limit");
      await assert.rejects(call, (error) => {
        assert.ok(error instanceof ApprovalDenied && error instanceof PolicyViolation);
        assert.match(error.message, /Rejected by a reviewer .*: Over the limit/);
        return true;
      });
    });
    assert.equal(ran.length, 0);
  });
});

test("an approval nobody answers is denied after the policy's timeout", async () => {
  await withApprovals(async () => {
    const refund = observe(async () => "refunded", { kind: "tool", name: "issue_refund" });
    const started = Date.now();
    await trace("support", () => assert.rejects(refund({ order: "A-1003" }), /No approval within 2s/));
    assert.ok(Date.now() - started >= 1900);
  });
});

test("an OpenAI call that needs approval is sent only after it is approved", async () => {
  const server = await approvalServer([{ name: "gpt5-approval", rules: [{ match: { kind: "llm", model: "gpt-5" }, action: "require_approval" }] }]);
  const { client, sent } = openai();
  try {
    init({ endpoint: server.endpoint, flushIntervalMs: 60_000 });
    await currentGuardrails().refresh();
    await trace("agent", async () => {
      const call = client.chat.completions.create({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] });
      const asked = await server.pending();
      assert.deepEqual(sent, [], "not sent while waiting");
      server.decide(asked.approval_id, "approved");
      const completion = await call;
      assert.equal(completion.choices[0].message.content, "ok");
    });
    assert.deepEqual(sent, ["gpt-5"]);
  } finally {
    uninstrumentOpenAI(client);
    await shutdown();
    await server.close();
  }
});

test("without a server, a call that needs approval is denied", async () => {
  start([REFUNDS]);
  const refund = observe(async () => "refunded", { kind: "tool", name: "issue_refund" });
  await trace("support", () => assert.rejects(refund({}), /no AgentMesh server configured to request approval/));
});
