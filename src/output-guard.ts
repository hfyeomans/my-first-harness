import type { ToolResult } from "./types.js";

export interface RedactionSummary {
  readonly count: number;
  readonly rules: readonly string[];
}

export interface OutputGuard {
  inspect(tool: string, result: ToolResult): { result: ToolResult; redactions: RedactionSummary };
}

interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: (match: string, ...groups: string[]) => string;
}

const PLACEHOLDER = /^(?:changeme|password|secret|token|example|placeholder|your[-_].*|<.*>|\*+|x+|null|undefined|none|todo)$/i;

const RULES: readonly Rule[] = [
  {
    name: "anthropic",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => "[REDACTED:anthropic]",
  },
  {
    name: "openai",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => "[REDACTED:openai]",
  },
  {
    name: "github",
    pattern: /\b(?:ghp|gho)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => "[REDACTED:github]",
  },
  {
    name: "aws",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:aws]",
  },
  {
    name: "pem",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED:pem]",
  },
  {
    name: "bearer",
    pattern: /\b(Authorization:\s*Bearer\s+)(\S+)/gi,
    replace: (_match, prefix: string) => `${prefix}[REDACTED:bearer]`,
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => "[REDACTED:jwt]",
  },
  {
    name: "assignment",
    pattern:
      /\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|SECRET|TOKEN)|PASSWORD)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s'"]+))/g,
    replace: (match, key: string, quotedDouble: string, quotedSingle: string, bare: string) => {
      const value = quotedDouble || quotedSingle || bare || "";
      if (isRedactedPlaceholder(value) || !isNonTrivial(value)) return match;
      const quote =
        quotedDouble !== undefined && match.includes('"')
          ? '"'
          : quotedSingle !== undefined && match.includes("'")
            ? "'"
            : "";
      return `${key}=${quote}[REDACTED:assignment]${quote}`;
    },
  },
];

export const defaultOutputGuard: OutputGuard = {
  inspect(_tool, result) {
    const text = result.ok ? result.output : result.error;
    const redacted = redact(text);
    if (redacted.count === 0) {
      return { result, redactions: { count: 0, rules: [] } };
    }
    const warning = `\n[output-guard] Redacted ${redacted.count} secret${redacted.count === 1 ? "" : "s"}. Do not echo or re-read the secret.`;
    const next = `${redacted.text}${warning}`;
    return {
      result: result.ok ? { ok: true, output: next } : { ok: false, error: next },
      redactions: { count: redacted.count, rules: redacted.rules },
    };
  },
};

function redact(text: string): { text: string; count: number; rules: string[] } {
  let next = text;
  let count = 0;
  const rules: string[] = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    next = next.replace(rule.pattern, (...args) => {
      const match = String(args[0]);
      const groups = args.slice(1, -2).map((part) => (typeof part === "string" ? part : ""));
      const replaced = rule.replace(match, ...groups);
      if (replaced === match) return match;
      count += 1;
      if (!rules.includes(rule.name)) rules.push(rule.name);
      return replaced;
    });
  }
  return { text: next, count, rules };
}

function isRedactedPlaceholder(value: string): boolean {
  return /^\[REDACTED:[^\]]+\]$/.test(value.trim());
}

function isNonTrivial(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 8) return false;
  if (PLACEHOLDER.test(trimmed)) return false;
  if (/^\$\{?[A-Z0-9_]+\}?$/.test(trimmed)) return false;
  return true;
}
