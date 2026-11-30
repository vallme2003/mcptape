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
  /** Whether `keys` also apply to JSON inside strings, which is how most tools return it. Since 0.5. */
  keysInText?: boolean;
  /** Whether a value equal to a named environment variable is labelled as that variable even under a sensitive key. Since 0.6. */
  envFirst?: boolean;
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

/** Personal details with a recognizable form. Not names, which have none. */
export const PII_RULES: RedactionRule[] = [
  // The lookbehind and the limit keep this linear on long text with no @, such as base64.
  { label: "email", pattern: "(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\\.){1,8}[A-Za-z]{2,24}" },
  { label: "phone", pattern: "(?<![\\w+])\\+[1-9]\\d{0,2}[ .-]?(?:\\(\\d{1,4}\\)[ .-]?)?\\d(?:[ .-]?\\d){5,13}(?![\\w])" },
  { label: "ip", pattern: "(?<![\\w.])(?!127\\.|0\\.0\\.0\\.0)(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)(?![\\w.]*\\d)" },
];

export const PII_KEYS = [
  "email",
  "email_address",
  "emailaddress",
  "phone",
  "phone_number",
  "phonenumber",
  "first_name",
  "firstname",
  "last_name",
  "lastname",
  "full_name",
  "fullname",
  "username",
  "preferred_username",
  "date_of_birth",
  "dateofbirth",
  "ssn",
  "street_address",
  "streetaddress",
];

export function defaultConfig(opts: { pii?: boolean } = {}): RedactionConfig {
  return {
    rules: [...DEFAULT_RULES, ...(opts.pii ? PII_RULES : [])],
    env: [],
    keys: [...DEFAULT_KEYS, ...(opts.pii ? PII_KEYS : [])],
    keysInText: true,
    envFirst: true,
  };
}

/** Values shorter than this are not redacted as env literals: too likely to hit ordinary text. */
const MIN_LITERAL = 6;

export class Redactor {
  private readonly rules: { label: string; re: RegExp }[];
  private readonly literals: { label: string; value: string }[];
  private readonly keys: Set<string>;
  private readonly keyInText: RegExp | undefined;
  private readonly exact: Map<string, string>;
  private noted: Set<string> | undefined;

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
    // As a whole value, even a short one is unambiguous.
    this.exact = new Map(config.envFirst ? config.env.filter((n) => env[n]).map((n) => [env[n]!, `env:${n}`]) : []);
    this.keys = new Set(config.keys.map((k) => k.toLowerCase()));
    if (config.keysInText && config.keys.length) {
      const names = config.keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      this.keyInText = new RegExp(`(?<!\\\\)(\\\\*)"(${names})\\1"\\s*:\\s*\\1"`, "gi");
    }
  }

  static none(): Redactor {
    return new Redactor({ rules: [], env: [], keys: [] });
  }

  string(s: string): string {
    const keysInText = (t: string) => (this.keyInText ? redactKeysInText(t, this.keyInText, (key, v) => this.hide(`key:${key}`, v)) : t);
    let out = this.config.envFirst ? s : keysInText(s);
    for (const { label, value } of this.literals) {
      if (out.includes(value)) out = out.split(value).join(placeholder(label));
    }
    if (this.config.envFirst) out = keysInText(out);
    for (const { label, re } of this.rules) {
      re.lastIndex = 0;
      out = out.replace(re, (match) => this.hide(label, match));
    }
    return out;
  }

  value<T>(v: T): T {
    return this.walk(v) as T;
  }

  /**
   * Like {@link value}, also returning the labels of what was redacted without
   * being checked against anything: not a named environment variable, and not
   * a placeholder the recording itself supplied.
   */
  noting<T>(v: T): { value: T; unchecked: string[] } {
    this.noted = new Set();
    try {
      const value = this.value(v);
      return { value, unchecked: [...this.noted].sort() };
    } finally {
      this.noted = undefined;
    }
  }

  private hide(label: string, value: string): string {
    const known = this.exact.get(value);
    if (known) return placeholder(known);
    if (PLACEHOLDER.test(value)) return this.config.envFirst && value.startsWith("[REDACTED:env:") ? value : placeholder(label);
    this.noted?.add(label);
    return placeholder(label);
  }

  private walk(v: unknown): unknown {
    if (typeof v === "string") return this.string(v);
    if (Array.isArray(v)) return v.map((x) => this.walk(x));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = typeof x === "string" && this.keys.has(k.toLowerCase()) ? this.hide(`key:${k}`, x) : this.walk(x);
      }
      return out;
    }
    return v;
  }
}

const SENSITIVE_NAME = /token|secret|passw|pwd|api[-_]?key|access[-_]?key|private[-_]?key|auth|credential|cookie/i;

export function redactServer<T extends { command?: string[]; url?: string }>(server: T, redactor: Redactor): T {
  return { ...redactor.value(server), ...(server.command ? { command: redactCommand(server.command, redactor) } : {}) };
}

/**
 * Redact a server's command line. It's kept for information only, so this
 * can afford to be strict: values of flags, variables and headers with
 * sensitive names, and passwords and queries in URLs.
 */
export function redactCommand(command: string[], redactor: Redactor): string[] {
  const hidden = placeholder("argument");
  return command.map((arg, i) => {
    const previous = command[i - 1] ?? "";
    if (i > 0 && /^--?[\w-]+$/.test(previous) && SENSITIVE_NAME.test(previous) && !arg.startsWith("--")) return hidden;
    const named = /^(-{0,2}[\w.-]+\s*[=:]\s*)(?!\/\/)(.+)$/s.exec(arg);
    if (i > 0 && named && SENSITIVE_NAME.test(named[1])) return named[1] + hidden;
    return redactor.string(
      arg
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${hidden}@`)
        .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#]*/gi, `$1?${hidden}`),
    );
  });
}

/**
 * Redact `"key": "value"` in text holding JSON, leaving the rest of the text
 * exactly as it was. JSON nested in JSON strings has its quotes escaped:
 * 1, 3, 7… backslashes at depth 1, 2, 3….
 */
function redactKeysInText(s: string, key: RegExp, hide: (key: string, value: string) => string): string {
  let out = "";
  let from = 0;
  key.lastIndex = 0;
  for (let m = key.exec(s); m; m = key.exec(s)) {
    const level = m[1].length;
    const start = key.lastIndex;
    let end = start;
    for (;;) {
      end = s.indexOf('"', end);
      if (end === -1) break;
      let slashes = 0;
      while (end - slashes > start && s[end - slashes - 1] === "\\") slashes++;
      if (slashes % ((level + 1) * 2) === level) {
        end -= level;
        break;
      }
      end++;
    }
    // Cut off before the closing quote: the rest is still the value.
    if (end === -1) end = s.length;
    out += s.slice(from, start) + hide(m[2], s.slice(start, end));
    from = key.lastIndex = end;
  }
  return from === 0 ? s : out + s.slice(from);
}

const PLACEHOLDER = /^\[REDACTED:[^\]]+\]$/;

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
