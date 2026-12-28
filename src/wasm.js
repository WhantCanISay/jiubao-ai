// 浏览器里的 WASM 运行时：不装本机执行器、不占酒馆服务器权限，
// 任何能打开酒馆页面的设备（手机、平板、云酒馆）都一样能用。
//
//   python / python3 / py → Pyodide（CPython 编译成 WebAssembly，随扩展内置）
//   bash / sh / shell     → bashkit（bash 解释器编译成 WebAssembly，随扩展内置）
//
// 结构：父页面 → sandbox iframe（只给 allow-scripts）→ Web Worker（data: URL 的模块 Worker）。
//   - iframe 不给 allow-same-origin：脚本拿不到酒馆的 localStorage / cookie / 页面对象；
//   - 正常路径在 Worker 里跑：页面主线程不卡，超时/停止直接拆 iframe（Worker 一起没了），
//     所以 `while True: pass` 这种死循环也能按时停住；
//   - 少数浏览器起不了 data: 模块 Worker 时，退回 iframe 主线程里跑（同一份代码），功能一样，
//     只是那种情况下死循环会卡页面、只能刷新。
// 只需要「脚本 + WebAssembly」：不用 SharedArrayBuffer、不用 COOP/COEP 跨源隔离头。
// 运行时由父页面读取扩展自己的 vendor 文件再交给不透明 Worker；不访问外部 CDN，加载后一直复用
// （同一个页面会话里虚拟 /work 里的文件都在）；刷新页面就没了。
// /work 就是当前工作区（跟 linux 虚拟机的 /mnt/ws 同一份）：开跑前推入、跑完写回，见 ws-mount.js。

import { OFAI } from './state.js';
import { newMountState, mountPrepare, mountCommit, mountFail, joinMountNotes, mountMirrorWorker } from './ws-mount.js';

const PYODIDE_VERSION = '314.0.8';
const BASHKIT_VERSION = '0.24.0';
const BOOT_TIMEOUT_MS = 180000; // 本地资源也可能在慢网络/云酒馆上花时间传输，给足启动余量
const MAX_OUT = 500000;         // worker 里先截一下，别让 postMessage 搬几十兆
const WORKER_ALIVE_WAIT_MS = 5000; // 等 Worker 出声；没声就退回主线程

// 计划内运行时的可执行文件全部随扩展发行；这些 new URL 是字面相对路径，发布闭包会带上它们。
// 父页面负责同源读取（有酒馆登录态），再把内容送进 allow-scripts 的不透明 iframe/Worker。
const WASM_FILES = {
    python: {
        pyodideMjs: [new URL('../vendor/pyodide/pyodide.mjs', import.meta.url).href, 'text'],
        pyodideAsmMjs: [new URL('../vendor/pyodide/pyodide.asm.mjs', import.meta.url).href, 'text'],
        pyodideAsmWasm: [new URL('../vendor/pyodide/pyodide.asm.wasm', import.meta.url).href, 'buffer'],
        pythonStdlibZip: [new URL('../vendor/pyodide/python_stdlib.zip', import.meta.url).href, 'buffer'],
        pyodideLock: [new URL('../vendor/pyodide/pyodide-lock.json', import.meta.url).href, 'json'],
        micropipWheel: [new URL('../vendor/pyodide/micropip-0.11.1-py3-none-any.whl', import.meta.url).href, 'buffer'],
    },
    bash: {
        bashkitIndex: [new URL('../vendor/bashkit/index.js', import.meta.url).href, 'text'],
        bashkitGlue: [new URL('../vendor/bashkit/bashkit_wasm.js', import.meta.url).href, 'text'],
        bashkitFunctions: [new URL('../vendor/bashkit/runtime-functions.js', import.meta.url).href, 'text'],
        bashkitWasm: [new URL('../vendor/bashkit/bashkit_wasm_bg.wasm', import.meta.url).href, 'buffer'],
    },
};

async function loadWasmFiles(kind) {
    const spec = WASM_FILES[kind];
    if (!spec) throw new Error('未知的内置运行时：' + kind);
    const assets = {};
    await Promise.all(Object.entries(spec).map(async ([key, [url, as]]) => {
        const r = await fetch(url, { cache: 'force-cache' });
        if (!r.ok) throw new Error('内置 ' + (kind === 'python' ? 'Python' : 'bash') + ' 运行时缺少文件：' + url.split('/').slice(-2).join('/') + ' HTTP ' + r.status);
        assets[key] = as === 'text' ? await r.text() : as === 'json' ? await r.json() : await r.arrayBuffer();
    }));
    return assets;
}

export function wasmLanguageOf(language) {
    const s = String(language || '').trim().toLowerCase();
    if (s === 'python' || s === 'python3' || s === 'py') return 'python';
    if (s === 'bash' || s === 'sh' || s === 'shell') return 'bash';
    return '';
}

// 下面两个适配器 + ws-mount.js 的 mountMirrorWorker 都会被 toString() 塞进 Worker，
// 所以函数体必须自洽（只能用参数 py / sh 和标准全局对象）。

/** Worker 里 Pyodide（MEMFS）的挂载适配器。 */
function makePyWsAdapter(py) {
    function rm(p) {
        let st;
        try { st = py.FS.stat(p); } catch (e) { return; }
        if ((st.mode & 61440) === 16384) {
            let names = [];
            try { names = py.FS.readdir(p) || []; } catch (e) { /* 空 */ }
            for (const nm of names) { if (nm === '.' || nm === '..') continue; rm(p + '/' + nm); }
            try { py.FS.rmdir(p); } catch (e) { /* 删不掉就留着 */ }
        } else {
            try { py.FS.unlink(p); } catch (e) { /* 删不掉就留着 */ }
        }
    }
    return {
        root: '/work',
        list: (dir) => { try { return py.FS.readdir(dir) || []; } catch (e) { return []; } },
        kind: (p) => {
            try {
                const m = py.FS.stat(p).mode & 61440;
                return m === 16384 ? 'dir' : (m === 32768 ? 'file' : 'other');
            } catch (e) { return ''; }
        },
        read: (p) => py.FS.readFile(p),
        write: (p, u8) => {
            try {
                const m = py.FS.stat(p).mode & 61440;
                if (m !== 32768) {
                    try { py.FS.unlink(p); } catch (e) { try { py.FS.rmdir(p); } catch (e2) { /* 留着，下一行会报错 */ } }
                }
            } catch (e) { /* 新文件 */ }
            py.FS.writeFile(p, u8);
        },
        mkdir: (p) => { py.FS.mkdir(p); },
        remove: (p) => rm(p),
        clear: () => {
            let names = [];
            try { names = py.FS.readdir('/work') || []; } catch (e) { /* 空 */ }
            for (const nm of names) { if (nm !== '.' && nm !== '..') rm('/work/' + nm); }
        },
    };
}

/** Worker 里 bashkit VFS 的挂载适配器。 */
function makeBashWsAdapter(sh) {
    function rm(p) {
        const fs = sh.fs();
        try { if (!fs.exists(p)) return; } catch (e) { return; }
        let dir = false;
        try { fs.ls(p); dir = true; } catch (e) { dir = false; }
        if (dir) {
            let names = [];
            try { names = fs.ls(p) || []; } catch (e) { /* 空 */ }
            for (const nm of names) { if (nm === '.' || nm === '..') continue; rm(p + '/' + nm); }
            try { fs.remove(p); } catch (e) { /* 删不掉就留着 */ }
        } else {
            try { fs.remove(p); } catch (e) { /* 删不掉就留着 */ }
        }
    }
    return {
        root: '/work',
        list: (dir) => { try { return sh.fs().ls(dir) || []; } catch (e) { return []; } },
        kind: (p) => {
            const fs = sh.fs();
            try { if (!fs.exists(p)) return ''; } catch (e) { return ''; }
            try { fs.ls(p); return 'dir'; } catch (e) { return 'file'; }
        },
        read: (p) => sh.fs().readFileBytes(p),
        write: (p, u8) => { sh.fs().writeFileBytes(p, u8); },
        mkdir: (p) => { sh.fs().mkdir(p); },
        remove: (p) => rm(p),
        clear: () => {
            const fs = sh.fs();
            let names = [];
            try { names = fs.ls('/work') || []; } catch (e) { /* 空 */ }
            for (const nm of names) { if (nm !== '.' && nm !== '..') rm('/work/' + nm); }
        },
    };
}

// ── 运行时代码：Worker 和 iframe 主线程共用一份 ──────────────────────────────
// isWorker=true 时 post 发给自己（由 iframe 壳转给父页面），onmessage 收转发来的任务；
// isWorker=false 时 post 直接发给父页面，监听父页面 postMessage 来的任务。
// 任务消息的判据都是 d.__ofai === 'wasm-run'，两边一样。

// Worker 等 iframe 壳转发父页面取好的本地资源；主线程回退直接等父页面的资源消息。
// 资源放进 Blob URL 在运行设备的内存里加载，不经过网络下载、不靠 CDN，也不把 iframe 改成同源。
function assetsReadySrc(isWorker) {
    if (isWorker) return `
const assetsReady = new Promise((resolve) => {
    const onAssets = (ev) => {
        const d = ev.data || {};
        if (d.__ofai !== 'wasm-assets') return;
        self.removeEventListener('message', onAssets);
        resolve(d.assets || {});
    };
    self.addEventListener('message', onAssets);
});`;
    return `
const assetsReady = new Promise((resolve) => {
    if (window.__ofaiWasmAssets) { resolve(window.__ofaiWasmAssets); return; }
    const onAssets = (ev) => {
        const d = ev.data || {};
        if (d.__ofai !== 'wasm-assets') return;
        window.removeEventListener('message', onAssets);
        resolve(d.assets || {});
    };
    window.addEventListener('message', onAssets);
});`;
}

function pyBootSrc() {
    return `
const assets = await assetsReady;
const pyMakeBlobUrl = (text) => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
const pyEntryUrl = pyMakeBlobUrl(assets.pyodideMjs);
const pyAsmUrl = pyMakeBlobUrl(assets.pyodideAsmMjs);
let pyodideMod = null, pyAsmMod = null;
try {
    pyodideMod = await import(pyEntryUrl);
    pyAsmMod = await import(pyAsmUrl);
} finally {
    URL.revokeObjectURL(pyEntryUrl);
    URL.revokeObjectURL(pyAsmUrl);
}
// 只替换 Pyodide 自己在初始化/读随包 wheel 时的取文件；用户脚本的 pyfetch/open_url 仍走浏览器原 fetch。
const pyBase = 'https://ofai-bundled.invalid/pyodide/';
const pyFiles = new Map([
    ['pyodide.asm.wasm', { buf: assets.pyodideAsmWasm, type: 'application/wasm' }],
    ['python_stdlib.zip', { buf: assets.pythonStdlibZip, type: 'application/zip' }],
    ['micropip-0.11.1-py3-none-any.whl', { buf: assets.micropipWheel, type: 'application/octet-stream' }],
]);
const pyRealFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : ((input && input.url) || String(input));
    if (url.indexOf(pyBase) === 0) {
        const name = url.slice(pyBase.length);
        const item = pyFiles.get(name);
        if (!item) return Promise.reject(new Error('内置 Python 运行时缺少资源：' + name));
        return Promise.resolve(new Response(item.buf, { status: 200, headers: { 'Content-Type': item.type } }));
    }
    return pyRealFetch.call(globalThis, input, init);
};
try {
    py = await pyodideMod.loadPyodide({
        indexURL: pyBase,
        packageBaseUrl: pyBase,
        createPyodideModule: pyAsmMod.default,
        lockFileContents: assets.pyodideLock,
    });
    await py.loadPackage('micropip');
} finally {
    globalThis.fetch = pyRealFetch;
}
try { py.FS.mkdir('/work'); } catch (e) {}
py.runPython("import os\\nos.chdir('/work')");
post({ type: 'ready', runtime: 'pyodide', version: py.version });`;
}

function bashBootSrc() {
    return `
const assets = await assetsReady;
const bashMakeBlobUrl = (text) => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
const bashGlueUrl = bashMakeBlobUrl(assets.bashkitGlue);
const bashFunctionsUrl = bashMakeBlobUrl(assets.bashkitFunctions);
// 官方 index.js 的两个相对 import 指向由同包文件生成的 Blob 模块；wasm 字节由父页面随包读取后显式传给 init。
const bashEntryUrl = bashMakeBlobUrl(assets.bashkitIndex
    .replaceAll('./bashkit_wasm.js', bashGlueUrl)
    .replaceAll('./runtime-functions.js', bashFunctionsUrl));
let bashMod = null;
try {
    bashMod = await import(bashEntryUrl);
    await bashMod.initBashkit(new Uint8Array(assets.bashkitWasm));
} finally {
    URL.revokeObjectURL(bashEntryUrl);
    URL.revokeObjectURL(bashGlueUrl);
    URL.revokeObjectURL(bashFunctionsUrl);
}
sh = new bashMod.Bash({ cwd: '/work', env: { HOME: '/work', USER: 'user' }, customBuiltins: { curl: curlBuiltin } });
try { sh.mkdir('/work'); } catch (e) {}
post({ type: 'ready', runtime: 'bashkit', version: '0.24.0' });`;
}

function pySrc(isWorker) {
    const post = isWorker
        ? 'const post = (m, t) => { if (t && t.length) self.postMessage(m, t); else self.postMessage(m); };'
        : 'const post = (m, t) => { const o = Object.assign({ __ofai: \'wasm\' }, m); if (t && t.length) parent.postMessage(o, \'*\', t); else parent.postMessage(o, \'*\'); };';
    const listenerHead = isWorker ? 'self.onmessage = async (ev) => {' : 'window.addEventListener(\'message\', async (ev) => {';
    const listenerTail = isWorker ? '};' : '});';
    return [
        post,
        "post({ type: 'alive' });",
        'let py = null;',
        'let wm = null;',
        'function getWm() { if (!wm) wm = ofaiWsMirror(makeWsAdapter(py)); return wm; }',
        listenerHead,
        '  const d = ev.data || {};',
        "  if (!d || (d.__ofai !== 'wasm-run' && d.__ofai !== 'wasm-apply')) return;",
        "  if (d.__ofai === 'wasm-apply') {",
        '    (async () => {',
        "      let error = '';",
        "      try { if (!py) throw new Error('运行时还没加载好'); await getWm().apply(d.ws || {}); } catch (e) { error = String((e && e.message) || e); }",
        "      post({ type: 'ws-applied', id: d.id, error });",
        '    })();',
        '    return;',
        '  }',
        "  if (!py) { post({ type: 'result', id: d.id, stdout: '', stderr: '', error: '运行时还没加载好', exitCode: 1 }); return; }",
        '  const out = [], errs = []; let outLen = 0, errLen = 0;',
        '  const LIM = ' + MAX_OUT + ';',
        '  const take = (arr, s, which) => {',
        '    if (which === 0) { if (outLen >= LIM) return; arr.push(s); outLen += s.length + 1; }',
        '    else { if (errLen >= LIM) return; arr.push(s); errLen += s.length + 1; }',
        '  };',
        '  const postResult = async (res) => {',
        "    let ws = null, wsErr = '';",
        "    try { if (wm) ws = await wm.changes(); } catch (e) { wsErr = String((e && e.message) || e); }",
        '    const t = [];',
        '    if (ws) for (const f of ws.changed) { const ab = f.buf && f.buf.buffer; if (ab && !t.includes(ab)) t.push(ab); }',
        "    const msg = Object.assign({ type: 'result', id: d.id }, res);",
        '    if (ws) msg.ws = ws;',
        '    if (wsErr) msg.wsError = wsErr;',
        '    post(msg, t);',
        '  };',
        '  py.setStdout({ batched: (s) => take(out, s, 0) });',
        '  py.setStderr({ batched: (s) => take(errs, s, 1) });',
        "  const inputLines = String(d.input || '').split('\\n'); let inputAt = 0;",
        '  try { if (py.setStdin) py.setStdin({ stdin: () => (inputAt < inputLines.length ? inputLines[inputAt++] : null) }); } catch (e) {}',
        "  let error = '', exitCode = 0;",
        '  try {',
        "    const r = await py.runPythonAsync(String(d.code || ''));",
        '    if (r !== undefined && r !== null) {',
        "      let s = ''; try { s = String(r); } catch (e) {}",
        "      if (s && s !== 'None' && s !== 'undefined') out.push(s);",
        '    }',
        '  } catch (e) {',
        "    error = String((e && e.message) || e);",
        '    exitCode = 1;',
        "    if (e && e.type === 'SystemExit') {",
        '      const m = /SystemExit: (-?\\d+)/.exec(error);',
        '      exitCode = m ? Number(m[1]) : 1;',
        "      error = '';",
        '    }',
        '  }',
        "  await postResult({ stdout: out.join('\\n'), stderr: errs.join('\\n'), error, exitCode,",
        '                     truncated: outLen >= LIM || errLen >= LIM });',
        listenerTail,
        '(async () => {',
        '  try {',
        assetsReadySrc(isWorker),
        pyBootSrc(),
        "  } catch (e) { post({ type: 'boot-error', error: String((e && e.message) || e) }); }",
        '})();',
    ].join('\n');
}

function bashSrc(isWorker) {
    const post = isWorker
        ? 'const post = (m, t) => { if (t && t.length) self.postMessage(m, t); else self.postMessage(m); };'
        : 'const post = (m, t) => { const o = Object.assign({ __ofai: \'wasm\' }, m); if (t && t.length) parent.postMessage(o, \'*\', t); else parent.postMessage(o, \'*\'); };';
    const listenerHead = isWorker ? 'self.onmessage = async (ev) => {' : 'window.addEventListener(\'message\', async (ev) => {';
    const listenerTail = isWorker ? '};' : '});';
    return [
        post,
        "post({ type: 'alive' });",
        'let sh = null;',
        'let wm = null;',
        'function getWm() { if (!wm) wm = ofaiWsMirror(makeWsAdapter(sh)); return wm; }',
        '// bashkit 里没有网络；给一个 curl 走浏览器的 fetch（对方的跨站策略照样管着）。',
        'async function curlBuiltin(ctx) {',
        '  const argv = Array.from(ctx.argv || []);',
        "  let url = '', method = '', data = null, outFile = '', head = false;",
        '  const headers = {};',
        '  for (let i = 0; i < argv.length; i++) {',
        '    const a = argv[i];',
        "    if (a === '-X' || a === '--request') method = argv[++i] || '';",
        "    else if (a === '-d' || a === '--data' || a === '--data-raw' || a === '--data-binary') data = argv[++i] ?? '';",
        "    else if (a === '-H' || a === '--header') {",
        "      const h = argv[++i] || '';",
        "      const k = h.indexOf(':');",
        '      if (k > 0) headers[h.slice(0, k).trim()] = h.slice(k + 1).trim();',
        "    } else if (a === '-o' || a === '--output') outFile = argv[++i] || '';",
        "    else if (a === '-I' || a === '--head') head = true;",
        "    else if (a.startsWith('-')) { /* -s -S -L -k 这类开关不用管 */ }",
        '    else url = a;',
        '  }',
        "  if (!url) return { stdout: '', stderr: 'curl: 缺少 URL\\n', exitCode: 2 };",
        "  if (!/^[a-z][a-z0-9+.-]*:\\/\\//i.test(url)) url = 'https://' + url;",
        "  const opts = { method: method || (head ? 'HEAD' : (data != null ? 'POST' : 'GET')), headers, redirect: 'follow' };",
        '  if (data != null) {',
        '    opts.body = data;',
        "    if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';",
        '  }',
        '  try {',
        '    const res = await fetch(url, opts);',
        '    const text = await res.text();',
        "    if (outFile && outFile !== '-') { ctx.fs.writeFile(outFile, text); return { stdout: '', stderr: res.ok ? '' : ('curl: HTTP ' + res.status + '\\n'), exitCode: res.ok ? 0 : 22 }; }",
        "    return { stdout: text, stderr: res.ok ? '' : ('curl: HTTP ' + res.status + '\\n'), exitCode: res.ok ? 0 : 22 };",
        '  } catch (e) {',
        "    return { stdout: '', stderr: 'curl: ' + String((e && e.message) || e) + '（对方没给跨站读取权限时浏览器不给读）\\n', exitCode: 6 };",
        '  }',
        '}',
        listenerHead,
        '  const d = ev.data || {};',
        "  if (!d || (d.__ofai !== 'wasm-run' && d.__ofai !== 'wasm-apply')) return;",
        "  if (d.__ofai === 'wasm-apply') {",
        '    (async () => {',
        "      let error = '';",
        "      try { if (!sh) throw new Error('运行时还没加载好'); await getWm().apply(d.ws || {}); } catch (e) { error = String((e && e.message) || e); }",
        "      post({ type: 'ws-applied', id: d.id, error });",
        '    })();',
        '    return;',
        '  }',
        "  if (!sh) { post({ type: 'result', id: d.id, stdout: '', stderr: '', error: '运行时还没加载好', exitCode: 1 }); return; }",
        "  let cmd = String(d.code || '');",
        "  const input = String(d.input || '');",
        '  const postResult = async (res) => {',
        "    let ws = null, wsErr = '';",
        "    try { if (wm) ws = await wm.changes(); } catch (e) { wsErr = String((e && e.message) || e); }",
        '    const t = [];',
        '    if (ws) for (const f of ws.changed) { const ab = f.buf && f.buf.buffer; if (ab && !t.includes(ab)) t.push(ab); }',
        "    const msg = Object.assign({ type: 'result', id: d.id }, res);",
        '    if (ws) msg.ws = ws;',
        '    if (wsErr) msg.wsError = wsErr;',
        '    post(msg, t);',
        '  };',
        '  try {',
        "    if (input) { sh.writeFile('/.ofai_stdin', input); cmd = 'exec < /.ofai_stdin\\n' + cmd; }",
        '    const r = await sh.execute(cmd);',
        "    const clip = (s) => { s = String(s || ''); return s.length > " + MAX_OUT + " ? s.slice(0, " + MAX_OUT + ") + '\\n…（已截断）' : s; };",
        "    await postResult({ stdout: clip(r.stdout), stderr: clip(r.stderr), error: '', exitCode: (r.exitCode == null ? 0 : r.exitCode) });",
        '  } catch (e) {',
        "    await postResult({ stdout: '', stderr: '', error: String((e && e.message) || e), exitCode: 1 });",
        '  }',
        listenerTail,
        '(async () => {',
        '  try {',
        assetsReadySrc(isWorker),
        bashBootSrc(),
        "  } catch (e) { post({ type: 'boot-error', error: String((e && e.message) || e) }); }",
        '})();',
    ].join('\n');
}

// iframe 壳：优先起 data: URL 的模块 Worker；起不来就退回 iframe 主线程跑同一份代码。
function frameHtml(kind, forceMain) {
    const prelude = 'const ofaiWsMirror = ' + mountMirrorWorker.toString() + ';\n'
        + 'const makeWsAdapter = ' + (kind === 'python' ? makePyWsAdapter.toString() : makeBashWsAdapter.toString()) + ';\n';
    const workerSrc = prelude + (kind === 'python' ? pySrc(true) : bashSrc(true));
    const mainSrc = prelude + (kind === 'python' ? pySrc(false) : bashSrc(false));
    const inner = [
        "parent.postMessage({ __ofai: 'wasm', type: 'frame-alive' }, '*');",
        'let w = null; let alive = false;',
        'const mainSrc = ' + JSON.stringify(mainSrc) + ';',
        'function startMain() {',
        '  if (w) { try { w.terminate(); } catch (e) {} w = null; }',
        '  const el = document.createElement(\'script\');',
        "  el.type = 'module';",
        '  el.textContent = mainSrc;',
        '  (document.head || document.documentElement).appendChild(el);',
        '}',
        'if (' + (forceMain ? 'true' : 'false') + ') { startMain(); } else {',
        '  try {',
        '    const src = ' + JSON.stringify(workerSrc) + ';',
        "    w = new Worker('data:text/javascript;charset=utf-8,' + encodeURIComponent(src), { type: 'module' });",
        '    w.onmessage = (ev) => {',
        '      const d = ev.data || {};',
        "      if (d.type === 'alive') { alive = true; return; }",
        '      const t = [];',
        "      if (d.type === 'result' && d.ws && Array.isArray(d.ws.changed)) { for (const f of d.ws.changed) { if (f && f.buf && f.buf.buffer && !t.includes(f.buf.buffer)) t.push(f.buf.buffer); } }",
        "      if (t.length) parent.postMessage(Object.assign({ __ofai: 'wasm' }, d), '*', t); else parent.postMessage(Object.assign({ __ofai: 'wasm' }, d), '*');",
        '    };',
        "    w.onerror = (ev) => { if (alive) parent.postMessage({ __ofai: 'wasm', type: 'boot-error', error: String((ev && ev.message) || 'worker error') }, '*'); else startMain(); };",
        "    setTimeout(() => { if (!alive) startMain(); }, " + WORKER_ALIVE_WAIT_MS + ');',
        "    window.addEventListener('message', (ev) => {",
        "      const d = ev.data || {};",
        "      if (d.__ofai === 'wasm-assets') {",
        '        window.__ofaiWasmAssets = d.assets || {};',
        // 给 Worker 的是结构化克隆副本：即使 Worker 在出声前失败、要退回同文档主线程，资源仍还在。
        '        if (w) w.postMessage({ __ofai: \'wasm-assets\', assets: window.__ofaiWasmAssets });',
        '        return;',
        '      }',
        "      if (!w || (d.__ofai !== 'wasm-run' && d.__ofai !== 'wasm-apply')) return;",
        '      const t = [];',
        "      if (d.__ofai === 'wasm-apply' && d.ws && Array.isArray(d.ws.puts)) { for (const f of d.ws.puts) { if (f && f.buf && f.buf.buffer && !t.includes(f.buf.buffer)) t.push(f.buf.buffer); } }",
        '      if (t.length) w.postMessage(d, t); else w.postMessage(d);',
        '    });',
        '  } catch (e) { startMain(); }',
        '}',
    ].join('\n');
    return '<!doctype html><script>\n' + inner + '\n</scr' + 'ipt>';
}

// ── 父页面这头：运行时池 ─────────────────────────────────────────────────────

const frames = new Map();

function deliverWasmAssets(rt) {
    if (rt.dead || !rt.frameAlive || !rt.pendingAssets) return;
    const assets = rt.pendingAssets;
    rt.pendingAssets = null;
    const transfer = [];
    for (const v of Object.values(assets)) if (v instanceof ArrayBuffer) transfer.push(v);
    try {
        rt.el.contentWindow.postMessage({ __ofai: 'wasm-assets', assets }, '*', transfer);
    } catch (e) {
        rt.bootError = '内置运行时资源交付失败：' + String((e && e.message) || e);
        clearTimeout(rt.bootTimer);
        rt._fail(new Error(rt.bootError));
        teardown(rt);
    }
}

function teardown(rt) {
    if (rt.dead) return;
    rt.dead = true;
    clearTimeout(rt.bootTimer);
    try { window.removeEventListener('message', rt.onMsg); } catch { /* 无所谓 */ }
    try { rt.el.remove(); } catch { /* 无所谓 */ }
    if (frames.get(rt.kind) === rt) frames.delete(rt.kind);
    if (rt.applyPending) {
        const p = rt.applyPending;
        rt.applyPending = null;
        clearTimeout(p.timer);
        if (p.onAbort && p.signal) { try { p.signal.removeEventListener('abort', p.onAbort); } catch { /* 无所谓 */ } }
        p.reject(new Error('浏览器运行时已销毁'));
    }
    if (rt.pending) {
        const p = rt.pending;
        rt.pending = null;
        clearTimeout(p.timer);
        p.reject(new Error('浏览器运行时已销毁'));
    }
}

function createRuntime(kind) {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', 'allow-scripts');
    el.style.cssText = 'position:fixed;left:-9999px;width:0;height:0;border:0;';
    const rt = { kind, el, info: null, bootError: '', pending: null, seq: 0, tail: Promise.resolve(), dead: false, onMsg: null, applyPending: null, ws: newMountState(''), frameAlive: false, pendingAssets: null };
    rt.ready = new Promise((resolve, reject) => { rt._ready = resolve; rt._fail = reject; });
    rt.ready.catch(() => { /* 由调用方处理 */ });
    rt.onMsg = (ev) => {
        if (ev.source !== el.contentWindow) return;
        const d = ev.data || {};
        if (d.__ofai !== 'wasm') return;
        if (d.type === 'frame-alive') {
            rt.frameAlive = true;
            deliverWasmAssets(rt);
            return;
        }
        if (d.type === 'ready') {
            rt.info = d;
            clearTimeout(rt.bootTimer);
            rt._ready(d);
            return;
        }
        if (d.type === 'boot-error') {
            rt.bootError = String(d.error || '加载失败');
            clearTimeout(rt.bootTimer);
            rt._fail(new Error('浏览器运行时加载失败：' + rt.bootError));
            teardown(rt);
            return;
        }
        if (d.type === 'ws-applied' && rt.applyPending) {
            const p = rt.applyPending;
            rt.applyPending = null;
            clearTimeout(p.timer);
            if (p.onAbort && p.signal) { try { p.signal.removeEventListener('abort', p.onAbort); } catch { /* 无所谓 */ } }
            if (d.error) p.reject(new Error(String(d.error)));
            else p.resolve();
            return;
        }
        if (d.type === 'result' && rt.pending) {
            const p = rt.pending;
            rt.pending = null;
            clearTimeout(p.timer);
            if (p.onAbort && p.signal) { try { p.signal.removeEventListener('abort', p.onAbort); } catch { /* 无所谓 */ } }
            p.resolve({
                stdout: String(d.stdout || ''),
                stderr: String(d.stderr || ''),
                error: String(d.error || ''),
                exitCode: d.exitCode == null ? (d.error ? 1 : 0) : d.exitCode,
                truncated: !!d.truncated,
                runtime: rt.info ? rt.info.runtime : '',
                version: rt.info ? rt.info.version : '',
                ws: d.ws || null,
                wsError: String(d.wsError || ''),
            });
        }
    };
    window.addEventListener('message', rt.onMsg);
    rt.bootTimer = setTimeout(() => {
        if (!rt.info) {
            rt._fail(new Error('浏览器运行时加载超时（' + Math.round(BOOT_TIMEOUT_MS / 1000) + ' 秒）：内置资源读取太慢，或扩展安装不完整'));
            teardown(rt);
        }
    }, BOOT_TIMEOUT_MS);
    const forceMain = typeof globalThis !== 'undefined' && !!globalThis.__OFAI_WASM_MAIN_ONLY;
    el.srcdoc = frameHtml(kind, forceMain);
    document.body.appendChild(el);
    frames.set(kind, rt);
    loadWasmFiles(kind).then((assets) => {
        if (rt.dead) return;
        rt.pendingAssets = assets;
        deliverWasmAssets(rt);
    }).catch((e) => {
        if (rt.dead) return;
        rt.bootError = '内置运行时资源读取失败：' + String((e && e.message) || e);
        clearTimeout(rt.bootTimer);
        rt._fail(new Error(rt.bootError));
        teardown(rt);
    });
    return rt;
}

function runOnce(rt, code, input, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        if (rt.dead) return reject(new Error('浏览器运行时已销毁'));
        const id = ++rt.seq;
        const p = { resolve, reject, timer: 0, onAbort: null, signal: signal || null };
        rt.pending = p;
        p.timer = setTimeout(() => {
            if (rt.pending === p) { rt.pending = null; teardown(rt); reject(new Error('脚本超时')); }
        }, timeoutMs || 8000);
        if (signal) {
            p.onAbort = () => {
                if (rt.pending === p) { rt.pending = null; teardown(rt); reject(new Error('脚本已取消')); }
            };
            if (signal.aborted) { p.onAbort(); return; }
            signal.addEventListener('abort', p.onAbort, { once: true });
        }
        try {
            rt.el.contentWindow.postMessage({ __ofai: 'wasm-run', id, code, input }, '*');
        } catch (e) {
            rt.pending = null;
            clearTimeout(p.timer);
            reject(e);
        }
    });
}

/** 把工作区变化推进 iframe 里的 /work（不算在脚本 timeoutMs 里）。 */
function applyOnce(rt, ws, signal) {
    return new Promise((resolve, reject) => {
        if (rt.dead) return reject(new Error('浏览器运行时已销毁'));
        const id = ++rt.seq;
        const p = { resolve, reject, timer: 0, onAbort: null, signal: signal || null };
        rt.applyPending = p;
        p.timer = setTimeout(() => {
            if (rt.applyPending === p) {
                rt.applyPending = null;
                reject(new Error('同步工作区超时'));
                teardown(rt);
            }
        }, 180000);
        if (signal) {
            p.onAbort = () => {
                if (rt.applyPending === p) {
                    rt.applyPending = null;
                    reject(new Error('脚本已取消'));
                    teardown(rt);
                }
            };
            if (signal.aborted) { p.onAbort(); return; }
            signal.addEventListener('abort', p.onAbort, { once: true });
        }
        try {
            const transfer = [];
            for (const f of (ws.puts || [])) {
                if (f && f.buf && f.buf.buffer && !transfer.includes(f.buf.buffer)) transfer.push(f.buf.buffer);
            }
            rt.el.contentWindow.postMessage({ __ofai: 'wasm-apply', id, ws }, '*', transfer);
        } catch (e) {
            rt.applyPending = null;
            clearTimeout(p.timer);
            reject(e);
        }
    });
}

function waitReady(rt, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) return reject(new Error('脚本已取消'));
        let done = false;
        const onAbort = () => { if (done) return; done = true; reject(new Error('脚本已取消')); };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        rt.ready.then((info) => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', onAbort); resolve(info); },
            (e) => { if (done) return; done = true; if (signal) signal.removeEventListener('abort', onAbort); reject(e); });
    });
}

/**
 * 在浏览器里跑 python / bash。
 * 返回 { stdout, stderr, error, exitCode, runtime, version, durationMs, truncated }。
 * 超时 / 取消时这个运行时会被销毁（Worker 一起没了，下一次调用重新加载）；
 * 首次从扩展目录读取内置文件的时间不算在 timeoutMs 里。
 */
export async function runWasmScript({ language, code, input = '', signal, timeoutMs = 30000 }) {
    const kind = wasmLanguageOf(language);
    if (!kind) throw new Error('不支持的浏览器运行时：' + language);
    let rt = frames.get(kind);
    if (!rt || rt.dead) rt = createRuntime(kind);
    const prev = rt.tail;
    let release;
    rt.tail = new Promise((r) => { release = r; });
    try {
        await prev; // 同一个运行时同时只跑一个脚本
        await waitReady(rt, signal);
        if (signal && signal.aborted) throw new Error('脚本已取消');
        if (!rt.ws) rt.ws = newMountState('');
        const wsId = String(OFAI.currentWorkspaceId || '');
        let mount = { skip: true, notes: [] };
        if (wsId) {
            try { mount = await mountPrepare(rt.ws, wsId); }
            catch (e) { mountFail(rt.ws); throw new Error('工作区挂载失败：' + ((e && e.message) || e)); }
            if (signal && signal.aborted) throw new Error('脚本已取消');
            if (!mount.skip) {
                try { await applyOnce(rt, mount, signal); }
                catch (e) { mountFail(rt.ws); throw new Error('工作区挂载失败：' + ((e && e.message) || e)); }
            }
        }
        const started = Date.now();
        const r = await runOnce(rt, String(code || ''), String(input || ''), timeoutMs, signal);
        const { ws: wsOut, wsError: wsErr, ...rest } = r;
        const notes = [...(mount.notes || [])];
        if (wsErr) { mountFail(rt.ws); notes.push('脚本结束时读取工作区文件失败：' + wsErr); }
        let commit = { written: [], deleted: [], dirs: { added: [], removed: [] }, notes: [] };
        const wsNow = String(OFAI.currentWorkspaceId || '');
        if (wsOut && wsNow && wsNow === rt.ws.wsId && !rt.ws.broken) {
            try { commit = await mountCommit(rt.ws, wsNow, wsOut); }
            catch (e) { mountFail(rt.ws); notes.push('写回工作区失败：' + ((e && e.message) || e)); }
        } else if (wsOut && wsNow && wsNow !== rt.ws.wsId) {
            notes.push('运行期间切换了工作区，这次脚本写出的文件没有写回。');
        } else if (wsOut && !wsNow) {
            notes.push('工作区已不存在，这次脚本写出的文件没有写回。');
        }
        if (wsOut && Array.isArray(wsOut.ignored) && wsOut.ignored.length) {
            notes.push('有没同步回工作区的文件：' + wsOut.ignored.slice(0, 3).join('、')
                + (wsOut.ignored.length > 3 ? ' 等 ' + wsOut.ignored.length + ' 个' : ''));
        }
        return {
            ...rest,
            language: kind,
            durationMs: Date.now() - started,
            wsNote: joinMountNotes(notes, commit.notes),
            wsWritten: commit.written,
            wsDeleted: commit.deleted,
        };
    } finally {
        release();
    }
}
