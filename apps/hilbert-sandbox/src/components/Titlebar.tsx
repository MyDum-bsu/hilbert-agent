import { useEffect, useState } from "react";
import { Minus, Square, Copy, X } from "lucide-react";

type ResizeDir =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthEast"
  | "NorthWest"
  | "SouthEast"
  | "SouthWest";

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

interface TitlebarProps {
  readonly connected: boolean;
  readonly mode: "mock" | "live";
  readonly liveAllowed: boolean;
  readonly onToggleMode: (mode: "mock" | "live") => void;
  readonly apiBase: string;
  readonly onApiBaseChange: (url: string) => void;
  readonly authToken: string;
  readonly onAuthTokenChange: (token: string) => void;
}

export function Titlebar({
  connected,
  mode,
  liveAllowed,
  onToggleMode,
  apiBase,
  onApiBaseChange,
  authToken,
  onAuthTokenChange,
}: TitlebarProps) {
  const [desktop, setDesktop] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [editingUrl, setEditingUrl] = useState(false);
  const [draftUrl, setDraftUrl] = useState(apiBase);
  const [editingToken, setEditingToken] = useState(false);
  const [draftToken, setDraftToken] = useState(authToken);

  useEffect(() => {
    setDraftUrl(apiBase);
  }, [apiBase]);

  useEffect(() => {
    setDraftToken(authToken);
  }, [authToken]);

  useEffect(() => {
    const tauri = isTauriRuntime();
    setDesktop(tauri);
    if (!tauri) return;
    let active = true;
    import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        if (active) setMaximized(await win.isMaximized());
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const withWindow = async (
    fn: (win: Awaited<ReturnType<typeof import("@tauri-apps/api/window")["getCurrentWindow"]>>) => Promise<void>,
  ) => {
    if (!desktop) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    await fn(win);
    setMaximized(await win.isMaximized().catch(() => false));
  };

  const startResize = (dir: ResizeDir) => {
    void withWindow(async (win) => {
      await win.startResizeDragging(dir);
    });
  };

  return (
    <>
      {desktop && !maximized && (
        <>
          <div
            onMouseDown={() => startResize("North")}
            className="fixed top-0 left-2 right-2 h-1 z-50 cursor-ns-resize"
          />
          <div
            onMouseDown={() => startResize("South")}
            className="fixed bottom-0 left-2 right-2 h-1 z-50 cursor-ns-resize"
          />
          <div
            onMouseDown={() => startResize("West")}
            className="fixed top-2 bottom-2 left-0 w-1 z-50 cursor-ew-resize"
          />
          <div
            onMouseDown={() => startResize("East")}
            className="fixed top-2 bottom-2 right-0 w-1 z-50 cursor-ew-resize"
          />
          <div
            onMouseDown={() => startResize("NorthWest")}
            className="fixed top-0 left-0 w-2.5 h-2.5 z-50 cursor-nwse-resize"
          />
          <div
            onMouseDown={() => startResize("NorthEast")}
            className="fixed top-0 right-0 w-2.5 h-2.5 z-50 cursor-nesw-resize"
          />
          <div
            onMouseDown={() => startResize("SouthWest")}
            className="fixed bottom-0 left-0 w-2.5 h-2.5 z-50 cursor-nesw-resize"
          />
          <div
            onMouseDown={() => startResize("SouthEast")}
            className="fixed bottom-0 right-0 w-2.5 h-2.5 z-50 cursor-nwse-resize"
          />
        </>
      )}

      <header
        data-tauri-drag-region
        onDoubleClick={() => {
          if (desktop) void withWindow((w) => w.toggleMaximize());
        }}
        className="h-10 shrink-0 select-none flex items-center justify-between px-3 border-b border-white/[0.075] bg-[#131417]"
      >
        <div
          data-tauri-drag-region
          className="flex items-center gap-2.5 min-w-0"
        >
          <span className="inline-flex items-center justify-center w-5 h-5 rounded-[5px] bg-[#1f2127] border border-white/10 font-mono-tab text-[11px] font-semibold text-[#d49b4b]">
            H
          </span>
          <span className="text-[13px] font-medium tracking-[-0.01em] text-[#eceae4]">
            Hilbert Sandbox
          </span>
          <span className="h-3.5 w-px bg-white/10" />
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[#98968f] font-mono-tab">
            <span className={`led ${connected ? "led-ok" : "led-err"}`} />
            {connected ? "connected" : "offline"}
          </span>

          {editingUrl ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                onApiBaseChange(draftUrl.trim());
                setEditingUrl(false);
              }}
              className="flex items-center gap-1"
            >
              <input
                value={draftUrl}
                onChange={(e) => setDraftUrl(e.target.value)}
                onBlur={() => {
                  onApiBaseChange(draftUrl.trim());
                  setEditingUrl(false);
                }}
                autoFocus
                placeholder="http://127.0.0.1:8749"
                className="plane-well px-2 py-0.5 rounded text-[11px] font-mono-tab text-[#eceae4] w-48"
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditingUrl(true)}
              className="text-[11px] font-mono-tab text-[#686660] hover:text-[#98968f] px-1.5 py-0.5 rounded transition-colors"
              title="Change sandbox backend URL"
            >
              {apiBase || "same-origin"}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {editingToken ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                onAuthTokenChange(draftToken.trim());
                setEditingToken(false);
              }}
              className="flex items-center gap-1"
            >
              <input
                type="password"
                value={draftToken}
                onChange={(e) => setDraftToken(e.target.value)}
                onBlur={() => {
                  onAuthTokenChange(draftToken.trim());
                  setEditingToken(false);
                }}
                autoFocus
                placeholder="HILBERT_SANDBOX_TOKEN"
                className="plane-well px-2 py-0.5 rounded text-[11px] font-mono-tab text-[#eceae4] w-40"
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditingToken(true)}
              className={`text-[11px] font-mono-tab px-1.5 py-0.5 rounded transition-colors ${
                authToken
                  ? "text-[#5ca37a] bg-[#5ca37a]/10 border border-[#5ca37a]/25"
                  : "text-[#686660] hover:text-[#98968f]"
              }`}
              title="Set Bearer token for authenticated / LIVE sandbox"
            >
              {authToken ? "token ✓" : "token"}
            </button>
          )}
          <div className="plane-well p-0.5 rounded-md flex items-center text-[11px] font-mono-tab">
            <button
              type="button"
              onClick={() => onToggleMode("mock")}
              className={`px-2 py-0.5 rounded-[4px] transition-colors ${
                mode === "mock"
                  ? "bg-[#262932] text-[#eceae4]"
                  : "text-[#686660] hover:text-[#98968f]"
              }`}
            >
              SIM
            </button>
            <button
              type="button"
              disabled={!liveAllowed}
              onClick={() => onToggleMode("live")}
              title={
                liveAllowed
                  ? "Switch to live mode (uses real MCP & HQ relay)"
                  : "Locked: start sandbox with --mode live and HILBERT_SANDBOX_TOKEN"
              }
              className={`px-2 py-0.5 rounded-[4px] transition-colors ${
                mode === "live"
                  ? "bg-[#d49b4b]/20 text-[#e8b86d]"
                  : liveAllowed
                    ? "text-[#686660] hover:text-[#98968f]"
                    : "text-[#4a4844] cursor-not-allowed"
              }`}
            >
              LIVE
            </button>
          </div>

          {desktop && (
            <div className="flex items-center gap-0.5 ml-1 pl-2 border-l border-white/[0.08]">
              <button
                type="button"
                aria-label="Minimize"
                onClick={() => void withWindow((w) => w.minimize())}
                className="w-7 h-7 rounded flex items-center justify-center text-[#98968f] hover:text-[#eceae4] hover:bg-white/[0.06] transition-colors"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label="Maximize"
                onClick={() => void withWindow((w) => w.toggleMaximize())}
                className="w-7 h-7 rounded flex items-center justify-center text-[#98968f] hover:text-[#eceae4] hover:bg-white/[0.06] transition-colors"
              >
                {maximized ? (
                  <Copy className="w-3 h-3" />
                ) : (
                  <Square className="w-3 h-3" />
                )}
              </button>
              <button
                type="button"
                aria-label="Close"
                onClick={() => void withWindow((w) => w.close())}
                className="w-7 h-7 rounded flex items-center justify-center text-[#98968f] hover:text-[#eceae4] hover:bg-[#c85f54]/80 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </header>
    </>
  );
}
