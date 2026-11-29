import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Credentials } from "./http.ts";

export interface OAuthOptions {
  /** The MCP server's URL. */
  upstream: string;
  /** A client id registered with the authorization server. Otherwise dynamic registration is tried. */
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  /** Shows the user where to log in. The default prints the URL and opens a browser. */
  openBrowser?: (url: string) => void;
  loginTimeoutMs?: number;
}

interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  revocation_endpoint_auth_methods_supported?: string[];
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
}

interface Client {
  id: string;
  secret?: string;
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  /** The client they were issued to: each login may register its own. */
  client: Client;
  expires_at?: number;
}

interface Discovered {
  as: ServerMetadata;
  resource: string;
  scope?: string;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Tokens and codes only travel over TLS, or to this machine. */
export function requireSecure(url: string, what: string): URL {
  const u = new URL(url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u;
  throw new Error(`refusing to use ${what} over ${u.protocol}//${u.host}: it needs https`);
}

/**
 * Logs in to an MCP server the way an MCP client does (OAuth 2.1 with PKCE,
 * RFC 9728 and RFC 8414 discovery, RFC 8707 resource indicators). mcptape is
 * the OAuth client; the agent behind the proxy never sees a token. Tokens are
 * held in memory and never written anywhere.
 */
export class OAuth implements Credentials {
  private readonly opts: OAuthOptions;
  private readonly upstream: URL;
  private tokens: Tokens | undefined;
  private found: Discovered | undefined;
  private client: Client | undefined;
  private closed = false;
  private scope: string | undefined;
  private busy: Promise<void> | undefined;

  constructor(opts: OAuthOptions) {
    this.opts = opts;
    this.upstream = requireSecure(opts.upstream, "the MCP server");
    this.scope = opts.scope;
    if (opts.clientId) this.client = { id: opts.clientId, secret: opts.clientSecret };
  }

  async headers(): Promise<Record<string, string>> {
    if (this.tokens?.expires_at && this.tokens.expires_at < Date.now() + 10_000) await this.once(() => this.renew());
    return this.tokens ? { authorization: `Bearer ${this.tokens.access_token}` } : {};
  }

  async refused(res: Response): Promise<boolean> {
    if (this.closed) return false;
    const challenge = parseChallenge(res.headers.get("www-authenticate"));
    if (res.status === 403) {
      const more = challenge.error === "insufficient_scope" ? challenge.scope : undefined;
      if (!more || more.split(" ").every((s) => this.scope?.split(" ").includes(s))) return false;
      this.scope = [...new Set([...(this.scope?.split(" ") ?? []), ...more.split(" ")])].join(" ");
      await this.once(() => this.authorize());
      return true;
    }
    const had = this.tokens?.access_token;
    await this.once(async () => {
      // Another request may have renewed it while this one waited.
      if (this.tokens?.access_token !== had) return;
      if (had) await this.renew();
      else await this.login(res);
    });
    return true;
  }

  /** Log in now, rather than on the first request the server refuses. */
  async login(refusal?: Response): Promise<void> {
    const res = refusal ?? (await fetch(this.upstream, { headers: { accept: "text/event-stream" }, redirect: "manual" }));
    const challenge = parseChallenge(res.headers.get("www-authenticate"));
    if (!refusal) await res.body?.cancel();
    this.found = await this.discover(challenge.resource_metadata);
    this.scope ??= challenge.scope ?? this.found.scope;
    await this.authorize();
  }

  /** Give the tokens back, so nothing outlives the recording. Never throws. */
  async close(): Promise<void> {
    this.closed = true;
    await this.busy?.catch(() => {});
    const tokens = this.tokens;
    this.tokens = undefined;
    if (tokens) await this.revoke(tokens);
  }

  private async revoke(t: Tokens): Promise<void> {
    const as = this.found?.as;
    if (!as?.revocation_endpoint) {
      process.stderr.write("mcptape: this server can't revoke tokens: the login stays valid until it expires\n");
      return;
    }
    try {
      const url = requireSecure(as.revocation_endpoint, "the revocation endpoint");
      // The refresh token first: it could be used to get new access tokens.
      for (const [hint, token] of [["refresh_token", t.refresh_token], ["access_token", t.access_token]] as const) {
        if (!token) continue;
        const { headers, body } = this.authenticated(t.client, { token, token_type_hint: hint }, as.revocation_endpoint_auth_methods_supported);
        const res = await fetch(url, { method: "POST", redirect: "error", headers, body, signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
        if (!res.ok) throw new Error(`status ${res.status}`);
      }
    } catch (err) {
      process.stderr.write(`mcptape: could not revoke the login (${(err as Error).message}): remove mcptape in your account's settings to end it\n`);
    }
  }

  private async once(work: () => Promise<void>): Promise<void> {
    this.busy ??= work().finally(() => (this.busy = undefined));
    await this.busy;
  }

  private async discover(hint: string | undefined): Promise<Discovered> {
    const path = this.upstream.pathname.replace(/\/$/, "");
    const wellKnown = "/.well-known/oauth-protected-resource";
    const candidates = hint ? [hint] : [...(path ? [wellKnown + path] : []), wellKnown].map((p) => this.upstream.origin + p);
    for (const url of candidates) {
      const prm = await getJson<{ resource?: string; authorization_servers?: string[]; scopes_supported?: string[] }>(
        requireSecure(url, "protected resource metadata").href,
      );
      if (!prm) continue;
      if (!prm.resource || !covers(prm.resource, this.upstream)) {
        throw new Error(`the server's metadata is for ${prm.resource ?? "no resource"}, not ${this.upstream.href}`);
      }
      const issuer = prm.authorization_servers?.[0];
      if (!issuer) throw new Error(`${url} names no authorization server`);
      return { as: await metadata(issuer), resource: prm.resource, scope: prm.scopes_supported?.join(" ") };
    }
    if (hint) throw new Error(`no protected resource metadata at ${hint}`);
    // Servers of the 2025-03-26 revision are their own authorization server.
    return { as: await metadata(this.upstream.origin), resource: this.upstream.origin + path };
  }

  private async register(as: ServerMetadata, redirectUri: string): Promise<Client> {
    if (!as.registration_endpoint) {
      throw new Error(`${as.issuer} has no dynamic client registration: register a client there (redirect http://127.0.0.1/callback) and pass --oauth-client-id`);
    }
    const res = await fetch(requireSecure(as.registration_endpoint, "client registration"), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "mcptape",
        application_type: "native",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { client_id?: string; client_secret?: string };
    if (!res.ok || !body.client_id) throw new Error(`client registration at ${as.issuer} failed (${res.status})`);
    return { id: body.client_id, secret: body.client_secret };
  }

  private async authorize(): Promise<void> {
    const { as, resource } = this.found ?? (this.found = await this.discover(undefined));
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    let finish!: (r: URLSearchParams | Error) => void;
    const answer = new Promise<URLSearchParams | Error>((r) => (finish = r));
    const callback = createServer((req, res) => {
      const u = new URL(req.url?.startsWith("/") ? `http://x${req.url}` : "http://x/");
      // Anything can knock on this port; only the holder of `state` is our login.
      if (u.pathname !== "/callback" || u.searchParams.get("state") !== state) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/plain" }).end("mcptape: you can close this tab.\n");
      finish(u.searchParams);
    });
    await new Promise<void>((r) => callback.listen(0, "127.0.0.1", r));
    const timer = setTimeout(() => finish(new Error("login timed out")), this.opts.loginTimeoutMs ?? 300_000);
    try {
      const redirectUri = `http://127.0.0.1:${(callback.address() as AddressInfo).port}/callback`;
      // Registrations made here name one port, so each login that needs one makes its own.
      const client = this.client ?? (await this.register(as, redirectUri));
      const url = requireSecure(as.authorization_endpoint, "the login page");
      const params = {
        response_type: "code",
        client_id: client.id,
        redirect_uri: redirectUri,
        state,
        code_challenge: b64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
        resource,
        ...(this.scope ? { scope: this.scope } : {}),
      };
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      (this.opts.openBrowser ?? openBrowser)(url.href);

      const got = await answer;
      if (got instanceof Error) throw got;
      const iss = got.get("iss");
      if (iss !== null ? iss !== as.issuer : as.authorization_response_iss_parameter_supported) {
        throw new Error("login answer came from the wrong authorization server");
      }
      const code = got.get("code");
      if (!code) throw new Error(`login failed: ${got.get("error") ?? "no code"}`);
      const previous = this.tokens;
      this.tokens = await this.exchange(client, { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
      if (previous) await this.revoke(previous);
    } finally {
      clearTimeout(timer);
      callback.close();
      callback.closeAllConnections();
    }
  }

  private async renew(): Promise<void> {
    const { refresh_token, client } = this.tokens ?? {};
    if (refresh_token && client) {
      try {
        this.tokens = { refresh_token, ...(await this.exchange(client, { grant_type: "refresh_token", refresh_token })) };
        return;
      } catch {
        // Fall through to a new login.
      }
    }
    this.tokens = undefined;
    await this.authorize();
  }

  /** A form request as this client, authenticated the way the server supports. */
  private authenticated({ id, secret }: Client, form: Record<string, string>, supported?: string[]) {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const body = new URLSearchParams(form);
    const methods = supported ?? ["client_secret_basic"];
    if (secret && !methods.includes("client_secret_post")) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    } else {
      body.set("client_id", id);
      if (secret) body.set("client_secret", secret);
    }
    return { headers, body };
  }

  private async exchange(client: Client, grant: Record<string, string>): Promise<Tokens> {
    const { as, resource } = this.found!;
    const { headers, body } = this.authenticated(client, { ...grant, resource }, as.token_endpoint_auth_methods_supported);
    const res = await fetch(requireSecure(as.token_endpoint, "the token endpoint"), { method: "POST", redirect: "error", headers, body });
    const t = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !t.access_token) throw new Error(`token request failed (${res.status}${t.error ? `, ${t.error}` : ""})`);
    return {
      access_token: t.access_token,
      client,
      ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
      ...(t.expires_in ? { expires_at: Date.now() + t.expires_in * 1000 } : {}),
    };
  }
}

/** RFC 8414 metadata, in the order the MCP spec tries locations. */
async function metadata(issuer: string): Promise<ServerMetadata> {
  const u = requireSecure(issuer, "the authorization server");
  const path = u.pathname.replace(/\/$/, "");
  const at = path
    ? [`/.well-known/oauth-authorization-server${path}`, `/.well-known/openid-configuration${path}`, `${path}/.well-known/openid-configuration`]
    : ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"];
  for (const p of at) {
    const m = await getJson<ServerMetadata>(u.origin + p);
    if (!m) continue;
    if (m.issuer !== issuer && m.issuer !== u.href) throw new Error(`metadata at ${u.origin + p} is for another issuer`);
    if (!m.code_challenge_methods_supported?.includes("S256")) throw new Error(`${issuer} doesn't support PKCE (S256), which MCP requires`);
    if (!m.authorization_endpoint || !m.token_endpoint) throw new Error(`metadata at ${u.origin + p} is incomplete`);
    return m;
  }
  throw new Error(`no authorization server metadata found for ${issuer}`);
}

async function getJson<T>(url: string): Promise<T | undefined> {
  const res = await fetch(url, { headers: { accept: "application/json" }, redirect: "error" }).catch(() => undefined);
  if (!res?.ok) {
    await res?.body?.cancel();
    return undefined;
  }
  return (await res.json().catch(() => undefined)) as T | undefined;
}

/** Whether a resource identifier is this URL, or a parent of it. */
function covers(resource: string, url: URL): boolean {
  if (!URL.canParse(resource)) return false;
  const r = new URL(resource);
  const dir = (p: string) => (p.endsWith("/") ? p : `${p}/`);
  return r.origin === url.origin && dir(url.pathname).startsWith(dir(r.pathname));
}

export function parseChallenge(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  const bearer = /(?:^|,\s*)Bearer\s+(.*)$/i.exec(header ?? "")?.[1] ?? "";
  for (const m of bearer.matchAll(/([a-z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/gi)) {
    out[m[1].toLowerCase()] ??= (m[2] ?? m[3]).replace(/\\(.)/g, "$1");
  }
  return out;
}

function openBrowser(url: string): void {
  process.stderr.write(`mcptape: log in at\n  ${url}\n`);
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}
