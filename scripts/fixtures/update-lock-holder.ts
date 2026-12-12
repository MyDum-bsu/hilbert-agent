import { renameSync, writeFileSync } from "node:fs";
import { acquireUpdateLock, adoptUpdateLock } from "../lib/version-store.ts";

const [data, ready] = process.argv.slice(2);
if (!data || !ready) throw new Error("update lock holder needs data and ready");
const lock =
  process.argv[4] === "adopt" ? adoptUpdateLock(data) : acquireUpdateLock(data);
// The parent reads immediately on file creation. Publish the complete receipt.
const tmp = ready + ".tmp";
writeFileSync(
  tmp,
  JSON.stringify({ pid: process.pid, acquired: lock !== null }),
);
renameSync(tmp, ready);
setInterval(() => {}, 1_000);
