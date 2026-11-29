import { declaredVersion, interactions, metaOf, SERVER_INFO, type Cassette } from "./cassette.ts";

export interface MethodStats {
  method: string;
  count: number;
  errors: number;
  p50Ms: number;
  maxMs: number;
}

export interface Summary {
  recordedAt: string;
  transport: string;
  server: string;
  messages: number;
  durationMs: number;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  methods: MethodStats[];
  tools: { name: string; count: number; errors: number }[];
  serverRequests: Record<string, number>;
  notifications: Record<string, number>;
  redacted: boolean;
  /** Whether personal details were redacted too. */
  redactedPii: boolean;
}

export function summarize(cassette: Cassette): Summary {
  const its = interactions(cassette);
  const byMethod = new Map<string, { lat: number[]; errors: number }>();
  const tools = new Map<string, { count: number; errors: number }>();
  for (const it of its) {
    const m = byMethod.get(it.method) ?? { lat: [], errors: 0 };
    m.lat.push(it.latencyMs);
    const failed = !!it.response.error || isToolError(it.response.result);
    if (failed) m.errors++;
    byMethod.set(it.method, m);
    if (it.method === "tools/call") {
      const name = (it.params as { name?: string })?.name ?? "?";
      const t = tools.get(name) ?? { count: 0, errors: 0 };
      t.count++;
      if (failed) t.errors++;
      tools.set(name, t);
    }
  }

  const serverRequests: Record<string, number> = {};
  const notifications: Record<string, number> = {};
  for (const { dir, msg } of cassette.events) {
    if (!msg.method) continue;
    const isReq = msg.id !== undefined && msg.id !== null;
    if (dir === "s2c" && isReq) serverRequests[msg.method] = (serverRequests[msg.method] ?? 0) + 1;
    if (!isReq) notifications[`${dir === "c2s" ? "client" : "server"}: ${msg.method}`] = (notifications[`${dir === "c2s" ? "client" : "server"}: ${msg.method}`] ?? 0) + 1;
  }

  const discovered = its.find((i) => i.method === "server/discover")?.response.result;
  const declared = its.map((i) => declaredVersion(i.params)).findLast((v) => v !== undefined);
  const modernInfo = [discovered, ...its.map((i) => i.response.result)].map((r) => metaOf(r)[SERVER_INFO]).find((x) => x) as
    | { name?: string; version?: string }
    | undefined;
  const init = its.find((i) => i.method === "initialize")?.response.result as
    | { serverInfo?: { name?: string; version?: string }; protocolVersion?: string }
    | undefined;

  return {
    recordedAt: cassette.recordedAt,
    transport: cassette.transport ?? "stdio",
    server: cassette.server.url ?? (cassette.server.command ?? []).join(" "),
    messages: cassette.events.length,
    durationMs: cassette.events.at(-1)?.t ?? 0,
    serverInfo: init?.serverInfo ?? modernInfo,
    protocolVersion: init?.protocolVersion ?? declared,
    methods: [...byMethod].map(([method, { lat, errors }]) => ({
      method,
      count: lat.length,
      errors,
      p50Ms: percentile(lat, 0.5),
      maxMs: Math.max(...lat),
    })),
    tools: [...tools].map(([name, t]) => ({ name, ...t })),
    serverRequests,
    notifications,
    redacted: !!cassette.redaction,
    redactedPii: !!cassette.redaction?.rules.some((r) => r.label === "email"),
  };
}

function isToolError(result: unknown): boolean {
  return !!result && typeof result === "object" && (result as { isError?: boolean }).isError === true;
}

function percentile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
}

export function formatSummary(s: Summary): string {
  const out: string[] = [];
  const info = s.serverInfo ? `${s.serverInfo.name ?? "?"} ${s.serverInfo.version ?? ""}`.trim() : "unknown server";
  out.push(`${info}  (protocol ${s.protocolVersion ?? "?"}, ${s.transport})`);
  out.push(`recorded ${s.recordedAt}, ${s.messages} messages over ${(s.durationMs / 1000).toFixed(1)} s`);
  out.push(`server: ${s.server}`);
  out.push(`redaction: ${s.redactedPii ? "on (secrets and personal details)" : s.redacted ? "on (secrets only: may contain personal data)" : "OFF (cassette may contain secrets)"}`);
  out.push("");
  out.push(table(["method", "calls", "errors", "p50 ms", "max ms"], s.methods.map((m) => [m.method, m.count, m.errors, m.p50Ms, m.maxMs])));
  if (s.tools.length) {
    out.push("");
    out.push(table(["tool", "calls", "errors"], s.tools.map((t) => [t.name, t.count, t.errors])));
  }
  const extra = [
    ...Object.entries(s.serverRequests).map(([k, v]) => [`server request: ${k}`, v]),
    ...Object.entries(s.notifications).map(([k, v]) => [k, v]),
  ] as [string, number][];
  if (extra.length) {
    out.push("");
    out.push(table(["other messages", "count"], extra));
  }
  return out.join("\n") + "\n";
}

function table(head: string[], rows: (string | number)[][]): string {
  const cells = [head, ...rows.map((r) => r.map(String))];
  const w = head.map((_, i) => Math.max(...cells.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ");
  return [fmt(cells[0]), w.map((n) => "─".repeat(n)).join("  "), ...cells.slice(1).map(fmt)].join("\n");
}
