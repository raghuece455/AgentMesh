/**
 * Policy evaluation, ported from `agentmesh.policy` so a Node agent is stopped by the same rules
 * as a Python one.
 *
 * The server hands SDKs normalised policy specs over `/api/guardrails/runtime` — already parsed
 * out of YAML and validated — so nothing here parses or validates a policy document. This is only
 * the half that decides, per call, whether it may run: match the rules, then check the trace's
 * limits. It holds no I/O, so it can be tested on its own.
 *
 * Behaviour deliberately matches the Python engine, including the parts that look arbitrary:
 *
 * - the first rule that matches wins, and an explicit `allow` exempts the call from that policy's
 *   limits too;
 * - every limit a call would break is reported, so a loop is not hidden behind a spend limit;
 * - spend, tokens, and elapsed time are only known after a call finishes, so the call that crosses
 *   one of those limits completes and the next is stopped — counted limits stop the call itself;
 * - a name derived from a function matches either its full name or its last segment, because
 *   Python decorators see `Tools.delete_user` where a policy says `delete_user`.
 */

import { serialize } from "./util.js";

export type PolicyAction = "allow" | "warn" | "require_approval" | "deny";
export type ActionKind = "tool" | "llm" | "agent";

const SEVERITY: Record<PolicyAction, number> = { allow: 0, warn: 1, require_approval: 2, deny: 3 };

/** A policy as the server sends it. */
export interface PolicySpec {
  name?: string;
  mode?: "enforce" | "monitor";
  limits?: Record<string, number>;
  rules?: RuleSpec[];
  /** How long a call waits for a person before it is denied. */
  approval?: { timeout_seconds?: number };
}

export interface RuleSpec {
  name?: string;
  action?: PolicyAction;
  match?: Record<string, unknown>;
  except?: Record<string, unknown>;
  reason?: string;
}

export interface RuntimePolicy {
  policy_id?: string;
  spec: PolicySpec;
}

/** One thing an agent is about to do. */
export interface ActionContext {
  kind: ActionKind;
  name: string;
  traceId: string;
  spanId?: string;
  parentSpanId?: string;
  agent?: string;
  model?: string;
  provider?: string;
  service?: string;
  environment?: string;
  arguments?: unknown;
  attributes?: Record<string, unknown>;
}

export interface Decision {
  action: PolicyAction;
  enforced: boolean;
  rule: string;
  reason: string;
  kind: string;
  target: string;
  policyName?: string;
  policyId?: string;
  details?: Record<string, unknown>;
}

export function target(context: ActionContext): string {
  return context.kind === "llm" ? (context.model ?? context.name) : context.name;
}

/** True when the decision stops the call. */
export function blocks(decision: Decision): boolean {
  return decision.enforced && decision.action === "deny";
}

/** True when the call has to wait for a person. */
export function needsApproval(decision: Decision): boolean {
  return decision.enforced && decision.action === "require_approval";
}

// -- what one trace has done so far ------------------------------------------------------------

interface SpanNode {
  agentDepth: number;
  agentSpanId?: string;
}

/** Counters for one trace, so limits can be checked without asking the server. */
export class RunState {
  steps = 0;
  llmCalls = 0;
  toolCalls = 0;
  tokens = 0;
  costUsd = 0;
  readonly startedAt: number;
  private readonly callsPerTool = new Map<string, number>();
  private readonly repeated = new Map<string, number>();
  private readonly childAgents = new Map<string, number>();
  private readonly nodes = new Map<string, SpanNode>();

  constructor(private readonly clock: () => number = () => Date.now() / 1000) {
    this.startedAt = this.clock();
  }

  /** Remember a span's place among agents, so nested agents can be counted. */
  registerSpan(spanId: string, parentSpanId: string | undefined, isAgent: boolean): void {
    const parent = parentSpanId ? this.nodes.get(parentSpanId) : undefined;
    const depth = parent?.agentDepth ?? 0;
    this.nodes.set(
      spanId,
      isAgent ? { agentDepth: depth + 1, agentSpanId: spanId } : { agentDepth: depth, agentSpanId: parent?.agentSpanId },
    );
  }

  /** Depth a new agent under `parentSpanId` would have, and the agent that starts it. */
  agentPosition(parentSpanId?: string): { depth: number; startingAgent?: string } {
    const parent = parentSpanId ? this.nodes.get(parentSpanId) : undefined;
    return { depth: (parent?.agentDepth ?? 0) + 1, startingAgent: parent?.agentSpanId };
  }

  /** Count an action that was allowed to run. */
  record(context: ActionContext): void {
    this.steps += 1;
    if (context.kind === "llm") this.llmCalls += 1;
    if (context.kind === "tool") {
      this.toolCalls += 1;
      bump(this.callsPerTool, context.name);
      bump(this.repeated, signature(context));
    }
    if (context.kind === "agent" && context.parentSpanId) {
      const parent = this.nodes.get(context.parentSpanId);
      if (parent?.agentSpanId) bump(this.childAgents, parent.agentSpanId);
    }
    if (context.spanId) this.registerSpan(context.spanId, context.parentSpanId, context.kind === "agent");
  }

  addUsage(tokens = 0, costUsd = 0): void {
    this.tokens += Math.max(Math.trunc(tokens) || 0, 0);
    this.costUsd += Math.max(costUsd || 0, 0);
  }

  elapsedSeconds(): number {
    return this.clock() - this.startedAt;
  }

  callsTo(tool: string): number {
    return this.callsPerTool.get(tool) ?? 0;
  }

  repeatsOf(context: ActionContext): number {
    return this.repeated.get(signature(context)) ?? 0;
  }

  agentsStartedBy(spanId: string): number {
    return this.childAgents.get(spanId) ?? 0;
  }
}

function bump(counter: Map<string, number>, key: string): void {
  counter.set(key, (counter.get(key) ?? 0) + 1);
}

function signature(context: ActionContext): string {
  return `${context.name}\u0000${stableStringify(context.arguments)}`;
}

/** JSON with object keys sorted, so the same arguments always produce the same signature. */
function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (item: unknown): unknown => {
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[Circular]";
    seen.add(item);
    if (Array.isArray(item)) return item.map(walk);
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(item as Record<string, unknown>).sort()) {
      sorted[key] = walk((item as Record<string, unknown>)[key]);
    }
    return sorted;
  };
  try {
    return JSON.stringify(walk(value)) ?? "null";
  } catch {
    return String(value);
  }
}

// -- evaluation --------------------------------------------------------------------------------

const LIMIT_MESSAGES: Record<string, string> = {
  max_steps: "Trace reached its limit of {max} steps",
  max_llm_calls: "Trace reached its limit of {max} LLM calls",
  max_tool_calls: "Trace reached its limit of {max} tool calls",
  max_calls_per_tool: "Tool '{name}' reached its limit of {max} calls in this trace",
  max_repeated_calls:
    "Tool '{name}' was already called {max} times with the same arguments; stopping a likely loop",
  max_agent_depth: "Starting agent '{name}' would nest agents {used} deep, past the limit of {max}",
  max_child_agents: "The calling agent already started {max} agents, its limit",
};

/** Every non-allow decision for this action, strictest first. Does not change `state`. */
export function evaluate(policies: RuntimePolicy[], context: ActionContext, state: RunState): Decision[] {
  const decisions: Decision[] = [];
  for (const policy of policies) {
    const spec = policy.spec ?? {};
    const enforced = (spec.mode ?? "enforce") === "enforce";
    const ruleDecision = matchRules(policy, context, enforced);
    // An explicit allow exempts this action from the policy's limits too.
    if (ruleDecision?.action === "allow") continue;
    if (ruleDecision) decisions.push(ruleDecision);
    decisions.push(...checkLimits(policy, context, state, enforced));
  }
  decisions.sort((a, b) => Number(!a.enforced) - Number(!b.enforced) || SEVERITY[b.action] - SEVERITY[a.action]);
  return decisions;
}

/** The decision that governs the action: the strictest enforced one, if any. */
export function verdict(decisions: Decision[]): Decision | undefined {
  const enforced = decisions.filter((decision) => decision.enforced && decision.action !== "warn");
  if (enforced.length === 0) return undefined;
  return enforced.reduce((worst, decision) => (SEVERITY[decision.action] > SEVERITY[worst.action] ? decision : worst));
}

function matchRules(policy: RuntimePolicy, context: ActionContext, enforced: boolean): Decision | undefined {
  for (const rule of policy.spec?.rules ?? []) {
    const exclude = rule.except ?? {};
    if (matches(rule.match ?? {}, context) && !(Object.keys(exclude).length > 0 && matches(exclude, context))) {
      const action = rule.action ?? "deny";
      const name = rule.name ?? "rule";
      return {
        action,
        enforced,
        rule: name,
        reason: rule.reason ?? defaultReason(action, name, context),
        kind: context.kind,
        target: target(context),
        policyName: policy.spec?.name,
        policyId: policy.policy_id,
      };
    }
  }
  return undefined;
}

function defaultReason(action: PolicyAction, rule: string, context: ActionContext): string {
  const verb = { deny: "blocked", require_approval: "needs approval", warn: "flagged", allow: "allowed" }[action];
  return `${context.kind} '${target(context)}' ${verb} by rule '${rule}'`;
}

function checkLimits(
  policy: RuntimePolicy,
  context: ActionContext,
  state: RunState,
  enforced: boolean,
): Decision[] {
  const limits = policy.spec?.limits ?? {};
  if (Object.keys(limits).length === 0) return [];

  const breach = (limit: string, used: number, reason: string): Decision => ({
    action: "deny",
    enforced,
    rule: `limit:${limit}`,
    reason,
    kind: context.kind,
    target: target(context),
    policyName: policy.spec?.name,
    policyId: policy.policy_id,
    details: { limit, max: limits[limit], used },
  });

  const breaches: Decision[] = [];
  // Known only after a call finishes, so the call that crosses one of these completes.
  if ("max_cost_usd" in limits && state.costUsd >= limits.max_cost_usd) {
    breaches.push(
      breach(
        "max_cost_usd",
        state.costUsd,
        `Trace spend $${state.costUsd.toFixed(4)} reached the $${limits.max_cost_usd.toFixed(2)} limit`,
      ),
    );
  }
  if ("max_tokens" in limits && state.tokens >= limits.max_tokens) {
    breaches.push(
      breach(
        "max_tokens",
        state.tokens,
        `Trace used ${state.tokens.toLocaleString("en-US")} tokens, reaching the ${Math.trunc(
          limits.max_tokens,
        ).toLocaleString("en-US")} limit`,
      ),
    );
  }
  if ("max_duration_seconds" in limits) {
    const elapsed = state.elapsedSeconds();
    if (elapsed > limits.max_duration_seconds) {
      breaches.push(
        breach(
          "max_duration_seconds",
          elapsed,
          `Trace has run ${elapsed.toFixed(0)}s, past the ${limits.max_duration_seconds.toFixed(0)}s limit`,
        ),
      );
    }
  }

  // Counted limits stop the call that would cross them.
  const counted: Array<[string, number]> = [["max_steps", state.steps + 1]];
  if (context.kind === "llm") counted.push(["max_llm_calls", state.llmCalls + 1]);
  if (context.kind === "tool") {
    counted.push(["max_tool_calls", state.toolCalls + 1]);
    counted.push(["max_calls_per_tool", state.callsTo(context.name) + 1]);
    counted.push(["max_repeated_calls", state.repeatsOf(context) + 1]);
  }
  if (context.kind === "agent") {
    const { depth, startingAgent } = state.agentPosition(context.parentSpanId);
    counted.push(["max_agent_depth", depth]);
    if (startingAgent) counted.push(["max_child_agents", state.agentsStartedBy(startingAgent) + 1]);
  }
  for (const [limit, wouldBe] of counted) {
    if (limit in limits && wouldBe > limits[limit]) {
      const message = LIMIT_MESSAGES[limit]
        .replace("{max}", String(Math.trunc(limits[limit])))
        .replace("{name}", context.name)
        .replace("{used}", String(Math.trunc(wouldBe)));
      breaches.push(breach(limit, wouldBe, message));
    }
  }
  return breaches;
}

// -- matching ----------------------------------------------------------------------------------

/** True when every condition in `match` holds. An empty match matches everything. */
export function matches(match: Record<string, unknown>, context: ActionContext): boolean {
  for (const [key, expected] of Object.entries(match)) {
    switch (key) {
      case "kind": {
        const kinds = Array.isArray(expected) ? expected : [expected];
        if (!kinds.includes("any") && !kinds.includes(context.kind)) return false;
        break;
      }
      case "tool":
        if (context.kind !== "tool" || !globName(context.name, expected)) return false;
        break;
      case "model":
        if (context.kind !== "llm" || !glob(context.model, expected)) return false;
        break;
      case "name":
        if (!globName(context.name, expected)) return false;
        break;
      case "agent":
        if (!globName(context.agent, expected)) return false;
        break;
      case "provider":
      case "service":
      case "environment":
        if (!glob(context[key], expected)) return false;
        break;
      case "host":
        if (!callHosts(context).some((host) => glob(host, expected))) return false;
        break;
      case "arguments":
        if (!argumentsMatch(context.arguments, expected as Record<string, unknown>)) return false;
        break;
      case "input_regex":
        if (!new RegExp(String(expected), "i").test(serialize(context.arguments ?? ""))) return false;
        break;
      default:
        break; // an unknown key cannot be satisfied by this SDK; the server validates them
    }
  }
  return true;
}

/** Case-insensitive `*` matching against one pattern or a list of them. */
export function globMatch(value: string | undefined, patterns: unknown): boolean {
  return glob(value, patterns);
}

function glob(value: string | undefined, patterns: unknown): boolean {
  if (value === undefined || value === null) return false;
  const candidates = Array.isArray(patterns) ? patterns : [patterns];
  const lowered = value.toLowerCase();
  return candidates.some((pattern) => toRegExp(String(pattern).toLowerCase()).test(lowered));
}

const regexCache = new Map<string, RegExp>();

function toRegExp(pattern: string): RegExp {
  const cached = regexCache.get(pattern);
  if (cached) return cached;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") source += "[\\s\\S]*";
    else if (char === "?") source += "[\\s\\S]";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const compiled = new RegExp(`^${source}$`);
  regexCache.set(pattern, compiled);
  return compiled;
}

/** `delete_user` for a name such as `Tools.delete_user`, matching the Python decorator's qualname. */
export function shortName(value: string): string {
  const parts = value.split(".");
  const identifier = /^[A-Za-z_$][\w$]*$/;
  if (parts.length > 1 && parts.every((part) => identifier.test(part) || part === "<locals>")) {
    return parts[parts.length - 1];
  }
  return value;
}

function globName(value: string | undefined, patterns: unknown): boolean {
  if (value === undefined) return false;
  const short = shortName(value);
  return glob(value, patterns) || (short !== value && glob(short, patterns));
}

function argumentsMatch(args: unknown, expected: Record<string, unknown>): boolean {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  for (const [path, pattern] of Object.entries(expected)) {
    const found = lookup(args, path);
    if (!found.found) return false;
    const patterns = Array.isArray(pattern) ? pattern : [pattern];
    if (!patterns.some((candidate) => valueMatches(found.value, candidate))) return false;
  }
  return true;
}

function lookup(data: unknown, path: string): { found: boolean; value: unknown } {
  let current = data;
  for (const part of path.split(".")) {
    if (current !== null && typeof current === "object" && !Array.isArray(current) && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else if (Array.isArray(current) && /^\d+$/.test(part) && Number(part) < current.length) {
      current = current[Number(part)];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function valueMatches(value: unknown, pattern: unknown): boolean {
  if (typeof pattern === "string") {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
    return toRegExp(pattern.toLowerCase()).test(text.toLowerCase());
  }
  return value === pattern;
}

// -- hosts a call would reach ------------------------------------------------------------------

const HOST_ATTRIBUTES = ["url.full", "http.url", "server.address", "net.peer.name", "http.host", "peer.service"];
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]}]+/gi;
const HOST_KEYS = new Set(["host", "hostname", "domain", "url", "endpoint", "base_url"]);
const MAX_HOSTS = 20;

/** The hostname of a URL or bare host, lowercased. */
export function hostOf(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  try {
    const parsed = new URL(text.includes("//") ? text : `//${text}`, "http://placeholder.invalid");
    const host = parsed.hostname.replace(/^\.+|\.+$/g, "").toLowerCase();
    return host && host !== "placeholder.invalid" ? host : undefined;
  } catch {
    return undefined;
  }
}

/** Hosts a call is about to reach, from its attributes and its arguments. */
export function callHosts(context: ActionContext): string[] {
  const hosts: string[] = [];
  const add = (host: string | undefined): void => {
    if (host && !hosts.includes(host) && hosts.length < MAX_HOSTS) hosts.push(host);
  };
  for (const key of HOST_ATTRIBUTES) add(hostOf(context.attributes?.[key]));
  collectHosts(context.arguments, add, 0);
  return hosts;
}

function collectHosts(value: unknown, add: (host: string | undefined) => void, depth: number): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    for (const match of value.slice(0, 20_000).matchAll(URL_PATTERN)) add(hostOf(match[0]));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectHosts(item, add, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nested === "string" && HOST_KEYS.has(key.toLowerCase())) add(hostOf(nested));
      else collectHosts(nested, add, depth + 1);
    }
  }
}
