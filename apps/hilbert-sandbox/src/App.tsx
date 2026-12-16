import { useEffect, useEffectEvent, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  desktop,
  standalone,
  openInspector,
  popup,
  Titlebar,
} from "./components/Titlebar";
import { Sidebar, Settings } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { initialDraft, type Draft } from "./components/Composer";
import { Inspector } from "./components/Inspector";
import { useLive } from "./live";
import type { Connection, InspectTab, Selection } from "./types";

const tokenKey = "hilbert_sandbox_token";
const token = new URLSearchParams(location.hash.slice(1)).get("token");
if (token) {
  sessionStorage.setItem(tokenKey, token);
  history.replaceState(null, "", location.pathname + location.search);
}
type Sync = { connection: Connection; day: boolean; selection: Selection };
const ready = "hilbertbox-ready";
const sync = "hilbertbox-sync";

// Only share the session with our own inspector. Keep Bearer tokens out of localStorage.
function useInspectorSync(data: Sync, receive: (data: Sync) => void) {
  const onSync = useEffectEvent(receive);
  useEffect(() => {
    if (desktop) {
      const send = () => void emitTo("inspector", sync, data);
      const unsubscribe = standalone
        ? listen<Sync>(sync, (e) => onSync(e.payload))
        : listen(ready, send);
      void unsubscribe.then(() =>
        standalone ? emitTo("main", ready) : send(),
      );
      return () => {
        void unsubscribe.then((fn) => fn());
      };
    }
    const send = () =>
      popup?.postMessage({ type: sync, data }, location.origin);
    const handle = (e: MessageEvent) => {
      if (e.origin !== location.origin) return;
      if (
        standalone &&
        window.opener &&
        e.source === window.opener &&
        e.data?.type === sync
      )
        onSync(e.data.data);
      if (!standalone && popup && e.source === popup && e.data?.type === ready)
        send();
    };
    window.addEventListener("message", handle);
    if (standalone)
      window.opener?.postMessage({ type: ready }, location.origin);
    else send();
    return () => window.removeEventListener("message", handle);
  }, [
    standalone ? null : data.connection,
    standalone ? null : data.day,
    standalone ? null : data.selection,
  ]);
}

export default function App() {
  const [connection, setConnection] = useState<Connection>(() => ({
    base:
      sessionStorage.getItem("sandbox-api") ??
      (desktop ? "http://127.0.0.1:8749" : ""),
    token: sessionStorage.getItem(tokenKey) ?? "",
  }));
  const [day, setDay] = useState(
    localStorage.getItem("hilbert-theme") === "day",
  );
  const [selection, choose] = useState<Selection>({ roomId: "group_lab" });
  const [docked, setDocked] = useState(false);
  const [settings, setSettings] = useState(false);
  const [list, setList] = useState(false);
  const [tab, setTab] = useState<InspectTab>("feed");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [problem, setProblem] = useState("");
  const { state, status, api } = useLive(connection);
  const room =
    state.rooms.find((r) => r.id === selection.roomId) ?? state.rooms[0];
  const configure = (c: Connection) => {
    sessionStorage.setItem("sandbox-api", c.base);
    sessionStorage.setItem(tokenKey, c.token);
    setConnection(c);
    if (c.base !== connection.base || c.token !== connection.token)
      setDrafts({});
  };
  useInspectorSync({ connection, day, selection }, (data) => {
    configure(data.connection);
    setDay(data.day);
    choose(data.selection);
    if (data.selection.turnId && data.selection.turnId !== selection.turnId)
      setTab("xray");
  });
  useEffect(() => {
    document.documentElement.dataset.theme = day ? "day" : "night";
    localStorage.setItem("hilbert-theme", day ? "day" : "night");
  }, [day]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (settings) setSettings(false);
      else setDocked(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [settings]);
  const select = (next: Selection) => {
    choose(next);
    setList(false);
  };
  const draft = room ? (drafts[room.id] ?? initialDraft) : initialDraft;
  const update = (patch: Partial<Draft>) => {
    if (room)
      setDrafts((all) => ({
        ...all,
        [room.id]: { ...initialDraft, ...all[room.id], ...patch },
      }));
  };
  return (
    <>
      {desktop && !standalone && <Titlebar />}
      <div
        className={
          "layout flex grow min-h-0 " +
          (list || !room ? "list-open " : "") +
          (docked ? "docked" : "")
        }
      >
        {!standalone && (
          <>
            <Sidebar
              state={state}
              room={room}
              api={api}
              status={status}
              settings={() => setSettings(true)}
              select={(roomId) => select({ roomId })}
            />
            {room ? (
              <Chat
                key={room.id}
                state={state}
                room={room}
                api={api}
                offline={status}
                draft={
                  draft.reply &&
                  !room.messages.some((m) => m.id === draft.reply?.id)
                    ? { ...draft, reply: undefined }
                    : draft
                }
                update={update}
                docked={docked}
                toggle={() => setDocked(!docked)}
                back={() => setList(true)}
                selected={
                  docked && tab === "xray" ? selection.turnId : undefined
                }
                day={day}
                theme={() => setDay(!day)}
                detach={() =>
                  void openInspector()
                    .then(() => setDocked(false))
                    .catch((e) => setProblem(e.message))
                }
                inspect={(turnId) => {
                  choose({ roomId: room.id, turnId });
                  setTab("xray");
                  setDocked(true);
                }}
              />
            ) : (
              <div className="wall grow grid place-items-center">
                <button className="service" onClick={() => setSettings(true)}>
                  {status}
                </button>
              </div>
            )}
          </>
        )}
        {(docked || standalone) && (
          <Inspector
            state={state}
            api={api}
            selection={selection}
            choose={select}
            tab={tab}
            setTab={setTab}
            status={status}
            settings={() => setSettings(true)}
            close={standalone ? undefined : () => setDocked(false)}
          />
        )}
        {settings && (
          <Settings
            state={state}
            api={api}
            status={status}
            room={room}
            connection={connection}
            configure={configure}
            close={() => setSettings(false)}
          />
        )}
        {problem && (
          <button
            className="error fixed bottom-4 left-4"
            onClick={() => setProblem("")}
          >
            {problem} ×
          </button>
        )}
      </div>
    </>
  );
}
