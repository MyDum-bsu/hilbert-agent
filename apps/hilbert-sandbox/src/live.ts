import { useEffect, useMemo, useState } from "react";
import { createLiveClient, emptyLiveState } from "./liveClient.ts";
import type { Connection } from "./types.ts";

export { describe } from "./liveClient.ts";

export function useLive({ base, token }: Connection, enabled = true) {
  const [state, setState] = useState(emptyLiveState);
  const [status, setStatus] = useState("Подключение…");
  const { api, loadMedia, subscribe } = useMemo(
    () => createLiveClient({ base, token }, enabled),
    [base, token, enabled],
  );
  useEffect(() => subscribe(setState, setStatus), [subscribe]);
  return {
    state,
    api,
    loadMedia,
    status: status || (!state.coreReady ? "Агент запускается…" : ""),
  };
}
