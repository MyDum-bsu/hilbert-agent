import { useCallback, useEffect, useState } from "react";
import type {
  Api,
  Connection,
  LiveState,
  LiveTraceEvent,
  SandboxEvent,
  Snapshot,
} from "./types";

const empty: LiveState = {
  rooms: [],
  scenarios: [],
  events: [],
  activity: {},
  results: {},
  revisions: {},
  mode: "mock",
  liveAllowed: false,
};

function apply(state: LiveState, packet: SandboxEvent): LiveState {
  switch (packet.type) {
    case "hello":
      return state;
    case "trace":
      if (state.events.some((e) => e.id === packet.event.id)) return state;
      return { ...state, events: [...state.events.slice(-249), packet.event] };
    case "activity":
      return {
        ...state,
        activity: { ...state.activity, [packet.roomId]: packet.statusText },
      };
    case "mode":
      return { ...state, mode: packet.mode };
    case "events_cleared":
      return { ...state, events: [] };
    case "room_created":
      return state.rooms.some((r) => r.id === packet.room.id)
        ? state
        : { ...state, rooms: [...state.rooms, packet.room] };
    case "scenario":
      return {
        ...state,
        results: { ...state.results, [packet.id]: packet.result },
      };
    case "memory_updated":
      return {
        ...state,
        revisions: {
          ...state.revisions,
          [packet.roomId]: (state.revisions[packet.roomId] ?? 0) + 1,
        },
      };
    case "message":
    case "room_cleared":
      return {
        ...state,
        rooms: state.rooms.map((room) => {
          if (room.id !== packet.roomId) return room;
          if (packet.type === "room_cleared")
            return { ...room, messages: [], groupBufferCount: 0 };
          const { message } = packet;
          if (room.messages.some((m) => m.id === message.id)) return room;
          return {
            ...room,
            messages: [...room.messages, message],
            groupBufferCount:
              message.xray?.groupBufferCount ?? room.groupBufferCount,
          };
        }),
      };
  }
}

// Fetch supports the Bearer header. Credentials never enter an SSE URL.
export function useLive({ base, token }: Connection) {
  const [state, setState] = useState(empty);
  const [status, setStatus] = useState("Подключение…");
  const request = useCallback(
    async (
      path: string,
      signal?: AbortSignal,
      body?: unknown,
      method = "POST",
    ) => {
      const response = await fetch(base + "/api" + path, {
        signal,
        redirect: "error",
        method: body === undefined ? "GET" : method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const problem = await response.json().catch(() => null);
        throw new Error(
          response.status === 401
            ? "Нужен Bearer-токен"
            : problem?.error || "HTTP " + response.status,
        );
      }
      return response;
    },
    [base, token],
  );
  const api: Api = useCallback(
    async (path: string, body?: unknown, method?: string) =>
      (await request(path, undefined, body, method)).json(),
    [request],
  );

  useEffect(() => {
    let stopped = false;
    let timer: number;
    let controller: AbortController;
    setState(empty);
    setStatus("Подключение…");
    async function connect() {
      controller = new AbortController();
      const { signal } = controller;
      try {
        // Subscribe first. Frames arriving during both snapshots wait in the stream.
        const stream = await request("/events", signal);
        if (
          !stream.body ||
          !stream.headers.get("Content-Type")?.includes("text/event-stream")
        )
          throw Error("Нет потока SSE");
        const [snapshot, history]: [
          Snapshot,
          { events: LiveTraceEvent[]; activeTurn: LiveTraceEvent | null },
        ] = (await Promise.all(
          ["/state", "/events/history"].map(async (path) =>
            (await request(path, signal)).json(),
          ),
        )) as [
          Snapshot,
          { events: LiveTraceEvent[]; activeTurn: LiveTraceEvent | null },
        ];
        if (stopped) return;
        const active = history.activeTurn;
        setState({
          ...empty,
          ...snapshot,
          events: history.events,
          activity: active ? { [active.roomId]: "печатает…" } : {},
        });
        setStatus("");
        const reader = stream.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) throw Error("Соединение прервано");
          pending += decoder.decode(value, { stream: true });
          const frames = pending.split(/\r?\n\r?\n/);
          pending = frames.pop()!;
          const packets = frames
            .filter((f) => f.startsWith("data:"))
            .map((f) => JSON.parse(f.slice(5)) as SandboxEvent);
          if (!stopped && packets.length)
            setState((s) => packets.reduce(apply, s));
        }
      } catch (error) {
        if (stopped) return;
        controller.abort();
        setStatus(error instanceof Error ? error.message : "Нет связи");
        timer = window.setTimeout(connect, 2200);
      }
    }
    void connect();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [request]);
  return { state, status, api };
}
