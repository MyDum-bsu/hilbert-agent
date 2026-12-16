import { useCallback, useEffect, useState } from "react";
import { frameDisposition } from "../../../scripts/sandbox/protocol";
import type {
  Api,
  Connection,
  Frame,
  LiveState,
  SandboxEvent,
  Snapshot,
} from "./types";

const empty: LiveState = {
  rooms: [],
  scenarios: [],
  events: [],
  results: {},
  revisions: {},
  mode: "mock",
  serverEpoch: "",
  watermarkSeq: 0,
  coreReady: false,
  activeOpsByRoom: {},
};
function apply(state: LiveState, packet: SandboxEvent): LiveState {
  switch (packet.type) {
    case "trace":
      return { ...state, events: [...state.events.slice(-249), packet.event] };
    case "op_updated": {
      const ops = { ...state.activeOpsByRoom };
      if (packet.op) ops[packet.roomId] = packet.op;
      else delete ops[packet.roomId];
      return { ...state, activeOpsByRoom: ops };
    }
    case "readiness":
      return { ...state, coreReady: packet.coreReady };
    case "events_cleared":
      return { ...state, events: [] };
    case "room_created":
      return { ...state, rooms: [...state.rooms, packet.room] };
    case "room_updated":
      return {
        ...state,
        rooms: state.rooms.map((r) =>
          r.id === packet.room.id ? packet.room : r,
        ),
      };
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
      return {
        ...state,
        rooms: state.rooms.map((r) =>
          r.id === packet.roomId
            ? { ...r, messages: [...r.messages, packet.message] }
            : r,
        ),
      };
  }
}

const errors: Record<string, string> = {
  unauthorized: "Проверьте ключ подключения в настройках.",
  core_unavailable: "Агент запускается…",
  room_busy: "Дождитесь ответа или остановите его.",
  stale_input: "Этот вопрос уже закрыт.",
  invalid_answer: "Укажите ответ.",
  memory_conflict: "Данные изменились. Ваш черновик сохранён в редакторе.",
  invalid_memory: "Проверьте текст и длину правил.",
  invalid_attachments:
    "Можно приложить до четырёх изображений или один аудиофайл.",
  body_too_large: "Вложения слишком большие.",
  invalid_audio: "Проверьте аудиофайл. Максимальная длительность — 10 минут.",
  asr_busy: "Распознавание занято. Попробуйте чуть позже.",
  cancelled: "Отменено.",
};
class UserError extends Error {}
export const describe = (err: unknown) =>
  err instanceof UserError ? err.message : "Нет связи. Проверьте подключение.";
export function useLive({ base, token }: Connection, enabled = true) {
  const [state, setState] = useState(empty);
  const [status, setStatus] = useState("Подключение…");
  const request = useCallback(
    async (
      path: string,
      signal?: AbortSignal,
      body?: unknown,
      method = "POST",
    ) => {
      const origin = base || location.origin;
      const url = new URL("/api" + path, origin);
      if (
        !enabled ||
        !path.startsWith("/") ||
        !/^https?:$/u.test(url.protocol) ||
        url.origin !== origin ||
        !url.pathname.startsWith("/api/")
      )
        throw new UserError("Проверьте адрес сервера.");
      const response = await fetch(url, {
        signal,
        redirect: "error",
        credentials: "omit",
        method: body === undefined ? "GET" : method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const problem = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new UserError(
          errors[problem?.error ?? ""] ??
            "Не удалось выполнить запрос. Попробуйте ещё раз.",
        );
      }
      return response;
    },
    [base, token, enabled],
  );
  const api: Api = useCallback(
    async <T>(path: string, body?: unknown, method?: string) =>
      (await request(path, undefined, body, method)).json() as Promise<T>,
    [request],
  );
  const loadMedia = useCallback(
    async (path: string, signal: AbortSignal) =>
      (await request(path, signal)).blob(),
    [request],
  );

  useEffect(() => {
    let stopped = false,
      timer: number,
      controller: AbortController | undefined;
    setState(empty);
    setStatus("Подключение…");
    if (!enabled) return;
    async function connect() {
      controller = new AbortController();
      const { signal } = controller;
      let gap = false;
      try {
        // The opened stream buffers frames while the atomic snapshot is in flight.
        const stream = await request("/events", signal);
        if (
          !stream.body ||
          !stream.headers.get("Content-Type")?.includes("text/event-stream")
        )
          throw Error();
        const reader = stream.body
          .pipeThrough(new TextDecoderStream())
          .getReader();
        const snapshot = (await (
          await request("/state", signal)
        ).json()) as Snapshot;
        if (stopped) return;
        let watermark = snapshot.watermarkSeq;
        setState((prev) => ({
          ...snapshot,
          revisions: Object.fromEntries(
            snapshot.rooms.map((r) => [r.id, (prev.revisions[r.id] ?? 0) + 1]),
          ),
        }));
        setStatus("");
        let buffer = "";
        while (!stopped) {
          const chunk = await reader.read();
          if (chunk.done) throw Error();
          const frames = (buffer + chunk.value).split(/\r?\n\r?\n/u);
          buffer = frames.pop()!;
          for (const wire of frames) {
            if (!wire.startsWith("data:")) continue;
            const frame = JSON.parse(wire.slice(5)) as Frame;
            const action = frameDisposition(
              snapshot.serverEpoch,
              watermark,
              frame,
            );
            if (action === "drop") continue;
            if (action === "resync") {
              gap = true;
              throw Error();
            }
            watermark = frame.seq;
            if (!stopped)
              setState((s) => ({
                ...apply(s, frame.event),
                watermarkSeq: frame.seq,
              }));
          }
        }
      } catch (err) {
        if (stopped) return;
        controller.abort();
        if (!gap) setStatus(describe(err));
        timer = window.setTimeout(() => void connect(), gap ? 0 : 2000);
      }
    }
    void connect();
    return () => {
      stopped = true;
      controller?.abort();
      clearTimeout(timer);
    };
  }, [request, enabled]);
  return {
    state,
    api,
    loadMedia,
    status: status || (!state.coreReady ? "Агент запускается…" : ""),
  };
}
