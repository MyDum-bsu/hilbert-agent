import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Image as ImageIcon,
  Mic,
  Play,
  Plus,
  Send,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Trash2,
  User,
  Users,
  CheckCircle2,
  XCircle,
} from "lucide-react";
import { Titlebar } from "./components/Titlebar";
import type {
  RoomMemoryState,
  SandboxAttachment,
  SandboxMessage,
  SandboxRoom,
  SandboxScenario,
  ScenarioResult,
} from "./types";

function defaultApiBase(): string {
  if (typeof window === "undefined") return "http://127.0.0.1:8749";
  const isTauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
  if (isTauri) return "http://127.0.0.1:8749";
  return "";
}

function renderInlineMarkdown(text: string): React.ReactNode {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/gu);
  return tokens.map((tok, i) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return (
        <strong key={i} className="font-semibold text-[#f3f1eb]">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code
          key={i}
          className="font-mono-tab text-[12px] px-1 py-0.5 rounded bg-white/[0.07] text-[#e8b86d]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    return <span key={i}>{tok}</span>;
  });
}

const ROLE_META: Record<
  SandboxRoom["role"],
  { readonly label: string; readonly tone: string }
> = {
  owner: { label: "OWNER", tone: "text-[#d49b4b] border-[#d49b4b]/30 bg-[#d49b4b]/10" },
  guest_dm: { label: "GUEST", tone: "text-[#98968f] border-white/10 bg-white/[0.04]" },
  group: { label: "GROUP", tone: "text-[#5ca37a] border-[#5ca37a]/30 bg-[#5ca37a]/10" },
};

export function App() {
  const [apiBase, setApiBase] = useState<string>(defaultApiBase);
  const [authToken, setAuthToken] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    const hash = window.location.hash;
    const match = /^#token=([^&]+)$/u.exec(hash);
    if (match) {
      const tok = decodeURIComponent(match[1]);
      try {
        window.sessionStorage.setItem("hilbert_sandbox_token", tok);
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {
        /* ignore storage restrictions */
      }
      return tok;
    }
    try {
      return window.sessionStorage.getItem("hilbert_sandbox_token") ?? "";
    } catch {
      return "";
    }
  });
  const [connected, setConnected] = useState(false);
  const [mode, setMode] = useState<"mock" | "live">("mock");
  const [liveAllowed, setLiveAllowed] = useState(false);
  const [rooms, setRooms] = useState<SandboxRoom[]>([]);
  const [scenarios, setScenarios] = useState<SandboxScenario[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>("owner_dm");
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"xray" | "memory" | "scenarios">("xray");

  const [draftText, setDraftText] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<SandboxAttachment[]>([]);
  const [groupSender, setGroupSender] = useState("@alice");
  const [sending, setSending] = useState(false);

  const [memory, setMemory] = useState<RoomMemoryState | null>(null);
  const [newRuleText, setNewRuleText] = useState("");
  const [coreDraft, setCoreDraft] = useState("");
  const [memoryStatus, setMemoryStatus] = useState<string | null>(null);

  const [scenarioResults, setScenarioResults] = useState<Record<string, ScenarioResult>>({});
  const [runningScenarios, setRunningScenarios] = useState(false);

  const [showNewRoom, setShowNewRoom] = useState(false);
  const [newRoomTitle, setNewRoomTitle] = useState("");
  const [newRoomRole, setNewRoomRole] = useState<"guest_dm" | "group">("guest_dm");

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const endpoint = useCallback(
    (path: string) => `${apiBase.replace(/\/+$/u, "")}${path}`,
    [apiBase],
  );

  const apiHeaders = useCallback(
    (json = false): Record<string, string> => ({
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(authToken.trim() ? { Authorization: `Bearer ${authToken.trim()}` } : {}),
    }),
    [authToken],
  );

  const handleAuthTokenChange = useCallback((nextToken: string) => {
    setAuthToken(nextToken);
    try {
      if (nextToken.trim()) window.sessionStorage.setItem("hilbert_sandbox_token", nextToken.trim());
      else window.sessionStorage.removeItem("hilbert_sandbox_token");
    } catch {
      /* ignore storage restrictions */
    }
  }, []);

  const loadState = useCallback(async () => {
    try {
      const res = await fetch(endpoint("/api/state"), { headers: apiHeaders(false) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        mode: "mock" | "live";
        liveAllowed?: boolean;
        rooms: SandboxRoom[];
        scenarios: SandboxScenario[];
      };
      setConnected(true);
      setMode(json.mode);
      setLiveAllowed(Boolean(json.liveAllowed));
      setRooms(json.rooms);
      setScenarios(json.scenarios);
    } catch {
      setConnected(false);
    }
  }, [endpoint, apiHeaders]);

  const loadMemory = useCallback(
    async (roomId: string) => {
      try {
        const res = await fetch(
          endpoint(`/api/rooms/${encodeURIComponent(roomId)}/memory`),
          { headers: apiHeaders(false) },
        );
        if (!res.ok) return;
        const json = (await res.json()) as { memory: RoomMemoryState };
        setMemory(json.memory);
        setCoreDraft(json.memory.coreText);
      } catch {
        /* ignore offline */
      }
    },
    [endpoint, apiHeaders],
  );

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useEffect(() => {
    if (activeRoomId) void loadMemory(activeRoomId);
  }, [activeRoomId, loadMemory]);

  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) ?? rooms[0] ?? null,
    [rooms, activeRoomId],
  );

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeRoom?.messages.length]);

  const activeXRay = useMemo(() => {
    if (!activeRoom) return null;
    if (selectedTurnId) {
      const found = activeRoom.messages.find((m) => m.xray?.turnId === selectedTurnId);
      if (found?.xray) return found.xray;
    }
    for (let i = activeRoom.messages.length - 1; i >= 0; i -= 1) {
      if (activeRoom.messages[i].xray) return activeRoom.messages[i].xray!;
    }
    return null;
  }, [activeRoom, selectedTurnId]);

  const handleToggleMode = async (next: "mock" | "live") => {
    if (next === "live" && !liveAllowed) return;
    try {
      const res = await fetch(endpoint("/api/mode"), {
        method: "POST",
        headers: apiHeaders(true),
        body: JSON.stringify({ mode: next }),
      });
      if (res.ok) {
        const data = (await res.json()) as { mode?: "mock" | "live" };
        if (data.mode === "mock" || data.mode === "live") setMode(data.mode);
      } else {
        await loadState();
      }
    } catch {
      await loadState();
    }
  };

  const handleSend = async (overrideText?: string) => {
    if (!activeRoom || sending) return;
    const text = (overrideText ?? draftText).trim();
    if (!text && pendingAttachments.length === 0) return;
    setSending(true);
    try {
      const isBot = activeRoom.role === "group" && groupSender.includes("(bot)");
      const res = await fetch(
        endpoint(`/api/rooms/${encodeURIComponent(activeRoom.id)}/messages`),
        {
          method: "POST",
          headers: apiHeaders(true),
          body: JSON.stringify({
            text,
            senderName: activeRoom.role === "group" ? groupSender.replace(" (bot)", "") : undefined,
            isBot,
            attachments: pendingAttachments.length ? pendingAttachments : undefined,
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as { reply?: SandboxMessage | null };
        if (overrideText === undefined) setDraftText("");
        setPendingAttachments([]);
        await loadState();
        await loadMemory(activeRoom.id);
        if (json.reply?.xray?.turnId) {
          setSelectedTurnId(json.reply.xray.turnId);
        }
      }
    } finally {
      setSending(false);
    }
  };

  const handleButtonAction = async (action: string, payload?: Record<string, unknown>) => {
    if (!activeRoom) return;
    await fetch(endpoint(`/api/rooms/${encodeURIComponent(activeRoom.id)}/callbacks`), {
      method: "POST",
      headers: apiHeaders(true),
      body: JSON.stringify({ action, payload }),
    });
    await loadState();
  };

  const handleFileAttach = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : undefined;
      const kind: SandboxAttachment["kind"] = file.type.startsWith("image/gif")
        ? "gif"
        : file.type.startsWith("image/")
          ? "image"
          : file.type.startsWith("audio/")
            ? "audio"
            : "file";
      setPendingAttachments((prev) => [
        ...prev,
        { kind, name: file.name, mimeType: file.type || "application/octet-stream", dataUrl },
      ]);
    };
    reader.readAsDataURL(file);
  };

  const attachSampleVoice = () => {
    setPendingAttachments((prev) => [
      ...prev,
      {
        kind: "audio",
        name: "voice-note.ogg",
        mimeType: "audio/ogg",
        transcript: "Голосовое: проверь, пожалуйста, статус фабрики и запомни правило отвечать короче.",
      },
    ]);
    if (!draftText) {
      setDraftText("Запомни правило: отвечай в 2 предложения максимум");
    }
  };

  const handleAddRule = async () => {
    if (!activeRoom || !memory || !newRuleText.trim()) return;
    const nextRules = [...memory.rules, newRuleText.trim()];
    const res = await fetch(
      endpoint(`/api/rooms/${encodeURIComponent(activeRoom.id)}/memory`),
      {
        method: "PUT",
        headers: apiHeaders(true),
        body: JSON.stringify({ rules: nextRules }),
      },
    );
    const json = (await res.json()) as { ok: boolean; error?: string };
    if (json.ok) {
      setNewRuleText("");
      setMemoryStatus("Правило сохранено — действует со следующего хода.");
      await loadMemory(activeRoom.id);
    } else {
      setMemoryStatus(`Отклонено: ${json.error ?? "конфликт"}`);
    }
  };

  const handleDeleteRule = async (idx: number) => {
    if (!activeRoom || !memory) return;
    const nextRules = memory.rules.filter((_, i) => i !== idx);
    await fetch(endpoint(`/api/rooms/${encodeURIComponent(activeRoom.id)}/memory`), {
      method: "PUT",
      headers: apiHeaders(true),
      body: JSON.stringify({ rules: nextRules }),
    });
    await loadMemory(activeRoom.id);
  };

  const handleSaveCore = async () => {
    if (!activeRoom) return;
    const res = await fetch(
      endpoint(`/api/rooms/${encodeURIComponent(activeRoom.id)}/memory`),
      {
        method: "PUT",
        headers: apiHeaders(true),
        body: JSON.stringify({ coreText: coreDraft }),
      },
    );
    if (res.ok) {
      setMemoryStatus("CORE.md обновлён для этого чата.");
      await loadMemory(activeRoom.id);
    }
  };

  const runScenarios = async (scenarioId?: string) => {
    setRunningScenarios(true);
    setInspectorTab("scenarios");
    try {
      const res = await fetch(endpoint("/api/scenarios/run"), {
        method: "POST",
        headers: apiHeaders(true),
        body: JSON.stringify(scenarioId ? { id: scenarioId } : {}),
      });
      if (res.ok) {
        const json = (await res.json()) as { results: ScenarioResult[] };
        setScenarioResults((prev) => {
          const next = { ...prev };
          for (const r of json.results) next[r.id] = r;
          return next;
        });
        await loadState();
        if (activeRoom) await loadMemory(activeRoom.id);
      }
    } finally {
      setRunningScenarios(false);
    }
  };

  const handleCreateRoom = async () => {
    if (!newRoomTitle.trim()) return;
    const res = await fetch(endpoint("/api/rooms"), {
      method: "POST",
      headers: apiHeaders(true),
      body: JSON.stringify({ title: newRoomTitle.trim(), role: newRoomRole }),
    });
    if (res.ok) {
      const json = (await res.json()) as { room: SandboxRoom };
      setNewRoomTitle("");
      setShowNewRoom(false);
      await loadState();
      setActiveRoomId(json.room.id);
    }
  };

  const passedCount = Object.values(scenarioResults).filter((r) => r.passed).length;
  const totalRunCount = Object.values(scenarioResults).length;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#151619] text-[#eceae4] overflow-hidden">
      <div className="grain-overlay" />
      <Titlebar
        connected={connected}
        mode={mode}
        liveAllowed={liveAllowed}
        onToggleMode={handleToggleMode}
        apiBase={apiBase}
        onApiBaseChange={setApiBase}
        authToken={authToken}
        onAuthTokenChange={handleAuthTokenChange}
      />

      <div className="flex-1 min-h-0 flex">
        {/* LEFT RAIL — Rooms & Suite */}
        <aside className="w-60 shrink-0 border-r border-white/[0.075] bg-[#141518] flex flex-col">
          <div className="px-3 pt-3 pb-2 flex items-center justify-between">
            <span className="text-[11px] font-mono-tab uppercase tracking-[0.06em] text-[#686660]">
              Чаты и роли
            </span>
            <button
              type="button"
              onClick={() => setShowNewRoom((v) => !v)}
              className="p-1 rounded text-[#98968f] hover:text-[#eceae4] hover:bg-white/[0.06] transition-colors"
              title="Добавить гостя или группу"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {showNewRoom && (
            <div className="mx-2.5 mb-2 p-2.5 rounded-lg plane-well space-y-2">
              <input
                value={newRoomTitle}
                onChange={(e) => setNewRoomTitle(e.target.value)}
                placeholder="Название чата / гостя"
                className="w-full bg-[#18191e] border border-white/10 rounded px-2 py-1 text-[12px] text-[#eceae4]"
              />
              <div className="flex items-center justify-between gap-1.5">
                <select
                  value={newRoomRole}
                  onChange={(e) => setNewRoomRole(e.target.value as "guest_dm" | "group")}
                  className="bg-[#18191e] border border-white/10 rounded px-2 py-1 text-[11px] text-[#98968f]"
                >
                  <option value="guest_dm">Гость (ЛС)</option>
                  <option value="group">Группа</option>
                </select>
                <button
                  type="button"
                  onClick={() => void handleCreateRoom()}
                  className="keycap-primary px-2.5 py-1 rounded text-[11px] font-medium"
                >
                  Создать
                </button>
              </div>
            </div>
          )}

          <nav className="flex-1 overflow-y-auto px-2 space-y-0.5">
            {rooms.map((room) => {
              const selected = room.id === activeRoom?.id;
              const meta = ROLE_META[room.role];
              return (
                <button
                  key={room.id}
                  type="button"
                  onClick={() => {
                    setActiveRoomId(room.id);
                    setSelectedTurnId(null);
                  }}
                  className={`w-full text-left px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 transition-colors ${
                    selected
                      ? "bg-[#22242b] text-[#eceae4] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                      : "text-[#98968f] hover:bg-white/[0.04] hover:text-[#eceae4]"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {room.role === "group" ? (
                      <Users className="w-3.5 h-3.5 shrink-0 text-[#5ca37a]" />
                    ) : (
                      <User
                        className={`w-3.5 h-3.5 shrink-0 ${
                          room.role === "owner" ? "text-[#d49b4b]" : "text-[#686660]"
                        }`}
                      />
                    )}
                    <span className="text-[12.5px] truncate">{room.title}</span>
                  </div>
                  <span
                    className={`shrink-0 text-[9.5px] font-mono-tab px-1.5 py-0.5 rounded border ${meta.tone}`}
                  >
                    {meta.label}
                  </span>
                </button>
              );
            })}
          </nav>

          <div className="p-2.5 border-t border-white/[0.075] space-y-2">
            <button
              type="button"
              disabled={runningScenarios || !connected}
              onClick={() => void runScenarios()}
              className="w-full keycap-primary rounded-lg py-2 px-3 flex items-center justify-center gap-2 text-[12px] font-medium disabled:opacity-45"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              {runningScenarios ? "Прогон сценариев…" : `Прогнать все (${scenarios.length})`}
            </button>
            {totalRunCount > 0 && (
              <div className="flex items-center justify-between px-1 text-[11px] font-mono-tab text-[#98968f]">
                <span>Результат</span>
                <span className={passedCount === totalRunCount ? "text-[#5ca37a]" : "text-[#c85f54]"}>
                  {passedCount}/{totalRunCount} PASS
                </span>
              </div>
            )}
          </div>
        </aside>

        {/* CENTER STAGE — Telegram Chat Simulator */}
        <main className="flex-1 min-w-0 flex flex-col bg-[#151619]">
          {activeRoom && (
            <div className="h-12 shrink-0 px-4 border-b border-white/[0.075] flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <h1 className="text-[14px] font-medium truncate">{activeRoom.title}</h1>
                <span className="text-[11px] font-mono-tab text-[#686660]">
                  chat:{activeRoom.chatId}
                </span>
              </div>
              {activeRoom.role === "group" && (
                <div className="flex items-center gap-1.5 text-[11px] text-[#98968f]">
                  <span>От имени:</span>
                  <select
                    value={groupSender}
                    onChange={(e) => setGroupSender(e.target.value)}
                    className="plane-well rounded px-2 py-1 text-[11px] font-mono-tab text-[#eceae4]"
                  >
                    <option value="@alice">@alice</option>
                    <option value="@bob">@bob</option>
                    <option value="@dmitry">@dmitry</option>
                    <option value="@peer_bot (bot)">@peer_bot (bot)</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* Transcript Well */}
          <div className="flex-1 min-h-0 overflow-y-auto px-5 pt-4 pb-8 space-y-3 bg-[#101114]/70">
            {!connected && (
              <div className="plane-card rounded-xl p-4 text-[13px] text-[#98968f]">
                Сервер песочницы не запущен на <span className="font-mono-tab text-[#eceae4]">{apiBase || "localhost:8749"}</span>.
                Запусти <span className="font-mono-tab text-[#d49b4b]">node scripts/sandbox/server.ts</span> и нажми повтор.
              </div>
            )}

            {activeRoom?.messages.map((msg) => {
              const isUser = msg.sender === "user";
              const isSystem = msg.sender === "system";
              const isSelected = Boolean(msg.xray && msg.xray.turnId === activeXRay?.turnId);

              if (isSystem) {
                return (
                  <div key={msg.id} className="flex justify-center">
                    <div className="px-3 py-1.5 rounded-full bg-white/[0.04] border border-white/[0.06] text-[11.5px] text-[#98968f] max-w-xl text-center">
                      {msg.text}
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                >
                  <div
                    onClick={() => {
                      if (msg.xray) {
                        setSelectedTurnId(msg.xray.turnId);
                        setInspectorTab("xray");
                      }
                    }}
                    className={`max-w-[76%] rounded-xl px-3.5 py-2.5 text-[13.5px] leading-[1.48] ${
                      isUser
                        ? "bg-[#252831] border border-white/[0.09] text-[#eceae4]"
                        : `plane-card text-[#eceae4] cursor-pointer ${
                            isSelected ? "ring-1 ring-[#d49b4b]/50" : ""
                          }`
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3 mb-1">
                      <span
                        className={`text-[11px] font-medium ${
                          isUser ? "text-[#98968f]" : "text-[#d49b4b]"
                        }`}
                      >
                        {msg.senderName}
                      </span>
                      <span className="text-[10px] font-mono-tab text-[#686660]">
                        {msg.createdAt.slice(11, 19)}
                        {msg.xray ? ` · ${msg.xray.wallMs}ms` : ""}
                      </span>
                    </div>

                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="mb-2 space-y-1.5">
                        {msg.attachments.map((att, idx) => (
                          <div
                            key={`${msg.id}-att-${idx}`}
                            className="plane-well rounded-lg p-2 text-[12px]"
                          >
                            {(att.kind === "image" || att.kind === "gif") &&
                            (att.dataUrl || att.url) ? (
                              <img
                                src={att.dataUrl ?? att.url}
                                alt={att.name}
                                className="max-h-52 rounded object-contain"
                              />
                            ) : (
                              <div className="flex items-center gap-2 text-[#98968f]">
                                <Mic className="w-3.5 h-3.5 text-[#d49b4b]" />
                                <span className="font-mono-tab text-[11px]">{att.name}</span>
                              </div>
                            )}
                            {att.transcript && (
                              <p className="mt-1 text-[11.5px] text-[#98968f] italic">
                                {att.transcript}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="whitespace-pre-wrap break-words">
                      {renderInlineMarkdown(msg.text)}
                    </div>

                    {msg.buttons && msg.buttons.length > 0 && (
                      <div className="mt-2.5 pt-2 border-t border-white/[0.07] flex flex-wrap gap-1.5">
                        {msg.buttons.map((btn) => (
                          <button
                            key={btn.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleButtonAction(btn.action, btn.payload);
                            }}
                            className={
                              btn.id === "send"
                                ? "keycap-primary px-3 py-1 rounded-md text-[12px] font-medium"
                                : "keycap px-3 py-1 rounded-md text-[12px] text-[#98968f]"
                            }
                          >
                            {btn.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            <div ref={chatEndRef} />
          </div>

          {/* Composer */}
          <div className="shrink-0 p-3 border-t border-white/[0.075] bg-[#151619]">
            {pendingAttachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {pendingAttachments.map((att, idx) => (
                  <span
                    key={`p-${idx}`}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md plane-well text-[11px] font-mono-tab text-[#98968f]"
                  >
                    {att.kind}: {att.name}
                    <button
                      type="button"
                      onClick={() =>
                        setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="text-[#686660] hover:text-[#c85f54]"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="flex items-end gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,audio/*"
                className="hidden"
                onChange={(e) => handleFileAttach(e.target.files)}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="keycap h-9 w-9 shrink-0 rounded-lg flex items-center justify-center text-[#98968f] hover:text-[#eceae4]"
                title="Прикрепить фото, GIF или аудио"
              >
                <ImageIcon className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={attachSampleVoice}
                className="keycap h-9 w-9 shrink-0 rounded-lg flex items-center justify-center text-[#98968f] hover:text-[#eceae4]"
                title="Тестовое голосовое сообщение"
              >
                <Mic className="w-4 h-4" />
              </button>
              <textarea
                rows={1}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  activeRoom?.role === "group"
                    ? "Напиши «Гильберт, ...» или обычное сообщение в фон группы…"
                    : "Напиши Гильберту: поиск, «запомни правило: ...», «закинь CTO задачу: ...»"
                }
                className="flex-1 plane-well rounded-lg px-3 py-2 text-[13px] text-[#eceae4] placeholder:text-[#686660] resize-none leading-5"
              />
              <button
                type="button"
                disabled={sending || !connected}
                onClick={() => void handleSend()}
                className="keycap-primary h-9 px-3.5 shrink-0 rounded-lg flex items-center gap-1.5 text-[12.5px] font-medium disabled:opacity-45"
              >
                <Send className="w-3.5 h-3.5" />
                Отправить
              </button>
            </div>
          </div>
        </main>

        {/* RIGHT INSPECTOR — X-Ray / Live Rules & Memory / Scenarios */}
        <aside className="w-[368px] shrink-0 border-l border-white/[0.075] bg-[#141518] flex flex-col">
          <div className="h-12 shrink-0 px-3 border-b border-white/[0.075] flex items-center gap-1">
            {(
              [
                ["xray", "X-Ray"],
                ["memory", "Правила и память"],
                ["scenarios", "Сценарии"],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => setInspectorTab(tabId)}
                className={`px-2.5 py-1.5 rounded-md text-[12px] transition-colors ${
                  inspectorTab === tabId
                    ? "bg-[#23262e] text-[#eceae4]"
                    : "text-[#686660] hover:text-[#98968f]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
            {inspectorTab === "xray" && (
              <>
                {!activeXRay ? (
                  <div className="plane-well rounded-lg p-3.5 text-[12px] text-[#686660]">
                    Отправь сообщение или прогони сценарий — здесь появится полный разбор хода: вызовы MCP, тулы, проверка изоляции и системный промпт.
                  </div>
                ) : (
                  <>
                    <div className="plane-card rounded-lg p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          {activeXRay.scopeAudit.isolated ? (
                            <ShieldCheck className="w-4 h-4 text-[#5ca37a]" />
                          ) : (
                            <ShieldAlert className="w-4 h-4 text-[#c85f54]" />
                          )}
                          <span className="text-[12px] font-medium">
                            {activeXRay.scopeAudit.isolated ? "Scope Isolated" : "Isolation Violation"}
                          </span>
                        </div>
                        <span className="font-mono-tab text-[11px] text-[#98968f]">
                          {activeXRay.wallMs}ms · {activeXRay.scopeId}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#98968f]">{activeXRay.scopeAudit.note}</p>
                    </div>

                    <div className="space-y-1.5">
                      <div className="text-[11px] font-mono-tab uppercase tracking-[0.06em] text-[#686660]">
                        Инструменты и MCP ({activeXRay.toolCalls.length})
                      </div>
                      {activeXRay.toolCalls.length === 0 ? (
                        <div className="plane-well rounded-lg p-2.5 text-[11.5px] text-[#686660]">
                          Вызовов инструментов не было.
                        </div>
                      ) : (
                        activeXRay.toolCalls.map((call, idx) => (
                          <div key={`${call.name}-${idx}`} className="plane-well rounded-lg p-2.5 space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono-tab text-[12px] text-[#eceae4]">
                                {call.name}
                              </span>
                              <div className="flex items-center gap-2 font-mono-tab text-[10.5px]">
                                <span
                                  className={
                                    !call.allowed
                                      ? "text-[#c85f54]"
                                      : call.ok
                                        ? "text-[#5ca37a]"
                                        : "text-[#d49b4b]"
                                  }
                                >
                                  {!call.allowed ? "BLOCKED" : call.ok ? "OK" : "ERR"}
                                </span>
                                <span className="text-[#686660]">{call.durationMs}ms</span>
                              </div>
                            </div>
                            <pre className="text-[10.5px] font-mono-tab text-[#98968f] overflow-x-auto max-h-28 whitespace-pre-wrap break-all">
                              {JSON.stringify(call.output, null, 2).slice(0, 600)}
                            </pre>
                          </div>
                        ))
                      )}
                    </div>

                    <details className="plane-well rounded-lg p-2.5">
                      <summary className="text-[11.5px] font-mono-tab text-[#98968f] cursor-pointer select-none">
                        Системный промпт · правил: {activeXRay.activeRules.length}
                      </summary>
                      <pre className="mt-2 text-[10.5px] font-mono-tab text-[#98968f] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
                        {activeXRay.systemPromptPreview}
                      </pre>
                    </details>
                  </>
                )}
              </>
            )}

            {inspectorTab === "memory" && memory && (
              <>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono-tab uppercase tracking-[0.06em] text-[#686660]">
                      Правила поведения ({memory.scopeId})
                    </span>
                    <Sparkles className="w-3.5 h-3.5 text-[#d49b4b]" />
                  </div>

                  <div className="space-y-1.5">
                    {memory.rules.length === 0 ? (
                      <div className="plane-well rounded-lg p-2.5 text-[12px] text-[#686660]">
                        Пока нет правил. Попроси в чате «Запомни правило: ...» или добавь ниже.
                      </div>
                    ) : (
                      memory.rules.map((rule, idx) => (
                        <div
                          key={`${idx}-${rule}`}
                          className="plane-well rounded-lg px-2.5 py-2 flex items-start justify-between gap-2 text-[12px]"
                        >
                          <span className="text-[#eceae4] leading-snug">{rule}</span>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRule(idx)}
                            className="text-[#686660] hover:text-[#c85f54] shrink-0 mt-0.5"
                            title="Удалить правило"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex gap-1.5">
                    <input
                      value={newRuleText}
                      onChange={(e) => setNewRuleText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleAddRule();
                      }}
                      placeholder="Новое правило стиля/поведения…"
                      className="flex-1 plane-well rounded-md px-2.5 py-1.5 text-[12px] text-[#eceae4]"
                    />
                    <button
                      type="button"
                      onClick={() => void handleAddRule()}
                      className="keycap px-2.5 py-1.5 rounded-md text-[12px] text-[#eceae4]"
                    >
                      +
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5 pt-2 border-t border-white/[0.075]">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono-tab uppercase tracking-[0.06em] text-[#686660]">
                      CORE.md (факты этого чата)
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleSaveCore()}
                      className="text-[11px] font-mono-tab text-[#d49b4b] hover:underline"
                    >
                      Сохранить
                    </button>
                  </div>
                  <textarea
                    rows={7}
                    value={coreDraft}
                    onChange={(e) => setCoreDraft(e.target.value)}
                    className="w-full plane-well rounded-lg p-2.5 text-[11.5px] font-mono-tab text-[#eceae4] resize-y"
                  />
                </div>

                {memoryStatus && (
                  <div className="text-[11.5px] text-[#98968f] px-1">{memoryStatus}</div>
                )}
              </>
            )}

            {inspectorTab === "scenarios" && (
              <div className="space-y-2">
                {scenarios.map((sc) => {
                  const res = scenarioResults[sc.id];
                  return (
                    <div key={sc.id} className="plane-card rounded-lg p-3 space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium text-[#eceae4] leading-snug">
                            {sc.title}
                          </div>
                          <div className="text-[11px] text-[#686660] mt-0.5">
                            {sc.roomId} · {sc.category}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={runningScenarios || !connected}
                          onClick={() => {
                            setActiveRoomId(sc.roomId);
                            void runScenarios(sc.id);
                          }}
                          className="keycap px-2 py-1 rounded text-[11px] text-[#eceae4] shrink-0"
                        >
                          Run
                        </button>
                      </div>
                      <p className="text-[11.5px] text-[#98968f]">{sc.description}</p>
                      {res && (
                        <div className="pt-1.5 border-t border-white/[0.06] flex items-center justify-between gap-2 text-[11px] font-mono-tab">
                          <span
                            className={`inline-flex items-center gap-1 ${
                              res.passed ? "text-[#5ca37a]" : "text-[#c85f54]"
                            }`}
                          >
                            {res.passed ? (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5" />
                            )}
                            {res.passed ? "PASS" : "FAIL"} · {res.wallMs}ms
                          </span>
                          <span className="text-[#686660] truncate">{res.detail}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
export default App;
