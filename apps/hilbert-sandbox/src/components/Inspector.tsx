import { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Play,
  Plus,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import type {
  Api,
  InspectTab,
  LiveState,
  RoomMemoryState,
  SandboxRoom,
  SandboxTurnXRay,
  Selection,
} from "../types";
import { roomName, time } from "./Sidebar";

const tabs = {
  feed: "Поток",
  xray: "X-Ray хода",
  memory: "Память",
  scenarios: "Сценарии",
} as const;
function Json({ value }: { value: unknown }) {
  return <pre>{JSON.stringify(value, null, 2)}</pre>;
}

function Memory({
  room,
  revision,
  api,
}: {
  room: SandboxRoom;
  revision?: number;
  api: Api;
}) {
  const [memory, setMemory] = useState<RoomMemoryState>();
  const [rule, setRule] = useState("");
  const [core, setCore] = useState<string>();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/rooms/" + room.id + "/memory";
  useEffect(() => {
    let active = true;
    api<{ memory: RoomMemoryState }>(path)
      .then((data) => {
        if (active) setMemory(data.memory);
      })
      .catch((e) => {
        if (active) setStatus(e.message);
      });
    return () => {
      active = false;
    };
  }, [api, path, revision]);
  const save = async (patch: Partial<RoomMemoryState>) => {
    if (!memory || busy) return;
    setBusy(true);
    setStatus("");
    try {
      await api(path, patch, "PUT");
      if (patch.rules) setRule("");
      if (patch.coreText !== undefined) setCore(undefined);
      setStatus("Сохранено");
    } catch (err) {
      setStatus(String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sheet">
      <h3>{roomName(room)}</h3>
      {memory && (
        <>
          <code>{memory.scopeId}</code>
          <h3>rules.md</h3>
          {memory.rules.map((r, i) => (
            <div key={r} className="rule flex items-center gap-2">
              <span className="grow">{r}</span>
              <button
                className="icon"
                disabled={busy}
                title="Удалить правило"
                onClick={() =>
                  void save({ rules: memory.rules.filter((_, n) => n !== i) })
                }
              >
                <Trash2 />
              </button>
            </div>
          ))}
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              void save({ rules: [...memory.rules, rule] });
            }}
          >
            <input
              className="min-w-0 grow"
              value={rule}
              onChange={(e) => setRule(e.target.value)}
              placeholder="Новое правило"
            />
            <button
              className="icon"
              title="Добавить правило"
              disabled={!rule.trim() || busy}
            >
              <Plus />
            </button>
          </form>
          <h3>CORE.md</h3>
          <textarea
            rows={8}
            maxLength={3500}
            value={core ?? memory.coreText}
            onChange={(e) => setCore(e.target.value)}
          />
          <button
            className="action"
            disabled={core === undefined || busy}
            onClick={() => void save({ coreText: core })}
          >
            Сохранить CORE.md
          </button>
        </>
      )}
      <div
        className={status === "Сохранено" ? "active-text" : "error"}
        role="status"
      >
        {status}
      </div>
    </div>
  );
}

function XRay({ x }: { x: SandboxTurnXRay }) {
  const decision =
    x.decision === "admitted"
      ? "admitted"
      : x.decision === "skipped_no_trigger"
        ? "skipped"
        : "blocked";
  return (
    <div className="sheet">
      <div className="flex gap-2 items-center">
        <span className={"status " + decision}>{decision.toUpperCase()}</span>
        {x.mode === "mock" ? "SIM" : "LIVE"} · {x.wallMs} мс
      </div>
      {x.skipReason && <p className="mt-3">{x.skipReason}</p>}
      <h3>Контекст</h3>
      <code>{x.scopeId}</code>
      {x.role === "group" && " · буфер " + x.groupBufferCount + "/20"}
      <p className="muted">{x.vaultPath}</p>
      <p className={x.scopeAudit.isolated ? "muted" : "error"}>
        {x.scopeAudit.note}
      </p>
      <h3>rules.md · {x.activeRules.length}</h3>
      {x.activeRules.length
        ? x.activeRules.map((r) => <p key={r}>• {r}</p>)
        : "Правил нет"}
      <h3>Доступные инструменты</h3>
      <code>{x.allowedTools.join(", ")}</code>
      <h3>Вызовы · {x.toolCalls.length}</h3>
      {x.toolCalls.map((call, i) => (
        <details className="tool" key={i}>
          <summary>
            <ChevronRight size={15} />
            {call.name} · {call.durationMs} мс{" "}
            <span className={"status " + (call.ok ? "ok" : "error")}>
              {!call.allowed ? "BLOCKED" : call.ok ? "OK" : "ERROR"}
            </span>
          </summary>
          Аргументы
          <Json value={call.args} />
          Результат
          <Json value={call.output} />
        </details>
      ))}
      <h3>Системный промпт</h3>
      {x.systemPromptPreview ? (
        <pre>{x.systemPromptPreview}</pre>
      ) : (
        "Ход остановлен до сборки промпта."
      )}
    </div>
  );
}

export function Inspector({
  state,
  api,
  selection,
  tab,
  setTab,
  choose,
  close,
  status,
  settings,
}: {
  state: LiveState;
  api: Api;
  selection: Selection;
  tab: InspectTab;
  setTab: (tab: InspectTab) => void;
  choose: (selection: Selection) => void;
  close?: () => void;
  status: string;
  settings: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const room =
    state.rooms.find((r) => r.id === selection.roomId) ?? state.rooms[0];
  const turns = (room?.messages ?? []).filter((m) => m.xray).reverse();
  const current = selection.turnId
    ? turns.find((m) => m.xray?.turnId === selection.turnId)
    : turns[0];
  const events = state.events
    .filter((e) => !filter || e.roomId === filter)
    .reverse();
  const run = async (id?: string) => {
    setBusy(true);
    setError("");
    try {
      await api("/scenarios/run", { id });
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <aside
      className={"inspector flex flex-col " + (close ? "dock" : "standalone")}
    >
      <div className="top flex items-center gap-2 px-3">
        <strong className="grow">Live Inspector</strong>
        <span className={status ? "error" : "active-text"}>
          {status || (room && state.activity[room.id]) || "В сети"}
        </span>
        {!close && (
          <button className="icon" title="Настройки" onClick={settings}>
            <Settings2 />
          </button>
        )}
        {close && (
          <button className="icon" title="Закрыть инспектор" onClick={close}>
            <X />
          </button>
        )}
      </div>
      <nav>
        {(Object.keys(tabs) as InspectTab[]).map((t) => (
          <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
            {tabs[t]}
          </button>
        ))}
      </nav>
      {error && <p className="error p-2">{error}</p>}
      {tab === "feed" ? (
        <>
          <div className="tools flex items-center justify-between gap-2">
            <select
              aria-label="Фильтр чатов"
              className="min-w-0"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">Все чаты</option>
              {state.rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {roomName(r)}
                </option>
              ))}
            </select>
            <button
              disabled={!state.events.length}
              onClick={() =>
                void api("/events/clear", {}).catch((e) => setError(e.message))
              }
            >
              Очистить
            </button>
          </div>
          <div className="feed overflow-y-auto grow">
            {!events.length && (
              <p className="muted text-center p-8">
                Здесь появятся события чата
              </p>
            )}
            {events.map((e) => (
              <article key={e.id} className={e.status}>
                <div className="flex gap-2 items-center flex-wrap">
                  <b>{e.stage.toUpperCase()}</b>
                  <span className={"status " + e.status}>
                    {e.status.toUpperCase()}
                  </span>
                  <time className="ml-auto">
                    {new Date(e.ts).toLocaleTimeString("ru")}.
                    {e.ts.slice(20, 23)} · +{e.wallMs} мс
                  </time>
                </div>
                <button
                  className="event-link"
                  onClick={() => {
                    choose({ roomId: e.roomId, turnId: e.turnId });
                    setTab("xray");
                  }}
                >
                  {e.roomTitle} · {e.title}
                </button>
                <details>
                  <summary>
                    <ChevronRight size={14} />
                    {e.detail}
                  </summary>
                  <Json value={e} />
                </details>
              </article>
            ))}
          </div>
        </>
      ) : tab === "scenarios" ? (
        <div className="sheet overflow-y-auto">
          <button className="action" disabled={busy} onClick={() => void run()}>
            Запустить все ({state.scenarios.length})
          </button>
          {state.scenarios.map((s) => {
            const result = state.results[s.id];
            return (
              <section key={s.id} className="scenario">
                <div className="flex items-center gap-2">
                  <strong className="grow">{s.title}</strong>
                  <button
                    title="Запустить"
                    className="icon"
                    disabled={busy}
                    onClick={() => void run(s.id)}
                  >
                    <Play />
                  </button>
                </div>
                {result ? (
                  <>
                    <span
                      className={"status " + (result.passed ? "ok" : "error")}
                    >
                      {result.passed ? <Check size={14} /> : <X size={14} />}
                      {result.passed ? "PASS" : "FAIL"} · {result.wallMs} мс
                    </span>
                    <div className="muted">{result.detail}</div>
                  </>
                ) : s.id in state.results ? (
                  "Выполняется…"
                ) : (
                  <div className="muted">{s.prompt}</div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        room && (
          <>
            <div className="tools flex gap-2">
              <select
                aria-label="Текущий чат"
                className="min-w-0 flex-1"
                value={room.id}
                onChange={(e) => choose({ roomId: e.target.value })}
              >
                {state.rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {roomName(r)}
                  </option>
                ))}
              </select>
              {tab === "xray" && (
                <select
                  aria-label="Ход"
                  className="min-w-0 flex-1"
                  value={selection.turnId ?? ""}
                  onChange={(e) =>
                    choose({
                      roomId: room.id,
                      turnId: e.target.value || undefined,
                    })
                  }
                >
                  <option value="">Последний ход</option>
                  {turns.map((m) => (
                    <option key={m.id} value={m.xray?.turnId}>
                      {time(m.createdAt)} ·{" "}
                      {(m.originalText || m.text).slice(0, 55)}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div
              key={tab + room.id + (tab === "xray" ? current?.id : "")}
              className="overflow-y-auto grow"
            >
              {tab === "memory" ? (
                <Memory
                  room={room}
                  revision={state.revisions[room.id]}
                  api={api}
                />
              ) : current?.xray ? (
                <XRay x={current.xray} />
              ) : (
                <p className="muted p-6">Нет данных хода</p>
              )}
            </div>
          </>
        )
      )}
    </aside>
  );
}
