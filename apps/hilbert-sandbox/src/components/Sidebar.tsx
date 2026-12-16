import { useState } from "react";
import {
  CheckCheck,
  Crown,
  Menu,
  Plus,
  Search,
  Trash2,
  UserRound,
  Users,
  X,
} from "lucide-react";
import type { Api, Connection, LiveState, SandboxRoom } from "../types";

export const roomName = (r: SandboxRoom) =>
  r.title.replace(/ · (Группа|ЛС \((Owner|Гость)\))$/, "");
export const time = (stamp: string) =>
  new Date(stamp).toLocaleTimeString("ru", {
    hour: "2-digit",
    minute: "2-digit",
  });
export function Avatar({ name, size = 46 }: { name: string; size?: number }) {
  const clean = name.replace(/^@/, "");
  const initials = clean
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
  const colors: Record<string, number> = {
    Дмитрий: 0,
    Алиса: 1,
    alice: 1,
    Боб: 2,
    bob: 2,
    "AI Lab": 3,
    Гильберт: 4,
  };
  return (
    <span
      aria-hidden
      className={"avatar tone" + (colors[clean] ?? clean.length % 5)}
      style={{ width: size, height: size, fontSize: size * 0.4 }}
    >
      {initials}
    </span>
  );
}
export interface SettingsProps {
  connection: Connection;
  configure: (c: Connection) => void;
  state: LiveState;
  api: Api;
  room?: SandboxRoom;
  close: () => void;
  status: string;
}
export function Settings({
  connection,
  configure,
  state,
  api,
  room,
  close,
  status,
}: SettingsProps) {
  const [base, setBase] = useState(connection.base);
  const [token, setToken] = useState(connection.token);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="overlay" onClick={close}>
      <section className="popover" onClick={(e) => e.stopPropagation()}>
        <h2>
          Настройки{" "}
          <button className="icon" title="Закрыть" onClick={close}>
            <X />
          </button>
        </h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (base && !/^https?:\/\/[^/?#@\s]+\/?$/i.test(base)) {
              setError("Укажите адрес HTTP(S) без пути");
              return;
            }
            configure({
              base: base.trim().replace(/\/$/, ""),
              token: token.trim(),
            });
            close();
          }}
        >
          <label>
            Адрес API
            <input
              type="url"
              placeholder={location.origin}
              value={base}
              onChange={(e) => {
                setBase(e.target.value);
                setToken("");
              }}
            />
          </label>
          <label>
            Bearer-токен
            <input
              type="password"
              autoComplete="off"
              placeholder="На время сеанса"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
          <button className="action w-full">Подключиться</button>
        </form>
        {status ? (
          <p className="error">{status}</p>
        ) : (
          <>
            <div className="flex items-center gap-2 my-3">
              <span className="grow">Режим</span>
              {(["mock", "live"] as const).map((mode) => (
                <button
                  key={mode}
                  className="chip"
                  aria-pressed={state.mode === mode}
                  disabled={mode === "live" && !state.liveAllowed}
                  onClick={() =>
                    void api("/mode", { mode }).catch((e) =>
                      setError(e.message),
                    )
                  }
                >
                  {mode === "mock" ? "SIM" : "LIVE"}
                </button>
              ))}
            </div>
            <p className="muted">
              {state.liveAllowed
                ? "LIVE использует внешние сервисы."
                : "LIVE заблокирован на сервере."}
            </p>
            {room && (
              <button
                className="danger flex gap-2 items-center mt-4"
                onClick={() => {
                  if (!confirm) return setConfirm(true);
                  void api("/rooms/" + room.id + "/clear", {})
                    .then(close)
                    .catch((e) => setError(e.message));
                }}
              >
                <Trash2 size={17} />
                {confirm ? "Удалить сообщения и буфер?" : "Очистить чат"}
              </button>
            )}
          </>
        )}
        {error && <p className="error">{error}</p>}
      </section>
    </div>
  );
}

export function Sidebar({
  state,
  room,
  api,
  select,
  settings,
  status,
}: Pick<SettingsProps, "state" | "room" | "api" | "status"> & {
  select: (id: string) => void;
  settings: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("Все");
  const [creating, setCreating] = useState(false);
  const [role, setRole] = useState<"group" | "guest_dm">("guest_dm");
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const rooms = state.rooms
    .filter(
      (r) =>
        (filter === "Все" || (r.role === "group") === (filter === "Группы")) &&
        r.title.toLowerCase().includes(query.toLowerCase().trim()),
    )
    .sort((a, b) =>
      (b.messages.at(-1)?.createdAt ?? "").localeCompare(
        a.messages.at(-1)?.createdAt ?? "",
      ),
    );
  return (
    <aside className="sidebar flex flex-col relative">
      <div className="top flex items-center gap-2 px-3">
        <button className="icon" title="Настройки" onClick={settings}>
          <Menu />
        </button>
        <label className="search flex items-center gap-2 min-w-0 grow">
          <Search size={16} />
          <input
            className="min-w-0 grow"
            type="search"
            placeholder="Поиск"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      <nav>
        {["Все", "Личные", "Группы"].map((f) => (
          <button
            key={f}
            aria-pressed={f === filter}
            onClick={() => setFilter(f)}
          >
            {f}
          </button>
        ))}
      </nav>
      {status && (
        <button className="error p-2" onClick={settings}>
          {status} · Настройки
        </button>
      )}
      <div className="grow overflow-y-auto pb-20">
        {rooms.map((r) => {
          const msg = r.messages.at(-1);
          const Role =
            r.role === "group" ? Users : r.role === "owner" ? Crown : UserRound;
          const activity = state.activity[r.id];
          return (
            <button
              key={r.id}
              className="chat-row flex items-center text-left w-full gap-3"
              aria-current={room?.id === r.id}
              onClick={() => select(r.id)}
            >
              <Avatar name={roomName(r)} />
              <span className="min-w-0 grow">
                <span className="flex items-center gap-1">
                  <Role
                    aria-label={
                      r.role === "group"
                        ? "Группа"
                        : r.role === "owner"
                          ? "Owner"
                          : "Гость"
                    }
                    size={14}
                  />
                  <strong className="truncate grow">{roomName(r)}</strong>
                  {msg?.sender === "user" &&
                    (r.role !== "group" || msg.senderName === "Дмитрий") && (
                      <CheckCheck size={16} />
                    )}
                  {msg && <time>{time(msg.createdAt)}</time>}
                </span>
                <span
                  className={
                    "preview truncate block " + (activity ? "active-text" : "")
                  }
                >
                  {activity ||
                    (msg
                      ? (r.role === "group" && msg.sender !== "system"
                          ? msg.senderName + ": "
                          : "") + (msg.text || msg.attachments?.[0]?.name)
                      : "Нет сообщений")}
                </span>
              </span>
            </button>
          );
        })}
        {!rooms.length && !status && (
          <p className="muted p-6 text-center">Чаты не найдены</p>
        )}
      </div>
      <button
        className="fab"
        title="Новый чат"
        disabled={!!status}
        onClick={() => setCreating(true)}
      >
        <Plus size={27} />
      </button>
      {creating && (
        <div className="overlay" onClick={() => setCreating(false)}>
          <form
            className="popover"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const res = await api<{ room: SandboxRoom }>("/rooms", {
                  role,
                  title,
                });
                setFilter("Все");
                setQuery("");
                select(res.room.id);
                setTitle("");
                setCreating(false);
              } catch (err) {
                setError(String(err));
              }
            }}
          >
            <h2>
              Новый чат
              <button
                type="button"
                className="icon"
                title="Закрыть"
                onClick={() => setCreating(false)}
              >
                <X />
              </button>
            </h2>
            <div className="flex gap-2">
              {(["guest_dm", "group"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  className="chip"
                  aria-pressed={role === r}
                  onClick={() => setRole(r)}
                >
                  {r === "group" ? "Группа" : "Личный · гость"}
                </button>
              ))}
            </div>
            <input
              autoFocus
              placeholder={role === "group" ? "Название группы" : "Имя гостя"}
              maxLength={64}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button className="action w-full" disabled={!title.trim()}>
              Создать
            </button>
            {error && <p className="error">{error}</p>}
          </form>
        </div>
      )}
    </aside>
  );
}
