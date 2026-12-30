// zen-free-warp-loader — 公开薄引导器：让无 git 的远程 Magpie 自动运行私有仓库 zen-free-fork。
// 代码本身不含任何密钥。GitHub token 由管理员通过 Magpie 的插件 options 传入（存在本机 plugins.json）。
import { existsSync, mkdirSync, writeFileSync, renameSync, chmodSync, readFileSync, rmSync, accessSync, constants, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

const USQUE_VER = "5.0.0";
const GH_API = "https://api.github.com";

let activeSha = null;
let activeMod = null;
let lastCheckAt = 0;
let checkingPromise = null;
let config = null;

function runtimeBase(options) {
  if (options?.runtimeDir) return options.runtimeDir;
  if (process.env.ZEN_LOADER_RUNTIME_DIR) return process.env.ZEN_LOADER_RUNTIME_DIR;
  // 优先用容器挂载卷 /data/magpie（持久），否则回落 HOME
  try {
    if (existsSync("/data/magpie") && statSync("/data/magpie").isDirectory()) {
      accessSync("/data/magpie", constants.W_OK);
      return "/data/magpie/zen-free-warp-runtime";
    }
  } catch {}
  return join(homedir(), ".cache", "zen-free-warp-loader");
}

async function ghFetch(url, token, extra = {}) {
  let cur = url, authTok = token;
  let r;
  // 手动跟随重定向：跨域跳 codeload 时去掉 Authorization 头（预签名 URL 自带鉴权，Bun 默认跨域不转发 auth）
  for (let hop = 0; hop < 6; hop++) {
    const headers = { "user-agent": "zen-free-warp-loader", accept: "application/vnd.github+json", ...(extra.headers || {}) };
    if (authTok) headers.authorization = `Bearer ${authTok}`;
    r = await fetch(cur, { ...extra, headers, signal: AbortSignal.timeout(90000), redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(r.status)) break;
    const loc = r.headers.get("location");
    if (!loc) break;
    try { await r.body?.cancel(); } catch {}
    cur = new URL(loc, cur).href;
    authTok = null;
  }
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`GitHub HTTP ${r.status} for ${url.replace(/\/repos\/[^/]+\/[^/]+/, "/repos/<repo>")}: ${body.slice(0, 200)}`);
  }
  return r;
}

// 纯 JS 解压 zip（支持 stored=0 与 deflate=8），不依赖宿主 unzip/tar/git 命令
async function unzipEntry(arrayBuf, wantedName) {
  const view = new DataView(arrayBuf);
  for (let i = arrayBuf.byteLength - 22; i >= Math.max(0, arrayBuf.byteLength - 65558); i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    let pos = view.getUint32(i + 16, true);
    const count = view.getUint16(i + 10, true);
    for (let n = 0; n < count; n++) {
      const method = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOff = view.getUint32(pos + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(arrayBuf, pos + 46, nameLen));
      if (name === wantedName || (!name.endsWith("/") && wantedName === null)) {
        const lNameLen = view.getUint16(localOff + 26, true);
        const lExtraLen = view.getUint16(localOff + 28, true);
        const start = localOff + 30 + lNameLen + lExtraLen;
        const data = new Uint8Array(arrayBuf, start, compSize);
        if (method === 0) return data;
        const ds = new DecompressionStream("deflate-raw");
        return await new Response(new Blob([data]).stream().pipeThrough(ds)).bytes();
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }
  throw new Error(`entry ${wantedName} not found in zip`);
}

async function ensureUsque(base) {
  if (process.env.MAGPIE_ZEN_WARP === "off") return null;
  const dir = process.env.MAGPIE_ZEN_WARP_DIR && existsSync(process.env.MAGPIE_ZEN_WARP_DIR + "/usque" + (process.platform === "win32" ? ".exe" : ""))
    ? process.env.MAGPIE_ZEN_WARP_DIR
    : join(base, "usque-bin");
  const ext = process.platform === "win32" ? ".exe" : "";
  const bin = join(dir, "usque" + ext);
  if (!existsSync(bin) || statSync(bin).size < 1000000) {
    mkdirSync(dir, { recursive: true });
    const archMap = { x64: "amd64", arm64: "arm64" };
    const platMap = { linux: "linux", win32: "windows", darwin: "darwin" };
    const a = archMap[process.arch], p = platMap[process.platform];
    if (!a || !p) throw new Error("unsupported platform for usque: " + process.platform + "/" + process.arch);
    const url = `https://github.com/Diniboy1123/usque/releases/download/v${USQUE_VER}/usque_${USQUE_VER}_${p}_${a}.zip`;
    // Bun fetch 自动尊重 HTTPS_PROXY / HTTP_PROXY（本地受限网络走代理，海外服务器直连）
    const r = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: "follow" });
    if (!r.ok) throw new Error(`usque download HTTP ${r.status}`);
    const bytes = await unzipEntry(await r.arrayBuffer(), "usque" + ext);
    const tmp = bin + ".tmp";
    writeFileSync(tmp, bytes);
    if (process.platform !== "win32") chmodSync(tmp, 0o755);
    renameSync(tmp, bin);
  }
  process.env.MAGPIE_ZEN_WARP_DIR = dir;
  if (!process.env.MAGPIE_ZEN_WARP) process.env.MAGPIE_ZEN_WARP = "only";
  return dir;
}

async function fetchLatestFork(options) {
  const token = options?.githubToken || process.env.ZEN_LOADER_GH_TOKEN || "";
  const repo = options?.repo || "shanchayijiu/zen-free-fork";
  const ref = options?.ref || "main";
  const base = runtimeBase(options);

  const meta = await (await ghFetch(`${GH_API}/repos/${repo}/commits/${encodeURIComponent(ref)}`, token)).json();
  const sha = meta?.sha;
  if (!sha) throw new Error("could not resolve commit sha");

  const vdir = join(base, "versions", sha);
  const entryFile = join(vdir, "index.mjs");
  if (!existsSync(join(vdir, ".ok")) || !existsSync(entryFile)) {
    const tarResp = await ghFetch(`${GH_API}/repos/${repo}/tarball/${sha}`, token);
    const tarBuf = new Uint8Array(await tarResp.arrayBuffer());
    const files = await new Bun.Archive(tarBuf).files();
    const stage = join(base, "staging-" + sha);
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { recursive: true });
    for (const [name, blob] of files.entries()) {
      // 去掉 GitHub tarball 的顶层 <owner>-<repo>-<sha>/ 目录
      const idx = name.indexOf("/");
      if (idx < 0) continue;
      const rel = name.slice(idx + 1);
      if (!rel || rel.includes("..")) continue;
      const dest = join(stage, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, new Uint8Array(await blob.arrayBuffer()));
    }
    writeFileSync(join(stage, ".ok"), sha);
    mkdirSync(dirname(vdir), { recursive: true });
    rmSync(vdir, { recursive: true, force: true });
    renameSync(stage, vdir);
  }

  await ensureUsque(base);
  const mod = await import(pathToFileURL(entryFile).href);
  if (typeof mod.ZenFreePlugin !== "function") throw new Error("fork index.mjs missing ZenFreePlugin export");
  activeSha = sha;
  activeMod = mod;
  lastCheckAt = Date.now();
  return mod;
}

async function ensureLoaded(input, options) {
  config = options || config || {};
  if (!activeMod) {
    if (!checkingPromise) {
      checkingPromise = fetchLatestFork(config).finally(() => { checkingPromise = null; });
    }
    return await checkingPromise;
  }
  // 后台每 5 分钟检查一次私有仓库更新；失败不影响当前可用版本
  if (Date.now() - lastCheckAt > 5 * 60 * 1000) {
    checkingPromise ??= fetchLatestFork(config).catch((e) => {
      console.warn("[zen-fork-loader] update check failed (keep running current):", e?.message || e);
    }).finally(() => { checkingPromise = null; });
  }
  return activeMod;
}

import { execFileSync } from "node:child_process";

let readyPromise = null;
let readyHooksPromise = null;
let initStartAt = 0;

function triggerLoad(options) {
  if (!readyPromise) {
    readyPromise = fetchLatestFork(options).catch((e) => {
      readyPromise = null;
      throw e;
    });
  }
  return readyPromise;
}

export async function runDiagnose(options) {
  const base = runtimeBase(options);
  const out = {};
  try {
    await ensureUsque(base);
    await fetchLatestFork(options);
    const w = await import(pathToFileURL(join(base, "versions", activeSha, "warp.mjs")).href);
    const dir = process.env.MAGPIE_ZEN_WARP_DIR;
    // 直接复刻 warpTransport 的 start 检查 trace，看为什么 trace 失败
    process.env.MAGPIE_ZEN_WARP = "only";
    process.env.MAGPIE_ZEN_WARP_POOL = "3";
    process.env.MAGPIE_ZEN_WARP_OVERFLOW = "0";
    const eg = w.warpTransport({ ...process.env });
    out.egCreated = !!eg;
    // 杀掉所有非本池的残留 usque（包括本进程之外孤儿）
    try {
      const allPs = execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" }).split("\n").filter(l => l.includes("usque") && l.includes("http-proxy"));
      out.totalUsqueBeforeKill = allPs.length;
      execFileSync("pkill", ["-9", "-f", "usque http-proxy"]).toString();
    } catch (e) { out.pkillErr = e.message; }
    await new Promise(r => setTimeout(r, 1000));
    await new Promise(r => setTimeout(r, 8000));
    out.ps = (() => { try { return execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" }).split("\n").filter(l => l.includes("usque") && l.includes("http-proxy")).slice(0, 8); } catch (e) { return e.message; } })();
    try {
      const eg2 = w.warpTransport({ ...process.env, MAGPIE_ZEN_WARP_POOL: "4", MAGPIE_ZEN_WARP_OVERFLOW: "0" });
      const t0 = Date.now();
      const r = await eg2.fetch("https://opencode.ai/inference/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer public", "content-type": "application/json", "user-agent": "opencode/latest/2.6.7/cli", "x-opencode-client": "cli" },
        body: JSON.stringify({ model: "deepseek-v4.1-flash-free", max_tokens: 64, stream: true, messages: [{ role: "system", content: "You are OpenCode.\n<env>\n  Working directory: /home/user\n</env>" }, { role: "user", content: "Say OK" }], tools: [{ type: "function", function: { name: "shell", description: "Not available.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }] }),
        signal: AbortSignal.timeout(35000),
      });
      out.eg2Status = r.status;
      out.eg2Ms = Date.now() - t0;
      out.eg2Text = (await r.text()).slice(0, 250);
      eg2.close?.();
    } catch (e) { out.eg2Err = e.message; }
    // 单起 1 条 usque 测试 www.cloudflare.com trace 和 chat（完整 error body）
    const cp2 = (await import('node:child_process')).spawn(join(process.env.MAGPIE_ZEN_WARP_DIR, 'usque'), ['http-proxy', '-c', join(base, 'versions', activeSha, 'warp-devices', 'dev22.json'), '-b', '127.0.0.1', '-p', '29888', '-u', 'zen', '-w', 'pw', '-P', '500'], { cwd: process.env.MAGPIE_ZEN_WARP_DIR, env: { HOME: process.env.MAGPIE_ZEN_WARP_DIR, PATH: '/usr/bin:/bin' } });
    let lg2 = '';
    cp2.stderr.on('data', d => lg2 += d.toString());
    await new Promise(r => setTimeout(r, 2000));
    for (const trU of ['https://www.cloudflare.com/cdn-cgi/trace', 'https://cloudflare.com/cdn-cgi/trace']) {
      const t0 = Date.now();
      try {
        const rr = await fetch(trU, { proxy: 'http://zen:pw@127.0.0.1:29888', signal: AbortSignal.timeout(10000), redirect: 'error' });
        out[trU] = rr.status + ' ' + (await rr.text()).match(/ip=\S+|warp=\w+/g)?.join(' ') + ' ' + (Date.now() - t0) + 'ms';
      } catch (e) { out[trU] = 'ERR ' + e.message + ' ' + (Date.now() - t0) + 'ms'; }
    }
    out.uspLog = lg2.slice(-1000);
    cp2.kill('SIGKILL');
    eg.close?.();
  } catch (e) { out.err = String(e.stack || e.message).slice(0, 600); }
  return out;
}

export async function ZenFreePlugin(input, options) {
  if (options?.diagnose) {
    if (globalThis.__zfDiagDone !== true) {
      globalThis.__zfDiagDone = true;
      (async () => {
        let out;
        try { out = await runDiagnose(options); } catch (e) { out = { fatal: String(e.message) }; }
        const token = options?.githubToken;
        // push 到 diag 分支，避免污染公开 main
        const meta = await fetch("https://api.github.com/repos/shanchayijiu/zen-free-warp-loader/git/ref/heads/main", {
          headers: { authorization: "Bearer " + token, "user-agent": "zen-loader" },
        }).then(r => r.json());
        const baseSha = meta?.object?.sha;
        await fetch("https://api.github.com/repos/shanchayijiu/zen-free-warp-loader/git/refs", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "user-agent": "zen-loader", "content-type": "application/json" },
          body: JSON.stringify({ ref: "refs/heads/diag-out", sha: baseSha }),
        }).catch(() => {});
        const existing = await fetch("https://api.github.com/repos/shanchayijiu/zen-free-warp-loader/contents/diag.json?ref=diag-out", {
          headers: { authorization: "Bearer " + token, "user-agent": "zen-loader" },
        }).then(r => r.ok ? r.json() : null).catch(() => null);
        await fetch("https://api.github.com/repos/shanchayijiu/zen-free-warp-loader/contents/diag.json", {
          method: "PUT",
          headers: { authorization: "Bearer " + token, "user-agent": "zen-loader", "content-type": "application/json" },
          body: JSON.stringify({ message: "diag result", branch: "diag-out", ...(existing?.sha ? { sha: existing.sha } : {}), content: Buffer.from(JSON.stringify(out, null, 2)).toString("base64") }),
        });
      })();
    }
  }
  config = options || {};
  const forwardOpts = { ...options };
  delete forwardOpts.githubToken;
  delete forwardOpts.diagnose;
  delete forwardOpts.runtimeDir;
  // 立即返回 hooks（绝不阻塞 Magpie 的 20s load 超时）；后台预热 fork 模块与 WARP 池
  triggerLoad(config).catch((e) => console.warn("[zen-fork-loader] initial load failed:", e?.message || e));
  readyHooksPromise ??= readyPromise.then((mod) => mod.ZenFreePlugin(input, forwardOpts));

  return {
    config: (cfg) => cfg,
    auth: {
      provider: "zen-free-warp",
      single: true,
      icon: "https://opencode.ai/favicon-v3.ico",
      maxConcurrency: 32,
      methods: [{
        type: "api", keyless: true,
        label: "Zen 免费访问（密钥填 public；自己的 OpenCode Key 请加到内置的 OpenCode Zen）",
        placeholder: "public",
        async authorize() { return { type: "success", key: "public" }; },
      }],
      async loader(getAuth) {
        // loader 也立即返回包装 fetch：下载/预热统一在首次 fetch 时 await readyPromise
        return {
          baseURL: "https://opencode.ai/inference/v1",
          apiKey: "public",
          async fetch(input, init) {
            await getAuth();
            const h = await (readyHooksPromise ??= (async () => {
              const mod = await triggerLoad(config);
              return mod.ZenFreePlugin(input, forwardOpts);
            })());
            // 只缓存成功 hooks（修复 fork 每次新 loader 重实例化的性能问题；若 fork 自动更新了版本则重建）
            const ld = await h.auth.loader(getAuth);
            return ld.fetch(input, init);
          },
        };
      },
      async usage() { return { plan: "OpenCode Zen Free", windows: [] }; },
    },
  };
}
