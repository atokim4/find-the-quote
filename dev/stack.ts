// The Supabase parts this app uses, as real programs on this machine: Postgres with pgvector, PostgREST and Supabase Auth.
// TOOLS points at a folder with pg/bin, bin/postgrest and auth/auth. No Docker.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const ROOT = path.resolve(import.meta.dirname, "..");
const TOOLS = process.env.TOOLS ?? path.resolve(ROOT, "../.tools");
export const MIGRATIONS = path.join(ROOT, "supabase/migrations");

const b64 = (x: unknown) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
export function signJwt(claims: object, secret: string) {
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function until(what: string, check: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await sleep(50);
  }
  throw new Error(`${what} did not start`);
}

export interface Stack {
  url: string;
  anonKey: string;
  serviceKey: string;
  jwtSecret: string;
  sql: pg.Pool;
  onFunctions(handler: (req: Request, name: string) => Promise<Response>): void;
  stop(): Promise<void>;
}

export async function startStack(options: { port?: number } = {}): Promise<Stack> {
  const dir = mkdtempSync(path.join(tmpdir(), "quote-pg-"));
  const bin = (n: string) => path.join(TOOLS, "pg/bin", n);
  const [dbPort, restPort, authPort, port] = [await freePort(), await freePort(), await freePort(), options.port ?? (await freePort())];
  const secret = randomBytes(32).toString("hex");
  const children: ChildProcess[] = [];
  execFileSync(bin("initdb"), ["-D", `${dir}/data`, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"], { stdio: "ignore" });
  const start = (cmd: string, args: string[], env: Record<string, string> = {}) => {
    const child = spawn(cmd, args, { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (d: Buffer) => (tail = (tail + d).slice(-3000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("exit", (code) => code && !stopping && console.error(`${path.basename(cmd)} stopped (${code}):\n${tail}`));
    children.push(child);
    return child;
  };
  let stopping = false;
  // Nothing may outlive this process, also when a start fails halfway.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(1));
  process.once("exit", () => {
    stopping = true;
    for (const c of children) c.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  // fsync off: a throwaway database. Locking and isolation are the same as in production.
  start(bin("postgres"), ["-D", `${dir}/data`, "-p", String(dbPort), "-h", "127.0.0.1", "-k", dir, "-c", "fsync=off", "-c", "max_connections=120", "-c", "log_min_messages=fatal"]);
  const dbUrl = (user: string) => `postgres://${user}@127.0.0.1:${dbPort}/postgres`;
  const sql = new pg.Pool({ connectionString: dbUrl("postgres"), max: 10 });
  sql.on("error", () => {});
  await until("Postgres", async () => !!(await sql.query("select 1")));
  await sql.query(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
    create role supabase_auth_admin login createrole; create schema auth authorization supabase_auth_admin; create schema extensions;
    alter role supabase_auth_admin set search_path = auth; grant create on database postgres to supabase_auth_admin;
    grant usage on schema public, extensions, auth to anon, authenticated, service_role;
    -- the broad defaults a hosted Supabase project has, so our own revokes are really tested
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;`);
  const authEnv = {
    GOTRUE_DB_DRIVER: "postgres", DATABASE_URL: dbUrl("supabase_auth_admin"), GOTRUE_DB_MIGRATIONS_PATH: path.join(TOOLS, "auth/migrations"),
    GOTRUE_API_HOST: "127.0.0.1", PORT: String(authPort), GOTRUE_API_PORT: String(authPort), API_EXTERNAL_URL: `http://127.0.0.1:${port}/auth/v1`,
    GOTRUE_SITE_URL: "http://127.0.0.1", GOTRUE_JWT_SECRET: secret, GOTRUE_JWT_AUD: "authenticated", GOTRUE_JWT_EXP: "3600",
    GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated", GOTRUE_JWT_ADMIN_ROLES: "service_role", GOTRUE_MAILER_AUTOCONFIRM: "true",
    GOTRUE_EXTERNAL_EMAIL_ENABLED: "true", GOTRUE_CORS_ALLOWED_HEADERS: "apikey,prefer", // the hosted gateway allows these
     GOTRUE_LOG_LEVEL: "error", GOTRUE_DISABLE_SIGNUP: "false",
  };
  execFileSync(path.join(TOOLS, "auth/auth"), ["migrate"], { env: authEnv, stdio: ["ignore", "ignore", "pipe"] });
  await sql.query("grant execute on all functions in schema auth to anon, authenticated, service_role, postgres");
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    const text = readFileSync(path.join(MIGRATIONS, file), "utf8");
    try {
      await sql.query(text);
    } catch (e) {
      const at = Number((e as { position?: string }).position ?? 0);
      throw new Error(`${file}: ${(e as Error).message} near “${text.slice(Math.max(0, at - 60), at + 60)}”`);
    }
  }
  await sql.query("update public.settings set signups_per_hour = 1000000"); // tests make many people; the cap has its own test
  writeFileSync(`${dir}/rest.conf`, `db-uri = "${dbUrl("authenticator")}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${restPort}\ndb-pool = 40\nlog-level = "crit"\n`);
  start(path.join(TOOLS, "bin/postgrest"), [`${dir}/rest.conf`]);
  start(path.join(TOOLS, "auth/auth"), ["serve"], authEnv);
  await Promise.all([
    until("PostgREST", async () => (await fetch(`http://127.0.0.1:${restPort}/`)).status < 500),
    until("Supabase Auth", async () => (await fetch(`http://127.0.0.1:${authPort}/health`)).ok),
  ]);

  let functions: ((req: Request, name: string) => Promise<Response>) | undefined;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const gateway = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const to = url.startsWith("/rest/v1") ? restPort : url.startsWith("/auth/v1") ? authPort : 0;
    if (to) {
      const headers = { ...req.headers };
      if (!headers.authorization && headers.apikey) headers.authorization = `Bearer ${headers.apikey}`;
      const up = http.request({ host: "127.0.0.1", port: to, method: req.method, path: url.slice(8) || "/", headers, agent }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => res.writeHead(502).end());
      req.pipe(up);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", async () => {
      const name = /^\/functions\/v1\/([a-z-]+)/.exec(url)?.[1];
      if (!name || !functions) return void res.writeHead(404).end();
      const body = req.method === "GET" || req.method === "OPTIONS" ? undefined : Buffer.concat(chunks);
      const answer = await functions(new Request(`http://127.0.0.1:${port}${url}`, { method: req.method, headers: req.headers as Record<string, string>, body }), name);
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((r) => gateway.listen(port, "127.0.0.1", r));
  const exp = Math.floor(Date.now() / 1000) + 10 * 24 * 3600;
  return {
    url: `http://127.0.0.1:${port}`,
    anonKey: signJwt({ role: "anon", iss: "local", exp }, secret),
    serviceKey: signJwt({ role: "service_role", iss: "local", exp }, secret),
    jwtSecret: secret,
    sql,
    onFunctions: (h) => void (functions = h),
    async stop() {
      stopping = true;
      gateway.closeAllConnections();
      gateway.close();
      agent.destroy();
      await sql.end().catch(() => {});
      await Promise.all(children.reverse().map((c) => new Promise<void>((r) => (c.exitCode !== null ? r() : (c.once("exit", () => r()), c.kill(c.spawnfile.endsWith("postgres") ? "SIGINT" : "SIGTERM"))))));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
