import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import usePartySocket from "partysocket/react";

type Role = "owner" | "mod" | "member";
type TagColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple";

interface ChatMsg {
  id: string;
  user: string;
  role: Role;
  text: string;
  ts: number;
  reply_user?: string | null;
  reply_text?: string | null;
  tag_text?: string | null;
  tag_color?: TagColor | string | null;
}

interface Session {
  username: string;
  role: Role;
  token: string;
}

interface AdminUser {
  username: string;
  role: Role;
  banned: boolean;
  mutedUntil?: number;
  whitelisted: boolean;
  online?: boolean;
  tagText?: string;
  tagColor?: TagColor | string;
}

const TAG_STYLES: Record<
  TagColor,
  { bg: string; text: string; border: string; label: string }
> = {
  red: { bg: "#fee2e2", text: "#b91c1c", border: "#fca5a5", label: "Red" },
  orange: { bg: "#ffedd5", text: "#c2410c", border: "#fdba74", label: "Orange" },
  yellow: { bg: "#fef9c3", text: "#a16207", border: "#fde047", label: "Yellow" },
  green: { bg: "#dcfce7", text: "#15803d", border: "#86efac", label: "Green" },
  blue: { bg: "#dbeafe", text: "#1d4ed8", border: "#93c5fd", label: "Blue" },
  purple: { bg: "#f3e8ff", text: "#7e22ce", border: "#d8b4fe", label: "Purple" },
};

function renderCustomTag(text?: string | null, color?: string | null) {
  if (!text) return null;
  const key = (color && color in TAG_STYLES ? color : "blue") as TagColor;
  const style = TAG_STYLES[key];
  return (
    <span
      style={{
        fontSize: 10,
        fontWeight: "bold",
        padding: "1px 5px",
        borderRadius: 4,
        backgroundColor: style.bg,
        color: style.text,
        border: `1px solid ${style.border}`,
        marginRight: 5,
        display: "inline-block",
      }}
    >
      {text}
    </span>
  );
}

function formatTime(ts: number) {
  if (!ts) return "";
  const d = new Date(ts);
  const isToday = d.toDateString() === new Date().toDateString();
  return isToday
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" }) +
        ", " +
        d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function App() {
  const [session, setSession] = useState<Session | null>(() => {
    try {
      const saved = localStorage.getItem("cf_chat_session");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [whitelist, setWhitelist] = useState(false);

  // Pinned announcement, reply-to quote, typing indicators, & online header popover
  const [announcement, setAnnouncement] = useState("");
  const [announcementDraft, setAnnouncementDraft] = useState("");
  const [replyingTo, setReplyingTo] = useState<{ user: string; text: string } | null>(null);
  const [typingUsers, setTypingUsers] = useState<Record<string, number>>({});
  const [onlineDropdownOpen, setOnlineDropdownOpen] = useState(false);
  const lastTypingSentRef = useRef<number>(0);

  // Word & link filter settings (Owner-only edit, hidden by default)
  const [blockLinks, setBlockLinks] = useState(false);
  const [bannedWordsDraft, setBannedWordsDraft] = useState("");
  const [bannedWordsCount, setBannedWordsCount] = useState(0);
  const [showBannedWords, setShowBannedWords] = useState(false);

  // Owner custom tag editor state inside Panel
  const [editingTagUser, setEditingTagUser] = useState<string | null>(null);
  const [tagTextDraft, setTagTextDraft] = useState("");
  const [tagColorDraft, setTagColorDraft] = useState<TagColor>("blue");

  // Client-side anti-spam warning & tracking refs
  const [spamWarning, setSpamWarning] = useState<string | null>(null);
  const msgTimestampsRef = useRef<number[]>([]);
  const recentTextsRef = useRef<string[]>([]);

  // Live online presence + Private Admin/Mod Panel state
  const [onlineUsers, setOnlineUsers] = useState<string[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>([]);
  const [wlInput, setWlInput] = useState("");

  // Scroll management refs
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isInitialLoadRef = useRef(true);

  const socket = usePartySocket({
    party: "chat",
    room: "main",
    onOpen() {
      if (session?.token) {
        socket.send(JSON.stringify({ type: "presence", token: session.token }));
      }
    },
    onMessage(evt) {
      const data = JSON.parse(evt.data);
      if (data.type === "init") {
        setMessages(data.messages || []);
        setWhitelist(!!data.whitelist);
        setAnnouncement(data.announcement || "");
        if (Array.isArray(data.onlineUsers)) {
          setOnlineUsers(data.onlineUsers);
        }
      } else if (data.type === "presence") {
        setOnlineUsers(data.onlineUsers || []);
      } else if (data.type === "announcement") {
        setAnnouncement(data.text || "");
      } else if (data.type === "typing") {
        if (data.username && data.username !== session?.username) {
          setTypingUsers((prev) => ({
            ...prev,
            [data.username]: Date.now() + 3000,
          }));
        }
      } else if (data.type === "add") {
        setMessages((prev) => [...prev, data.message]);
        if (data.message?.user) {
          setTypingUsers((prev) => {
            const copy = { ...prev };
            delete copy[data.message.user];
            return copy;
          });
        }
      } else if (data.type === "delete") {
        setMessages((prev) => prev.filter((m) => m.id !== data.id));
      } else if (data.type === "whitelist") {
        setWhitelist(!!data.enabled);
      } else if (data.type === "admin_data") {
        setAdminUsers(data.users || []);
        setWhitelist(!!data.whitelist);
        setAnnouncement(data.announcement || "");
        setAnnouncementDraft(data.announcement || "");
        setBlockLinks(!!data.blockLinks);
        setBannedWordsDraft(data.bannedWords || "");
        setBannedWordsCount(Number(data.bannedWordsCount) || 0);
        if (Array.isArray(data.onlineUsers)) {
          setOnlineUsers(data.onlineUsers);
        }
      } else if (data.type === "pass_changed") {
        setSession((prev) => {
          if (!prev) return null;
          const updated = { ...prev, token: data.token };
          try {
            localStorage.setItem("cf_chat_session", JSON.stringify(updated));
          } catch {}
          return updated;
        });
        alert("Password updated!");
      } else if (data.type === "self_renamed") {
        setSession((prev) => {
          if (!prev) return null;
          const updated = { ...prev, username: data.username, token: data.token };
          try {
            localStorage.setItem("cf_chat_session", JSON.stringify(updated));
          } catch {}
          return updated;
        });
      } else if (data.type === "error") {
        setSpamWarning(data.message);
      }
    },
  });

  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setTypingUsers((prev) => {
        let changed = false;
        const next: Record<string, number> = {};
        for (const [user, expiresAt] of Object.entries(prev)) {
          if (expiresAt > now) {
            next[user] = expiresAt;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (session?.token && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "presence", token: session.token }));
    }
  }, [session?.token, socket]);

  useEffect(() => {
    const container = chatContainerRef.current;
    if (!container || messages.length === 0) return;

    if (isInitialLoadRef.current) {
      container.scrollTop = container.scrollHeight;
      isInitialLoadRef.current = false;
      return;
    }

    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom < 120) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, session]);

  async function handleAuth(e: React.FormEvent) {
    e.preventDefault();
    setAuthError("");
    const res = await fetch("/parties/chat/main/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, username, password }),
    });
    const data = await res.json();
    if (!res.ok) {
      setAuthError(data.error || "Login failed.");
      return;
    }
    isInitialLoadRef.current = true;
    const nextSession = { username: data.username, role: data.role, token: data.token };
    setSession(nextSession);
    try {
      localStorage.setItem("cf_chat_session", JSON.stringify(nextSession));
    } catch {}
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "presence", token: data.token }));
    }
  }

  function checkClientAntiSpam(rawText: string): string | null {
    if (session?.role === "owner") return null;

    const now = Date.now();
    const cleanText = rawText.trim().toLowerCase();
    const recentTimestamps = msgTimestampsRef.current.filter((t) => now - t < 10_000);
    const lastTs = recentTimestamps[recentTimestamps.length - 1] || 0;

    if (now - lastTs < 1200) {
      return "You're sending messages too fast. Please wait a second.";
    }

    if (recentTimestamps.length >= 4) {
      return "Slow down! Max 4 messages every 10 seconds.";
    }

    const repeatCount = recentTextsRef.current.filter((m) => m === cleanText).length;
    if (repeatCount >= 2) {
      return "Please don't repeat the same message multiple times.";
    }

    msgTimestampsRef.current = [...recentTimestamps, now];
    recentTextsRef.current = [...recentTextsRef.current.slice(-2), cleanText];
    return null;
  }

  function handleInputChange(value: string) {
    setInput(value);
    if (spamWarning) setSpamWarning(null);

    if (session && value.trim() && socket.readyState === WebSocket.OPEN) {
      const now = Date.now();
      if (now - lastTypingSentRef.current > 2000) {
        lastTypingSentRef.current = now;
        socket.send(JSON.stringify({ type: "typing", token: session.token }));
      }
    }
  }

  function sendChat(e: React.FormEvent) {
    e.preventDefault();
    if (!input.trim() || !session) return;

    const warning = checkClientAntiSpam(input);
    if (warning) {
      setSpamWarning(warning);
      return;
    }

    setSpamWarning(null);
    socket.send(
      JSON.stringify({
        type: "chat",
        token: session.token,
        text: input,
        replyUser: replyingTo?.user || null,
        replyText: replyingTo?.text || null,
      })
    );
    setInput("");
    setReplyingTo(null);

    requestAnimationFrame(() => {
      if (chatContainerRef.current) {
        chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
      }
    });
  }

  function openPanel() {
    if (!session) return;
    setPanelOpen(true);
    setEditingTagUser(null);
    setShowBannedWords(false);
    socket.send(JSON.stringify({ type: "get_admin_data", token: session.token }));
  }

  function runAdminAction(action: string, target?: string, extra?: Record<string, string | number>) {
    if (!session) return;
    socket.send(
      JSON.stringify({ type: "admin_action", token: session.token, action, target, ...extra })
    );
  }

  function openTagEditor(u: AdminUser) {
    setEditingTagUser(u.username);
    setTagTextDraft(u.tagText || "");
    const existingColor = (u.tagColor && u.tagColor in TAG_STYLES ? u.tagColor : "blue") as TagColor;
    setTagColorDraft(existingColor);
  }

  function saveCustomTag(targetUsername: string) {
    runAdminAction("set_custom_tag", targetUsername, {
      tagText: tagTextDraft.trim(),
      tagColor: tagColorDraft,
    });
    setEditingTagUser(null);
  }

  function handleChangeOwnPass() {
    if (!session) return;
    const oldPass = prompt("Enter your CURRENT password:");
    if (!oldPass) return;
    const newPass = prompt("Enter your NEW password (min 4 chars):");
    if (!newPass) return;
    if (newPass.length < 4) {
      alert("New password must be at least 4 characters.");
      return;
    }
    socket.send(
      JSON.stringify({ type: "change_own_pass", token: session.token, oldPass, newPass })
    );
  }

  function logout() {
    setSession(null);
    setPanelOpen(false);
    setEditingTagUser(null);
    setShowBannedWords(false);
    setSpamWarning(null);
    setReplyingTo(null);
    setOnlineDropdownOpen(false);
    isInitialLoadRef.current = true;
    try {
      localStorage.removeItem("cf_chat_session");
    } catch {}
    socket.reconnect();
  }

  if (!session) {
    return (
      <div style={{ maxWidth: 360, margin: "40px auto", fontFamily: "sans-serif", padding: 16 }}>
        <h3>{mode === "login" ? "Sign In to Chat" : "Create Chat Account"}</h3>
        <form onSubmit={handleAuth} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <input
            placeholder="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
          />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          {authError && <div style={{ color: "crimson", fontSize: 13 }}>{authError}</div>}
          <button type="submit">{mode === "login" ? "Sign In" : "Register"}</button>
        </form>
        <p style={{ fontSize: 13, marginTop: 12 }}>
          {mode === "login" ? "Need an account? " : "Already have an account? "}
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              setMode(mode === "login" ? "register" : "login");
            }}
          >
            {mode === "login" ? "Register" : "Sign In"}
          </a>
        </p>
      </div>
    );
  }

  const isOwner = session.role === "owner";
  const canMod = isOwner || session.role === "mod";
  const onlineSet = new Set(onlineUsers.map((u) => u.toLowerCase()));
  const sortedAdminUsers = [...adminUsers].sort((a, b) => {
    const aOnline = onlineSet.has(a.username.toLowerCase()) ? 1 : 0;
    const bOnline = onlineSet.has(b.username.toLowerCase()) ? 1 : 0;
    return bOnline - aOnline;
  });
  const onlineCount = sortedAdminUsers.filter((u) => onlineSet.has(u.username.toLowerCase())).length;
  const activeTypers = Object.keys(typingUsers);
  const displayedBannedWordCount = isOwner
    ? bannedWordsDraft
        .split(",")
        .map((w) => w.trim())
        .filter(Boolean).length
    : bannedWordsCount;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "96vh",
        fontFamily: "sans-serif",
        padding: 8,
        position: "relative",
      }}
    >
      {/* Top Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          borderBottom: "1px solid #ddd",
          paddingBottom: 6,
          flexWrap: "wrap",
          gap: 6,
          position: "relative",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <strong>{session.username}</strong>
          <span
            style={{ fontSize: 11, padding: "2px 6px", borderRadius: 4, background: "#eee" }}
          >
            {session.role.toUpperCase()}
          </span>
          <button
            type="button"
            onClick={() => setOnlineDropdownOpen((v) => !v)}
            style={{
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 12,
              border: "1px solid #bbf7d0",
              background: "#f0fdf4",
              color: "#15803d",
              cursor: "pointer",
              fontWeight: "bold",
            }}
            title="Click to see who is online"
          >
            🟢 {onlineUsers.length} Online
          </button>
        </div>

        {/* Clickable Online Users Popover */}
        {onlineDropdownOpen && (
          <div
            style={{
              position: "absolute",
              top: "100%",
              left: 0,
              marginTop: 4,
              background: "#fff",
              border: "1px solid #d1d5db",
              borderRadius: 6,
              padding: "8px 12px",
              boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
              zIndex: 15,
              minWidth: 180,
              fontSize: 12,
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 6,
                borderBottom: "1px solid #eee",
                paddingBottom: 4,
              }}
            >
              <strong>Online Now ({onlineUsers.length})</strong>
              <button
                type="button"
                onClick={() => setOnlineDropdownOpen(false)}
                style={{ border: "none", background: "transparent", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            {onlineUsers.length === 0 ? (
              <div style={{ color: "#6b7280" }}>No users online</div>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 16 }}>
                {onlineUsers.map((u) => (
                  <li key={u} style={{ marginBottom: 2 }}>
                    {u}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div style={{ display: "flex", gap: 6 }}>
          {canMod && (
            <button onClick={openPanel} style={{ fontWeight: "bold" }}>
              Panel
            </button>
          )}
          <button onClick={handleChangeOwnPass}>Password</button>
          <button onClick={logout}>Log out</button>
        </div>
      </div>

      {/* Pinned Announcement Banner */}
      {announcement && (
        <div
          style={{
            backgroundColor: "#fef9c3",
            border: "1px solid #fde047",
            color: "#854d0e",
            padding: "6px 10px",
            borderRadius: 4,
            marginTop: 6,
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span>
            📌 <strong>Announcement:</strong> {announcement}
          </span>
          {canMod && (
            <button
              type="button"
              onClick={() => runAdminAction("set_announcement", undefined, { text: "" })}
              style={{
                border: "none",
                background: "transparent",
                color: "#854d0e",
                cursor: "pointer",
                fontSize: 11,
                textDecoration: "underline",
              }}
            >
              Unpin
            </button>
          )}
        </div>
      )}

      {/* Private Owner/Mod Overlay Panel */}
      {panelOpen && canMod && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: "#fff",
            zIndex: 20,
            padding: 12,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              borderBottom: "1px solid #ddd",
              paddingBottom: 8,
            }}
          >
            <strong>{isOwner ? "Owner Control Panel" : "Moderator Panel"}</strong>
            <button onClick={() => setPanelOpen(false)}>Close ✕</button>
          </div>

          {/* General Controls */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {isOwner ? (
              <button
                onClick={() =>
                  socket.send(JSON.stringify({ type: "toggle_whitelist", token: session.token }))
                }
              >
                Whitelist: {whitelist ? "ON" : "OFF"}
              </button>
            ) : (
              <span style={{ fontSize: 12, color: "#555" }}>
                Whitelist: <strong>{whitelist ? "ON" : "OFF"}</strong>
              </span>
            )}
            <button onClick={() => runAdminAction("toggle_block_links")}>
              Block Links: {blockLinks ? "ON" : "OFF"}
            </button>
            <button
              onClick={() => {
                if (confirm("Clear all chat messages for everyone?")) runAdminAction("clear_chat");
              }}
              style={{ color: "crimson" }}
            >
              Clear All Chat
            </button>
          </div>

          {/* Pinned Announcement Editor */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runAdminAction("set_announcement", undefined, { text: announcementDraft });
            }}
            style={{ display: "flex", gap: 6 }}
          >
            <input
              placeholder="Set pinned announcement banner..."
              value={announcementDraft}
              onChange={(e) => setAnnouncementDraft(e.target.value)}
              style={{ flex: 1, padding: 4 }}
            />
            <button type="submit">Pin</button>
            {announcement && (
              <button
                type="button"
                onClick={() => {
                  setAnnouncementDraft("");
                  runAdminAction("set_announcement", undefined, { text: "" });
                }}
              >
                Clear
              </button>
            )}
          </form>

          {/* Word Filter Editor (Owner-only, hidden by default) */}
          {isOwner ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  type="button"
                  onClick={() => setShowBannedWords((v) => !v)}
                  style={{ fontSize: 12 }}
                >
                  {showBannedWords ? "Hide Word Filter ▲" : "Edit Word Filter ▼"}
                </button>
                <span style={{ fontSize: 11, color: "#6b7280" }}>
                  (
                  {displayedBannedWordCount > 0
                    ? `${displayedBannedWordCount} blocked ${displayedBannedWordCount === 1 ? "word" : "words"} active`
                    : "No blocked words"}
                  )
                </span>
              </div>

              {showBannedWords && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAdminAction("set_banned_words", undefined, { words: bannedWordsDraft });
                    setShowBannedWords(false);
                    alert("Blocked words updated!");
                  }}
                  style={{ display: "flex", gap: 6 }}
                >
                  <input
                    type="text"
                    placeholder="Blocked words (comma-separated, supports * wildcards)..."
                    value={bannedWordsDraft}
                    onChange={(e) => setBannedWordsDraft(e.target.value)}
                    style={{ flex: 1, padding: 4 }}
                  />
                  <button type="submit">Save & Hide</button>
                </form>
              )}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: "#6b7280" }}>
              Word Filter:{" "}
              <strong>
                {displayedBannedWordCount > 0
                  ? `${displayedBannedWordCount} blocked ${displayedBannedWordCount === 1 ? "word" : "words"} active (Owner-managed)`
                  : "No blocked words (Owner-managed)"}
              </strong>
            </div>
          )}

          {/* Whitelist Add Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!wlInput.trim()) return;
              runAdminAction("add_wl", wlInput.trim());
              setWlInput("");
            }}
            style={{ display: "flex", gap: 6 }}
          >
            <input
              placeholder="Add username to whitelist..."
              value={wlInput}
              onChange={(e) => setWlInput(e.target.value)}
              style={{ flex: 1, padding: 4 }}
            />
            <button type="submit">Add to Whitelist</button>
          </form>

          {/* Users List (Sorted with Online Users at the Top) */}
          <div style={{ fontSize: 13 }}>
            <strong>
              Registered & Whitelisted Users ({sortedAdminUsers.length}) —{" "}
              <span style={{ color: "#16a34a" }}>{onlineCount} Online</span>
            </strong>
            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6 }}>
              {sortedAdminUsers.map((u) => {
                const isOnline = onlineSet.has(u.username.toLowerCase());
                const isMuted = (u.mutedUntil || 0) > Date.now();
                const isEditingThisTag = editingTagUser === u.username;

                return (
                  <div
                    key={u.username}
                    style={{
                      border: "1px solid #e5e7eb",
                      borderRadius: 6,
                      padding: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}
                      >
                        <span
                          title={isOnline ? "Online" : "Offline"}
                          style={{
                            width: 9,
                            height: 9,
                            borderRadius: "50%",
                            backgroundColor: isOnline ? "#22c55e" : "#9ca3af",
                            display: "inline-block",
                          }}
                        />
                        <strong>{u.username}</strong>
                        <span style={{ fontSize: 11, color: "#555" }}>
                          ({u.role.toUpperCase()})
                        </span>
                        {renderCustomTag(u.tagText, u.tagColor)}
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: "bold",
                            padding: "1px 5px",
                            borderRadius: 4,
                            backgroundColor: isOnline ? "#dcfce7" : "#f3f4f6",
                            color: isOnline ? "#15803d" : "#6b7280",
                          }}
                        >
                          {isOnline ? "ONLINE" : "OFFLINE"}
                        </span>
                        {isMuted && (
                          <span style={{ fontSize: 11, color: "#d97706", fontWeight: "bold" }}>
                            [MUTED]
                          </span>
                        )}
                        {u.banned && (
                          <span style={{ fontSize: 11, color: "crimson" }}>[BANNED]</span>
                        )}
                        {u.whitelisted && (
                          <span style={{ fontSize: 11, color: "green" }}>[WL]</span>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        {isOwner && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                isEditingThisTag ? setEditingTagUser(null) : openTagEditor(u)
                              }
                            >
                              {u.tagText ? "Edit Tag" : "Tag"}
                            </button>
                            <button
                              onClick={() => {
                                const newName = prompt(
                                  `Enter new username for ${u.username} (2-20 letters/numbers):`,
                                  u.username
                                );
                                if (newName && newName.trim() !== u.username) {
                                  runAdminAction("rename_user", u.username, {
                                    newName: newName.trim(),
                                  });
                                }
                              }}
                            >
                              Rename
                            </button>
                          </>
                        )}
                        {u.role !== "owner" && (
                          <>
                            {!u.whitelisted && (
                              <button onClick={() => runAdminAction("add_wl", u.username)}>
                                WL
                              </button>
                            )}
                            {isOwner && u.whitelisted && (
                              <button onClick={() => runAdminAction("remove_wl", u.username)}>
                                Un-WL
                              </button>
                            )}
                            {!(session.role === "mod" && u.role === "mod") && (
                              <>
                                {isMuted ? (
                                  <button
                                    onClick={() =>
                                      runAdminAction("mute_user", u.username, { minutes: 0 })
                                    }
                                  >
                                    Unmute
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      onClick={() =>
                                        runAdminAction("mute_user", u.username, { minutes: 5 })
                                      }
                                    >
                                      Mute 5m
                                    </button>
                                    <button
                                      onClick={() =>
                                        runAdminAction("mute_user", u.username, { minutes: 60 })
                                      }
                                    >
                                      Mute 1h
                                    </button>
                                  </>
                                )}
                              </>
                            )}
                            {isOwner && (
                              <>
                                <button onClick={() => runAdminAction("toggle_mod", u.username)}>
                                  {u.role === "mod" ? "Unmod" : "Make Mod"}
                                </button>
                                <button
                                  onClick={() => {
                                    const np = prompt(
                                      `Enter new password for ${u.username} (min 4 chars):`
                                    );
                                    if (np && np.length >= 4)
                                      runAdminAction("reset_pass", u.username, { newPass: np });
                                  }}
                                >
                                  Reset Pass
                                </button>
                              </>
                            )}
                            <button onClick={() => runAdminAction("toggle_ban", u.username)}>
                              {u.banned ? "Unban" : "Ban"}
                            </button>
                            {isOwner && (
                              <button
                                onClick={() => {
                                  if (confirm(`Delete account ${u.username}?`))
                                    runAdminAction("delete_user", u.username);
                                }}
                                style={{ color: "crimson" }}
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Inline Owner Custom Tag Editor */}
                    {isOwner && isEditingThisTag && (
                      <div
                        style={{
                          backgroundColor: "#f9fafb",
                          border: "1px solid #e5e7eb",
                          borderRadius: 4,
                          padding: 6,
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <input
                          placeholder="Tag name (e.g. VIP, OG)..."
                          maxLength={16}
                          value={tagTextDraft}
                          onChange={(e) => setTagTextDraft(e.target.value)}
                          style={{ padding: "3px 6px", fontSize: 12, width: 140 }}
                        />
                        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                          {(Object.keys(TAG_STYLES) as TagColor[]).map((c) => {
                            const s = TAG_STYLES[c];
                            const selected = tagColorDraft === c;
                            return (
                              <button
                                key={c}
                                type="button"
                                onClick={() => setTagColorDraft(c)}
                                title={s.label}
                                style={{
                                  width: 20,
                                  height: 20,
                                  borderRadius: "50%",
                                  backgroundColor: s.bg,
                                  border: selected
                                    ? `2px solid ${s.text}`
                                    : `1px solid ${s.border}`,
                                  cursor: "pointer",
                                  padding: 0,
                                  fontSize: 10,
                                  fontWeight: "bold",
                                  color: s.text,
                                }}
                              >
                                {selected ? "✓" : ""}
                              </button>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          onClick={() => saveCustomTag(u.username)}
                          style={{ fontSize: 12, fontWeight: "bold" }}
                        >
                          Save Tag
                        </button>
                        {u.tagText && (
                          <button
                            type="button"
                            onClick={() => {
                              runAdminAction("set_custom_tag", u.username, {
                                tagText: "",
                                tagColor: "blue",
                              });
                              setEditingTagUser(null);
                            }}
                            style={{ fontSize: 12, color: "crimson" }}
                          >
                            Remove
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditingTagUser(null)}
                          style={{ fontSize: 12 }}
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Messages Feed */}
      <div ref={chatContainerRef} style={{ flex: 1, overflowY: "auto", padding: "10px 0" }}>
        {messages.map((m) => (
          <div
            key={m.id}
            style={{
              marginBottom: 8,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 6,
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              {m.reply_user && m.reply_text && (
                <div
                  style={{
                    fontSize: 11,
                    color: "#6b7280",
                    borderLeft: "2px solid #cbd5e1",
                    paddingLeft: 6,
                    marginBottom: 2,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  ↩ <strong>{m.reply_user}:</strong> {m.reply_text}
                </div>
              )}
              <div>
                {m.role !== "member" && (
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: "bold",
                      color: m.role === "owner" ? "#b45309" : "#1d4ed8",
                      marginRight: 5,
                    }}
                  >
                    [{m.role.toUpperCase()}]
                  </span>
                )}
                {renderCustomTag(m.tag_text, m.tag_color)}
                <strong>{m.user}</strong>{" "}
                <span style={{ fontSize: 11, color: "#888", marginRight: 6 }}>
                  {formatTime(m.ts)}
                </span>
                <span>{m.text}</span>
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                onClick={() => setReplyingTo({ user: m.user, text: m.text })}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "#999",
                  cursor: "pointer",
                  fontSize: 12,
                }}
                title="Reply to message"
              >
                ↩
              </button>
              {canMod && (
                <button
                  onClick={() =>
                    socket.send(JSON.stringify({ type: "delete", token: session.token, id: m.id }))
                  }
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "#999",
                    cursor: "pointer",
                  }}
                  title="Delete message"
                >
                  ×
                </button>
              )}
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      {/* Live Typing Indicator */}
      {activeTypers.length > 0 && (
        <div style={{ fontSize: 11, color: "#6b7280", fontStyle: "italic", marginBottom: 4 }}>
          {activeTypers.length === 1
            ? `${activeTypers[0]} is typing...`
            : `${activeTypers.join(", ")} are typing...`}
        </div>
      )}

      {/* Reply Quote Preview Bar */}
      {replyingTo && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            backgroundColor: "#f3f4f6",
            borderLeft: "3px solid #3b82f6",
            padding: "4px 8px",
            marginBottom: 6,
            fontSize: 12,
            borderRadius: 3,
          }}
        >
          <span
            style={{
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              marginRight: 8,
            }}
          >
            Replying to <strong>{replyingTo.user}</strong>: {replyingTo.text}
          </span>
          <button
            type="button"
            onClick={() => setReplyingTo(null)}
            style={{
              border: "none",
              background: "transparent",
              cursor: "pointer",
              fontWeight: "bold",
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Client-side anti-spam / mute / filter warning banner */}
      {spamWarning && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            backgroundColor: "#fee2e2",
            color: "#b91c1c",
            border: "1px solid #fecaca",
            borderRadius: 4,
            padding: "6px 10px",
            marginBottom: 6,
            fontSize: 12,
          }}
        >
          <span>⚠️ {spamWarning}</span>
          <button
            type="button"
            onClick={() => setSpamWarning(null)}
            style={{
              border: "none",
              background: "transparent",
              color: "#b91c1c",
              cursor: "pointer",
              fontWeight: "bold",
              padding: "0 4px",
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Chat Input Form */}
      <form onSubmit={sendChat} style={{ display: "flex", gap: 6 }}>
        <input
          style={{ flex: 1, padding: 8 }}
          placeholder={replyingTo ? `Reply to ${replyingTo.user}...` : "Type a message..."}
          value={input}
          onChange={(e) => handleInputChange(e.target.value)}
        />
        <button type="submit">Send</button>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
