import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import {
  readOwnerProxyToken,
  readSafePublicProxyTokenFile,
  scrubChildCredentialEnv,
} from "./owner-token-guard.ts";
import { wrapScheduleCommandWithLandlock } from "./schedule-landlock.ts";

function fixture() {
  const root = tempDir("credential-guard-");
  const dir = join(root, "credentials");
  mkdirSync(dir);
  const owner = randomBytes(32).toString("hex");
  const guest = randomBytes(32).toString("hex");
  const pub = join(dir, "public.token");
  const key = join(dir, "owner.token");
  writeFileSync(key, owner + "\n", { mode: 0o600 });
  writeFileSync(pub, guest + "\n", { mode: 0o600 });
  const env = {
    CREDENTIALS_DIRECTORY: dir,
    SECOND_BRAIN_PROXY_TOKEN_FILE: pub,
  };
  return { root, dir, owner, guest, pub, key, env };
}

void test("only the pinned public credential can reach a non-owner transport", () => {
  const { root, dir, owner, guest, pub, key, env } = fixture();
  assert.equal(readOwnerProxyToken(env), owner);
  assert.equal(readSafePublicProxyTokenFile(pub, env), guest);
  symlinkSync(dir, join(root, "mirror"));
  symlinkSync(join(root, "mirror", "owner.token"), join(root, "alias"));
  symlinkSync(join(root, "alias"), join(root, "chain"));
  symlinkSync(join(root, "absent"), join(root, "dangling"));
  writeFileSync(join(root, "copy"), owner);
  writeFileSync(join(root, "huge"), "x".repeat(4097));
  linkSync(key, join(root, "twin"));
  for (const name of [
    "credentials",
    "alias",
    "chain",
    "copy",
    "dangling",
    "huge",
    "twin",
  ]) {
    assert.equal(
      readSafePublicProxyTokenFile(join(root, name), env),
      null,
      name,
    );
  }
  assert.equal(readOwnerProxyToken(env), null);
  writeFileSync(pub, owner);
  assert.equal(readSafePublicProxyTokenFile(pub, env), null);
});

void test("atomic symlink replacement cannot race the public token check", async () => {
  const { root, pub, key, env, guest } = fixture();
  const path = join(root, "active");
  symlinkSync(pub, path);
  const worker = new Worker(
    `
    const fs=require("node:fs");
    const {workerData:{key,pub,path},parentPort}=require("node:worker_threads");
    parentPort.postMessage("started");
    for(let i=0;i<1000;i++){
      fs.symlinkSync(i%2 ? key : pub,path+".next");
      fs.renameSync(path+".next",path);
    }
  `,
    { eval: true, workerData: { key, pub, path } },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once("message", () => resolve());
      worker.once("error", reject);
    });
    for (let i = 0; i < 500; i++) {
      const value = readSafePublicProxyTokenFile(path, env);
      assert.ok(value === null || value === guest, "owner bytes escaped");
    }
  } finally {
    await worker.terminate();
  }
});

void test("private provider credentials never enter a scheduled process or its wake", () => {
  const { key, pub, env } = fixture();
  const child: NodeJS.ProcessEnv = {
    ...env,
    HILBERT_RESEARCH_API_KEY: "test",
    GITHUB_TOKEN: "test",
    KLIPY_API_KEY: "test",
    GOOGLE_CLOUD_ACCESS_TOKEN: "test",
    GEMINI_API_KEY: "test",
    GIPHY_API_KEY: "test",
    TENOR_API_KEY: "test",
    LOCAL_ASR_API_KEY: "test",
    LOCAL_ASR_BEARER_TOKEN: "test",
    GOOGLE_API_KEY: "test",
    SB_PROJECT: "fixture",
    SB_PROJECTS: "fixture,other",
    SB_MCP_TOKEN: "test",
    SB_EMBED_KEY: "test",
    SB_RERANK_KEY: "test",
    BRAVE_API_KEY: "test",
    TAVILY_API_KEY: "test",
    DEEPGRAM_API_KEY: "test",
    FACTORY_HANDOFF_TOKEN_FILE: key,
    SECOND_BRAIN_MCP_TOKEN_FILE: key,
  };
  assert.ok(scrubChildCredentialEnv(child).includes(key));
  assert.deepEqual(child, { SECOND_BRAIN_PROXY_TOKEN_FILE: pub });
});

void test("a public token outside the systemd credentials tree is still read-only", () => {
  const { root, pub, guest } = fixture();
  const env = { SECOND_BRAIN_PROXY_TOKEN_FILE: pub, IVA_LANDLOCK_SANDBOX: "1" };
  const script = `
    import fs from "node:fs";
    const path=process.argv[1];
    process.stdout.write(fs.readFileSync(path,"utf8").trim());
    try{fs.openSync(path,"a");process.exitCode=1;}catch(error){if(error.code!=="EACCES")throw error;}
  `;
  const wrapped = wrapScheduleCommandWithLandlock(
    process.execPath,
    ["--input-type=module", "-e", script, pub],
    env,
    env,
  );
  const result = spawnSync(wrapped.command, wrapped.args, {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, guest);
});

void test("fs-atomic tolerates EACCES and EPERM opening only the root directory", () => {
  const dir = tempDir("durability-");
  const script = `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import assert from "node:assert/strict";
    import {join,dirname} from "node:path";
    const {writeFileAtomic,writeFileAtomicSync}=await import(process.argv[1]);
    const base=process.argv[2];
    let blocked,code,denials=0;
    const refuse=(path)=>{if(path===blocked){denials++;throw Object.assign(new Error("denied"),{code});}};
    const sync=fs.openSync,asyncOpen=fs.promises.open;
    fs.openSync=(p,...args)=>{refuse(p);return sync(p,...args);};
    fs.promises.open=async(p,...args)=>{refuse(p);return asyncOpen(p,...args);};
    syncBuiltinESMExports();
    for(const write of [writeFileAtomicSync,writeFileAtomic]){
      for(const [path,errno,ok] of [["/","EACCES",true],["/","EPERM",true],["/","EIO",false],[base,"EACCES",false]]){
        code=errno;blocked=path;
        const sub=join(base,String(denials));
        fs.mkdirSync(sub);
        const run=async()=>write(join(sub,"out"),"ok");
        if(ok)await run();else await assert.rejects(run);
      }
    }
    assert.equal(denials,8);
  `;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      new URL("./fs-atomic.ts", import.meta.url).href,
      dir,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
