import { canonical, interactions, type Cassette, type Interaction } from "./cassette.ts";

export interface ToolCall {
  name: string;
  args: unknown;
  outcome: unknown;
}

export type Change =
  | { kind: "added"; call: ToolCall }
  | { kind: "removed"; call: ToolCall }
  | { kind: "changed"; before: ToolCall; after: ToolCall };

export function toolCalls(cassette: Cassette): ToolCall[] {
  return interactions(cassette)
    .filter((it) => it.method === "tools/call")
    .map(toToolCall);
}

function toToolCall(it: Interaction): ToolCall {
  const p = (it.params ?? {}) as { name?: string; arguments?: unknown };
  return {
    name: p.name ?? "?",
    args: p.arguments ?? {},
    outcome: it.response.error ? { error: it.response.error } : it.response.result,
  };
}

/**
 * Align the two runs' tool calls on (name, args) with a longest common
 * subsequence, so one inserted call doesn't make every later call look changed.
 * Aligned calls whose outcome differs are reported as changed.
 */
export function diffCassettes(before: Cassette, after: Cassette): Change[] {
  const a = toolCalls(before);
  const b = toolCalls(after);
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

function callKey(c: ToolCall): string {
  return `${c.name} ${canonical(c.args)}`;
}

export function formatChanges(changes: Change[]): string {
  if (changes.length === 0) return "No differences in tool calls.\n";
  const sig = (c: ToolCall) => `${c.name}(${canonical(c.args)})`;
  const lines = changes.map((ch) => {
    switch (ch.kind) {
      case "added":
        return `+ ${sig(ch.call)}`;
      case "removed":
        return `- ${sig(ch.call)}`;
      case "changed":
        return `~ ${sig(ch.before)}\n    before: ${canonical(ch.before.outcome)}\n    after:  ${canonical(ch.after.outcome)}`;
    }
  });
  return lines.join("\n") + `\n\n${changes.length} difference(s).\n`;
}
