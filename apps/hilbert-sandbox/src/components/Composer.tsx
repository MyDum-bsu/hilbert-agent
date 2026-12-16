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
  answering,
  error,
}: {
  draft: Draft;
  update: (patch: Partial<Draft>) => void;
  send: () => void;
  group: boolean;
  busy: boolean;
  answering: boolean;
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
  const attach = async (f: File) => {
    const mime = f.type.split(";")[0].toLowerCase();
    const audio = mime.startsWith("audio/") || mime === "application/ogg";
    const limit = 1024 * 1024;
    const existing = draft.attachments;
    if (!audio && !["image/png", "image/jpeg", "image/webp"].includes(mime))
      return setProblem("Выберите изображение или аудиофайл.");
    if (
      audio
        ? existing.length || f.size > 5 * limit
        : existing.some((a) => a.kind === "audio") ||
          existing.length >= 4 ||
          f.size > 4 * limit ||
          existing.reduce((n, a) => n + (a.clientByteLength ?? 0), f.size) >
            6 * limit
    )
      return setProblem(
        "Прикрепите одно аудио до 5 МБ или до четырёх изображений. Для изображений лимит 4 МБ на файл и 6 МБ на сообщение.",
      );
    setReading(true);
    setProblem("");
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(f);
      });
      const clientSha256 = audio
        ? Array.from(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", await f.arrayBuffer()),
            ),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("")
        : undefined;
      const attachments: SandboxAttachment[] = [
        ...existing,
        {
          kind: audio ? "audio" : "image",
          name: f.name,
          mimeType: mime,
          dataUrl,
          clientByteLength: f.size,
          ...(clientSha256 ? { clientSha256 } : {}),
        },
      ];
      if (
        new Blob([JSON.stringify({ attachments, text: draft.text })]).size >
        12 * 1024 * 1024
      )
        return setProblem("Сообщение слишком большое.");
      if (alive.current) update({ attachments });
    } catch {
      if (alive.current) setProblem("Не удалось прочитать файл.");
    } finally {
      if (alive.current) setReading(false);
    }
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
      const rec = new MediaRecorder(
        stream,
        MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? { mimeType: "audio/webm;codecs=opus" }
          : undefined,
      );
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => chunks.push(e.data);
      rec.onstop = () => {
        rec.stream.getTracks().forEach((t) => t.stop());
        if (alive.current) {
          void attach(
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
    (!!draft.text.trim() || (!answering && !!draft.attachments.length));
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
          accept="image/png,image/jpeg,image/webp,audio/*,application/ogg"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void attach(f);
            e.target.value = "";
          }}
        />
        <button
          className="icon"
          title="Прикрепить файл"
          disabled={answering || reading || !!recorder || busy}
          onClick={() => file.current?.click()}
        >
          <Paperclip />
        </button>
        <textarea
          ref={input}
          rows={1}
          value={draft.text}
          readOnly={busy}
          placeholder={
            answering
              ? "Ваш ответ…"
              : recorder
                ? "Запись…"
                : "Написать сообщение…"
          }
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
          disabled={answering || reading || busy}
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
