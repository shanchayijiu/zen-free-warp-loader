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
let activeEntryFile = null;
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
  activeEntryFile = entryFile;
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

function cleanupOrphanUsque() {
  // 仅在容器/专用运行时清理残留孤儿 usque（避免重启后同设备私钥多隧道互踢）
  if (process.env.ZEN_LOADER_SKIP_CLEANUP === "1") return;
  try {
    execFileSync("pkill", ["-9", "-x", "usque"], { stdio: "ignore", timeout: 5000 });
  } catch {}
}

let loadPromise = null;
let loadedForkMod = null;

function triggerLoad(options, force = false) {
  if (!loadPromise || force) {
    loadPromise = fetchLatestFork(options).then((mod) => {
      loadedForkMod = mod;
      return mod;
    }).catch((e) => {
      loadPromise = null;
      throw e;
    });
  }
  return loadPromise;
}

export async function ZenFreePlugin(input, options) {
  config = options || {};
  // 合理默认池规模（尊重外部已显式设置的 env）
  if (options?.poolSize) process.env.MAGPIE_ZEN_WARP_POOL = String(options.poolSize);
  if (!process.env.MAGPIE_ZEN_WARP_POOL) process.env.MAGPIE_ZEN_WARP_POOL = "8";
  if (options?.overflow !== undefined) process.env.MAGPIE_ZEN_WARP_OVERFLOW = String(options.overflow);
  if (!process.env.MAGPIE_ZEN_WARP_OVERFLOW) process.env.MAGPIE_ZEN_WARP_OVERFLOW = "1";
  cleanupOrphanUsque();

  const forwardOpts = { ...options };
  delete forwardOpts.githubToken;
  delete forwardOpts.diagnose;
  delete forwardOpts.runtimeDir;

  // 立即触发后台预热（不阻塞 load），并保证 load 在 1 秒内返回
  triggerLoad(config).catch((e) => console.warn("[zen-fork-loader] preload failed:", e?.message || e));

  const getHooks = async () => {
    const mod = await triggerLoad(config);
    if (loadedModHookCache.mod !== mod) {
      loadedModHookCache = { mod, promise: Promise.resolve(mod.ZenFreePlugin(input, forwardOpts)) };
    }
    return await loadedModHookCache.promise;
  };

  // Magpie 只读插件顶层的 config/provider 钩子拿模型列表；不转发会 models=[] 导致 "has no endpoint configured"
  const FALLBACK_MODELS = {
    "deepseek-v4.1-flash-free": { name: "DeepSeek V4.1 Flash Free", cost: { input: 0, output: 0 }, limit: { context: 200000, output: 32000 }, reasoning: true, tool_call: true },
    "mimo-v2.6-flash-free": { name: "MiMo V2.6 Flash Free", cost: { input: 0, output: 0 }, limit: { context: 200000, output: 32000 }, reasoning: true, tool_call: true },
    "hy4-flash-free": { name: "Hy4 Flash Free", cost: { input: 0, output: 0 }, limit: { context: 200000, output: 32000 }, reasoning: true, tool_call: true },
  };
  let fallbackCache = null;
  async function fallbackModels() {
    if (fallbackCache) return fallbackCache;
    try {
      await triggerLoad(config);
      const m = await import(pathToFileURL(join(dirname(activeEntryFile || ""), "upstream", "models.mjs")).href).catch(() => null);
      if (m?.bootstrapProvider?.models) {
        fallbackCache = Object.fromEntries(Object.entries(m.bootstrapProvider.models).map(([k, v]) => [k, { ...v, api: { id: k, url: "https://opencode.ai/inference/v1", npm: "@ai-sdk/openai-compatible" } }]));
        if (Object.keys(fallbackCache).length) return fallbackCache;
      }
    } catch {}
    fallbackCache = FALLBACK_MODELS;
    return fallbackCache;
  }

  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider["zen-free-warp"] ??= {
        name: "OpenCode Zen Free (WARP)",
        npm: "@ai-sdk/openai-compatible",
        api: "https://opencode.ai/inference/v1",
        models: FALLBACK_MODELS,
      };
    },
    provider: {
      id: "zen-free-warp",
      async models(provider, opts) {
        const fb = (await fallbackModels());
        try {
          const h = await getHooks();
          if (h.provider?.id === "zen-free-warp" && typeof h.provider.models === "function") {
            const r = await h.provider.models(provider, opts);
            if (r && typeof r === "object" && Object.keys(r).length) return r;
          }
        } catch (e) {
          console.warn("[zen-fork-loader] provider.models fallback:", e?.message || e);
        }
        return fb;
      },
    },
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
        return {
          baseURL: "https://opencode.ai/inference/v1",
          apiKey: "public",
          async fetch(url, init) {
            if (config?.selftest) return selftestRun();
            await getAuth();
            // 每 5 分钟后台检查私有仓库是否有新 commit，有新版本时下一次 loader 自动用新版
            if (loadedForkMod && Date.now() - lastCheckAt > 5 * 60 * 1000) {
              lastCheckAt = Date.now();
              triggerLoad(config, true).catch(() => {});
            }
            const h = await getHooks();
            const ld = await h.auth.loader(getAuth);
            return ld.fetch(url, init);
          },
        };
      },
      async usage() { return { plan: "OpenCode Zen Free", windows: [] }; },
    },
  };
}


async function selftestRun() {
  const out = { bun: Bun.version };
  try {
    const d = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(10000) }).then(r => r.text());
    out.direct = d.split("\n").filter(l => /^(ip|warp)=/.test(l)).join(",");
  } catch (e) { out.directErr = String(e?.message || e).slice(0, 120); }
  try {
    const { spawn } = await import("node:child_process");
    const dir = dirname(activeEntryFile || "");
    const usque = process.env.MAGPIE_ZEN_WARP_DIR + "/usque";
    const port = 54321 + Math.floor(Math.random() * 5000);
    const cfg = join(dir, "warp-devices", "dev7.json");
    const pw = "testpw123";
    const child = spawn(usque, ["http-proxy", "-c", cfg, "-b", "127.0.0.1", "-p", String(port), "-u", "zen", "-w", pw, "-P", "500"], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise((res, rej) => {
      let buf = "";
      const t = setTimeout(() => rej(new Error("usque ready timeout: " + buf.slice(0, 200))), 20000);
      child.stderr.on("data", c => { buf += c.toString(); if (buf.includes("HTTP proxy listening")) { clearTimeout(t); res(); } });
      child.once("exit", code => { clearTimeout(t); rej(new Error("usque exited " + code + ": " + buf.slice(0, 200))); });
    });
    const pstr = `http://zen:${pw}@127.0.0.1:${port}`;
    const pobj = { url: pstr, respectNoProxy: false };
    for (const [k, px] of [["strProxy", pstr], ["objProxy", pobj]]) {
      try {
        const r = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { proxy: px, signal: AbortSignal.timeout(15000) });
        const t = await r.text();
        out[k] = r.status + " " + t.split("\n").filter(l => /^(ip|warp)=/.test(l)).join(",");
      } catch (e) { out[k + "Err"] = String(e?.message || e).slice(0, 120); }
    }
    try {
      const body = { model: "mimo-v2.6-flash-free", max_tokens: 32, stream: true, messages: [{ role: "system", content: "<env>\n  Working directory: /tmp\n</env>" }, { role: "user", content: "Say OK" }], tools: ["bash","read","edit","glob","grep"].map(n => ({ type: "function", function: { name: n, description: "d", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } })) };
      const r = await fetch("https://opencode.ai/inference/openai/v1/chat/completions", { method: "POST", proxy: pstr, headers: { "content-type": "application/json", "authorization": "Bearer public", "user-agent": "opencode/2.6.7", "x-opencode-client": "cli" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      const t = await r.text();
      out.post = r.status + " " + t.replace(/\s+/g, " ").slice(0, 300);
    } catch (e) { out.postErr = String(e?.message || e).slice(0, 120); }
    try { child.kill("SIGKILL"); } catch {}
  } catch (e) { out.usqueErr = String(e?.message || e).slice(0, 200); }
  throw new Error("SELFTEST " + JSON.stringify(out));
}

let loadedModHookCache = { mod: null, promise: null };
