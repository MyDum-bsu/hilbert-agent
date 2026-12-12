import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  acquireFileLock,
  releaseFileLock,
  writeFileAtomicSync,
} from "./fs-atomic.ts";

export type AccessStatus = "approved" | "pending" | "denied" | "revoked";
type AccessRow = {
  status: AccessStatus;
  label: string;
  lastNotifiedAt?: number;
};
type Invite = { label: string; expiresAt: number };
export type AccessRegistry = {
  guests: Record<string, AccessRow>;
  groups: Record<string, AccessRow>;
  invites: Record<string, Invite>;
};
type Subjects = "guests" | "groups";
const idPatterns = { guests: /^[1-9]\d*$/u, groups: /^-[1-9]\d*$/u };
const tokenPattern = /^inv_[0-9a-f]{32}$/u;
const inviteLifetime = 48 * 60 * 60_000;
const noticeCooldown = 10 * 60_000;

function checkId(kind: Subjects, id: string): void {
  if (typeof id !== "string" || !idPatterns[kind].test(id))
    throw new Error(`Invalid ${kind} ID`);
}

function isStatus(value: unknown): value is AccessStatus {
  return (
    value === "approved" ||
    value === "pending" ||
    value === "denied" ||
    value === "revoked"
  );
}

// Check even dangling links, including links above a not-yet-created directory.
function checkedDirectory(path: string): string {
  if (!path || path.split(sep).includes(".."))
    throw new Error("Unsafe directory path");
  const absolute = resolve(path);
  for (let dir = absolute; ; dir = dirname(dir)) {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory())
      throw new Error(`Not a plain directory: ${dir}`);
    if (dir === dirname(dir)) break;
  }
  return absolute;
}

export function resolveScopeVaultDir(
  baseVaultDir: string,
  scopeId: string,
): string {
  const owner = checkedDirectory(baseVaultDir);
  if (scopeId === "owner") return owner;
  if (
    typeof scopeId !== "string" ||
    !/^(?:dm-|group--)[1-9]\d*$/u.test(scopeId)
  ) {
    throw new Error("Invalid vault scope ID");
  }
  const parent = dirname(owner);
  const scopes = join(parent, "scopes");
  // Neither a root vault nor an owner vault named 'scopes' has a disjoint scopes sibling.
  if (owner === parent || owner === scopes)
    throw new Error("Scope vault overlaps owner vault");
  return checkedDirectory(join(scopes, scopeId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRegistry(raw: string): AccessRegistry {
  const value: unknown = JSON.parse(raw);
  const invalid = () => new Error("Invalid access-registry.json");
  if (!isRecord(value) || !isRecord(value.invites)) throw invalid();
  for (const kind of ["guests", "groups"] as const) {
    const rows = value[kind];
    if (!isRecord(rows)) throw invalid();
    for (const [id, row] of Object.entries(rows)) {
      checkId(kind, id);
      if (!isRecord(row) || !isStatus(row.status)) throw invalid();
      if (row.label === undefined) row.label = "";
      if (
        typeof row.label !== "string" ||
        (row.lastNotifiedAt !== undefined &&
          !Number.isSafeInteger(row.lastNotifiedAt))
      )
        throw invalid();
    }
  }
  for (const [token, invite] of Object.entries(value.invites)) {
    if (
      !tokenPattern.test(token) ||
      !isRecord(invite) ||
      typeof invite.label !== "string" ||
      !Number.isSafeInteger(invite.expiresAt)
    )
      throw invalid();
  }
  return value as AccessRegistry;
}

export function readAccessRegistry(dataDir: string): AccessRegistry {
  const file = join(checkedDirectory(dataDir), "access-registry.json");
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { guests: {}, groups: {}, invites: {} };
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Invalid registry file type");
    return parseRegistry(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

// A false mutation is a no-op. The lock covers the entire read/decision/publish sequence.
async function update<T extends boolean | string>(
  dataDir: string,
  mutate: (registry: AccessRegistry) => T | Promise<T>,
): Promise<T> {
  const dir = checkedDirectory(dataDir);
  const file = join(dir, "access-registry.json");
  const lock = await acquireFileLock(`${file}.lock`, { mode: 0o600 });
  if (!lock) throw new Error("Access registry lock timeout");
  try {
    const registry = readAccessRegistry(dir);
    const result = await mutate(registry);
    if (result !== false) {
      writeFileAtomicSync(file, JSON.stringify(registry), { mode: 0o600 });
    }
    return result;
  } finally {
    releaseFileLock(lock);
  }
}

export async function createInviteToken(
  dataDir: string,
  label = "",
): Promise<string> {
  return update(dataDir, ({ invites }) => {
    const now = Date.now();
    for (const [key, invite] of Object.entries(invites)) {
      if (invite.expiresAt <= now) delete invites[key];
    }
    let token: string;
    do {
      token = `inv_${randomBytes(16).toString("hex")}`;
    } while (invites[token]);
    invites[token] = { label, expiresAt: now + inviteLifetime };
    return token;
  });
}

export async function claimInviteToken(
  dataDir: string,
  token: string,
  uid: string,
  label?: string,
  provision?: () => Promise<unknown> | void,
): Promise<boolean> {
  if (typeof token !== "string" || !tokenPattern.test(token)) return false;
  checkId("guests", uid);
  return update(dataDir, async ({ invites, guests }) => {
    const invite = invites[token];
    const guest = guests[uid];
    if (
      !invite ||
      invite.expiresAt <= Date.now() ||
      guest?.status === "denied" ||
      guest?.status === "revoked"
    )
      return false;
    await provision?.();
    delete invites[token];
    guests[uid] = {
      status: "approved",
      label: label ?? guest?.label ?? invite.label,
    };
    return true;
  });
}

async function pending(
  dataDir: string,
  kind: Subjects,
  id: string,
  label?: string,
): Promise<boolean> {
  checkId(kind, id);
  return update(dataDir, (registry) => {
    const row = registry[kind][id];
    const now = Date.now();
    if (
      row &&
      (row.status !== "pending" ||
        (row.lastNotifiedAt !== undefined &&
          now - row.lastNotifiedAt < noticeCooldown))
    )
      return false;
    registry[kind][id] = {
      status: "pending",
      label: label ?? row?.label ?? "",
      lastNotifiedAt: now,
    };
    return true;
  });
}
export function recordPendingGuest(
  dataDir: string,
  id: string,
  label?: string,
) {
  return pending(dataDir, "guests", id, label);
}
export function recordPendingGroup(
  dataDir: string,
  id: string,
  label?: string,
) {
  return pending(dataDir, "groups", id, label);
}

async function setStatus(
  dataDir: string,
  kind: Subjects,
  id: string,
  status: AccessStatus,
  label?: string,
): Promise<void> {
  checkId(kind, id);
  if (!isStatus(status)) throw new Error("Invalid access status");
  await update(dataDir, (registry) => {
    registry[kind][id] = {
      status,
      label: label ?? registry[kind][id]?.label ?? "",
    };
    return true;
  });
}
export function setGuestStatus(
  dataDir: string,
  id: string,
  status: AccessStatus,
  label?: string,
) {
  return setStatus(dataDir, "guests", id, status, label);
}
export function setGroupStatus(
  dataDir: string,
  id: string,
  status: AccessStatus,
  label?: string,
) {
  return setStatus(dataDir, "groups", id, status, label);
}
