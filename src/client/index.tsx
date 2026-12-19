import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import usePartySocket from "partysocket/react";

type Role = "owner" | "mod" | "member";

interface ChatMsg {
  id: string;
  user: string;
  role: Role;
  text: string;
  ts: number;
}

interface Session {
  username: string;
  role: Role;
  token: string;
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
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const socket = usePartySocket({
    party: "chat",
    room: "main",
    onMessage(evt) {
      const data = JSON.parse(evt.data);
      if (data.type === "init") {
        setMessages(data.messages || []);
        setWhitelist(!!data.whitelist);
      } else if (data.type === "add") {
        setMessages((prev) => [...prev, data.message]);
      } else if (data.type === "delete") {
        setMessages((prev) => prev.filter((m) => m.id !== data.id));
      } else if (data.type === "whitelist") {
        setWhitelist(!!data.enabled);
      } else if (data.type === "error") {
        alert(data.message);
      }
    },
  });

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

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
    const nextSession = { username: data.username, role: data.role, token: data.token };
    setSession(nextSession);
    try {
      localStorage.setItem("cf_chat_session", JSON.stringify(nextSession));
    } catch {}
  }

  function sendChat(e: React.FormEvent) {
    e.preventDefault();
    if (!input.trim() || !session) return;
    socket.send(JSON.stringify({ type: "chat", token: session.token, text: input }));
    setInput("");
  }

  function logout() {
    setSession(null);
    try {
      localStorage.removeItem("cf_chat_session");
    } catch {}
  }

  if (!session) {
    return (
      <div style={{ maxWidth: 360, margin: "40px auto", fontFamily: "sans-serif", padding: 16 }}>
        <h3>{mode === "login" ? "Sign In to Chat" : "Create Chat Account"}</h3>
        <form onSubmit={handleAuth} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <input placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} required />
          <input type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          {authError && <div style={{ color: "crimson", fontSize: 13 }}>{authError}</div>}
          <button type="submit">{mode === "login" ? "Sign In" : "Register"}</button>
        </form>
        <p style={{ fontSize: 13, marginTop: 12 }}>
          {mode === "login" ? "Need an account? " : "Already have an account? "}
          <a href="#" onClick={(e) => { e.preventDefault(); setMode(mode === "login" ? "register" : "login"); }}>
            {mode === "login" ? "Register" : "Sign In"}
          </a>
        </p>
      </div>
    );
  }

  const canMod = session.role === "owner" || session.role === "mod";

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "96vh", fontFamily: "sans-serif", padding: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #ddd", paddingBottom: 6 }}>
        <div>
          <strong>{session.username}</strong>{" "}
          <span style={{ fontSize: 11, padding: "2px 6px", borderRadius: 4, background: "#eee" }}>
            {session.role.toUpperCase()}
          </span>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {session.role === "owner" && (
            <button onClick={() => socket.send(JSON.stringify({ type: "toggle_whitelist", token: session.token }))}>
              Whitelist: {whitelist ? "ON" : "OFF"}
            </button>
          )}
          <button onClick={logout}>Log out</button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: "10px 0" }}>
        {messages.map((m) => (
          <div key={m.id} style={{ marginBottom: 8, display: "flex", justifyContent: "space-between" }}>
            <div>
              {m.role !== "member" && (
                <span style={{ fontSize: 10, fontWeight: "bold", color: m.role === "owner" ? "#b45309" : "#1d4ed8", marginRight: 5 }}>
                  [{m.role.toUpperCase()}]
                </span>
              )}
              <strong>{m.user}:</strong> <span>{m.text}</span>
            </div>
            {canMod && (
              <button
                onClick={() => socket.send(JSON.stringify({ type: "delete", token: session.token, id: m.id }))}
                style={{ border: "none", background: "transparent", color: "#999", cursor: "pointer" }}
                title="Delete message"
              >
                ×
              </button>
            )}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      <form onSubmit={sendChat} style={{ display: "flex", gap: 6 }}>
        <input
          style={{ flex: 1, padding: 8 }}
          placeholder={session.role === "owner" ? "Message or /mod, /ban, /wl <user>..." : "Type a message..."}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button type="submit">Send</button>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
