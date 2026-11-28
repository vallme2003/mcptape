/**
 * Redaction happens at record time, so secrets never reach the cassette.
 * The cassette keeps the rules (never the secret values), and replay applies
 * the same rules to incoming requests so they still match the recording.
 */

export interface RedactionRule {
  label: string;
  pattern: string;
  flags?: string;
}

export interface RedactionConfig {
  rules: RedactionRule[];
  /** Names of environment variables whose values are redacted. */
  env: string[];
  /** Object keys whose string values are redacted wherever they appear. */
  keys: string[];
}

export const DEFAULT_RULES: RedactionRule[] = [
  { label: "private-key", pattern: "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----" },
  { label: "anthropic-key", pattern: "sk-ant-[A-Za-z0-9_-]{16,}" },
  { label: "openai-key", pattern: "sk-(?:proj-)?[A-Za-z0-9_-]{20,}" },
  { label: "github-token", pattern: "(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})" },
  { label: "aws-access-key", pattern: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b" },
  { label: "slack-token", pattern: "xox[abprs]-[A-Za-z0-9-]{10,}" },
  { label: "google-api-key", pattern: "AIza[0-9A-Za-z_-]{35}" },
  { label: "stripe-key", pattern: "\\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}" },
  { label: "jwt", pattern: "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}" },
  { label: "bearer", pattern: "(?<=\\bBearer )[A-Za-z0-9._~+/=-]{12,}", flags: "i" },
];

export const DEFAULT_KEYS = [
  "authorization",
  "password",
  "passwd",
  "secret",
  "client_secret",
  "api_key",
  "apikey",
  "access_token",
  "refresh_token",
  "id_token",
  "cookie",
  "set-cookie",
];

export function defaultConfig(): RedactionConfig {
  return { rules: [...DEFAULT_RULES], env: [], keys: [...DEFAULT_KEYS] };
}

/** Values shorter than this are not redacted as env literals: too likely to hit ordinary text. */
const MIN_LITERAL = 6;

export class Redactor {
  private readonly rules: { label: string; re: RegExp }[];
  private readonly literals: { label: string; value: string }[];
  private readonly keys: Set<string>;

  readonly config: RedactionConfig;

  constructor(config: RedactionConfig, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.rules = config.rules.map((r) => ({
      label: r.label,
      re: new RegExp(r.pattern, dedupe((r.flags ?? "") + "g")),
    }));
    this.literals = config.env
      .map((name) => ({ label: `env:${name}`, value: env[name] ?? "" }))
      .filter((l) => l.value.length >= MIN_LITERAL)
      .sort((a, b) => b.value.length - a.value.length);
    this.keys = new Set(config.keys.map((k) => k.toLowerCase()));
  }

  static none(): Redactor {
    return new Redactor({ rules: [], env: [], keys: [] });
  }

  string(s: string): string {
    let out = s;
    for (const { label, value } of this.literals) {
      if (out.includes(value)) out = out.split(value).join(placeholder(label));
    }
    for (const { label, re } of this.rules) {
      re.lastIndex = 0;
      out = out.replace(re, placeholder(label));
    }
    return out;
  }

  value<T>(v: T): T {
    return this.walk(v) as T;
  }

  private walk(v: unknown): unknown {
    if (typeof v === "string") return this.string(v);
    if (Array.isArray(v)) return v.map((x) => this.walk(x));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = typeof x === "string" && this.keys.has(k.toLowerCase()) ? placeholder(`key:${k}`) : this.walk(x);
      }
      return out;
    }
    return v;
  }
}

export function placeholder(label: string): string {
  return `[REDACTED:${label}]`;
}

function dedupe(flags: string): string {
  return [...new Set(flags)].join("");
}

/** Throws a readable error for a bad user-supplied pattern. */
export function customRule(pattern: string, index: number): RedactionRule {
  try {
    new RegExp(pattern);
  } catch (err) {
    throw new Error(`invalid --redact pattern ${JSON.stringify(pattern)}: ${(err as Error).message}`);
  }
  return { label: `custom-${index + 1}`, pattern };
}
