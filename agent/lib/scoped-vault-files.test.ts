import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { eraseUserMemory } from "./forget-me.ts";
import { readRecentPassiveGroupContext } from "./telegram-group-passive.ts";
import {
  getTelegramMediaCacheEntry,
  saveTelegramMediaCacheEntry,
} from "./telegram-media-cache.ts";
import { appendDaily, localStamp, saveBlob } from "./vault-daily.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "iva-scoped-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, "scopes", "dm-17");
  const sibling = join(root, "sibling");
  mkdirSync(vault, { recursive: true });
  mkdirSync(sibling);
  return { vault, sibling, dataDir: join(root, "data") };
}

const note = "## 10:00 [group:fixture#17]\nsibling fixture\n";
for (const link of ["directory", "leaf"]) {
  await test(`daily append and passive read refuse a linked ${link}`, (t) => {
    const { vault, sibling } = fixture(t);
    const day = `${localStamp().date}.md`;
    const original = join(sibling, day);
    writeFileSync(original, note);
    const daily = join(vault, "daily");
    if (link === "directory") symlinkSync(sibling, daily);
    else {
      mkdirSync(daily);
      symlinkSync(original, join(daily, day));
    }
    assert.equal(readRecentPassiveGroupContext({ vaultDir: vault }), null);
    assert.throws(() => appendDaily("[text]", "entry", vault));
    assert.equal(readFileSync(original, "utf8"), note);
  });
}

for (const component of ["attachments", "date"]) {
  await test(`blob creation and cache lookup refuse linked ${component}`, async (t) => {
    const { vault, sibling, dataDir } = fixture(t);
    const stamp = localStamp();
    const attachments = join(vault, "attachments");
    const dateDir =
      component === "attachments" ? join(sibling, stamp.date) : sibling;
    if (component === "attachments") {
      mkdirSync(dateDir);
      symlinkSync(sibling, attachments);
    } else {
      mkdirSync(attachments);
      symlinkSync(sibling, join(attachments, stamp.date));
    }
    writeFileSync(join(dateDir, "old.jpg"), "fixture");
    const path = `attachments/${stamp.date}/old.jpg`;
    await saveTelegramMediaCacheEntry(
      "photo",
      { path, vaultDir: vault, at: 1 },
      { dataDir },
    );
    assert.equal(
      await getTelegramMediaCacheEntry("photo", { vaultDir: vault, dataDir }),
      null,
    );
    assert.throws(() =>
      saveBlob(
        new ArrayBuffer(1),
        "new.jpg",
        "photo",
        "image/jpeg",
        stamp,
        vault,
      ),
    );
    assert.equal(existsSync(join(dateDir, "new.jpg")), false);
  });
}

await test("a dangling blob name is occupied, never a creation destination", (t) => {
  const { vault, sibling } = fixture(t);
  const stamp = localStamp();
  const dir = join(vault, "attachments", stamp.date);
  mkdirSync(dir, { recursive: true });
  const missing = join(sibling, "missing.jpg");
  symlinkSync(missing, join(dir, "photo.jpg"));
  const rel = saveBlob(
    new Uint8Array([42]).buffer,
    "photo.jpg",
    "photo",
    undefined,
    stamp,
    vault,
  );
  assert.equal(existsSync(missing), false);
  assert.deepEqual(readFileSync(join(vault, rel)), Buffer.from([42]));
});

await test("forget-me skips linked users and daily directories", (t) => {
  const { vault, sibling } = fixture(t);
  mkdirSync(join(sibling, "17"));
  const day = join(sibling, "day.md");
  writeFileSync(day, note);
  symlinkSync(sibling, join(vault, "users"));
  symlinkSync(sibling, join(vault, "daily"));
  const result = eraseUserMemory({
    vaultDir: vault,
    userId: 17,
    isOwner: false,
    confirmed: false,
  });
  assert.equal(existsSync(join(sibling, "17")), true);
  assert.equal(readFileSync(day, "utf8"), note);
  assert.ok(
    result.status === "erased" &&
      !result.removedUserDir &&
      !result.scrubbedDailyEntries,
  );
});
