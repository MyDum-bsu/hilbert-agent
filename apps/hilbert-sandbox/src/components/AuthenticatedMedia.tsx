import { useEffect, useState } from "react";
import type { MediaLoader, SandboxAttachment } from "../types";

export function AuthenticatedMedia({
  roomId,
  file,
  load,
}: {
  roomId: string;
  file: SandboxAttachment;
  load: MediaLoader;
}) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let blobUrl: string | undefined;
    setUrl(undefined);
    if (file.mediaId)
      void load(
        "/rooms/" +
          encodeURIComponent(roomId) +
          "/media/" +
          encodeURIComponent(file.mediaId),
        controller.signal,
      )
        .then((blob) => {
          if (controller.signal.aborted) return;
          blobUrl = URL.createObjectURL(blob);
          setUrl(blobUrl);
        })
        .catch(() => {
          if (!controller.signal.aborted) setUrl("");
        });
    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [roomId, file.mediaId, load]);
  if (!url)
    return (
      <span className="muted">
        {url === "" ? "Не удалось открыть файл" : "Загрузка…"}
      </span>
    );
  return file.kind === "audio" ? (
    <audio controls src={url} aria-label={file.name} />
  ) : (
    <img src={url} alt={file.name} />
  );
}
