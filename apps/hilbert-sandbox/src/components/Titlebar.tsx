import { useEffect, useState } from "react";
import { Minus, Square, Copy, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

export const desktop = "__TAURI_INTERNALS__" in window;
export const standalone =
  new URLSearchParams(location.search).get("window") === "inspector";
const url = "/?window=inspector";
const title = "Hilbert Sandbox · Live Inspector";
if (standalone) document.title = title;

export let popup: Window | null = null;
export async function openInspector() {
  if (!desktop) {
    if (!popup || popup.closed)
      popup = window.open(
        url,
        "hilbert-sandbox-inspector",
        "width=560,height=840",
      );
    if (!popup) throw Error("Разрешите всплывающие окна для инспектора");
    popup.focus();
    return;
  }
  const existing = await WebviewWindow.getByLabel("inspector");
  if (existing) {
    await existing.unminimize();
    return existing.setFocus();
  }
  const inspector = new WebviewWindow("inspector", {
    url,
    title,
    width: 560,
    height: 840,
    decorations: true,
  });
  await new Promise<void>((resolve, reject) => {
    void inspector.once("tauri://created", () => resolve());
    void inspector.once("tauri://error", (e) =>
      reject(Error(String(e.payload))),
    );
  });
}

export function Titlebar() {
  const win = getCurrentWindow();
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const refresh = () => void win.isMaximized().then(setMaximized);
    refresh();
    const unlisten = win.onResized(refresh);
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
  return (
    <header className="titlebar flex justify-end" data-tauri-drag-region>
      {!maximized &&
        (
          [
            "North",
            "South",
            "East",
            "West",
            "NorthEast",
            "NorthWest",
            "SouthEast",
            "SouthWest",
          ] as const
        ).map((edge) => (
          <i
            key={edge}
            className={"edge " + edge}
            onMouseDown={() => void win.startResizeDragging(edge)}
          />
        ))}
      <button title="Свернуть" onClick={() => void win.minimize()}>
        <Minus />
      </button>
      <button title="Развернуть" onClick={() => void win.toggleMaximize()}>
        {maximized ? <Copy /> : <Square />}
      </button>
      <button title="Закрыть" onClick={() => void win.close()}>
        <X />
      </button>
    </header>
  );
}
