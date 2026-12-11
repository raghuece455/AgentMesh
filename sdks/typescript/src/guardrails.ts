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
}

/** A policy document, or one as the AgentMesh server returns it (`{ policy_id, spec }`). */
export type PolicyInput = PolicySpec | RuntimePolicy;

export interface GuardrailsOptions {
  service?: string;
  environment?: string;
  /** Also load policies and halts from an AgentMesh server, refreshed in the background. */
  remote?: RemoteOptions;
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

  private async load(remote: RemoteOptions): Promise<void> {
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "agentmesh-typescript-sdk", ...remote.headers };
    if (remote.apiKey) headers.authorization = `Bearer ${remote.apiKey}`;
    try {
      const response = await (remote.fetch ?? fetch)(`${remote.endpoint.replace(/\/+$/, "")}/api/guardrails/runtime`, {
        headers,
        // A server that never answers must not leave a refresh pending forever: give up as Python does.
        signal: AbortSignal.timeout((remote.timeoutSeconds ?? 5) * 1000),
      });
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
    if (governing && needsApproval(governing)) {
      throw new PolicyViolation({
        ...governing,
        action: "deny",
        reason: `${governing.reason || "This call needs approval"}; approvals are not supported by the TypeScript SDK yet, so it was denied`,
        details: { ...governing.details, approval: true },
      });
    }
    state.record(filled);
    return decisions;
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
