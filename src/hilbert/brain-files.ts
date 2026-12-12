import {
  accessSync,
  closeSync,
  constants as F,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, normalize } from "node:path";

const READ = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK;
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid configuration or file");
}
export function absolute(path: string | undefined) {
  check(
    typeof path === "string" &&
      isAbsolute(path) &&
      path === normalize(path) &&
      !path.endsWith("/"),
  );
  return path;
}

// Linux openat equivalent: pin each parent while opening the next component.
// O_NOFOLLOW on the leaf alone would allow a replaced radars/ to escape.
function openPath(
  path: string,
  flags: number,
  directoryCheck: (st: Stats) => void = () => {},
) {
  const parts = absolute(path).slice(1).split("/");
  let parent = openSync("/", READ | F.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openSync(
        `/proc/self/fd/${parent}/${part}`,
        READ | F.O_DIRECTORY,
      );
      closeSync(parent);
      parent = next;
      directoryCheck(fstatSync(parent));
    }
    return openSync(`/proc/self/fd/${parent}/${parts.at(-1)}`, READ | flags);
  } finally {
    closeSync(parent);
  }
}

export function readFile(path: string, max: number, credential = false) {
  const fd = openPath(path, 0);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1);
    if (credential)
      check(
        st.uid === process.geteuid!() &&
          (st.mode & 0o7777) === 0o600 &&
          st.size <= max,
      );
    const buf = Buffer.alloc(max + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (!n) break;
      used += n;
    }
    check(used <= max);
    return buf.toString("utf8", 0, Math.min(max, used));
  } finally {
    closeSync(fd);
  }
}

// The executable and index location come from the installation, never HTTP.
export function trustedPath(path: string | undefined, directory = false) {
  const trustedOwner = (st: Stats) =>
    st.uid === 0 || st.uid === process.geteuid!();
  let privateTree = false;
  check(path);
  const fd = openPath(path, directory ? F.O_DIRECTORY : 0, (st) => {
    check(
      trustedOwner(st) &&
        (privateTree || !(st.mode & 0o022) || st.mode & 0o1000),
    );
    // A 0700 installation root also protects its descendants from traversal.
    if (!(st.mode & 0o011)) privateTree = true;
  });
  try {
    const st = fstatSync(fd);
    check(trustedOwner(st));
    if (directory)
      check(st.isDirectory() && (privateTree || !(st.mode & 0o022)));
    else check(st.isFile() && !(st.mode & 0o6022));
    accessSync(`/proc/self/fd/${fd}`, F.X_OK);
    return path;
  } finally {
    closeSync(fd);
  }
}
