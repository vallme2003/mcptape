import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { recordHttp, type Credentials } from "../src/http.ts";
import { OAuth, parseChallenge, requireSecure, type OAuthOptions } from "../src/oauth.ts";
import { tempPath } from "./helpers.ts";

const rpc = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "x" } });
const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: rpc(1) });

async function serve(handler: (q: IncomingMessage, s: ServerResponse, origin: string) => unknown) {
  let origin = "";
  const server = createServer((q, s) => void handler(q, s, origin));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, stop: () => (server.closeAllConnections(), server.close()) };
}
const json = (s: ServerResponse, body: unknown, status = 200, headers = {}) => void s.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
const read = async (q: IncomingMessage) => {
  let b = "";
  for await (const x of q) b += x;
  return b;
};

/** An authorization server and an MCP server that check what the specs require of a client. */
async function world(over: { prm?: object; as?: object; iss?: string | null; scopeNeeded?: string; revokeStatus?: number } = {}) {
  const seen = { logins: 0, refreshes: 0, revoked: [] as string[], mcp: [] as string[], registered: {} as Record<string, unknown> };
  let challenge = "", redirect = "", scope = "", valid = "", n = 0;
  const as = await serve(async (q, s, origin) => {
    const u = new URL(q.url!, origin);
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      return json(s, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ["S256"], revocation_endpoint: `${origin}/revoke`, ...over.as });
    }
    if (u.pathname === "/register") {
      seen.registered = JSON.parse(await read(q));
      return json(s, { client_id: "c1" }, 201);
    }
    if (u.pathname === "/authorize") {
      seen.logins++;
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      assert.equal(u.searchParams.get("resource"), `${mcp.origin}/mcp`);
      challenge = u.searchParams.get("code_challenge")!;
      redirect = u.searchParams.get("redirect_uri")!;
      scope = u.searchParams.get("scope") ?? "";
      const back = new URL(redirect);
      back.searchParams.set("code", "code1");
      back.searchParams.set("state", u.searchParams.get("state")!);
      if (over.iss !== null) back.searchParams.set("iss", over.iss ?? origin);
      return void s.writeHead(302, { location: back.href }).end();
    }
    if (u.pathname === "/token") {
      const f = new URLSearchParams(await read(q));
      if (f.get("resource") !== `${mcp.origin}/mcp`) return json(s, { error: "invalid_target" }, 400);
      if (f.get("grant_type") === "refresh_token") {
        if (f.get("refresh_token") !== "refresh-secret") return json(s, { error: "invalid_grant" }, 400);
        seen.refreshes++;
      } else if (f.get("redirect_uri") !== redirect || createHash("sha256").update(f.get("code_verifier")!).digest("base64url") !== challenge) {
        return json(s, { error: "invalid_grant" }, 400);
      }
      valid = `access-secret-${++n}`;
      return json(s, { access_token: valid, token_type: "Bearer", refresh_token: "refresh-secret" });
    }
    if (u.pathname === "/revoke") {
      const f = new URLSearchParams(await read(q));
      assert.equal(f.get("client_id"), "c1");
      seen.revoked.push(f.get("token")!);
      return void s.writeHead(over.revokeStatus ?? 200).end();
    }
    s.writeHead(404).end();
  });
  const mcp = await serve((q, s, origin) => {
    const prm = `${origin}/.well-known/oauth-protected-resource/mcp`;
    if (q.url === "/.well-known/oauth-protected-resource/mcp") return json(s, { resource: `${origin}/mcp`, authorization_servers: [as.origin], ...over.prm });
    seen.mcp.push(`${q.method} ${q.url} ${q.headers.authorization ?? "-"}`);
    if (!valid || q.headers.authorization !== `Bearer ${valid}`) return json(s, {}, 401, { "www-authenticate": `Bearer resource_metadata="${prm}", scope="read"` });
    if (over.scopeNeeded && !scope.split(" ").includes(over.scopeNeeded)) {
      return json(s, {}, 403, { "www-authenticate": `Bearer error="insufficient_scope", scope="${over.scopeNeeded}"` });
    }
    json(s, { jsonrpc: "2.0", id: 1, result: { ok: true } });
  });
  return { as, mcp, seen, expire: () => void (valid = "revoked"), stop: () => (as.stop(), mcp.stop()), scope: () => scope };
}

const oauthFor = (url: string, more: Partial<OAuthOptions> = {}) =>
  new OAuth({ upstream: url, loginTimeoutMs: 2000, openBrowser: (u) => void fetch(u).then((r) => r.text()).catch(() => {}), ...more });

test("OAuth: discovers, registers, logs in with PKCE, refreshes, and never records a token", async () => {
  const w = await world();
  const path = await tempPath();
  const oauth = oauthFor(`${w.mcp.origin}/mcp`);
  await oauth.login();
  const h = await recordHttp({ cassettePath: path, upstream: `${w.mcp.origin}/mcp`, credentials: oauth });
  try {
    assert.equal((await post(h.url)).status, 200);
    assert.equal(w.seen.registered.application_type, "native");
    w.expire();
    const again = await Promise.all([post(h.url), post(h.url)]);
    assert.deepEqual(again.map((r) => r.status), [200, 200]);
    assert.deepEqual([w.seen.logins, w.seen.refreshes], [1, 1], "concurrent refusals share one refresh, and nobody logs in twice");
  } finally {
    await h.close();
    w.stop();
  }
  assert.deepEqual(w.seen.revoked, ["refresh-secret", "access-secret-2"], "the login ends with the recording");
  assert.doesNotMatch(await readFile(path, "utf8"), /access-secret|refresh-secret|code1/);
});

test("OAuth: a failed revocation is reported, and never costs the recording", async (t) => {
  const said: string[] = [];
  t.mock.method(process.stderr, "write", (s: string) => (said.push(s), true));
  for (const over of [{ revokeStatus: 500 }, { as: { revocation_endpoint: undefined } }, { as: { revocation_endpoint: "http://evil.example/r" } }]) {
    const w = await world(over);
    const path = await tempPath();
    const oauth = oauthFor(`${w.mcp.origin}/mcp`);
    const h = await recordHttp({ cassettePath: path, upstream: `${w.mcp.origin}/mcp`, credentials: oauth });
    assert.equal((await post(h.url)).status, 200);
    await h.close();
    w.stop();
    assert.match(await readFile(path, "utf8"), /"ok": true/);
  }
  t.mock.restoreAll();
  assert.match(said.join(""), /status 500[^]*can't revoke[^]*needs https/);
  assert.doesNotMatch(said.join(""), /secret/);
});

test("OAuth: asks for more scope when the server says it's needed", async () => {
  const w = await world({ scopeNeeded: "write" });
  const oauth = oauthFor(`${w.mcp.origin}/mcp`);
  const h = await recordHttp({ cassettePath: await tempPath(), upstream: `${w.mcp.origin}/mcp`, credentials: oauth });
  try {
    assert.equal((await post(h.url)).status, 403, "one login per request at most");
    assert.equal((await post(h.url)).status, 200);
    assert.equal(w.scope(), "read write");
    assert.deepEqual(w.seen.revoked, ["refresh-secret", "access-secret-1"], "the login it replaced");
  } finally {
    await h.close();
    w.stop();
  }
});

test("OAuth: refuses metadata and answers that don't belong to this server", async () => {
  const cases: [Parameters<typeof world>[0], RegExp][] = [
    [{ prm: { resource: "https://other.example/mcp" } }, /not http/],
    [{ as: { issuer: "https://evil.example" } }, /another issuer/],
    [{ as: { code_challenge_methods_supported: undefined } }, /PKCE/],
    [{ as: { token_endpoint: "http://evil.example/token" } }, /needs https/],
    [{ as: { authorization_endpoint: "http://evil.example/a" } }, /needs https/],
    [{ iss: "https://evil.example" }, /wrong authorization server/],
    [{ iss: null, as: { authorization_response_iss_parameter_supported: true } }, /wrong authorization server/],
    [{ as: { registration_endpoint: undefined } }, /--oauth-client-id/],
  ];
  for (const [over, error] of cases) {
    const w = await world(over);
    await assert.rejects(oauthFor(`${w.mcp.origin}/mcp`).login(), error);
    w.stop();
  }
});

test("OAuth: a callback without the right state is ignored", async () => {
  const w = await world();
  const forged = (u: string) => void fetch(`${new URL(u).searchParams.get("redirect_uri")}?code=stolen&state=guess`).catch(() => {});
  await assert.rejects(oauthFor(`${w.mcp.origin}/mcp`, { openBrowser: forged, loginTimeoutMs: 300 }).login(), /timed out/);
  w.stop();
});

test("credentials only go to the MCP endpoint, only from this machine, only over TLS", async () => {
  const seen: string[] = [];
  const up = await serve((q, s) => {
    seen.push(`${q.url} ${q.headers.authorization}`);
    json(s, { jsonrpc: "2.0", id: 1, result: {} }, 401, { "www-authenticate": "Bearer" });
  });
  const credentials: Credentials = { headers: async () => ({ authorization: "Bearer fixed-secret" }) };
  const path = await tempPath();
  const h = await recordHttp({ cassettePath: path, upstream: `${up.origin}/mcp`, credentials });
  const origin = new URL(h.url).origin;
  const res = await post(h.url, { authorization: "Bearer from-client" });
  assert.equal(res.headers.get("www-authenticate"), null, "the client isn't sent to log in");
  assert.equal((await fetch(`${origin}/admin`)).status, 404);
  assert.equal((await fetch(`${origin}/mcp/../admin`)).status, 404);
  assert.equal((await post(h.url, { origin: "http://localhost:3000" })).status, 403, "not even local web pages, unless allowed");
  await h.close();
  up.stop();
  assert.deepEqual(seen, ["/mcp Bearer fixed-secret"]);
  assert.ok(!(await readFile(path, "utf8")).includes("fixed-secret"));
  await assert.rejects(recordHttp({ cassettePath: path, upstream: "http://mcp.example/mcp", credentials }), /needs https/);
  await assert.rejects(recordHttp({ cassettePath: path, upstream: "https://mcp.example/mcp", credentials, host: "0.0.0.0" }), /only listens on this machine/);
  assert.throws(() => requireSecure("http://127.0.0.1.evil.example/", "x"), /needs https/);
});

test("challenges are parsed", () => {
  assert.deepEqual(parseChallenge('Basic realm="x", Bearer error="insufficient_scope", scope="a b", resource_metadata="https://h/p?a=1,2"'), { error: "insufficient_scope", scope: "a b", resource_metadata: "https://h/p?a=1,2" });
  assert.deepEqual(parseChallenge(null), {});
});
