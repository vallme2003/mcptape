import { canonical, interactions, type Cassette, type Interaction } from "./cassette.ts";

export interface Call {
  method: string;
  /** Tool, prompt or resource name, when the method has one. */
  name?: string;
  args: unknown;
  outcome: unknown;
  latencyMs: number;
}

export type Change =
  | { kind: "added"; call: Call }
  | { kind: "removed"; call: Call }
  | { kind: "changed"; before: Call; after: Call };

export interface DiffOptions {
  /** Compare every request, not only tools/call. */
  all?: boolean;
  /** Dotted paths (`*` matches any key or index) dropped from args and outcomes before comparing. */
  ignorePaths?: string[];
  /** Tool names left out of the comparison entirely. */
  ignoreTools?: string[];
}

export function calls(cassette: Cassette, opts: DiffOptions = {}): Call[] {
  const skip = new Set(opts.ignoreTools ?? []);
  const paths = (opts.ignorePaths ?? []).map((p) => p.split("."));
  return interactions(cassette)
    .filter((it) => (opts.all ? it.method !== "initialize" : it.method === "tools/call"))
    .map(toCall)
    .filter((c) => !(c.method === "tools/call" && c.name && skip.has(c.name)))
    .map((c) => ({ ...c, args: strip(c.args, paths), outcome: strip(c.outcome, paths) }));
}

function toCall(it: Interaction): Call {
  const p = (it.params ?? {}) as { name?: string; uri?: string; arguments?: unknown };
  const named = it.method === "tools/call" || it.method === "prompts/get";
  return {
    method: it.method,
    name: named ? p.name : it.method === "resources/read" ? p.uri : undefined,
    args: named ? (p.arguments ?? {}) : (it.params ?? {}),
    outcome: it.response.error ? { error: it.response.error } : it.response.result,
    latencyMs: it.latencyMs,
  };
}

/**
 * Align the two runs' calls on (method, name, args) with a longest common
 * subsequence, so one inserted call doesn't make every later call look changed.
 * Aligned calls whose outcome differs are reported as changed.
 */
export function diffCassettes(before: Cassette, after: Cassette, opts: DiffOptions = {}): Change[] {
  const a = calls(before, opts);
  const b = calls(after, opts);
  const ka = a.map(callKey);
  const kb = b.map(callKey);

  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const changes: Change[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (ka[i] === kb[j]) {
      if (canonical(a[i].outcome) !== canonical(b[j].outcome)) {
        changes.push({ kind: "changed", before: a[i], after: b[j] });
      }
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      changes.push({ kind: "removed", call: a[i++] });
    } else {
      changes.push({ kind: "added", call: b[j++] });
    }
  }
  while (i < a.length) changes.push({ kind: "removed", call: a[i++] });
  while (j < b.length) changes.push({ kind: "added", call: b[j++] });
  return changes;
}

function callKey(c: Call): string {
  return `${c.method} ${c.name ?? ""} ${canonical(c.args)}`;
}

const IGNORED = "<ignored>";

function strip(value: unknown, paths: string[][]): unknown {
  let out = value;
  for (const p of paths) out = stripPath(out, p);
  return out;
}

function stripPath(value: unknown, path: string[]): unknown {
  if (path.length === 0) return IGNORED;
  if (!value || typeof value !== "object") return value;
  const [head, ...rest] = path;
  if (Array.isArray(value)) {
    return value.map((v, i) => (head === "*" || head === String(i) ? stripPath(v, rest) : v));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = head === "*" || head === k ? stripPath(v, rest) : v;
  }
  return out;
}

export function signature(c: Call): string {
  if (c.method === "tools/call") return `${c.name}(${canonical(c.args)})`;
  if (c.name) return `${c.method} ${c.name}${c.method === "prompts/get" ? `(${canonical(c.args)})` : ""}`;
  return `${c.method} ${canonical(c.args)}`;
}

export function formatChanges(changes: Change[]): string {
  if (changes.length === 0) return "No differences.\n";
  const lines = changes.map((ch) => {
    switch (ch.kind) {
      case "added":
        return `+ ${signature(ch.call)}`;
      case "removed":
        return `- ${signature(ch.call)}`;
      case "changed":
        return `~ ${signature(ch.before)}\n    before: ${canonical(ch.before.outcome)}\n    after:  ${canonical(ch.after.outcome)}`;
    }
  });
  return lines.join("\n") + `\n\n${changes.length} difference(s).\n`;
}

/** GitHub-flavoured markdown, for job summaries and PR comments. */
export function formatMarkdown(changes: Change[], beforeName: string, afterName: string): string {
  const head = `### mcptape: \`${beforeName}\` → \`${afterName}\`\n\n`;
  if (changes.length === 0) return head + "✅ No differences.\n";
  const counts = { added: 0, removed: 0, changed: 0 };
  changes.forEach((c) => counts[c.kind]++);
  const rows = changes.map((ch) => {
    const call = ch.kind === "changed" ? ch.before : ch.call;
    const detail =
      ch.kind === "changed"
        ? `<details><summary>outcome changed</summary>\n\n**before**\n\`\`\`json\n${pretty(ch.before.outcome)}\n\`\`\`\n**after**\n\`\`\`json\n${pretty(ch.after.outcome)}\n\`\`\`\n</details>`
        : ch.kind === "added"
          ? "new call"
          : "no longer called";
    return `| ${ch.kind === "added" ? "➕" : ch.kind === "removed" ? "➖" : "✏️"} | \`${cell(signature(call))}\` | ${detail.replace(/\n/g, "<br>")} |`;
  });
  return (
    head +
    `⚠️ ${changes.length} difference(s): ${counts.changed} changed, ${counts.added} added, ${counts.removed} removed.\n\n` +
    `| | call | |\n|---|---|---|\n` +
    rows.join("\n") +
    "\n"
  );
}

function pretty(v: unknown): string {
  const s = JSON.stringify(v, null, 2) ?? "null";
  return s.length > 2000 ? s.slice(0, 2000) + "\n…" : s;
}

function cell(s: string): string {
  const short = s.length > 120 ? s.slice(0, 117) + "…" : s;
  return short.replace(/\|/g, "\\|").replace(/`/g, "'");
}
