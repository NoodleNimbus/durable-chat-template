import { type Connection, Server, type WSMessage, routePartykitRequest } from "partyserver";

type Role = "owner" | "mod" | "member";

interface UserRow {
  username: string;
  password_hash: string;
  role: Role;
  banned: number;
  muted_until?: number;
  tag_text?: string | null;
  tag_color?: string | null;
}

interface ChatMsg {
  id: string;
  user: string;
  role: Role;
  text: string;
  ts: number;
  reply_user?: string | null;
  reply_text?: string | null;
  tag_text?: string | null;
  tag_color?: string | null;
}

interface ConnState {
  username?: string;
  msgTimestamps?: number[];
  recentTexts?: string[];
}

const VALID_TAG_COLORS = new Set(["red", "orange", "yellow", "green", "blue", "purple"]);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesBannedWord(text: string, bannedWords: string[]): boolean {
  for (const rawWord of bannedWords) {
    const w = rawWord.trim();
    if (!w) continue;

    let corePattern: string;
    if (w.includes("*")) {
      // Replace each '*' with '[a-z0-9]*' so wildcards work at the start, middle, or end
      corePattern = w
        .split("*")
        .map((part) => escapeRegExp(part))
        .join("[a-z0-9]*");
    } else {
      // Exact whole-word match plus common English suffixes
      corePattern = `${escapeRegExp(w)}(?:s|es|ed|ing|er|ers|y)?`;
    }

    const pattern = new RegExp(`(?:^|[^a-z0-9])${corePattern}(?:$|[^a-z0-9])`, "i");
    if (pattern.test(text)) return true;
  }
  return false;
}

async function hashPass(password: string): Promise<string> {
  const data = new TextEncoder().encode(password + "cf-chat-salt-v1");
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

    // Safe additive column migrations for existing databases
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE users ADD COLUMN muted_until INTEGER DEFAULT 0`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE users ADD COLUMN tag_text TEXT DEFAULT ''`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE users ADD COLUMN tag_color TEXT DEFAULT 'blue'`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN reply_user TEXT`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN reply_text TEXT`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN tag_text TEXT`);
    } catch {}
    try {
      this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN tag_color TEXT`);
    } catch {}

    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO config (key, value) VALUES ('whitelist_enabled', '0')`
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO config (key, value) VALUES ('announcement', '')`
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO config (key, value) VALUES ('block_links', '0')`
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO config (key, value) VALUES ('banned_words', '')`
    );
  }

  private getConfig(key: string, fallback = ""): string {
    const row = this.ctx.storage.sql
      .exec(`SELECT value FROM config WHERE key = ?`, key)
      .one() as { value: string } | null;
    return row?.value ?? fallback;
  }

  private setConfig(key: string, value: string) {
    this.ctx.storage.sql.exec(
      `INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value
    );
  }

  private getWhitelistEnabled(): boolean {
    return this.getConfig("whitelist_enabled", "0") === "1";
  }

  private getBlockLinks(): boolean {
    return this.getConfig("block_links", "0") === "1";
  }

  private getBannedWords(): string[] {
    return this.getConfig("banned_words", "")
      .split(",")
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean);
  }

  private getUser(username: string): UserRow | null {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT username, password_hash, role, banned, COALESCE(muted_until, 0) as muted_until, COALESCE(tag_text, '') as tag_text, COALESCE(tag_color, 'blue') as tag_color FROM users WHERE lower(username) = lower(?)`,
        username
      )
      .toArray() as unknown as UserRow[];
    return rows[0] ?? null;
  }

  private getOnlineUsernames(): string[] {
    const online = new Set<string>();
    for (const conn of this.getConnections<ConnState>()) {
      const uname = conn.state?.username;
      if (uname) online.add(uname);
    }
    return Array.from(online);
  }

  private broadcastPresence() {
    this.broadcast(JSON.stringify({ type: "presence", onlineUsers: this.getOnlineUsernames() }));
  }

  private getRecentHistory() {
    const fiveDaysAgo = Date.now() - 5 * 24 * 60 * 60 * 1000;
    return this.ctx.storage.sql
      .exec(
        `SELECT id, user, role, text, ts, reply_user, reply_text, tag_text, tag_color FROM messages WHERE ts >= ? ORDER BY ts DESC LIMIT 100`,
        fiveDaysAgo
      )
      .toArray()
      .reverse();
  }

  private sendAdminData(connection: Connection) {
    const now = Date.now();
    const users = this.ctx.storage.sql
      .exec(
        `SELECT username, role, banned, COALESCE(muted_until, 0) as muted_until, COALESCE(tag_text, '') as tag_text, COALESCE(tag_color, 'blue') as tag_color FROM users ORDER BY rowid ASC`
      )
      .toArray() as {
      username: string;
      role: Role;
      banned: number;
      muted_until: number;
      tag_text: string;
      tag_color: string;
    }[];
    const wlRows = this.ctx.storage.sql
      .exec(`SELECT username FROM whitelist`)
      .toArray() as { username: string }[];
    const wlSet = new Set(wlRows.map((r) => r.username.toLowerCase()));
    const onlineSet = new Set(this.getOnlineUsernames().map((u) => u.toLowerCase()));

    const list = users.map((u) => ({
      username: u.username,
      role: u.role,
      banned: !!u.banned,
      mutedUntil: u.muted_until > now ? u.muted_until : 0,
      whitelisted: wlSet.has(u.username.toLowerCase()),
      online: onlineSet.has(u.username.toLowerCase()),
      tagText: u.tag_text || "",
      tagColor: u.tag_color || "blue",
    }));

    for (const r of wlRows) {
      if (!users.some((u) => u.username.toLowerCase() === r.username.toLowerCase())) {
        list.push({
          username: r.username,
          role: "member",
          banned: false,
          mutedUntil: 0,
          whitelisted: true,
          online: onlineSet.has(r.username.toLowerCase()),
          tagText: "",
          tagColor: "blue",
        });
      }
    }

    connection.send(
      JSON.stringify({
        type: "admin_data",
        users: list,
        whitelist: this.getWhitelistEnabled(),
        announcement: this.getConfig("announcement", ""),
        blockLinks: this.getBlockLinks(),
        bannedWords: this.getConfig("banned_words", ""),
        bannedWordsCount: this.getBannedWords().length,
        onlineUsers: this.getOnlineUsernames(),
      })
    );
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
        return Response.json(
          { error: "Username must be 2-20 chars (letters/numbers) and password 4+ chars." },
          { status: 400 }
        );
      }

      const existing = this.getUser(cleanName);
      const pwHash = await hashPass(password);
      const userCount = (
        this.ctx.storage.sql.exec(`SELECT COUNT(*) as c FROM users`).one() as { c: number }
      ).c;

      if (mode === "register") {
        if (existing) return Response.json({ error: "Username already taken." }, { status: 400 });
        if (userCount > 0 && this.getWhitelistEnabled()) {
          const allowed = this.ctx.storage.sql
            .exec(`SELECT username FROM whitelist WHERE lower(username) = lower(?)`, cleanName)
            .toArray();
          if (allowed.length === 0) {
            return Response.json(
              { error: "Whitelist is ON. Ask the owner or a mod to whitelist your username first." },
              { status: 403 }
            );
          }
        }
        const role: Role = userCount === 0 ? "owner" : "member";
        this.ctx.storage.sql.exec(
          `INSERT INTO users (username, password_hash, role, banned, muted_until, tag_text, tag_color) VALUES (?, ?, ?, 0, 0, '', 'blue')`,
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
      if (existing.role === "member" && this.getWhitelistEnabled()) {
        const allowed = this.ctx.storage.sql
          .exec(
            `SELECT username FROM whitelist WHERE lower(username) = lower(?)`,
            existing.username
          )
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
    connection.send(
      JSON.stringify({
        type: "init",
        messages: this.getRecentHistory(),
        whitelist: this.getWhitelistEnabled(),
        announcement: this.getConfig("announcement", ""),
        onlineUsers: this.getOnlineUsernames(),
      })
    );
  }

  onClose(connection: Connection<ConnState>) {
    if (connection.state?.username) {
      this.broadcastPresence();
    }
  }

  onError(connection: Connection<ConnState>) {
    if (connection.state?.username) {
      this.broadcastPresence();
    }
  }

  async onMessage(connection: Connection<ConnState>, raw: WSMessage) {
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
      connection.send(
        JSON.stringify({ type: "error", message: "Authentication failed or banned." })
      );
      return;
    }

    const prevState = connection.state || {};
    if (prevState.username !== user.username) {
      connection.setState({ ...prevState, username: user.username });
      this.broadcastPresence();
    }

    if (data.type === "presence") {
      return;
    }

    if (user.role === "member" && this.getWhitelistEnabled()) {
      const allowed = this.ctx.storage.sql
        .exec(`SELECT username FROM whitelist WHERE lower(username) = lower(?)`, user.username)
        .toArray();
      if (allowed.length === 0) {
        connection.send(JSON.stringify({ type: "error", message: "Whitelist is ON." }));
        return;
      }
    }

    // Broadcast ephemeral typing indicator (do not broadcast if user is currently muted)
    if (data.type === "typing") {
      if ((user.muted_until || 0) > Date.now()) return;
      this.broadcast(
        JSON.stringify({ type: "typing", username: user.username }),
        [connection.id]
      );
      return;
    }

    if (data.type === "chat") {
      const text = String(data.text || "").trim().slice(0, 500);
      if (!text) return;

      const now = Date.now();

      // 1. Check Temporary Mute / Timeout
      if ((user.muted_until || 0) > now) {
        const secsLeft = Math.ceil(((user.muted_until || 0) - now) / 1000);
        const label =
          secsLeft >= 60 ? `${Math.ceil(secsLeft / 60)} min` : `${secsLeft} sec`;
        connection.send(
          JSON.stringify({
            type: "error",
            message: `You are muted for ${label} more.`,
          })
        );
        return;
      }

      // 2. Word & Link Filter (exempt owner)
      if (user.role !== "owner") {
        if (this.getBlockLinks() && /(https?:\/\/|www\.|\.[a-z]{2,}\/)/i.test(text)) {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "Links are currently blocked in this chat.",
            })
          );
          return;
        }

        const bannedWords = this.getBannedWords();
        if (matchesBannedWord(text, bannedWords)) {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "Your message contains a blocked word.",
            })
          );
          return;
        }

        // 3. Rate Limit & Repeat Check
        const cleanText = text.toLowerCase();
        const state = connection.state || {};
        const timestamps = (state.msgTimestamps || []).filter((t) => now - t < 10_000);
        const recentTexts = state.recentTexts || [];

        const lastTs = timestamps[timestamps.length - 1] || 0;
        if (now - lastTs < 1200) {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "You're sending messages too fast. Please wait a second.",
            })
          );
          return;
        }

        if (timestamps.length >= 4) {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "Slow down! Max 4 messages every 10 seconds.",
            })
          );
          return;
        }

        const repeatCount = recentTexts.filter((m) => m === cleanText).length;
        if (repeatCount >= 2) {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "Please don't repeat the same message multiple times.",
            })
          );
          return;
        }

        connection.setState({
          ...state,
          username: user.username,
          msgTimestamps: [...timestamps, now],
          recentTexts: [...recentTexts.slice(-2), cleanText],
        });
      }

      const replyUser = data.replyUser
        ? String(data.replyUser).trim().slice(0, 20)
        : null;
      const replyText = data.replyText
        ? String(data.replyText).trim().slice(0, 120)
        : null;
      const tagText = user.tag_text ? String(user.tag_text).trim().slice(0, 16) : null;
      const tagColor =
        user.tag_color && VALID_TAG_COLORS.has(user.tag_color) ? user.tag_color : "blue";

      const msg: ChatMsg = {
        id: crypto.randomUUID(),
        user: user.username,
        role: user.role,
        text,
        ts: now,
        reply_user: replyUser,
        reply_text: replyText,
        tag_text: tagText,
        tag_color: tagColor,
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO messages (id, user, role, text, ts, reply_user, reply_text, tag_text, tag_color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        msg.id,
        msg.user,
        msg.role,
        msg.text,
        msg.ts,
        msg.reply_user,
        msg.reply_text,
        msg.tag_text,
        msg.tag_color
      );
      const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
      this.ctx.storage.sql.exec(`DELETE FROM messages WHERE ts < ?`, fiveDaysAgo);
      this.broadcast(JSON.stringify({ type: "add", message: msg }));
    }

    if (data.type === "delete" && (user.role === "owner" || user.role === "mod")) {
      this.ctx.storage.sql.exec(`DELETE FROM messages WHERE id = ?`, String(data.id));
      this.broadcast(JSON.stringify({ type: "delete", id: data.id }));
    }

    if (data.type === "toggle_whitelist" && user.role === "owner") {
      const next = this.getWhitelistEnabled() ? "0" : "1";
      this.setConfig("whitelist_enabled", next);
      this.broadcast(JSON.stringify({ type: "whitelist", enabled: next === "1" }));
      this.sendAdminData(connection);
    }

    if (data.type === "get_admin_data" && (user.role === "owner" || user.role === "mod")) {
      this.sendAdminData(connection);
    }

    if (data.type === "admin_action" && (user.role === "owner" || user.role === "mod")) {
      const target = String(data.target || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const action = String(data.action || "");
      const targetUser = this.getUser(target);

      if (action === "set_announcement") {
        const text = String(data.text || "").trim().slice(0, 240);
        this.setConfig("announcement", text);
        this.broadcast(JSON.stringify({ type: "announcement", text }));
      } else if (action === "toggle_block_links") {
        const next = this.getBlockLinks() ? "0" : "1";
        this.setConfig("block_links", next);
      } else if (action === "set_banned_words") {
        const words = String(data.words || "").trim().slice(0, 2000);
        this.setConfig("banned_words", words);
      } else if (action === "set_custom_tag" && user.role === "owner" && targetUser) {
        const cleanTag = String(data.tagText || "").trim().slice(0, 16);
        const rawColor = String(data.tagColor || "blue").toLowerCase();
        const cleanColor = VALID_TAG_COLORS.has(rawColor) ? rawColor : "blue";

        this.ctx.storage.sql.exec(
          `UPDATE users SET tag_text = ?, tag_color = ? WHERE lower(username) = lower(?)`,
          cleanTag,
          cleanColor,
          targetUser.username
        );
        this.ctx.storage.sql.exec(
          `UPDATE messages SET tag_text = ?, tag_color = ? WHERE lower(user) = lower(?)`,
          cleanTag || null,
          cleanColor,
          targetUser.username
        );

        this.broadcast(
          JSON.stringify({
            type: "init",
            messages: this.getRecentHistory(),
            whitelist: this.getWhitelistEnabled(),
            announcement: this.getConfig("announcement", ""),
            onlineUsers: this.getOnlineUsernames(),
          })
        );
      } else if (
        action === "mute_user" &&
        targetUser &&
        targetUser.role !== "owner" &&
        !(user.role === "mod" && targetUser.role === "mod")
      ) {
        const mins = Math.max(0, Number(data.minutes) || 0);
        const until = mins > 0 ? Date.now() + mins * 60 * 1000 : 0;
        this.ctx.storage.sql.exec(
          `UPDATE users SET muted_until = ? WHERE lower(username) = lower(?)`,
          until,
          target
        );
      } else if (action === "toggle_mod" && user.role === "owner" && targetUser && targetUser.role !== "owner") {
        const nextRole = targetUser.role === "mod" ? "member" : "mod";
        this.ctx.storage.sql.exec(
          `UPDATE users SET role = ? WHERE lower(username) = lower(?)`,
          nextRole,
          target
        );
      } else if (action === "toggle_ban" && targetUser && targetUser.role !== "owner") {
        if (user.role === "mod" && targetUser.role === "mod") return;
        const nextBan = targetUser.banned ? 0 : 1;
        this.ctx.storage.sql.exec(
          `UPDATE users SET banned = ? WHERE lower(username) = lower(?)`,
          nextBan,
          target
        );
      } else if (action === "add_wl" && (user.role === "owner" || user.role === "mod") && target.length >= 2) {
        this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO whitelist (username) VALUES (?)`, target);
      } else if (action === "remove_wl" && user.role === "owner" && target) {
        this.ctx.storage.sql.exec(`DELETE FROM whitelist WHERE lower(username) = lower(?)`, target);
      } else if (action === "reset_pass" && user.role === "owner" && targetUser) {
        const newPass = String(data.newPass || "");
        if (newPass.length >= 4) {
          const newHash = await hashPass(newPass);
          this.ctx.storage.sql.exec(
            `UPDATE users SET password_hash = ? WHERE lower(username) = lower(?)`,
            newHash,
            target
          );
        }
      } else if (action === "rename_user" && user.role === "owner" && targetUser) {
        const cleanNew = String(data.newName || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
        if (cleanNew.length < 2 || cleanNew.length > 20) {
          connection.send(
            JSON.stringify({ type: "error", message: "New username must be 2-20 letters/numbers." })
          );
          return;
        }
        const collision = this.getUser(cleanNew);
        if (collision && collision.username.toLowerCase() !== targetUser.username.toLowerCase()) {
          connection.send(
            JSON.stringify({ type: "error", message: "That username is already taken." })
          );
          return;
        }
        this.ctx.storage.sql.exec(
          `UPDATE users SET username = ? WHERE lower(username) = lower(?)`,
          cleanNew,
          targetUser.username
        );
        this.ctx.storage.sql.exec(
          `UPDATE whitelist SET username = ? WHERE lower(username) = lower(?)`,
          cleanNew,
          targetUser.username
        );
        this.ctx.storage.sql.exec(
          `UPDATE messages SET user = ? WHERE lower(user) = lower(?)`,
          cleanNew,
          targetUser.username
        );
        this.ctx.storage.sql.exec(
          `UPDATE messages SET reply_user = ? WHERE lower(reply_user) = lower(?)`,
          cleanNew,
          targetUser.username
        );

        for (const conn of this.getConnections<ConnState>()) {
          if (conn.state?.username?.toLowerCase() === targetUser.username.toLowerCase()) {
            conn.setState({ ...conn.state, username: cleanNew });
          }
        }
        this.broadcastPresence();

        this.broadcast(
          JSON.stringify({
            type: "init",
            messages: this.getRecentHistory(),
            whitelist: this.getWhitelistEnabled(),
            announcement: this.getConfig("announcement", ""),
            onlineUsers: this.getOnlineUsernames(),
          })
        );

        if (targetUser.username.toLowerCase() === user.username.toLowerCase()) {
          connection.send(
            JSON.stringify({
              type: "self_renamed",
              username: cleanNew,
              token: `${cleanNew}:${user.password_hash}`,
            })
          );
        }
      } else if (
        action === "delete_user" &&
        user.role === "owner" &&
        targetUser &&
        targetUser.role !== "owner"
      ) {
        this.ctx.storage.sql.exec(`DELETE FROM users WHERE lower(username) = lower(?)`, target);
        this.ctx.storage.sql.exec(`DELETE FROM whitelist WHERE lower(username) = lower(?)`, target);
      } else if (action === "clear_chat" && (user.role === "owner" || user.role === "mod")) {
        this.ctx.storage.sql.exec(`DELETE FROM messages`);
        this.broadcast(
          JSON.stringify({
            type: "init",
            messages: [],
            whitelist: this.getWhitelistEnabled(),
            announcement: this.getConfig("announcement", ""),
            onlineUsers: this.getOnlineUsernames(),
          })
        );
      }

      this.sendAdminData(connection);
    }

    if (data.type === "change_own_pass") {
      const oldPass = String(data.oldPass || "");
      const newPass = String(data.newPass || "");
      if (newPass.length < 4) {
        connection.send(
          JSON.stringify({ type: "error", message: "New password must be 4+ characters." })
        );
        return;
      }
      const oldHash = await hashPass(oldPass);
      if (oldHash !== user.password_hash) {
        connection.send(
          JSON.stringify({ type: "error", message: "Current password is incorrect." })
        );
        return;
      }
      const newHash = await hashPass(newPass);
      this.ctx.storage.sql.exec(
        `UPDATE users SET password_hash = ? WHERE username = ?`,
        newHash,
        user.username
      );
      connection.send(
        JSON.stringify({ type: "pass_changed", token: `${user.username}:${newHash}` })
      );
    }
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (await routePartykitRequest(request, env)) || env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
