// 工作区 ↔ 浏览器脚本环境（python / bash / linux 虚拟机）的目录镜像。
//
// 目标：对 AI 来说只有一个地方——当前工作区。script 的工作目录就是工作区根，
// 读写相对路径就是读写工作区文件；不用管「虚拟机 / 挂载 / files 参数 / base64」这些事。
//
// 实现：每次 run_script 前后各做一次增量对账（页面这头）：
//   开跑前：工作区里新出现 / 改过的文件推给运行时，删掉 / 改名的从运行时删掉；
//   跑完：运行时里新出现 / 改过的文件写回工作区，删掉 / 改名的在工作区也删掉。
// 运行时那头（vm.js / wasm.js 的 Worker）只保存一份「路径 → 内容哈希」清单和挂载目录。
// 不逐字节搬全量：元数据没变就不读正文；元数据变了但哈希一样（只是 touch）也不重传。
//
// 页面这头不保存正文，只记 { hash, size, updatedAt }；正文每次变化时从工作区读、写回后放掉。
//
// 边界（不是「完美无感」但必须说清的几条）：
//   · 脚本超时 / 取消会把整个运行时拆掉，那次没来得及写回的改动就随运行时一起没了
//     （和进程被 kill 一样）。正常结束（包括 exit code 非 0）都会写回。
//   · 工作区里只同步普通文件和目录；运行时里的符号链接 / 设备文件不回写（会回报一句）。
//   · 整个工作区挂载上限 64MB（默认工作区上限 50MB）；超过上限的文件不回写并回报。
//   · 工作区是唯一真相：页面上改了工作区文件，下一次脚本开跑前会覆盖运行时里那份。

import { readWorkspaceFile, writeWorkspaceFile, deleteWorkspaceFile, getWorkspace, createWorkspaceDir, deleteWorkspaceDir, normalizeWsPath, normalizeDirPath, ancestorDirs, isTombstoned, fileEntityKey, listWorkspaceFiles } from './persist.js';
import { guessMime } from './util.js';
import { WS_POLICY_PATH, canAiEditPolicy } from './ws-policy.js';

// 整个挂载树最多搬多少字节（工作区默认上限 50MB，这里留一点余量）。
export const MOUNT_MAX_BYTES = 64 * 1024 * 1024;

function errText(e) {
    try { return String((e && e.message) || e); } catch { return '未知错误'; }
}

/**
 * 内容哈希：两路 32 位混合（FNV-1a / 乘加循环）拼成短字符串。
 * 只用来判「变没变」，不做安全用途。Worker 里有一份逐字一样的拷贝（vm.js / wasm.js）。
 */
export function mountBytesHash(u8) {
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = 0x9747b28c >>> 0;
    for (let i = 0; i < u8.length; i++) {
        const b = u8[i];
        h1 = Math.imul(h1 ^ b, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ b, 2246822519) >>> 0;
        h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
    }
    return (h1 >>> 0).toString(36) + '-' + (h2 >>> 0).toString(36) + '-' + u8.length.toString(36);
}

/** 一次同步用的状态。runtime 对象上挂一份；运行时被拆掉时跟着丢。 */
export function newMountState(wsId) {
    return {
        wsId: String(wsId || ''),
        files: new Map(), // path → { hash, size, updatedAt, skipped? }
        dirs: new Set(),
        broken: false,
    };
}

/** 路径安全：不带 `..` / 空段 / NUL。工作区里能存的名字，挂载这边也必须能走。 */
export function safeMountPath(raw) {
    const p = normalizeWsPath(raw);
    if (!p) return '';
    const segs = p.split('/');
    for (const s of segs) {
        if (!s || s === '.' || s === '..' || s.includes('\u0000')) return '';
    }
    return p;
}

/** 只取本机 + 服务器索引的合并清单（路径 → 大小 / 时间）。正文不读。 */
async function collectListing(wsId) {
    const map = new Map();
    let local = [];
    try { local = await listWorkspaceFiles(wsId, '', { localOnly: true }); } catch { /* 本地表读不到就只看索引 */ }
    for (const f of (local || [])) {
        const p = safeMountPath(f.path);
        if (!p) continue;
        map.set(p, { size: Number(f.size) || 0, updatedAt: Number(f.updatedAt) || 0 });
    }
    // 刚写进本地表、还没进服务器索引（索引 60 秒缓存）的文件靠上面的本地表兜住；
    // 换设备登录时本地表只有占位或没有，靠索引补。两头都看，缺一不可。
    try {
        const mod = await import('./account-sync.js');
        const idx = await mod.readIndex({ withRoot: false, wsIds: [String(wsId)], maxAgeMs: 60 * 1000 });
        const list = (idx && idx.ok && idx.files && idx.files.has(String(wsId))) ? idx.files.get(String(wsId)) : null;
        for (const f of (list || [])) {
            const p = safeMountPath(f.title || '');
            if (!p || map.has(p)) continue;
            // 本机记录已经没了、索引里还挂着的：多半是本机删过（有墓碑）。
            // 索引里不带 rev，只能问「有没有墓碑」；重建过的话本地表里会有新记录，上面已经收进来了。
            try { if (isTombstoned('file', fileEntityKey(wsId, p), 1)) continue; } catch { /* 墓碑查不到就按索引 */ }
            map.set(p, { size: Number(f.size) || 0, updatedAt: Number(f.updatedAt) || 0 });
        }
    } catch { /* 索引不可用就只用本机那份 */ }
    return map;
}

/** 记录里的正文 → 字节。优先 blob（写回时存的是 Blob），其次 text，最后 base64。 */
async function bytesOfRecord(rec) {
    if (rec && rec.blob && typeof rec.blob.arrayBuffer === 'function') {
        return new Uint8Array(await rec.blob.arrayBuffer());
    }
    if (rec && typeof rec.text === 'string') return new TextEncoder().encode(rec.text);
    if (rec && typeof rec.base64 === 'string') {
        const bin = atob(rec.base64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
    }
    return new Uint8Array(0);
}

/** 能不能当文本给工作区（必须整份是合法 UTF-8、且没有 NUL）。 */
function textOfBytes(u8) {
    try {
        const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(u8);
        return s.includes('\u0000') ? null : s;
    } catch { return null; }
}

/**
 * 开跑前：算出「要推给运行时的文件 / 目录、要删的、备注」。
 * 会把 mirror 更新成「运行时即将拥有的状态」；推失败时调用方调 mountFail(mirror)。
 *
 * 返回 { skip, reset, wsId, puts:[{path,buf,hash}], dels:[string], dirs:[string], delDirs:[string], notes:[string] }
 */
export async function mountPrepare(mirror, wsId) {
    const ws = String(wsId || '');
    const notes = [];
    if (!mirror) mirror = newMountState(ws);
    if (!ws) return { skip: true, reset: false, wsId: '', puts: [], dels: [], dirs: [], delDirs: [], notes };

    let reset = false;
    if (mirror.broken || mirror.wsId !== ws) {
        reset = true;
        mirror.broken = false;
        mirror.wsId = ws;
        mirror.files = new Map();
        mirror.dirs = new Set();
    }

    let listing;
    try { listing = await collectListing(ws); }
    catch (e) { notes.push('列工作区失败：' + errText(e)); listing = new Map(); }

    // 目录 = 显式目录 ∪ 文件路径反推的祖先目录
    const dirSet = new Set();
    try {
        const w = await getWorkspace(ws);
        for (const d of ((w && Array.isArray(w.dirs)) ? w.dirs : [])) {
            const n = normalizeDirPath(d);
            if (n) dirSet.add(n);
        }
    } catch { /* 工作区记录读不到就只按路径反推 */ }
    for (const p of listing.keys()) {
        for (const d of ancestorDirs(p)) if (d) dirSet.add(d);
    }

    const dirs = [...dirSet].filter((d) => !mirror.dirs.has(d)).sort();
    const delDirs = [...mirror.dirs].filter((d) => !dirSet.has(d)).sort((a, b) => b.length - a.length);
    const dels = [];
    for (const p of mirror.files.keys()) {
        if (!listing.has(p)) {
            dels.push(p);
            mirror.files.delete(p);
        }
    }

    const puts = [];
    const skipped = [];
    let used = 0;
    const entries = [...listing.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [path, meta] of entries) {
        const cur = mirror.files.get(path);
        if (cur && cur.size === meta.size && cur.updatedAt === meta.updatedAt) {
            used += cur.skipped ? 0 : (cur.bytes != null ? Number(cur.bytes) : (Number(cur.size) || 0));
            continue;
        }
        // 只是元数据对不上（换设备 / 刚载入）：先看大小，明显超限就不读正文了
        if (meta.size > MOUNT_MAX_BYTES || used + meta.size > MOUNT_MAX_BYTES) {
            if (cur && !cur.skipped && cur.hash) {
                // 原来挂过、现在超限了：先把运行时里那份删掉，别让脚本看到旧内容
                dels.push(path);
            }
            mirror.files.set(path, { hash: (cur && cur.hash) || '', size: meta.size, updatedAt: meta.updatedAt, bytes: 0, skipped: true });
            skipped.push(path);
            continue;
        }
        let rec;
        try { rec = await readWorkspaceFile(ws, path); }
        catch (e) { notes.push('读不到 ' + path + '：' + errText(e)); continue; }
        if (!rec) continue;
        let bytes;
        try { bytes = await bytesOfRecord(rec); }
        catch (e) { notes.push('读不到 ' + path + '：' + errText(e)); continue; }
        const hash = mountBytesHash(bytes);
        const realBytes = bytes.length;
        if (used + realBytes > MOUNT_MAX_BYTES) {
            if (cur && !cur.skipped && cur.hash) dels.push(path);
            mirror.files.set(path, { hash: (cur && cur.hash) || '', size: realBytes, updatedAt: Number(rec.updatedAt) || meta.updatedAt, bytes: 0, skipped: true });
            skipped.push(path);
            continue;
        }
        used += realBytes;
        const recSize = Number(rec.size);
        const st = {
            hash,
            size: Number.isFinite(recSize) ? recSize : realBytes,
            updatedAt: Number(rec.updatedAt) || meta.updatedAt,
            bytes: realBytes,
            skipped: false,
        };
        if (cur && cur.hash === hash) {
            // 字节没变（只是元数据变了）→ 不重传
            mirror.files.set(path, st);
            continue;
        }
        puts.push({ path, buf: bytes, hash });
        mirror.files.set(path, st);
    }
    if (skipped.length) {
        notes.push('工作区太大，有 ' + skipped.length + ' 个文件没装进脚本环境：'
            + skipped.slice(0, 3).join('、') + (skipped.length > 3 ? ' 等' : ''));
    }

    for (const d of dirs) mirror.dirs.add(d);
    for (const d of delDirs) mirror.dirs.delete(d);
    return { skip: false, reset, wsId: ws, puts, dels, dirs, delDirs, notes };
}

/** 挂载 / 回传出错后调用：下一次开跑整份重挂（运行时只以工作区为准）。 */
export function mountFail(mirror) {
    if (mirror) mirror.broken = true;
}

/** 合并备注，别让结果里出现空串 / 重复句。 */
export function joinMountNotes(...lists) {
    const out = [];
    for (const l of lists) {
        for (const s of (Array.isArray(l) ? l : [l])) {
            const t = String(s == null ? '' : s).trim();
            if (t && !out.includes(t)) out.push(t);
        }
    }
    return out.join('；');
}

/**
 * 跑完后：把运行时里变了的东西写回工作区。
 * change: { changed:[{path,buf,hash}], deleted:[string], newDirs:[string], delDirs:[string] }
 * 返回 { written:[path], deleted:[path], dirs:{added,removed}, notes:[string] }
 */
export async function mountCommit(mirror, wsId, change) {
    const ws = String(wsId || '');
    const out = { written: [], deleted: [], dirs: { added: [], removed: [] }, notes: [] };
    if (!ws || !mirror || !change) return out;
    const broken = (msg) => { mirror.broken = true; out.notes.push(msg); };
    const byDeep = (a, b) => b.length - a.length;
    // 原生运行时与工作区是双向镜像。即使 AI 已获准运行 Python/bash/Linux，
    // 在 aiCanEditPolicy=false 时也不能借自动写回改权限文件。直接拒绝落盘，
    // 留工作区原值，并让该运行时下次整份重挂（它的内存镜像已经脏了）。
    const protectPolicy = !canAiEditPolicy();
    const isPolicyFile = (path) => String(path || '').toLowerCase() === WS_POLICY_PATH.toLowerCase();
    const protectsPolicyDir = (dir) => WS_POLICY_PATH.toLowerCase().startsWith(String(dir || '').toLowerCase() + '/');
    const rejectPolicyWrite = () => {
        mirror.broken = true;
        out.notes.push('权限文件 ws/.ofai/settings.json 受保护，脚本对它的改动或删除未写回。只有用户可以在设置中修改权限。');
    };

    for (const raw of (change.deleted || [])) {
        const q = safeMountPath(raw);
        if (!q) { broken('同步删除：路径不对：' + String(raw)); continue; }
        if (protectPolicy && isPolicyFile(q)) { rejectPolicyWrite(); continue; }
        try {
            await deleteWorkspaceFile(ws, q);
            mirror.files.delete(q);
            out.deleted.push(q);
        } catch (e) { broken('删除工作区文件 ' + q + ' 失败：' + errText(e)); }
    }

    for (const raw of ((change.delDirs || []).slice().sort(byDeep))) {
        const q = normalizeDirPath(raw);
        if (!q) continue;
        if (protectPolicy && protectsPolicyDir(q)) { rejectPolicyWrite(); continue; }
        try { await deleteWorkspaceDir(ws, q); }
        catch (e) { out.notes.push('删工作区目录 ' + q + ' 失败：' + errText(e)); }
        mirror.dirs.delete(q);
        out.dirs.removed.push(q);
    }

    for (const raw of ((change.newDirs || []).slice().sort((a, b) => a.length - b.length))) {
        const q = normalizeDirPath(raw);
        if (!q) continue;
        try {
            await createWorkspaceDir(ws, q);
            mirror.dirs.add(q);
            out.dirs.added.push(q);
        } catch (e) { broken('建工作区目录 ' + q + ' 失败：' + errText(e)); }
    }

    for (const f of (change.changed || [])) {
        const q = safeMountPath(f && f.path);
        if (!q) { broken('同步文件：路径不对：' + String(f && f.path)); continue; }
        if (protectPolicy && isPolicyFile(q)) { rejectPolicyWrite(); continue; }
        let buf;
        try {
            buf = (f.buf instanceof Uint8Array) ? f.buf : new Uint8Array(f.buf || new ArrayBuffer(0));
        } catch { broken('同步文件 ' + q + '：内容读不出来'); continue; }
        if (buf.length > MOUNT_MAX_BYTES) {
            broken('脚本生成的文件太大（' + Math.round(buf.length / 1024 / 1024) + 'MB），没写回工作区：' + q);
            continue;
        }
        try {
            const text = textOfBytes(buf);
            let rec;
            if (text != null) {
                let mime = guessMime(q, 'text/plain');
                if (!mime || mime === 'application/octet-stream') mime = 'text/plain';
                rec = await writeWorkspaceFile(ws, q, text, mime);
            } else {
                const mime = guessMime(q, 'application/octet-stream') || 'application/octet-stream';
                rec = await writeWorkspaceFile(ws, q, new Blob([buf], { type: mime }), mime);
            }
            const recSize = Number(rec && rec.size);
            mirror.files.set(q, {
                hash: mountBytesHash(buf),
                size: Number.isFinite(recSize) ? recSize : buf.length,
                updatedAt: Number(rec && rec.updatedAt) || Date.now(),
                bytes: buf.length,
                skipped: false,
            });
            out.written.push(q);
        } catch (e) { broken('写回工作区文件 ' + q + ' 失败：' + errText(e)); }
    }

    return out;
}

/** 让路径列表短一点（结果里只列前几个，剩余的报个数）。 */
export function briefMountList(list, max = 20) {
    const arr = Array.isArray(list) ? list : [];
    if (arr.length <= max) return arr.join('、');
    return arr.slice(0, max).join('、') + ' 等 ' + arr.length + ' 个';
}

/**
 * Worker 里跑的那一半镜像：**这个函数会被 toString() 塞进 Worker**，
 * 所以函数体里不能引用外面的任何东西，只能用参数 adapter。
 *
 * adapter（页面 / Worker 里各实现一份，全部可以是同步或 Promise）：
 *   root   挂载根（'/work' 或 '/ws'）
 *   list(dir)            列目录名（不含 . / ..）
 *   kind(fullPath)       返回 'file' | 'dir' | 'other' | ''
 *   read(fullPath)       返回 Uint8Array（或 Promise）
 *   write(fullPath, u8)  整份覆盖写（父目录必须已存在）
 *   mkdir(fullPath)      建一层目录（父目录必须已存在；已存在不报错或抛错都行）
 *   remove(fullPath)     删文件 / 递归删目录（不存在不报错）
 *   clear()              清空 root 下的所有内容（保留 root 自己）
 *
 * 返回 { apply(d), changes() }：apply 把工作区变化推进挂载目录，changes 扫一遍
 * 挂载目录，对比上次的哈希清单，返回 { changed, deleted, newDirs, delDirs, ignored }。
 */
export function mountMirrorWorker(adapter) {
    const ROOT = String(adapter.root || '');
    const MAX_TOTAL = 64 * 1024 * 1024;
    const MAX_FILE = 64 * 1024 * 1024;
    let wsId = '';
    let files = new Map(); // 挂载目录里的文件：相对路径 → 内容哈希（= 上次对账时的状态）
    let dirs = new Set();

    function hash(u8) {
        let h1 = 0x811c9dc5 >>> 0;
        let h2 = 0x9747b28c >>> 0;
        for (let i = 0; i < u8.length; i++) {
            const b = u8[i];
            h1 = Math.imul(h1 ^ b, 16777619) >>> 0;
            h2 = Math.imul(h2 ^ b, 2246822519) >>> 0;
            h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
        }
        return (h1 >>> 0).toString(36) + '-' + (h2 >>> 0).toString(36) + '-' + u8.length.toString(36);
    }

    function safe(p) {
        const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!s) return '';
        for (const seg of s.split('/')) {
            if (!seg || seg === '.' || seg === '..' || seg.includes('\u0000')) return '';
        }
        return s;
    }

    function safeDir(p) {
        const segs = String(p == null ? '' : p).replace(/\\/g, '/').split('/');
        const out = [];
        for (const raw of segs) {
            const s = raw.trim();
            if (!s || s === '.') continue;
            if (s === '..') { out.pop(); continue; }
            out.push(s);
        }
        return out.join('/');
    }

    function full(rel) {
        return rel ? ROOT + '/' + rel : ROOT;
    }

    function under(p, d) {
        return p === d || p.startsWith(d + '/');
    }

    function ancestors(p) {
        const out = [];
        const cut = p.lastIndexOf('/');
        if (cut < 1) return out;
        const segs = p.slice(0, cut).split('/');
        let cur = '';
        for (const s of segs) { cur = cur ? cur + '/' + s : s; out.push(cur); }
        return out;
    }

    async function kindOf(rel) {
        try { return String((await adapter.kind(full(rel))) || ''); } catch (e) { return ''; }
    }

    async function ensureDir(rel) {
        const q = safeDir(rel);
        if (!q) return;
        let cur = '';
        for (const seg of q.split('/')) {
            cur = cur ? cur + '/' + seg : seg;
            const k = await kindOf(cur);
            if (k === 'dir') { dirs.add(cur); continue; }
            if (k) { try { await adapter.remove(full(cur)); } catch (e) { /* 后面 mkdir 会说 */ } }
            await adapter.mkdir(full(cur));
            dirs.add(cur);
        }
    }

    async function apply(d) {
        if (!d) return;
        if (d.reset) {
            try { await adapter.clear(); } catch (e) { /* 清不干净也不要紧，列表全集会覆盖 */ }
            files = new Map();
            dirs = new Set();
            wsId = '';
        }
        wsId = String(d.wsId || wsId || '');

        for (const raw of (d.dels || [])) {
            const q = safe(raw);
            if (!q) continue;
            try { await adapter.remove(full(q)); } catch (e) { /* 不存在就算了 */ }
            files.delete(q);
        }
        for (const raw of ((d.delDirs || []).slice().sort((a, b) => String(b).length - String(a).length))) {
            const q = safeDir(raw);
            if (!q) continue;
            try { await adapter.remove(full(q)); } catch (e) { /* 不存在就算了 */ }
            for (const k of [...files.keys()]) if (under(k, q)) files.delete(k);
            for (const k of [...dirs]) if (under(k, q)) dirs.delete(k);
        }
        for (const raw of ((d.dirs || []).slice().sort((a, b) => String(a).length - String(b).length))) {
            const q = safeDir(raw);
            if (q) await ensureDir(q);
        }
        for (const f of (d.puts || [])) {
            const q = safe(f && f.path);
            if (!q) continue;
            const cut = q.lastIndexOf('/');
            if (cut > 0) await ensureDir(q.slice(0, cut));
            const u8 = (f.buf instanceof Uint8Array) ? f.buf : new Uint8Array(f.buf || 0);
            await adapter.write(full(q), u8);
            files.set(q, hash(u8));
            for (const a of ancestors(q)) dirs.add(a);
        }
    }

    async function changes() {
        if (!wsId) return null;
        const changed = [];
        const deleted = [];
        const newDirs = [];
        const delDirs = [];
        const ignored = [];
        const present = new Set();
        const curDirs = new Set();
        const nextFiles = new Map();
        let total = 0;
        const oldDirs = dirs;
        const oldFiles = files;

        // 根目录不在（第一次用 / 被删了）：建一个空的
        try { if ((await kindOf('')) !== 'dir') await adapter.mkdir(ROOT); } catch (e) { /* 下面会空 */ }

        const walk = async (rel) => {
            let names = [];
            try { names = (await adapter.list(full(rel))) || []; } catch (e) { names = []; }
            for (const raw of names) {
                const nm = String(raw == null ? '' : raw);
                if (!nm || nm === '.' || nm === '..' || nm.includes('/')) continue;
                const p = rel ? rel + '/' + nm : nm;
                const k = await kindOf(p);
                if (k === 'dir') { curDirs.add(p); await walk(p); continue; }
                if (k !== 'file') { if (k) ignored.push(p); continue; }
                present.add(p);
                let buf = null;
                try { buf = await adapter.read(full(p)); } catch (e) { buf = null; }
                if (!(buf instanceof Uint8Array)) {
                    try { buf = buf == null ? null : new Uint8Array(buf); } catch (e) { buf = null; }
                }
                if (!buf) {
                    ignored.push(p);
                    if (oldFiles.has(p)) nextFiles.set(p, oldFiles.get(p));
                    continue;
                }
                const hh = hash(buf);
                const old = oldFiles.get(p);
                if (old === hh) { nextFiles.set(p, old); continue; }
                if (buf.length > MAX_FILE || total + buf.length > MAX_TOTAL) {
                    ignored.push(p + '（太大）');
                    if (old) nextFiles.set(p, old);
                    continue;
                }
                total += buf.length;
                // 拷一份再带走：bashkit 读出来的可能是 WASM 内存上的视图，不能直接 transfer。
                const out = new Uint8Array(buf.length);
                out.set(buf);
                changed.push({ path: p, buf: out, hash: hh });
                nextFiles.set(p, hh);
            }
        };
        try { await walk(''); } catch (e) { /* 扫崩了就当没变化；父页面会把备注带回去 */ }

        for (const p of oldFiles.keys()) if (!present.has(p)) deleted.push(p);
        for (const d of curDirs) if (!oldDirs.has(d)) newDirs.push(d);
        for (const d of oldDirs) if (!curDirs.has(d)) delDirs.push(d);
        files = nextFiles;
        dirs = curDirs;
        return { changed, deleted, newDirs, delDirs, ignored };
    }

    return { apply, changes };
}
