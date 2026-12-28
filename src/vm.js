// 浏览器里的 Linux 虚拟机（v86）：真 Linux 内核 + busybox，能跑 i686 ELF 二进制。
//
// 为什么是它：Pyodide / bashkit 只是把两种语言编译成了 WebAssembly，跑不了别的进程；
// 要在浏览器里跑「真正的原生程序」，只有把一台小电脑整个模拟出来这一条路。
// v86 是开源的 x86 模拟器（WASM），不需要 SharedArrayBuffer、也不需要 COOP/COEP 跨源隔离头，
// 所以普通酒馆页面（没有这些响应头、手机 / 平板 / 云酒馆）也能用。
//
// 结构：父页面 → sandbox iframe（只给 allow-scripts）→ data: 模块 Worker；虚拟机整个跑在
// Worker 线程里（开机、跑脚本都不占酒馆页面主线程）。Linux 镜像（约 10MB）放在扩展自己的
// bin/ 里：父页面同源下载后 postMessage 传给 iframe，iframe 再转给 Worker。
// v86 本体 / v86.wasm / BIOS 也在扩展自己的 bin/v86/ 里（v86 0.5.494；BIOS 取 copy/v86 的
// commit 3d290f2fcdde31e41a70374fc87fc6ba19bc6849；BSD-2 许可，见 bin/v86/LICENSE）：
// 全走同源，不再依赖 CDN（国内 jsDelivr 抽风时也能开机）。
// Linux 镜像 bin/buildroot-bzimage68.bin 取自 copy.sh/v86 的示例镜像（Buildroot 2024.05.2 / Linux 6.8.12 / busybox 1.35）。
// 串口当终端：一次只跑一个脚本，输出靠标记切出来；超时 / 停止直接拆 iframe，整台机器一起没。
// 虚拟机按需启动；没脚本跑的时候暂停（不占 CPU），/root /tmp /mnt 里的东西都留着；
// 闲着 3 分钟没人用就自动卸载（还内存，状态清空），下次用重新开机；刷新页面也会没了。
// 虚拟机是离线的一台机器（没有配网卡），只有 32 位 x86（i686），x86_64 / Windows 程序跑不了。
// 磁盘就是当前工作区：脚本的工作目录是 /mnt/ws（= 工作区根），开跑前自动把工作区推进来、
// 跑完自动写回；对 AI 来说跟 python / bash 的工作目录是同一个地方。挂载细节在 ws-mount.js。

import { OFAI } from './state.js';
import { newMountState, mountPrepare, mountCommit, mountFail, joinMountNotes, mountMirrorWorker } from './ws-mount.js';

const V86_VERSION = '0.5.494';
const VM_IMAGE = new URL('../bin/buildroot-bzimage68.bin', import.meta.url).href;
const VM_V86 = {
    lib: new URL('../bin/v86/libv86.mjs', import.meta.url).href,
    wasm: new URL('../bin/v86/v86.wasm', import.meta.url).href,
    bios: new URL('../bin/v86/seabios.bin', import.meta.url).href,
    vgabios: new URL('../bin/v86/vgabios.bin', import.meta.url).href,
};
const VM_CMDLINE = 'tsc=reliable mitigations=off random.trust_cpu=on';
const VM_MEMORY = 64 * 1024 * 1024;
const VM_BOOT_TIMEOUT_MS = 240000; // 第一次要下镜像 + v86 + BIOS 再开机；手机网络慢也给够
const VM_MAX_OUT = 200000;         // 串口慢慢吐，先在 iframe 里截住
const VM_FILES_MAX = 8 * 1024 * 1024; // files 参数总共最多传这么大
const VM_IDLE_MS = 180000;         // 闲着 3 分钟没人用就自动关机（卸载），把内存还回去；下次用再按需开机

export function vmLanguageOf(language) {
    const s = String(language || '').trim().toLowerCase();
    if (s === 'linux' || s === 'x86' || s === 'i386' || s === 'i686') return 'linux';
    return '';
}

// ── 工作线程里的代码（函数本身会被 toString 塞进 data: 模块 Worker）─────────────
// 虚拟机整个跑在 iframe 里的 Worker 线程：开机、跑脚本占的是线程和 CPU，
// 不占酒馆页面的主线程（不卡界面）；iframe 自己只做一层转发。
function vmWorkerMain(C) {
    'use strict';
    const post = (m, t) => { if (t && t.length) postMessage(m, t); else postMessage(m); };
    const enc = new TextEncoder();
    const MAX = C.maxOut;
    let emu = null;
    let ready = false;
    let setupSent = false;
    let bootBuf = '';
    let run = null;
    let vmPaused = false;
    let mirror = null;

    // 工作区挂载点：9p 文件系统的 /ws（客人那边是 /mnt/ws）。
    // 镜像对账（哈希 / 增删 / 变化）用 ws-mount.js 里同一份 mountMirrorWorker，
    // 这里只实现「怎么在这个 9p 文件系统上列目录 / 读写 / 删」。
    function vmAdapter() {
        const fs9 = () => emu.fs9p;
        const kindOf = (path) => {
            const fs = fs9();
            if (!fs) return '';
            const sp = fs.SearchPath(path);
            if (sp.id === -1) return '';
            let mode = 0;
            try { mode = fs.GetInode(sp.id).mode & 61440; } catch (e) { return ''; }
            return mode === 16384 ? 'dir' : (mode === 32768 ? 'file' : 'other');
        };
        // 自己算父目录和文件名再 Unlink。不能用 fs.DeleteNode(path)：v86 的 SearchPath 在成功时
        // 把 name 返回成 undefined（循环变量越界），DeleteNode 里 Unlink(parentid, undefined) 会抛错
        // （外面 apply 的 try/catch 把它吞了，表现就是文件删不掉、目录清不空）。
        const delPath = (path) => {
            const fs = fs9();
            if (!fs) return;
            try {
                const p = String(path || '').replace(/\/+$/, '');
                const cut = p.lastIndexOf('/');
                if (cut <= 0) return; // 根 /、/ws 自己不动
                const sp = fs.SearchPath(p);
                if (sp.id === -1) return;
                const parent = fs.SearchPath(p.slice(0, cut));
                if (parent.id === -1) return;
                const name = p.slice(cut + 1);
                if (kindOf(p) === 'dir') fs.RecursiveDelete(p);
                fs.Unlink(parent.id, name);
            } catch (e) { /* 删不掉就留着，下一次 reset 会再试 */ }
        };
        return {
            root: '/ws',
            list: (dir) => { try { return fs9().read_dir(dir) || []; } catch (e) { return []; } },
            kind: (path) => kindOf(path),
            read: (path) => fs9().read_file(path),
            write: async (path, u8) => {
                const fs = fs9();
                const sp = fs.SearchPath(path);
                if (sp.id !== -1) {
                    if (kindOf(path) === 'file') {
                        await fs.ChangeSize(sp.id, u8.length);
                        if (u8.length) await fs.Write(sp.id, 0, u8.length, u8);
                        try { fs.GetInode(sp.id).size = u8.length; } catch (e) { /* 已经设过了 */ }
                        return;
                    }
                    delPath(path);
                }
                await emu.create_file(path, u8);
            },
            mkdir: (path) => {
                const fs = fs9();
                const name = path.split('/').pop();
                const sp = fs.SearchPath(path);
                if (sp.parentid === -1) throw new Error('挂载目录里没有父目录：' + path);
                if (sp.id !== -1) {
                    if (kindOf(path) === 'dir') return;
                    delPath(path);
                }
                fs.CreateDirectory(name, sp.parentid);
            },
            remove: (path) => delPath(path),
            clear: () => {
                const fs = fs9();
                let names = [];
                try { names = fs.read_dir('/ws') || []; } catch (e) { names = []; }
                for (const nm of names) {
                    if (nm === '.' || nm === '..') continue;
                    delPath('/ws/' + nm);
                }
            },
        };
    }

    function getMirror() {
        if (!mirror) mirror = ofaiWsMirror(vmAdapter());
        return mirror;
    }

    function send(s) { try { emu.serial0_send(String(s)); } catch (e) { /* 虚拟机已经没了 */ } }

    // 没脚本在跑的时候把模拟器停住（v86 自己的 stop/run）：空转时不再占一个核。
    function pauseVm() {
        if (!emu || vmPaused) return;
        vmPaused = true;
        try { emu.stop().catch(() => { /* 无所谓 */ }); } catch (e) { /* 无所谓 */ }
    }

    function clean(s, id) {
        s = String(s || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        // 串口接到的是 tty，ls 这类命令会吐颜色码；输出里不要这些。
        s = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
        const sent = [
            'echo __OFAI_B_$((' + id + '))__',
            'sh /mnt/ofai_c_' + id + ' < /mnt/ofai_i_' + id + ' 2>&1',
            'echo __OFAI_D_$((' + id + '))__:$?',
        ];
        s = s.split('\n').filter((ln) => sent.indexOf(ln.trim()) < 0).join('\n');
        return s.replace(/^\n+/, '').replace(/\s+$/, '');
    }

    function finish(r, exitCode, cutBytes) {
        let bytes = r.out;
        if (cutBytes > 0) bytes = bytes.slice(0, Math.max(0, bytes.length - cutBytes));
        let text = '';
        try { text = new TextDecoder('utf-8').decode(new Uint8Array(bytes)); } catch (e) { text = ''; }
        const base = { type: 'result', id: r.id, stdout: clean(text, r.id), stderr: '', exitCode, error: '', truncated: r.truncated };
        run = null;
        pauseVm();
        // 扫一遍挂载目录，把变化随结果一起带回去（父页面写回工作区之后这次调用才结束）。
        (async () => {
            let ws = null;
            let wsError = '';
            try { if (mirror) ws = await mirror.changes(); } catch (e) { wsError = String((e && e.message) || e); }
            const msg = Object.assign({}, base);
            if (ws) msg.ws = ws;
            if (wsError) msg.wsError = wsError;
            const transfer = [];
            if (ws) {
                for (const f of ws.changed) {
                    const ab = f.buf && f.buf.buffer;
                    if (ab && !transfer.includes(ab)) transfer.push(ab);
                }
            }
            post(msg, transfer);
        })().catch((e) => {
            post(Object.assign({}, base, { wsError: String((e && e.message) || e) }));
        });
    }

    function checkDone(r) {
        if (!r || !r.started) return;
        const dm = '__OFAI_D_' + r.id + '__:';
        const i = r.scan.indexOf(dm);
        if (i < 0) return;
        const m = /^(-?\d+)\r?\n/.exec(r.scan.slice(i + dm.length));
        if (!m) return;
        // 从 DONE 标记到现在多出来的字节，从输出尾巴上切掉；截断时输出本来就不带回显尾巴。
        const cut = r.truncated ? 0 : (r.scan.length - i);
        finish(r, Number(m[1]), cut);
    }

    function onByte(b) {
        const ch = String.fromCharCode(b);
        if (!ready) {
            bootBuf += ch;
            if (bootBuf.length > 65536) bootBuf = bootBuf.slice(-8192);
            if (!setupSent && bootBuf.indexOf('~% ') >= 0) {
                setupSent = true;
                // 关掉回显、清掉提示符；这几样做完才算开机完成。
                send('stty -echo 2>/dev/null; echo __OFAI_SETUP__; PS1= PS2=\n');
            }
            if (setupSent && /(?:^|\n)__OFAI_SETUP__\r?\n/.test(bootBuf)) {
                ready = true;
                bootBuf = '';
                post({ type: 'ready', runtime: 'v86-linux', version: C.version });
                pauseVm(); // 开机完没人跑脚本之前先停住
            }
            return;
        }
        if (!run) return;
        run.scan = (run.scan + ch).slice(-80);
        if (!run.started) {
            run.pre += ch;
            run.preB.push(b);
            const bm = '__OFAI_B_' + run.id + '__';
            const i = run.pre.indexOf(bm);
            if (i >= 0) {
                run.started = true;
                run.out = run.preB.slice(i + bm.length);
                run.pre = '';
                run.preB = [];
            } else if (run.pre.length > 4096) {
                const cut = run.pre.length - 128;
                run.pre = run.pre.slice(cut);
                run.preB = run.preB.slice(cut);
            }
            return;
        }
        if (run.out.length < MAX) run.out.push(b);
        else run.truncated = true;
        checkDone(run);
    }

    async function start(buf, assets) {
        try {
            const lib = String((assets && assets.lib) || '');
            if (!lib) throw new Error('v86 本体是空的');
            let mod;
            try {
                // Worker 是不透明源：同源文件是父页面读好传进来的，这里用 Blob URL 加载模块。
                const u = URL.createObjectURL(new Blob([lib], { type: 'text/javascript' }));
                try { mod = await import(u); } finally { URL.revokeObjectURL(u); }
            } catch (e) {
                mod = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(lib));
            }
            const V86 = mod.default || mod.V86;
            const wasmBuf = assets.wasm;
            emu = new V86({
                wasm_fn: async (imports) => {
                    const r = await WebAssembly.instantiate(wasmBuf, imports);
                    return r.instance.exports;
                },
                bios: { buffer: assets.bios },
                vga_bios: { buffer: assets.vgabios },
                bzimage: { buffer: buf },
                filesystem: {},
                cmdline: C.cmdline,
                memory_size: C.memory,
                autostart: true,
                disable_keyboard: true,
                disable_speaker: true,
            });
            emu.add_listener('serial0-output-byte', (byte) => onByte(byte));
        } catch (e) {
            post({ type: 'boot-error', error: String((e && e.message) || e) });
        }
    }

    async function handleRun(d) {
        const id = d.id;
        if (!emu) { post({ type: 'result', id, stdout: '', stderr: '', exitCode: 1, truncated: false, error: '虚拟机还没起来' }); return; }
        if (run) { post({ type: 'result', id, stdout: '', stderr: '', exitCode: 1, truncated: false, error: '虚拟机里还有脚本在跑' }); return; }
        if (vmPaused) {
            vmPaused = false;
            try { await emu.run(); } catch (e) { /* 起不来就按后面的报错走 */ }
        }
        // 工作区根目录：没有工作区时 /mnt/ws 也存在（空的），脚本的 cwd 始终是同一处。
        try {
            const fs = emu.fs9p;
            if (fs.SearchPath('/ws').id === -1) fs.CreateDirectory('ws', fs.SearchPath('/').id);
        } catch (e) { /* 建不了就按后面的报错走 */ }
        try {
            // 脚本开头先切到工作区根；/work 链过去，跟 python / bash 里看到的一样。
            const pre = '[ -e /work ] || ln -s /mnt/ws /work 2>/dev/null\ncd /mnt/ws 2>/dev/null || exit 1\n';
            await emu.create_file('ofai_c_' + id, enc.encode(pre + String(d.code || '')));
            await emu.create_file('ofai_i_' + id, enc.encode(String(d.input || '')));
            const list = Array.isArray(d.files) ? d.files : [];
            for (const f of list) {
                const u8 = f.buf instanceof Uint8Array ? f.buf : new Uint8Array(f.buf);
                await emu.create_file(String(f.name), u8);
            }
        } catch (e) {
            post({ type: 'result', id, stdout: '', stderr: '', exitCode: 1, truncated: false, error: '写入虚拟机文件失败：' + String((e && e.message) || e) });
            pauseVm();
            return;
        }
        run = { id, pre: '', preB: [], scan: '', started: false, out: [], truncated: false };
        // 回显是关着的；就算某个镜像没关掉，标记里用 $(( )) 展开，回显的命令和真输出对不上号。
        send('echo __OFAI_B_$((' + id + '))__\n');
        send('sh /mnt/ofai_c_' + id + ' < /mnt/ofai_i_' + id + ' 2>&1\n');
        send('echo __OFAI_D_$((' + id + '))__:$?\n');
    }

    self.addEventListener('message', (ev) => {
        const d = ev.data || {};
        if (d.__ofai !== 'vm-cmd') return;
        if (d.op === 'image' && !emu) { start(d.buf, d); return; }
        if (d.op === 'ws_apply') {
            (async () => {
                let error = '';
                try {
                    if (!emu || !emu.fs9p) throw new Error('虚拟机文件系统还没准备好');
                    // 挂载根：第一次 apply 在第一次跑脚本之前，不能等 handleRun 里再建。
                    try {
                        const fs = emu.fs9p;
                        if (fs.SearchPath('/ws').id === -1) fs.CreateDirectory('ws', fs.SearchPath('/').id);
                    } catch (e) { /* 下面 apply 会报 */ }
                    await getMirror().apply(d.ws || {});
                } catch (e) { error = String((e && e.message) || e); }
                post({ type: 'ws-applied', id: d.id, error });
            })();
            return;
        }
        if (d.op === 'run') {
            if (!ready) { post({ type: 'result', id: d.id, stdout: '', stderr: '', exitCode: 1, truncated: false, error: '虚拟机还没准备好' }); return; }
            handleRun(d);
        }
    });
    post({ type: 'hello' });
}

// ── iframe 里的代码：只做转发（父页面 ⇄ Worker）─────────────────────────────
// 用 data: 模块 Worker（sandbox iframe 里 Blob URL 起不来，之前 wasm.js 验证过这条路）。
function vmFrameMain() {
    'use strict';
    const C = window.__ofaiVmCfg;
    let w = null;
    try {
        w = new Worker('data:text/javascript;charset=utf-8,' + encodeURIComponent(C.workerSrc), { type: 'module' });
    } catch (e) {
        parent.postMessage({ __ofai: 'vm', type: 'boot-error', error: '虚拟机线程起不来：' + String((e && e.message) || e) }, '*');
        return;
    }
    w.onmessage = (ev) => {
        const d = ev.data || {};
        const t = [];
        if (d.type === 'result' && d.ws && Array.isArray(d.ws.changed)) {
            for (const f of d.ws.changed) {
                if (f && f.buf && f.buf.buffer && !t.includes(f.buf.buffer)) t.push(f.buf.buffer);
            }
        }
        if (t.length) parent.postMessage(Object.assign({ __ofai: 'vm' }, d), '*', t);
        else parent.postMessage(Object.assign({ __ofai: 'vm' }, d), '*');
    };
    w.onerror = (ev) => {
        parent.postMessage({ __ofai: 'vm', type: 'boot-error', error: '虚拟机线程出错：' + String((ev && ev.message) || 'error') }, '*');
    };
    window.addEventListener('message', (ev) => {
        const d = ev.data || {};
        if (!d || d.__ofai !== 'vm-cmd') return;
        const transfer = [];
        for (const k of ['buf', 'wasm', 'bios', 'vgabios']) {
            if (d[k] && d[k].byteLength && !transfer.includes(d[k])) transfer.push(d[k]);
        }
        if (Array.isArray(d.files)) {
            for (const f of d.files) {
                if (f && f.buf && f.buf.buffer && !transfer.includes(f.buf.buffer)) transfer.push(f.buf.buffer);
            }
        }
        if (d.ws && Array.isArray(d.ws.puts)) {
            for (const f of d.ws.puts) {
                if (f && f.buf && f.buf.buffer && !transfer.includes(f.buf.buffer)) transfer.push(f.buf.buffer);
            }
        }
        try { w.postMessage(d, transfer); } catch (e) {
            parent.postMessage({ __ofai: 'vm', type: 'boot-error', error: '发消息给虚拟机线程失败：' + String((e && e.message) || e) }, '*');
        }
    });
}

function vmFrameHtml() {
    const cfg = {
        version: 'v86 ' + V86_VERSION, memory: VM_MEMORY, cmdline: VM_CMDLINE, maxOut: VM_MAX_OUT,
    };
    const workerSrc = 'const ofaiWsMirror = ' + mountMirrorWorker.toString() + ';\n'
        + 'const __ofaiVmCfg = ' + JSON.stringify(cfg) + ';\n(' + vmWorkerMain.toString() + ')(__ofaiVmCfg);';
    const frameCfg = JSON.stringify({ workerSrc }).replace(/</g, '\\u003c');
    return '<!doctype html><scr' + 'ipt>window.__ofaiVmCfg = ' + frameCfg + ';</scr' + 'ipt>'
        + '<scr' + 'ipt type="module">(' + vmFrameMain.toString() + ')();</scr' + 'ipt>';
}

// ── 父页面这头：虚拟机池（一个页面会话里只有一台）────────────────────────────

const vms = new Map();
let vmTail = Promise.resolve(); // 整个模块共用一个队列：同一页面一次只跑一个虚拟机脚本

function vmTeardown(rt) {
    if (rt.dead) return;
    rt.dead = true;
    clearTimeout(rt.bootTimer);
    clearTimeout(rt.idleTimer);
    try { window.removeEventListener('message', rt.onMsg); } catch { /* 无所谓 */ }
    try { rt.el.remove(); } catch { /* 无所谓 */ }
    if (vms.get('linux') === rt) vms.delete('linux');
    if (rt.applyPending) {
        const p = rt.applyPending;
        rt.applyPending = null;
        clearTimeout(p.timer);
        p.reject(new Error('Linux 虚拟机已销毁'));
    }
    if (!rt.info && rt._fail) {
        // 还在开机就拆了：排队等开机的调用要收到失败，不能永远挂着。
        try { rt._fail(new Error('Linux 虚拟机已销毁')); } catch { /* 无所谓 */ }
    }
    if (rt.pending) {
        const p = rt.pending;
        rt.pending = null;
        clearTimeout(p.timer);
        p.reject(new Error('Linux 虚拟机已销毁'));
    }
}

function createVm() {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', 'allow-scripts');
    el.style.cssText = 'position:fixed;left:-9999px;width:0;height:0;border:0;';
    const rt = { el, info: null, pending: null, seq: 0, dead: false, onMsg: null, bootTimer: 0, idleTimer: 0, applyPending: null, ws: newMountState('') };
    rt.ready = new Promise((resolve, reject) => { rt._ready = resolve; rt._fail = reject; });
    rt.ready.catch(() => { /* 由调用方处理 */ });
    rt.onMsg = (ev) => {
        if (ev.source !== el.contentWindow) return;
        const d = ev.data || {};
        if (d.__ofai !== 'vm') return;
        if (d.type === 'hello') {
            // 同源取镜像和 v86 那几个文件（用酒馆的登录态；Worker 是不透明源，自己取不了同源文件）。
            const get = (url, what, asText) => fetch(url, { cache: 'force-cache' }).then((r) => {
                if (!r.ok) throw new Error(what + ' HTTP ' + r.status);
                return asText ? r.text() : r.arrayBuffer();
            });
            Promise.all([
                get(VM_IMAGE, 'Linux 镜像'),
                get(VM_V86.lib, 'v86 本体', true),
                get(VM_V86.wasm, 'v86.wasm'),
                get(VM_V86.bios, 'seabios'),
                get(VM_V86.vgabios, 'vgabios'),
            ]).then(([buf, lib, wasm, bios, vgabios]) => {
                if (rt.dead) return;
                el.contentWindow.postMessage(
                    { __ofai: 'vm-cmd', op: 'image', buf, lib, wasm, bios, vgabios },
                    '*',
                    [buf, wasm, bios, vgabios],
                );
            }).catch((e) => {
                if (rt.dead) return;
                rt.bootError = 'Linux 虚拟机资源取不到：' + String((e && e.message) || e);
                clearTimeout(rt.bootTimer);
                rt._fail(new Error(rt.bootError));
                vmTeardown(rt);
            });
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
            rt._fail(new Error('Linux 虚拟机启动失败：' + rt.bootError));
            vmTeardown(rt);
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
            rt._fail(new Error('Linux 虚拟机启动超时（' + Math.round(VM_BOOT_TIMEOUT_MS / 1000) + ' 秒）：网络慢，或者扩展的 bin/ 文件没传全'));
            vmTeardown(rt);
        }
    }, VM_BOOT_TIMEOUT_MS);
    el.srcdoc = vmFrameHtml();
    document.body.appendChild(el);
    vms.set('linux', rt);
    return rt;
}

function encodeFiles(files) {
    const out = [];
    if (!files || typeof files !== 'object') return out;
    const seen = new Set();
    let total = 0;
    for (const rawName of Object.keys(files)) {
        const name = String(rawName || '').split(/[\\/]/).pop().trim();
        if (!name || name === '.' || name === '..') throw new Error('files 里的文件名不行：' + rawName);
        if (name.toLowerCase() === 'ws') throw new Error('files 里的文件名不能用 ws（虚拟机的工作区挂载点）：' + rawName);
        if (/^ofai_/i.test(name)) throw new Error('files 里的文件名不能用 ofai_ 开头（虚拟机自己用）：' + rawName);
        if (seen.has(name)) throw new Error('files 里有重名（只取文件名、不带目录）：' + name);
        seen.add(name);
        const b64 = String(files[rawName] == null ? '' : files[rawName]).replace(/\s+/g, '');
        let bin;
        try { bin = atob(b64); } catch { throw new Error('files[' + rawName + '] 不是合法的 base64'); }
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        total += u8.length;
        if (total > VM_FILES_MAX) throw new Error('files 太大了（超过 ' + Math.round(VM_FILES_MAX / 1024 / 1024) + 'MB）');
        out.push({ name, buf: u8 });
    }
    return out;
}

/**
 * 把工作区变化推进虚拟机。单独一条消息、单独等回复：
 * 这一步的时间不算在脚本的 timeout_ms 里（跟开机时间一样）。
 */
function vmApplyWs(rt, ws, signal) {
    return new Promise((resolve, reject) => {
        if (rt.dead) return reject(new Error('Linux 虚拟机已销毁'));
        if (!rt.info) return reject(new Error('Linux 虚拟机还没准备好'));
        const id = ++rt.seq;
        const p = { resolve, reject, timer: 0, onAbort: null, signal: signal || null };
        rt.applyPending = p;
        p.timer = setTimeout(() => {
            if (rt.applyPending === p) {
                rt.applyPending = null;
                reject(new Error('同步工作区超时'));
                vmTeardown(rt);
            }
        }, 180000);
        if (signal) {
            p.onAbort = () => {
                if (rt.applyPending === p) {
                    rt.applyPending = null;
                    reject(new Error('脚本已取消'));
                    vmTeardown(rt);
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
            rt.el.contentWindow.postMessage({ __ofai: 'vm-cmd', op: 'ws_apply', id, ws }, '*', transfer);
        } catch (e) {
            rt.applyPending = null;
            clearTimeout(p.timer);
            reject(e);
        }
    });
}

function runOneVm(rt, code, input, files, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        if (rt.dead) return reject(new Error('Linux 虚拟机已销毁'));
        if (!rt.info) return reject(new Error('Linux 虚拟机还没准备好'));
        const id = ++rt.seq;
        const p = { resolve, reject, timer: 0, onAbort: null, signal: signal || null };
        rt.pending = p;
        p.timer = setTimeout(() => {
            if (rt.pending === p) { rt.pending = null; vmTeardown(rt); reject(new Error('脚本超时')); }
        }, timeoutMs || 30000);
        if (signal) {
            p.onAbort = () => {
                if (rt.pending === p) { rt.pending = null; vmTeardown(rt); reject(new Error('脚本已取消')); }
            };
            if (signal.aborted) { p.onAbort(); return; }
            signal.addEventListener('abort', p.onAbort, { once: true });
        }
        try {
            const transfer = [];
            for (const f of files) transfer.push(f.buf.buffer);
            rt.el.contentWindow.postMessage({ __ofai: 'vm-cmd', op: 'run', id, code, input, files }, '*', transfer);
        } catch (e) {
            rt.pending = null;
            clearTimeout(p.timer);
            reject(e);
        }
    });
}

function waitVmReady(rt, signal) {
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
 * 在浏览器里的 Linux 虚拟机里跑 sh 脚本。
 * files: { 文件名: base64 }，写到虚拟机的 /mnt/ 下（可以放进 i686 ELF 二进制直接跑）。
 * 返回 { stdout, stderr, error, exitCode, runtime, version, durationMs, truncated }。
 * 超时 / 取消会拆掉整台虚拟机，下一次调用重新开机；开机时间不算在 timeoutMs 里。
 */
export async function runVmScript({ language, code, input = '', files, signal, timeoutMs = 30000 }) {
    if (!vmLanguageOf(language)) throw new Error('不是 Linux 语言：' + language);
    const prev = vmTail;
    let release;
    vmTail = new Promise((r) => { release = r; });
    let handedOff = false; // 排队时被取消：队位等前面跑完再放，别让后面的插队
    try {
        await new Promise((resolve, reject) => {
            let done = false;
            const onAbort = () => {
                if (done) return;
                done = true;
                reject(Object.assign(new Error('脚本已取消'), { ofaiQueued: true }));
            };
            if (signal) {
                if (signal.aborted) return onAbort();
                signal.addEventListener('abort', onAbort, { once: true });
            }
            prev.then(() => {
                if (done) return;
                done = true;
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve();
            });
        });
        if (signal && signal.aborted) throw new Error('脚本已取消'); // 别碰别人正在用的虚拟机
        let rt = vms.get('linux');
        const owner = !rt || rt.dead; // 这台机器是这次调用开的，取消时可以拆掉它
        if (owner) rt = createVm();
        clearTimeout(rt.idleTimer);
        rt.idleTimer = 0;
        try { await waitVmReady(rt, signal); }
        catch (e) { if (owner && signal && signal.aborted) vmTeardown(rt); throw e; }
        if (signal && signal.aborted) throw new Error('脚本已取消');
        const pkgs = encodeFiles(files);
        if (!rt.ws) rt.ws = newMountState('');
        const wsId = String(OFAI.currentWorkspaceId || '');
        let mount = { skip: true, notes: [] };
        if (wsId) {
            try { mount = await mountPrepare(rt.ws, wsId); }
            catch (e) { mountFail(rt.ws); throw new Error('工作区挂载失败：' + ((e && e.message) || e)); }
            if (signal && signal.aborted) throw new Error('脚本已取消');
            if (!mount.skip) {
                try { await vmApplyWs(rt, mount, signal); }
                catch (e) { mountFail(rt.ws); throw new Error('工作区挂载失败：' + ((e && e.message) || e)); }
            }
        }
        const started = Date.now();
        const r = await runOneVm(rt, String(code || ''), String(input || ''), pkgs, timeoutMs, signal);
        const { ws: wsOut, wsError: wsErr, ...rest } = r;
        const notes = [...(mount.notes || [])];
        if (wsErr) { mountFail(rt.ws); notes.push('脚本结束时读取虚拟机文件失败：' + wsErr); }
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
            notes.push('虚拟机里有没同步回工作区的文件：' + wsOut.ignored.slice(0, 3).join('、')
                + (wsOut.ignored.length > 3 ? ' 等 ' + wsOut.ignored.length + ' 个' : ''));
        }
        return {
            ...rest,
            language: 'linux',
            durationMs: Date.now() - started,
            wsNote: joinMountNotes(notes, commit.notes),
            wsWritten: commit.written,
            wsDeleted: commit.deleted,
        };
    } catch (e) {
        if (e && e.ofaiQueued) {
            handedOff = true;
            prev.then(release, release);
        }
        throw e;
    } finally {
        if (!handedOff) {
            release();
            const cur = vms.get('linux');
            if (cur) vmScheduleIdle(cur);
        }
    }
}

// 闲着没人用就自动关机（拆掉 iframe，Worker / WASM 内存全还给浏览器）；下次调用重新开机。
// 测试可以设 globalThis.__OFAI_VM_IDLE_MS 改这个时间。
function vmScheduleIdle(rt) {
    clearTimeout(rt.idleTimer);
    rt.idleTimer = 0;
    if (rt.dead || rt.pending) return;
    const custom = Number(globalThis.__OFAI_VM_IDLE_MS);
    const ttl = custom > 0 ? custom : VM_IDLE_MS;
    rt.idleTimer = setTimeout(() => {
        rt.idleTimer = 0;
        if (rt.dead || rt.pending) return;
        vmTeardown(rt);
    }, ttl);
}
