import { describe } from "../live";
import { editMemory, memoryPatch, type MemoryDraft } from "../memoryDraft";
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
  const [draft, setDraft] = useState<MemoryDraft>();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/rooms/" + room.id + "/memory";
  useEffect(() => {
    let active = true;
    void api<{ memory: RoomMemoryState }>(path)
      .then((data) => {
        if (active) setMemory(data.memory);
      })
      .catch((err) => {
        if (active) setStatus(describe(err));
      });
    return () => {
      active = false;
    };
  }, [api, path, revision]);
  if (!memory) return <p className="sheet">{status || "Загрузка…"}</p>;
  const current = draft ?? editMemory(memory);
  const dirty = !!draft;
  const changed =
    dirty &&
    (memory.coreVersion !== current.draftBaseCoreVersion ||
      memory.rulesVersion !== current.draftBaseRulesVersion);
  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setStatus("");
    try {
      const data = await api<{ memory: RoomMemoryState }>(
        path,
        memoryPatch(draft),
        "PUT",
      );
      setMemory(data.memory);
      setDraft(undefined);
      setStatus("Сохранено");
    } catch (err) {
      setStatus(describe(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="sheet">
      <h3>{roomName(room)}</h3>
      {changed && (
        <p className="muted" role="status">
          Обновлено агентом
        </p>
      )}
      <h3>Правила</h3>
      {current.rules.map((rule, i) => (
        <div key={i} className="rule flex items-center gap-2">
          <input
            className="min-w-0 grow"
            aria-label={"Правило " + (i + 1)}
            disabled={busy}
            value={rule}
            maxLength={280}
            onChange={(e) => {
              setStatus("");
              setDraft({
                ...current,
                rules: current.rules.map((r, n) =>
                  i === n ? e.target.value : r,
                ),
              });
            }}
          />
          <button
            className="icon"
            disabled={busy}
            title="Удалить правило"
            onClick={() =>
              setDraft({
                ...current,
                rules: current.rules.filter((_, n) => n !== i),
              })
            }
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <button
        className="chip flex gap-1"
        disabled={busy || current.rules.length >= 30}
        onClick={() => setDraft({ ...current, rules: [...current.rules, ""] })}
      >
        <Plus size={16} />
        Добавить правило
      </button>
      <h3>Память</h3>
      <textarea
        rows={8}
        aria-label="Память"
        disabled={busy}
        maxLength={3500}
        value={current.coreText}
        onChange={(e) => {
          setStatus("");
          setDraft({ ...current, coreText: e.target.value });
        }}
      />
      <div className="flex gap-2 items-center">
        <button
          className="action"
          disabled={!dirty || busy || current.rules.some((r) => !r.trim())}
          onClick={() => void save()}
        >
          Сохранить
        </button>
        {dirty && (
          <button
            className="chip"
            disabled={busy}
            onClick={() => {
              setStatus("");
              setDraft(undefined);
            }}
          >
            Сбросить правки
          </button>
        )}
      </div>
      <p
        className={status === "Сохранено" ? "active-text" : "error"}
        role="status"
      >
        {status}
      </p>
    </section>
  );
}

function XRay({ x }: { x: SandboxTurnXRay }) {
  return (
    <div className="sheet">
      <h3>Ответ за {x.wallMs} мс</h3>
      <p className={x.scopeAudit.isolated ? "muted" : "error"}>
        {x.scopeAudit.note}
      </p>
      <h3>Правила</h3>
      {x.activeRules.length
        ? x.activeRules.map((r) => <p key={r}>• {r}</p>)
        : "Правил нет"}
      <h3>Вызовы</h3>
      {x.toolCalls.map((call, i) => (
        <details className="tool" key={i}>
          <summary>
            <ChevronRight size={15} />
            {call.name} · {call.durationMs} мс{" "}
            <span className={"status " + (call.ok ? "ok" : "error")}>
              {call.ok ? "Успешно" : "Ошибка"}
            </span>
          </summary>
          <Json value={call.output} />
        </details>
      ))}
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
      setError(describe(err));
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
          {status ||
            (room && state.activeOpsByRoom[room.id]?.statusText) ||
            "В сети"}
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
                void api("/events/clear", {}).catch((e) =>
                  setError(describe(e)),
                )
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
