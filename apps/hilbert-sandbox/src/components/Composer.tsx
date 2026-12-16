import { useEffect, useRef, useState } from "react";
import { Mic, Paperclip, Square, X } from "lucide-react";
import type { SandboxAttachment, SandboxMessage } from "../types";

export type Draft = {
  text: string;
  senderName: string;
  attachments: SandboxAttachment[];
  reply?: SandboxMessage;
};
export const initialDraft: Draft = {
  text: "",
  senderName: "Дмитрий",
  attachments: [],
};
export const speakers = ["@alice", "@bob", "Дмитрий", "@other_bot (bot)"];

export function Composer({
  draft,
  update,
  send,
  group,
  busy,
  error,
}: {
  draft: Draft;
  update: (patch: Partial<Draft>) => void;
  send: () => void;
  group: boolean;
  busy: boolean;
  error: string;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [recorder, setRecorder] = useState<MediaRecorder>();
  const [problem, setProblem] = useState("");
  const [reading, setReading] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(
    () => () => {
      recorder?.stream.getTracks().forEach((t) => t.stop());
    },
    [recorder],
  );
  useEffect(() => {
    if (draft.reply) input.current?.focus();
  }, [draft.reply]);
  useEffect(() => {
    const node = input.current;
    if (node) {
      node.style.height = "auto";
      node.style.height = node.scrollHeight + "px";
    }
  }, [draft.text]);
  const attach = (f: File) => {
    setProblem("");
    if (
      f.size * 1.34 +
        draft.attachments.reduce((n, a) => n + (a.dataUrl?.length || 0), 0) >
      7900000
    )
      return setProblem("Максимум 5,6 МБ вложений на сообщение");
    const reader = new FileReader();
    setReading(true);
    reader.onerror = () => {
      setProblem("Не удалось прочитать файл");
      setReading(false);
    };
    reader.onload = () => {
      if (alive.current)
        update({
          attachments: [
            ...draft.attachments,
            {
              name: f.name,
              mimeType: f.type,
              dataUrl: String(reader.result),
              kind: f.type.startsWith("audio/")
                ? "audio"
                : f.type.startsWith("image/")
                  ? "image"
                  : "file",
            },
          ],
        });
      setReading(false);
    };
    reader.readAsDataURL(f);
  };
  const record = async () => {
    setProblem("");
    if (recorder) {
      recorder.stop();
      return;
    }
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!alive.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const rec = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => chunks.push(e.data);
      rec.onstop = () => {
        rec.stream.getTracks().forEach((t) => t.stop());
        if (alive.current) {
          attach(
            new File(chunks, "Голосовое сообщение", { type: rec.mimeType }),
          );
          setRecorder(undefined);
        }
      };
      rec.start();
      setRecorder(rec);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      setProblem(
        "Микрофон недоступен. Проверьте разрешение или прикрепите аудиофайл.",
      );
    }
  };
  const ready =
    !busy &&
    !reading &&
    !recorder &&
    (!!draft.text.trim() || !!draft.attachments.length);
  return (
    <footer className="composer">
      {group && (
        <div className="speakers flex gap-1 items-center overflow-x-auto">
          {speakers.map((name) => (
            <button
              className="chip"
              key={name}
              aria-pressed={name === draft.senderName}
              onClick={() => update({ senderName: name })}
            >
              {name}
            </button>
          ))}
          <button
            className="mention ml-auto"
            onClick={() => {
              update({
                text: "@Гильберт " + draft.text.replace(/^@Гильберт\s*/i, ""),
              });
              input.current?.focus();
            }}
          >
            @Гильберт
          </button>
        </div>
      )}
      {draft.reply && (
        <div className="reply-bar flex items-center mx-3">
          <div className="quote grow min-w-0">
            <strong>{draft.reply.senderName}</strong>
            <div className="truncate">
              {draft.reply.text || draft.reply.attachments?.[0]?.name}
            </div>
          </div>
          <button
            className="icon"
            title="Отменить ответ"
            onClick={() => update({ reply: undefined })}
          >
            <X />
          </button>
        </div>
      )}
      {draft.attachments.map((a, i) => (
        <button
          key={i}
          className="chip flex gap-2 items-center max-w-full"
          onClick={() =>
            update({ attachments: draft.attachments.filter((_, n) => i !== n) })
          }
        >
          <span className="truncate">{a.name}</span>
          <X size={14} />
        </button>
      ))}
      {(problem || error) && (
        <div role="alert" className="error px-4">
          {problem || error}
        </div>
      )}
      <div className="entry flex items-end">
        <input
          hidden
          ref={file}
          type="file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) attach(f);
            e.target.value = "";
          }}
        />
        <button
          className="icon"
          title="Прикрепить файл"
          disabled={reading || !!recorder || busy}
          onClick={() => file.current?.click()}
        >
          <Paperclip />
        </button>
        <textarea
          ref={input}
          rows={1}
          value={draft.text}
          readOnly={busy}
          placeholder={recorder ? "Запись…" : "Написать сообщение…"}
          onChange={(e) => update({ text: e.target.value })}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              if (ready) send();
            }
          }}
        />
        <button
          className={"icon " + (recorder ? "danger" : "")}
          title={recorder ? "Остановить запись" : "Голосовое сообщение"}
          disabled={reading || busy}
          onClick={() => void record()}
        >
          {recorder ? <Square /> : <Mic />}
        </button>
        <button
          className="icon send"
          title="Отправить"
          disabled={!ready}
          onClick={send}
        >
          <svg width="27" height="27" viewBox="0 0 24 24" fill="currentColor">
            <path d="M2 3.6Q1.5 2 3.2 2.7L22 11q1.8 1 0 2L3.2 21.3Q1.5 22 2 20.4L4.1 14 16 12 4.1 10Z" />
          </svg>
        </button>
      </div>
    </footer>
  );
}
