import { type Connection, Server, type WSMessage, routePartykitRequest } from "partyserver";

type Role = "owner" | "mod" | "member";

interface UserRow {
  username: string;
  password_hash: string;
  role: Role;
  banned: number;
}

interface ChatMsg {
  id: string;
  user: string;
  role: Role;
  text: string;
  ts: number;
}

async function hashPass(password: string): Promise<string> {
  const data = new TextEncoder().encode(password + "cf-chat-salt-v1");
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Chat extends Server {
  static options = { hibernate: true };

  onStart() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        user TEXT,
        role TEXT,
        text TEXT,
        ts INTEGER
      );
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password_hash TEXT,
        role TEXT,
        banned INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE IF NOT EXISTS whitelist (
        username TEXT PRIMARY KEY
      );
    `);
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO config (key, value) VALUES ('whitelist_enabled', '0')`
    );
  }

  private getWhitelistEnabled(): boolean {
    const row = this.ctx.storage.sql
      .exec(`SELECT value FROM config WHERE key = 'whitelist_enabled'`)
      .one() as { value: string } | null;
    return row?.value === "1";
  }

  private getUser(username: string): UserRow | null {
    const rows = this.ctx.storage.sql
      .exec(`SELECT username, password_hash, role, banned FROM users WHERE lower(username) = lower(?)`, username)
      .toArray() as unknown as UserRow[];
    return rows[0] ?? null;
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/auth")) {
      const { mode, username, password } = (await request.json()) as {
        mode: "login" | "register";
        username: string;
        password: string;
      };
      const cleanName = (username || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (cleanName.length < 2 || cleanName.length > 20 || !password || password.length < 4) {
        return Response.json({ error: "Username must be 2-20 chars (letters/numbers) and password 4+ chars." }, { status: 400 });
      }

      const existing = this.getUser(cleanName);
      const pwHash = await hashPass(password);
      const userCount = (this.ctx.storage.sql.exec(`SELECT COUNT(*) as c FROM users`).one() as { c: number }).c;

      if (mode === "register") {
        if (existing) return Response.json({ error: "Username already taken." }, { status: 400 });
        if (userCount > 0 && this.getWhitelistEnabled()) {
          const allowed = this.ctx.storage.sql
            .exec(`SELECT username FROM whitelist WHERE lower(username) = lower(?)`, cleanName)
            .toArray();
          if (allowed.length === 0) {
            return Response.json({ error: "Whitelist is ON. Ask the owner to whitelist your username first." }, { status: 403 });
          }
        }
        const role: Role = userCount === 0 ? "owner" : "member";
        this.ctx.storage.sql.exec(
          `INSERT INTO users (username, password_hash, role, banned) VALUES (?, ?, ?, 0)`,
          cleanName,
          pwHash,
          role
        );
        return Response.json({ ok: true, username: cleanName, role, token: `${cleanName}:${pwHash}` });
      }

      if (!existing || existing.password_hash !== pwHash) {
        return Response.json({ error: "Invalid username or password." }, { status: 401 });
      }
      if (existing.banned) {
        return Response.json({ error: "You are banned from this chat." }, { status: 403 });
      }
      if (existing.role !== "owner" && this.getWhitelistEnabled()) {
        const allowed = this.ctx.storage.sql
          .exec(`SELECT username FROM whitelist WHERE lower(username) = lower(?)`, existing.username)
          .toArray();
        if (allowed.length === 0) {
          return Response.json({ error: "Whitelist is currently ON." }, { status: 403 });
        }
      }
      return Response.json({
        ok: true,
        username: existing.username,
        role: existing.role,
        token: `${existing.username}:${pwHash}`,
      });
    }
    return new Response("Not found", { status: 404 });
  }

  onConnect(connection: Connection) {
    const history = this.ctx.storage.sql
      .exec(`SELECT id, user, role, text, ts FROM messages ORDER BY ts DESC LIMIT 60`)
      .toArray()
      .reverse();
    connection.send(
      JSON.stringify({
        type: "init",
        messages: history,
        whitelist: this.getWhitelistEnabled(),
      })
    );
  }

  onMessage(connection: Connection, raw: WSMessage) {
    if (typeof raw !== "string") return;
    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    const [rawUser, rawHash] = String(data.token || "").split(":");
    const user = rawUser ? this.getUser(rawUser) : null;
    if (!user || user.password_hash !== rawHash || user.banned) {
      connection.send(JSON.stringify({ type: "error", message: "Authentication failed or banned." }));
      return;
    }

    if (user.role !== "owner" && this.getWhitelistEnabled()) {
      const allowed = this.ctx.storage.sql
        .exec(`SELECT username FROM whitelist WHERE lower(username) = lower(?)`, user.username)
        .toArray();
      if (allowed.length === 0) {
        connection.send(JSON.stringify({ type: "error", message: "Whitelist is ON." }));
        return;
      }
    }

    if (data.type === "chat") {
      const text = String(data.text || "").trim().slice(0, 500);
      if (!text) return;

      // Admin/Mod slash commands
      if (text.startsWith("/")) {
        const [cmd, targetRaw] = text.split(/\s+/);
        const target = (targetRaw || "").trim();

        if (cmd === "/mod" && user.role === "owner" && target) {
          this.ctx.storage.sql.exec(`UPDATE users SET role = 'mod' WHERE lower(username) = lower(?)`, target);
          this.broadcastSystem(`${target} is now a Moderator.`);
          return;
        }
        if (cmd === "/unmod" && user.role === "owner" && target) {
          this.ctx.storage.sql.exec(`UPDATE users SET role = 'member' WHERE lower(username) = lower(?) AND role = 'mod'`, target);
          this.broadcastSystem(`${target} is no longer a Moderator.`);
          return;
        }
        if (cmd === "/ban" && (user.role === "owner" || user.role === "mod") && target) {
          const targetUser = this.getUser(target);
          if (targetUser && targetUser.role !== "owner") {
            this.ctx.storage.sql.exec(`UPDATE users SET banned = 1 WHERE lower(username) = lower(?)`, target);
            this.broadcastSystem(`${targetUser.username} was banned by ${user.username}.`);
          }
          return;
        }
        if (cmd === "/unban" && (user.role === "owner" || user.role === "mod") && target) {
          this.ctx.storage.sql.exec(`UPDATE users SET banned = 0 WHERE lower(username) = lower(?)`, target);
          this.broadcastSystem(`${target} was unbanned.`);
          return;
        }
        if (cmd === "/wl" && user.role === "owner" && target) {
          this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO whitelist (username) VALUES (?)`, target);
          this.broadcastSystem(`Added ${target} to the whitelist.`);
          return;
        }
        if (cmd === "/unwl" && user.role === "owner" && target) {
          this.ctx.storage.sql.exec(`DELETE FROM whitelist WHERE lower(username) = lower(?)`, target);
          this.broadcastSystem(`Removed ${target} from the whitelist.`);
          return;
        }
      }

      const msg: ChatMsg = {
        id: crypto.randomUUID(),
        user: user.username,
        role: user.role,
        text,
        ts: Date.now(),
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO messages (id, user, role, text, ts) VALUES (?, ?, ?, ?, ?)`,
        msg.id,
        msg.user,
        msg.role,
        msg.text,
        msg.ts
      );
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
this.ctx.storage.sql.exec(`DELETE FROM messages WHERE ts < ?`, sevenDaysAgo);

      this.broadcast(JSON.stringify({ type: "add", message: msg }));
    }

    if (data.type === "delete" && (user.role === "owner" || user.role === "mod")) {
      this.ctx.storage.sql.exec(`DELETE FROM messages WHERE id = ?`, String(data.id));
      this.broadcast(JSON.stringify({ type: "delete", id: data.id }));
    }

    if (data.type === "toggle_whitelist" && user.role === "owner") {
      const next = this.getWhitelistEnabled() ? "0" : "1";
      this.ctx.storage.sql.exec(`UPDATE config SET value = ? WHERE key = 'whitelist_enabled'`, next);
      this.broadcast(JSON.stringify({ type: "whitelist", enabled: next === "1" }));
    }
  }

  private broadcastSystem(text: string) {
    this.broadcast(
      JSON.stringify({
        type: "add",
        message: { id: crypto.randomUUID(), user: "SYSTEM", role: "owner", text, ts: Date.now() },
      })
    );
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (await routePartykitRequest(request, env)) || env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
