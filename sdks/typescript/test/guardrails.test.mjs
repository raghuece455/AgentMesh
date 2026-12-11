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
  trace("support", () => assert.throws(() => refund({ amount: 10 }), /approvals are not supported by the TypeScript SDK yet/));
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
