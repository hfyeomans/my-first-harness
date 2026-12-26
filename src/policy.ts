import { createHash } from "node:crypto";
import path from "node:path";

export type PolicyMode = "enforce" | "shadow";

export type PolicyAction =
  | { kind: "allow"; reason: string }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; reason: string };

export interface ToolAction {
  readonly tool: string;
  readonly args: unknown;
  readonly argsHash: string;
  readonly cwd: string;
}

export interface ApprovalRequest {
  readonly action: ToolAction;
  readonly reason: string;
}

export type ApprovalOutcome = "once" | "session" | "deny";

export type PolicyVerdict = "allow" | "deny" | "approved_once" | "approved_session" | "shadow_flag";

export interface PolicyGate {
  readonly mode: PolicyMode;
  evaluate(action: ToolAction): Promise<PolicyAction>;
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalOutcome>;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly verdict: PolicyVerdict;
  readonly reason: string;
}

export interface PolicyGateOptions {
  mode?: PolicyMode;
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalOutcome>;
  /** Skip prompts and denials. Unsafe; for local testing only. */
  allowAll?: boolean;
}

const READ_SECRET_NAMES = new Set([".env", ".npmrc", "id_rsa", "id_ed25519"]);
const WRITE_SECRET_NAMES = new Set([".env", ".npmrc", ".bashrc", ".zshrc", ".profile"]);
const SECRET_DIRS = new Set([".ssh", ".aws"]);

const BASH_DENY: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\brm\s+(?:-[^\s]*\s+)*-r[fF]\s+(?:\/|~|\$HOME)(?:\/|\s|$)/, reason: "recursive delete of / or ~" },
  { pattern: /\brm\s+(?:-[^\s]*\s+)*-fr\s+(?:\/|~|\$HOME)(?:\/|\s|$)/, reason: "recursive delete of / or ~" },
  { pattern: /\b(?:curl|wget)\b[\s\S]*\|\s*(?:ba)?sh\b/, reason: "pipe download into a shell" },
  {
    pattern: /\b(?:env|printenv)\b[\s\S]*\|\s*(?:curl|wget|nc|ncat|netcat)\b/,
    reason: "pipe environment to a network tool",
  },
  {
    pattern: /(?:^|[\s;|&])(?:cat|less|head|tail|grep)\b[\s\S]*\.env\b[\s\S]*\|\s*(?:curl|wget|nc|ncat|netcat)\b/,
    reason: "pipe .env to a network tool",
  },
  { pattern: /\bmkfs(?:\.\w+)?\b/, reason: "mkfs" },
  { pattern: /\bdd\b[\s\S]*\bof=\/dev\//, reason: "dd to a device" },
];

/** Deterministic JSON: object keys sorted, arrays kept in order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function argsHash(tool: string, args: unknown): string {
  return createHash("sha256").update(`${tool}\0${canonicalJson(args)}`).digest("hex");
}

export function toolAction(tool: string, args: unknown, cwd: string): ToolAction {
  return { tool, args, argsHash: argsHash(tool, args), cwd };
}

export function createPolicyGate(options: PolicyGateOptions = {}): PolicyGate {
  const mode = options.mode ?? "enforce";
  return {
    mode,
    requestApproval: options.requestApproval,
    async evaluate(action) {
      if (options.allowAll) return { kind: "allow", reason: "allow-all" };
      return defaultEvaluate(action);
    },
  };
}

export function defaultPolicyGate(options: PolicyGateOptions = {}): PolicyGate {
  return createPolicyGate(options);
}

/**
 * Turn a gate verdict into allow or deny. Session approvals are keyed by
 * `argsHash`, so a later call with different arguments still asks.
 */
export async function authorize(
  gate: PolicyGate,
  action: ToolAction,
  sessionApprovals: Set<string>,
): Promise<PolicyDecision> {
  const decided = await gate.evaluate(action);
  if (decided.kind === "allow") {
    return { allowed: true, verdict: "allow", reason: decided.reason };
  }

  if (gate.mode === "shadow") {
    return { allowed: true, verdict: "shadow_flag", reason: decided.reason };
  }

  if (decided.kind === "deny") {
    return { allowed: false, verdict: "deny", reason: decided.reason };
  }

  if (sessionApprovals.has(action.argsHash)) {
    return { allowed: true, verdict: "approved_session", reason: decided.reason };
  }

  if (!gate.requestApproval) {
    return {
      allowed: false,
      verdict: "deny",
      reason: `Permission required for ${action.tool}, and no approval prompt is available.`,
    };
  }

  const outcome = await gate.requestApproval({ action, reason: decided.reason });
  if (outcome === "once") {
    return { allowed: true, verdict: "approved_once", reason: decided.reason };
  }
  if (outcome === "session") {
    sessionApprovals.add(action.argsHash);
    return { allowed: true, verdict: "approved_session", reason: decided.reason };
  }
  return { allowed: false, verdict: "deny", reason: decided.reason };
}

export function defaultEvaluate(action: ToolAction): PolicyAction {
  switch (action.tool) {
    case "read_file": {
      const rel = pathArg(action.args);
      if (rel !== undefined && isSecretReadPath(rel)) {
        return { kind: "ask", reason: `${rel} looks like a secret path` };
      }
      return { kind: "allow", reason: "read_file is allowed" };
    }
    case "remember":
      return { kind: "allow", reason: "remember is allowed" };
    case "write_file":
    case "edit_file": {
      const rel = pathArg(action.args);
      if (rel !== undefined && isSecretWritePath(rel)) {
        return { kind: "ask", reason: `${rel} is a sensitive path` };
      }
      return { kind: "allow", reason: `${action.tool} inside the working directory` };
    }
    case "bash": {
      const command = commandArg(action.args);
      if (command !== undefined) {
        const denied = BASH_DENY.find((rule) => rule.pattern.test(command));
        if (denied) return { kind: "deny", reason: denied.reason };
      }
      return { kind: "ask", reason: "bash needs approval" };
    }
    default:
      return { kind: "ask", reason: `unknown tool ${action.tool}` };
  }
}

function pathArg(args: unknown): string | undefined {
  if (!isObject(args) || typeof args["path"] !== "string") return undefined;
  return args["path"];
}

function commandArg(args: unknown): string | undefined {
  if (!isObject(args) || typeof args["command"] !== "string") return undefined;
  return args["command"];
}

function isSecretReadPath(rel: string): boolean {
  const normalized = normalizeRel(rel);
  const base = path.posix.basename(normalized);
  if (READ_SECRET_NAMES.has(base) || base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  return inSecretDir(normalized);
}

function isSecretWritePath(rel: string): boolean {
  const normalized = normalizeRel(rel);
  const base = path.posix.basename(normalized);
  if (WRITE_SECRET_NAMES.has(base) || base.startsWith(".env.")) return true;
  if (normalized === ".git/config" || normalized.endsWith("/.git/config")) return true;
  return inSecretDir(normalized);
}

function inSecretDir(normalized: string): boolean {
  return normalized.split("/").some((part) => SECRET_DIRS.has(part));
}

function normalizeRel(rel: string): string {
  return rel.replaceAll("\\", "/").replace(/^\.\//, "");
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isObject(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortValue(value[key]);
  }
  return sorted;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
