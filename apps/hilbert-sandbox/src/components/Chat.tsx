import { useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  CheckCheck,
  Moon,
  PanelRight,
  Reply,
  Sun,
} from "lucide-react";
import { describe } from "../live";
import { AuthenticatedMedia } from "./AuthenticatedMedia";
import type {
  Api,
  MediaLoader,
  LiveState,
  SandboxMessage,
  SandboxRoom,
} from "../types";
import { Avatar, roomName, time } from "./Sidebar";
import { Composer, initialDraft, type Draft } from "./Composer";

function inline(text: string) {
  return text
    .split(/(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)]+)/gu)
    .map((s, i) =>
      i % 2 === 0 ? (
        s
      ) : s.startsWith("**") ? (
        <strong key={i}>{s.slice(2, -2)}</strong>
      ) : s.startsWith("`") ? (
        <code key={i}>{s.slice(1, -1)}</code>
      ) : (
        <a href={s} key={i} target="_blank" rel="noopener noreferrer">
          {s}
        </a>
      ),
    );
}
function date(stamp: string) {
  const d = new Date(stamp);
  return d.toDateString() === new Date().toDateString()
    ? "Сегодня"
    : d.toLocaleDateString("ru", {
        day: "numeric",
        month: "long",
        year: "numeric",
      });
}

function Message({
  m,
  group,
  onReply,
  inspect,
  loadMedia,
  callback,
  selected,
}: {
  m: SandboxMessage;
  group: boolean;
  onReply: () => void;
  inspect: () => void;
  loadMedia: MediaLoader;
  callback: (action: string, payload: unknown) => void;
  selected: boolean;
}) {
  const out = m.sender === "user" && (!group || m.senderName === "Дмитрий");
  const reply = (
    <button className="reply-action" title="Ответить" onClick={onReply}>
      <Reply size={16} />
      <span>Ответить</span>
    </button>
  );
  if (m.sender === "system")
    return (
      <div className="system-row">
        <div className={"service " + (selected ? "selected" : "")}>
          {m.text}
        </div>
      </div>
    );
  return (
    <div className={"message flex items-end gap-2 " + (out ? "out" : "in")}>
      {group && !out && <Avatar name={m.senderName} size={34} />}
      <div className="stack min-w-0">
        <div
          className={"bubble " + (selected ? "selected" : "")}
          role={m.xray ? "button" : undefined}
          tabIndex={m.xray ? 0 : undefined}
          onClick={m.xray ? inspect : undefined}
          onKeyDown={(e) => {
            if (m.xray && e.key === "Enter") inspect();
          }}
        >
          {group && !out && (
            <strong
              className={
                "sender " +
                (m.sender === "assistant"
                  ? "bot"
                  : m.senderName === "@alice"
                    ? "alice"
                    : "other")
              }
            >
              {m.senderName}
            </strong>
          )}
          {m.replyToPreview && (
            <div className="quote">
              <strong>{m.replyToPreview.senderName}</strong>
              <div className="truncate">{m.replyToPreview.text}</div>
            </div>
          )}
          {m.attachments?.map((a) => (
            <AuthenticatedMedia
              key={a.mediaId}
              file={a}
              roomId={m.roomId}
              load={loadMedia}
            />
          ))}
          {inline(m.text)}
          <span className="time-space" />
          <time>
            {time(m.createdAt)}
            {out && <CheckCheck size={17} />}
          </time>
        </div>
        {!!m.buttons?.length && (
          <div className="keyboard flex gap-1">
            {m.buttons.map((b) => (
              <button key={b.id} onClick={() => callback(b.action, b.payload)}>
                {b.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {reply}
    </div>
  );
}

export function Chat({
  state,
  loadMedia,
  room,
  api,
  docked,
  toggle,
  detach,
  back,
  inspect,
  selected,
  day,
  theme,
  offline,
  draft,
  update,
}: {
  state: LiveState;
  loadMedia: MediaLoader;
  room: SandboxRoom;
  api: Api;
  docked: boolean;
  toggle: () => void;
  detach: () => void;
  back: () => void;
  inspect: (id: string) => void;
  selected?: string;
  day: boolean;
  theme: () => void;
  offline: string;
  draft: Draft;
  update: (patch: Partial<Draft>) => void;
}) {
  const [posting, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const bottom = useRef(true);
  const group = room.role === "group";
  const op = state.activeOpsByRoom[room.id];
  const question = room.pendingInputRequests[0];
  const busy = posting || (!!op && (!question || op.kind === "input"));
  const activity = question ? "ждёт ответа" : op?.statusText;
  const path = "/rooms/" + room.id;
  useLayoutEffect(() => {
    const el = box.current;
    if (el && bottom.current) el.scrollTop = el.scrollHeight;
  }, [room.messages.length, question, draft.reply, docked]);
  const post = async () => {
    if (busy || offline) return;
    setBusy(true);
    setError("");
    bottom.current = true;
    const { senderName, reply, attachments, text } = draft;
    try {
      await api(path + "/messages", {
        text: text.trim(),
        inputRequestId: question?.requestId,
        roomGen: room.roomGen,
        senderName: group ? senderName : undefined,
        isBot: group && senderName === "@other_bot (bot)",
        attachments: question ? [] : attachments,
        replyToId: reply?.id,
        replyToBot: reply?.sender === "assistant",
      });
      update({ ...initialDraft, senderName, reply: undefined });
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="chat flex flex-col grow min-w-0">
      <header className="top chat-header flex items-center">
        <button className="icon back" title="Чаты" onClick={back}>
          <ArrowLeft />
        </button>
        <Avatar name={roomName(room)} size={40} />
        <div className="grow min-w-0 ml-3">
          <strong className="block truncate">{roomName(room)}</strong>
          <div
            className={"subtitle truncate " + (activity ? "active-text" : "")}
          >
            {offline || activity || (group ? "Группа" : "в сети")}
          </div>
        </div>
        {op && !question && (
          <button
            className="chip danger"
            onClick={() =>
              void api(path + "/cancel", {
                opId: op.opId,
                roomGen: op.roomGen,
              }).catch((e) => setError(describe(e)))
            }
          >
            Остановить
          </button>
        )}
        <button
          className="icon relative"
          aria-pressed={docked}
          title="Инспектор"
          onClick={toggle}
        >
          <PanelRight />
        </button>
        <button className="detach" title="Окно инспектора ↗" onClick={detach}>
          <span>Окно инспектора</span>
          <ArrowUpRight size={19} />
        </button>
        <button
          className="icon"
          title={day ? "Ночная тема" : "Дневная тема"}
          onClick={theme}
        >
          {day ? <Moon /> : <Sun />}
        </button>
      </header>
      <div
        className="wall grow overflow-y-auto"
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          bottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="conversation">
          {!room.messages.length && (
            <div className="service m-auto">
              {group
                ? "Чтобы получить ответ, упомяните @Гильберт"
                : "Здесь пока нет сообщений"}
            </div>
          )}
          {room.messages.map((m, i) => (
            <div key={m.id}>
              {(!i ||
                date(room.messages[i - 1].createdAt) !== date(m.createdAt)) && (
                <div className="date service">{date(m.createdAt)}</div>
              )}
              <Message
                m={m}
                group={group}
                onReply={() => update({ reply: m })}
                selected={!!selected && m.xray?.turnId === selected}
                inspect={() => m.xray && inspect(m.xray.turnId)}
                loadMedia={loadMedia}
                callback={(action, payload) =>
                  void api(path + "/callbacks", { action, payload }).catch(
                    (err) => setError(describe(err)),
                  )
                }
              />
            </div>
          ))}
          {question && (
            <section className="question">
              <div className="bubble">{question.prompt}</div>
              <div className="keyboard flex gap-1 flex-wrap">
                {question.options?.map((option) => (
                  <button
                    key={option.id}
                    disabled={busy || !!offline}
                    onClick={() => {
                      setBusy(true);
                      setError("");
                      void api(path + "/callbacks", {
                        action: "input_answer",
                        payload: {
                          requestId: question.requestId,
                          optionId: option.id,
                          roomGen: room.roomGen,
                        },
                      })
                        .catch((e) => setError(describe(e)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {option.label}
                    {option.description && (
                      <small className="block">{option.description}</small>
                    )}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
      <Composer
        answering={!!question}
        draft={draft}
        update={update}
        group={group}
        error={error}
        send={() => void post()}
        busy={busy || !!offline}
      />
    </main>
  );
}
