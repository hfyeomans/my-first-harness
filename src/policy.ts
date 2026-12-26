import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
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

// Command position: start, or after a separator, optional sudo, and env assignments.
const AT_COMMAND =
  String.raw`(?:^|&&|\|\||[;\n|]|\$\(|` + "`" + String.raw`)\s*(?:sudo\s+)?(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;

const BASH_DENY: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: new RegExp(AT_COMMAND + String.raw`rm\s+(?:-[^\s]*\s+)*-r[fF]\s+(?:\/|~|\$HOME)(?:\/|\s|$)`),
    reason: "recursive delete of / or ~",
  },
  {
    pattern: new RegExp(AT_COMMAND + String.raw`rm\s+(?:-[^\s]*\s+)*-fr\s+(?:\/|~|\$HOME)(?:\/|\s|$)`),
    reason: "recursive delete of / or ~",
  },
  {
    pattern: new RegExp(AT_COMMAND + String.raw`(?:curl|wget)\b[\s\S]*\|\s*(?:ba)?sh\b`),
    reason: "pipe download into a shell",
  },
  {
    pattern: new RegExp(AT_COMMAND + String.raw`(?:env|printenv)\b[\s\S]*\|\s*(?:curl|wget|nc|ncat|netcat)\b`),
    reason: "pipe environment to a network tool",
  },
  {
    pattern: new RegExp(
      AT_COMMAND + String.raw`(?:cat|less|head|tail|grep)\b[\s\S]*\.env\b[\s\S]*\|\s*(?:curl|wget|nc|ncat|netcat)\b`,
    ),
    reason: "pipe .env to a network tool",
  },
  { pattern: new RegExp(AT_COMMAND + String.raw`mkfs(?:\.\w+)?\b`), reason: "mkfs" },
  { pattern: new RegExp(AT_COMMAND + String.raw`dd\b[\s\S]*\bof=\/dev\/`), reason: "dd to a device" },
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
      return evaluateDefault(action);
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

export async function evaluateDefault(action: ToolAction): Promise<PolicyAction> {
  const decided = defaultEvaluate(action);
  if (action.tool !== "read_file" && action.tool !== "write_file" && action.tool !== "edit_file") {
    return decided;
  }
  const rel = pathArg(action.args);
  if (rel === undefined) return decided;

  const resolved = await resolvePolicyPath(rel, action.cwd, action.tool !== "read_file");
  if (resolved.kind === "ask") return { kind: "ask", reason: resolved.reason };

  const sensitive = action.tool === "read_file" ? isSecretReadPath : isSecretWritePath;
  if (sensitive(rel) || sensitive(resolved.path)) {
    return {
      kind: "ask",
      reason: action.tool === "read_file" ? `${rel} looks like a secret path` : `${rel} is a sensitive path`,
    };
  }
  return decided.kind === "ask" ? decided : { kind: "allow", reason: decided.reason };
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

async function resolvePolicyPath(
  rel: string,
  cwd: string,
  writing: boolean,
): Promise<{ kind: "path"; path: string } | { kind: "ask"; reason: string }> {
  const full = path.resolve(cwd, rel);
  try {
    return { kind: "path", path: await realpath(full) };
  } catch (err) {
    if (!isNotFound(err)) return { kind: "ask", reason: `${rel} could not be resolved` };
  }

  try {
    const listed = await lstat(full);
    if (listed.isSymbolicLink()) return { kind: "ask", reason: `${rel} is a symlink that could not be resolved` };
  } catch (err) {
    if (!isNotFound(err)) return { kind: "ask", reason: `${rel} could not be resolved` };
  }

  if (!writing) return { kind: "path", path: full };

  const suffix: string[] = [];
  let current = full;
  while (true) {
    suffix.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) return { kind: "ask", reason: `${rel} could not be resolved` };
    current = parent;
    try {
      const realParent = await realpath(current);
      return { kind: "path", path: path.join(realParent, ...suffix) };
    } catch (err) {
      if (!isNotFound(err)) return { kind: "ask", reason: `${rel} could not be resolved` };
      try {
        const listed = await lstat(current);
        if (listed.isSymbolicLink()) {
          return { kind: "ask", reason: `${rel} is a symlink that could not be resolved` };
        }
      } catch (listedErr) {
        if (!isNotFound(listedErr)) return { kind: "ask", reason: `${rel} could not be resolved` };
      }
    }
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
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
