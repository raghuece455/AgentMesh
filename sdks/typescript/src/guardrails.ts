/**
 * Guardrails: apply policies to a running agent, before each tool call, LLM call, and agent start.
 *
 * Decisions come from the policy engine in `policy.ts`, which reaches the same decision as the Python
 * SDK for the same policy. This module applies them: a denied call throws `PolicyViolation` before it
 * runs, and each trace's counters (calls, repeats, agent depth) are kept for limits.
 *
 *     init({ policies: [{ name: "no-deletes", rules: [{ match: { tool: "delete_*" }, action: "deny" }] }] });
 *     const remove = observe(deleteRecord, { kind: "tool", name: "delete_record" });
 *     remove("r-1"); // throws PolicyViolation; deleteRecord never runs
 */

import {
  type ActionContext,
  type ActionKind,
  blocks,
  type Decision,
  evaluate,
  needsApproval,
  type PolicySpec,
  RunState,
  type RuntimePolicy,
  verdict,
} from "./policy.js";

const GUARDED: ReadonlySet<string> = new Set<ActionKind>(["tool", "llm", "agent"]);

/** A call a policy did not allow. Thrown before the call runs. */
export class PolicyViolation extends Error {
  readonly decision: Decision;

  constructor(decision: Decision) {
    super(decision.reason);
    this.name = "PolicyViolation";
    this.decision = decision;
  }
}

/** Work stopped by a halt (the kill switch) on its trace, agent, service, or everything. */
export class AgentHalted extends PolicyViolation {
  constructor(decision: Decision) {
    super(decision);
    this.name = "AgentHalted";
  }
}

/** A call a person rejected, or that no one approved in time. */
export class ApprovalDenied extends PolicyViolation {
  constructor(decision: Decision) {
    super(decision);
    this.name = "ApprovalDenied";
  }
}

/**
 * @internal Thrown by `check()` when a call has to wait for a person. Callers that can wait (async
 * functions, provider SDK calls) pass it to `Guardrails.approve()`; the rest turn it into a denial
 * with `denied()`, since a synchronous function cannot wait without blocking the process.
 */
export class ApprovalRequired extends PolicyViolation {
  constructor(
    decision: Decision,
    readonly context: ActionContext,
  ) {
    super(decision);
    this.name = "ApprovalRequired";
  }

  denied(): PolicyViolation {
    return new PolicyViolation({
      ...this.decision,
      action: "deny",
      reason: `${this.decision.reason || "This call needs approval"}; only async functions can wait for approval, so it was denied`,
      details: { ...this.decision.details, approval: true },
    });
  }
}

/** A halt as the AgentMesh server returns it. */
export interface Halt {
  halt_id?: string;
  scope: "all" | "trace" | "agent" | "service" | "swarm" | string;
  value?: string;
  reason?: string;
}

/** Where to load policies and halts from: the AgentMesh server the SDK sends traces to. */
export interface RemoteOptions {
  endpoint: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Seconds between refreshes. Default: AGENTMESH_GUARDRAILS_REFRESH_SECONDS or 10. */
  refreshSeconds?: number;
  fetch?: typeof fetch;
  /** Seconds to wait for the server before keeping the policies already loaded. Default 5. */
  timeoutSeconds?: number;
  /** Seconds between checks on a pending approval. Default 1. */
  approvalPollSeconds?: number;
}

/** A policy document, or one as the AgentMesh server returns it (`{ policy_id, spec }`). */
export type PolicyInput = PolicySpec | RuntimePolicy;

export interface GuardrailsOptions {
  service?: string;
  environment?: string;
  /** Also load policies and halts from an AgentMesh server, refreshed in the background. */
  remote?: RemoteOptions;
  /** With content capture off, approval requests carry argument names but not values. Default true. */
  captureContent?: boolean;
}

/** Policies plus what each trace has done so far. One per process, set by `init({ policies })`. */
export class Guardrails {
  readonly policies: RuntimePolicy[];
  private readonly states = new Map<string, RunState>();
  private remotePolicies: RuntimePolicy[] = [];
  private halts: Halt[] = [];
  private loadedAt = 0;
  private loading: Promise<void> | undefined;
  private failing = false;

  constructor(
    policies: PolicyInput[],
    private readonly options: GuardrailsOptions = {},
  ) {
    this.policies = policies.map((policy) => ("spec" in policy && typeof policy.spec === "object" ? (policy as RuntimePolicy) : { spec: policy as PolicySpec }));
  }

  get active(): boolean {
    return this.policies.length > 0 || this.options.remote !== undefined;
  }

  /**
   * Load policies and halts from the server now. Resolves when done; never rejects. Checks never wait
   * for the network: they use what was last loaded and start a refresh in the background when it is
   * stale, so until the first load finishes only local policies apply. Await this at startup to
   * enforce server policies from the first call.
   */
  refresh(): Promise<void> {
    const remote = this.options.remote;
    if (!remote) return Promise.resolve();
    this.loading ??= this.load(remote).finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private request(remote: RemoteOptions, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "agentmesh-typescript-sdk", ...remote.headers };
    if (remote.apiKey) headers.authorization = `Bearer ${remote.apiKey}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return (remote.fetch ?? fetch)(`${remote.endpoint.replace(/\/+$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // A server that never answers must not leave a call pending forever: give up as Python does.
      signal: AbortSignal.timeout((remote.timeoutSeconds ?? 5) * 1000),
    });
  }

  private async load(remote: RemoteOptions): Promise<void> {
    try {
      const response = await this.request(remote, "/api/guardrails/runtime");
      if (response.status === 404) {
        // A server older than 0.5 has no guardrails: nothing to enforce.
        this.remotePolicies = [];
        this.halts = [];
      } else if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      } else {
        const config = (await response.json()) as { policies?: RuntimePolicy[]; halts?: Halt[] };
        this.remotePolicies = (config.policies ?? []).filter((policy) => policy && typeof policy.spec === "object");
        this.halts = config.halts ?? [];
      }
      if (this.failing) console.info("[agentmesh] guardrail policies loaded again");
      this.failing = false;
    } catch (error) {
      // Fail open, keeping what was last loaded, and warn once rather than on every refresh.
      if (!this.failing) console.warn(`[agentmesh] could not load guardrail policies from ${remote.endpoint}:`, error);
      this.failing = true;
    }
    this.loadedAt = Date.now();
  }

  private refreshIfStale(): void {
    const remote = this.options.remote;
    if (!remote) return;
    const seconds = remote.refreshSeconds ?? (Number(process.env.AGENTMESH_GUARDRAILS_REFRESH_SECONDS) || 10);
    if (Date.now() - this.loadedAt >= seconds * 1000) void this.refresh();
  }

  private matchingHalt(context: ActionContext): Halt | undefined {
    const short = (value: string) => value.split(".").pop() ?? value;
    return this.halts.find(
      ({ scope, value }) =>
        scope === "all" ||
        (scope === "trace" && value === context.traceId) ||
        (scope === "agent" && value !== undefined && context.agent !== undefined && (value === context.agent || value === short(context.agent))) ||
        (scope === "agent" && context.kind === "agent" && value !== undefined && (value === context.name || value === short(context.name))) ||
        (scope === "service" && value !== undefined && value === context.service),
    );
  }

  state(traceId: string): RunState {
    let state = this.states.get(traceId);
    if (!state) {
      state = new RunState();
      this.states.set(traceId, state);
    }
    return state;
  }

  /** Forget a finished trace's counters. */
  forget(traceId: string): void {
    this.states.delete(traceId);
  }

  /** Remember a span that is not itself checked, so agents nested under it are counted correctly. */
  registerSpan(traceId: string, spanId: string, parentSpanId: string | undefined, isAgent: boolean): void {
    this.state(traceId).registerSpan(spanId, parentSpanId, isAgent);
  }

  addUsage(traceId: string, tokens = 0, costUsd = 0): void {
    this.state(traceId).addUsage(tokens, costUsd);
  }

  /**
   * Decide an action and apply the decision. Returns every non-allow decision, so callers can record
   * them; throws `PolicyViolation` when the action may not run.
   *
   * A call that needs a person's approval is denied for now: waiting for one needs the AgentMesh
   * server, which this SDK does not ask yet.
   */
  check(context: ActionContext): Decision[] {
    if (!GUARDED.has(context.kind)) return [];
    const filled = { ...context, service: context.service ?? this.options.service, environment: context.environment ?? this.options.environment };
    this.refreshIfStale();
    const halt = this.matchingHalt(filled);
    if (halt) {
      throw new AgentHalted({
        action: "deny",
        enforced: true,
        rule: "halt",
        reason: halt.reason || `Stopped by a ${halt.scope} halt`,
        kind: filled.kind,
        target: filled.kind === "llm" ? (filled.model ?? filled.name) : filled.name,
        details: { halt_id: halt.halt_id, scope: halt.scope, value: halt.value },
      });
    }
    const state = this.state(filled.traceId);
    const decisions = evaluate([...this.policies, ...this.remotePolicies], filled, state);
    const governing = verdict(decisions);
    if (governing && blocks(governing)) throw new PolicyViolation(governing);
    if (governing && needsApproval(governing)) throw new ApprovalRequired(governing, filled);
    state.record(filled);
    return decisions;
  }

  /**
   * Ask a person, through the AgentMesh server's Approvals page, whether a call `check()` paused may
   * run, and wait for the answer. Resolves with the approving decision; throws `ApprovalDenied` when
   * it is rejected, not answered within the policy's `approval.timeout_seconds` (default 300), or
   * there is no server to ask.
   */
  async approve(required: ApprovalRequired): Promise<Decision> {
    const { decision, context } = required;
    const [approved, reason] = await this.waitForApproval(context, decision);
    const outcome: Decision = { ...decision, action: approved ? "allow" : "deny", reason, details: { ...decision.details, approval: true } };
    if (!approved) throw new ApprovalDenied(outcome);
    this.state(context.traceId).record(context);
    return outcome;
  }

  private async waitForApproval(context: ActionContext, decision: Decision): Promise<[boolean, string]> {
    const remote = this.options.remote;
    if (!remote) return [false, `${decision.reason} (no AgentMesh server configured to request approval)`];
    const policy = [...this.policies, ...this.remotePolicies].find(
      (item) => item.policy_id === decision.policyId && (item.spec.name ?? "") === (decision.policyName ?? ""),
    );
    const timeoutSeconds = Number(policy?.spec.approval?.timeout_seconds) || 300;
    let args: Record<string, unknown> =
      context.arguments && typeof context.arguments === "object" && !Array.isArray(context.arguments)
        ? { ...(context.arguments as Record<string, unknown>) }
        : { input: context.arguments };
    if (this.options.captureContent === false) {
      args = { argument_names: Object.keys(args).sort(), content: "not captured (AGENTMESH_CAPTURE_CONTENT=false)" };
    }
    let approvalId: string;
    try {
      const response = await this.request(remote, "/api/approvals", {
        trace_id: context.traceId,
        agent: context.agent ?? context.name,
        tool: decision.target,
        arguments: { ...args, _policy: { rule: decision.rule, reason: decision.reason } },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      approvalId = String(((await response.json()) as { approval_id: string }).approval_id);
    } catch (error) {
      return [false, `${decision.reason} (could not request approval: ${error instanceof Error ? error.message : String(error)})`];
    }
    const pollMs = (remote.approvalPollSeconds ?? 1) * 1000;
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        const response = await this.request(remote, `/api/approvals/${encodeURIComponent(approvalId)}`);
        if (response.ok) {
          const approval = (await response.json()) as { status?: string; reason?: string };
          if (approval.status === "approved") return [true, `Approved (${approvalId})`];
          if (approval.status === "rejected") return [false, `Rejected by a reviewer (${approvalId})${approval.reason ? `: ${approval.reason}` : ""}`];
        }
      } catch {
        // Keep waiting through transient errors, as Python does.
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(deadline - Date.now(), 10))));
    }
    return [false, `No approval within ${timeoutSeconds}s (${approvalId}); denied`];
  }
}

let current: Guardrails | undefined;

/** Apply `policies` to every span from now on; pass none to turn guardrails off. Called by `init()`. */
export function configureGuardrails(policies: PolicyInput[] | undefined, options: GuardrailsOptions = {}): Guardrails | undefined {
  current = (policies && policies.length > 0) || options.remote ? new Guardrails(policies ?? [], options) : undefined;
  void current?.refresh();
  return current;
}

export function getGuardrails(): Guardrails | undefined {
  return current?.active ? current : undefined;
}
