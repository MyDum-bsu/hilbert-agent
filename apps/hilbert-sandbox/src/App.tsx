import { useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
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
if (token && !standalone && !desktop) {
  sessionStorage.removeItem("sandbox-api");
  sessionStorage.setItem(tokenKey, token);
  history.replaceState(null, "", location.pathname + location.search);
}
const localBase = "http://127.0.0.1:8749";
type Sync = {
  connVersion: number;
  connection: Connection;
  day: boolean;
  selection: Selection;
};
const ready = "hilbert-sandbox-ready";
const sync = "hilbert-sandbox-sync";

// Only share the session with our own inspector. Keep Bearer tokens out of localStorage.
function useInspectorSync(
  connectionState: Omit<Sync, "connVersion">,
  receive: (data: Sync) => void,
) {
  const onSync = useEffectEvent(receive);
  const version = useRef(Date.now());
  useEffect(() => {
    const data = { ...connectionState, connVersion: ++version.current };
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
    standalone ? null : connectionState.connection,
    standalone ? null : connectionState.day,
    standalone ? null : connectionState.selection,
  ]);
}

export default function App() {
  const [connection, setConnection] = useState<Connection>(() =>
    standalone
      ? { base: "", token: "" }
      : {
          base:
            sessionStorage.getItem("sandbox-api") ?? (desktop ? localBase : ""),
          token: sessionStorage.getItem(tokenKey) ?? "",
        },
  );
  const [day, setDay] = useState(
    localStorage.getItem("hilbert-theme") === "day",
  );
  const [selection, choose] = useState<Selection>({ roomId: "owner_dm" });
  const [docked, setDocked] = useState(false);
  const [settings, setSettings] = useState(false);
  const [list, setList] = useState(false);
  const [tab, setTab] = useState<InspectTab>("feed");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [problem, setProblem] = useState("");
  const lastAppliedVersion = useRef(0);
  const settingsTouched = useRef(false);
  const autoToken = useRef("");
  const showSettings = () => {
    settingsTouched.current = true;
    setSettings(true);
  };
  const { state, status, api, loadMedia } = useLive(
    connection,
    !standalone || lastAppliedVersion.current > 0,
  );
  useEffect(() => {
    if (
      standalone ||
      !desktop ||
      connection.base !== localBase ||
      connection.token ||
      settingsTouched.current
    )
      return;
    let active = true;
    void invoke<string | null>("read_local_sandbox_token")
      .then((value) => {
        if (!active || !value || settingsTouched.current) return;
        autoToken.current = value;
        setConnection({ base: localBase, token: value });
      })
      .catch(() => setProblem("Не удалось прочитать ключ подключения."));
    return () => {
      active = false;
    };
  }, [connection]);
  const room =
    state.rooms.find((r) => r.id === selection.roomId) ?? state.rooms[0];
  const configure = (c: Connection) => {
    if (standalone) return;
    if (c.base !== localBase && c.token === autoToken.current)
      c = { ...c, token: "" };
    sessionStorage.setItem("sandbox-api", c.base);
    sessionStorage.setItem(
      tokenKey,
      c.token === autoToken.current ? "" : c.token,
    );
    setConnection(c);
    if (c.base !== connection.base || c.token !== connection.token)
      setDrafts({});
  };
  useInspectorSync({ connection, day, selection }, (data) => {
    if (
      !standalone ||
      !Number.isSafeInteger(data.connVersion) ||
      data.connVersion <= lastAppliedVersion.current
    )
      return;
    lastAppliedVersion.current = data.connVersion;
    setConnection(data.connection);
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
              settings={showSettings}
              select={(roomId) => select({ roomId })}
            />
            {room ? (
              <Chat
                key={room.id + ":" + room.roomGen}
                loadMedia={loadMedia}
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
                    .catch(() =>
                      setProblem("Не удалось открыть окно инспектора."),
                    )
                }
                inspect={(turnId) => {
                  choose({ roomId: room.id, turnId });
                  setTab("xray");
                  setDocked(true);
                }}
              />
            ) : (
              <div className="wall grow grid place-items-center">
                <button className="service" onClick={showSettings}>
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
            settings={showSettings}
            close={standalone ? undefined : () => setDocked(false)}
          />
        )}
        {settings && (
          <Settings
            readOnly={standalone}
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
