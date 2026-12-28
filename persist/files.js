// 工作区文件与目录 / 路径安全 / ws 策略 / 切换与迁移
//
// 从 persist.js 整段搬出来的（原样搬运，没有改逻辑）。可变状态统一在 core.js 的 ST 里。

import { CHAT_STATE_NS, DEFAULT_SETTINGS, MODULE_NAME, OFAI, applySession, createEmptySession, getCtx, snapshotSession, toast, currentConversationTitle } from '../src/state.js';
import { runForConv, 会话态, 接上界面 } from '../src/runs.js';
import { onBgHide } from '../src/bg-keepalive.js';
import { gunzipBytesIfNeeded } from '../src/gzip.js';
import { getCapabilities, extensionSettingsBag } from '../src/env.js';
import { normalizeRecommendedAgents } from '../src/recommended-agents.js';
import { cloneJson, guessMime, isProbablyTextMime, uid } from '../src/util.js';
import { WS_POLICY_PATH, applyWsPolicyObject, resetWsPolicyToTemplate, formatWsPolicyFile, templateWsPolicy } from '../src/ws-policy.js';
import { addLog, setStatus } from '../ui/log.js';
import { degradeLegacyHeavyFields, formatVolume, guardSettingsBeforeSave, guardSettingsRegression, noteSettingsBaseline, noteSettingsVolume, settingsVolumeState, stripRecommendedAgentSnapshots } from '../src/settings-guard.js';

import { setSyncStatus } from './core.js';
import { mem, idbRequest, withStore, memFileKey, isPlaceholderRecord, fileEntityKey, entityRevOf, recordTombstones, forgetPlaceholder, storePut, ensureEntityBody, readWorkspaceFileRaw_, afterMutate, withStoreCommit, replaceAllStores } from './core.js';
import { runEntityPulledHook, runConvScrollSaveHook, noteRecent, saveSettings, persistPointer, touchWorkspace, listWorkspaces, getWorkspace, createWorkspace, listConversations, getConversation, createConversation } from './settings.js';
import { createLocalDraft, localDraftOf, updateLocalDraft } from './drafts.js';
import { ensureWorkspaceReady } from './boot.js';

export function normalizeWsPath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/|files\/|ws\/)/, '');
}

export function citeWsPath(path) {
    const p = normalizeWsPath(path);
    return p ? 'ws/' + p : '';
}

export async function listWorkspaceFiles(workspaceId, prefix, opts) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) return [];
    const pre = prefix ? normalizeWsPath(prefix) : '';
    // localOnly：只读本机 files 表（不读 60 秒缓存的服务器索引）。
    // 给「刚写还没进索引」的调用方（工作区挂载对账）用，避免新文件暂时看不见。
    const localOnly = !!(opts && opts.localOnly);
    /* ── 先读服务器索引 ──────────────────────────────────────────────────────
     * 那个工作区那一片索引里已经列全了它的文件：路径、大小、时间、摘要。
     * 正文**不在里面** —— 列目录本来就不该为任何一个文件发请求，这是"按需拉正文"的全部意义。
     *
     * 走索引而不是本地 files 表还有一个实际好处：换台设备登录，看到的是同一份文件清单；
     * 本地表只是缓存，设备之间本来就不该各记一套。
     *
     * 动态 import 是必须的：account-sync.js 静态 import 本模块，这里再静态引回去就成环。
     */
    let fromIndex = null;
    if (!localOnly) {
        try {
            const mod = await import('../src/account-sync.js');
            const idx = await mod.readIndex({ withRoot: false, wsIds: [wsId], maxAgeMs: 60 * 1000 });
            if (idx.ok && idx.files.has(String(wsId))) fromIndex = idx.files.get(String(wsId));
        } catch { /* 索引读不到就往下走本地那条 */ }
    }
    if (fromIndex) {
        return fromIndex
            .map((f) => ({
                id: f.id,
                path: String(f.title || ''),
                // 索引里没有 mime：它属于正文元信息，取正文时才拿得到。
                // 列表上的图标靠路径后缀判断，不受影响；tooltip 里那行 mime 会空着。
                mime: '',
                size: f.size || 0,
                updatedAt: f.updatedAt || 0,
                // 索引条目一律没有正文，点开某一条时才走 ensureEntityBody 去取。
                bodyMissing: true,
            }))
            .filter((f) => f.path)
            .filter((f) => !pre || f.path === pre || f.path.startsWith(pre.endsWith('/') ? pre : pre + '/'))
            .sort((a, b) => String(a.path).localeCompare(String(b.path)));
    }
    let all = [];
    if (OFAI.idbAvailable) {
        /* ⚠️ 这里原来是一句 index('workspaceId').getAll(wsId) —— 把整个工作区的
         * 文件正文（文本，或者图片的 base64）一次性物化进内存。可它只用来列路径/大小/时间，
         * 正文一个字节都不需要（占位记录也不会在这里取正文）。
         * 真机上这一句就是几百 MB 变好几个 GB，和会话列表那条是同一类问题。
         * 改成游标：读一条，只留元数据，正文立刻放掉。 */
        all = await withStore('files', 'readonly', async (store) => new Promise((resolve, reject) => {
            const out = [];
            const req = store.index('workspaceId').openCursor(IDBKeyRange.only(wsId));
            req.onsuccess = () => {
                const cur = req.result;
                if (!cur) { resolve(out); return; }
                const v = cur.value || {};
                out.push({
                    id: v.id,
                    workspaceId: v.workspaceId,
                    path: v.path,
                    mime: v.mime,
                    size: v.size || (typeof v.text === 'string' ? v.text.length : 0),
                    updatedAt: v.updatedAt,
                    rev: v.rev,
                    digest: v.digest,
                    // 正文没跟着读回来这件事，按记录自己的说法如实转述
                    bodyMissing: isPlaceholderRecord(v) === true ? true : undefined,
                });
                cur.continue();
            };
            req.onerror = () => reject(req.error || new Error('IndexedDB 失败'));
        }));
    } else {
        all = [...mem.files.values()].filter((f) => f.workspaceId === wsId);
    }
    return (all || [])
        .filter((f) => !pre || f.path === pre || String(f.path).startsWith(pre.endsWith('/') ? pre : pre + '/'))
        .map((f) => ({
            id: f.id,
            path: f.path,
            mime: f.mime,
            size: f.size || (typeof f.text === 'string' ? f.text.length : 0),
            updatedAt: f.updatedAt,
            text: undefined,
            blob: undefined,
            // 占位记录：元数据在、正文还没取回来。列目录**不**为它发请求（按需拉正文的全部
            // 意义就在这里），但必须把这件事如实标出来 —— 不能让它长得和"这个文件是空的"一样。
            // 真正要正文的路径（readWorkspaceFile / 预览 / library_read）会走 ensureEntityBody。
            bodyMissing: (f.bodyMissing === true || isPlaceholderRecord(f)) || undefined,
        }))
        .sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

/**
 * 从服务器取回正文的文件记录，字节只有 `base64` 一个去处，`blob` 是 null
 * （`persist/core.js` 的 `installFetchedBody` 那条路就是这样写进库的）。
 *
 * 可是**读文件的地方全都看 `rec.blob`**：预览要看图、下载要落盘、OCR/传参要把字节递给接口、
 * 导出要写回 base64…于是"能拉到正文但打不开"——用户看到的就是「本地存储处于降级模式，
 * 暂时无法读取图片」（连下载按钮也一起失效）。实测那张 5.52MB 的 PNG：
 * 记录里 base64 有 7.7MB，blob 是 null。
 *
 * 这里把它补回来。为什么不写回库：库里已经有 base64（那是同步的真相，摘要按它算），
 * 再存一份 blob 等于同样的字节存两遍；而解码一次 5MB 只要几十毫秒，记忆化够用。
 */
const 已解码的图 = new Map(); // id\0size → Blob
export function hydrateBlobFromBase64(rec) {
    if (!rec || rec.blob) return rec;
    if (typeof rec.base64 !== 'string' || !rec.base64) return rec;
    const k = String(rec.id || '') + '\u0000' + String(rec.size || rec.base64.length);
    let blob = 已解码的图.get(k) || null;
    if (!blob) {
        try {
            const bin = atob(rec.base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            blob = new Blob([bytes], { type: rec.mime || 'application/octet-stream' });
        } catch {
            return rec; // 解不开就原样返回，让调用方按"没有正文"处理
        }
        // 只留最近 16 个：手机内存里挂一堆几 MB 的 Blob 不值得
        if (已解码的图.size >= 16) 已解码的图.clear();
        已解码的图.set(k, blob);
    }
    return { ...rec, blob };
}

export async function readWorkspaceFile(workspaceId, path) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    const p = normalizeWsPath(path);
    const rec = await ensureEntityBody('file', fileEntityKey(wsId, p));
    return rec ? hydrateBlobFromBase64(rec) : null;
}
/**
 * 只窥一眼本机这一条文件记录，**不过 ensureEntityBody 闸门**（不会触发任何网络请求）。
 *
 * 为什么需要它：`readWorkspaceFile()` 会在占位记录上主动去服务器取正文。而"按需校验"
 * 那条路（account-sync.js 的 pullEntityIfStale）恰恰要先判断本机到底有没有正文 ——
 * 用 readWorkspaceFile 判断就会在判断阶段先把正文拉一遍，等于自己把要省的那次请求花掉。
 * 所以这里给一个纯读、不触发闸门的入口。
 *
 * 返回可能是占位记录（`bodyMissing === true`）或 null，调用方自己用 isPlaceholderRecord 判。
 */
export async function peekWorkspaceFile(workspaceId, path) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    const p = normalizeWsPath(path);
    if (!wsId || !p) return null;
    try { return (await readWorkspaceFileRaw_(fileEntityKey(wsId, p))) || null; }
    catch { return null; }
}
export async function writeWorkspaceFile(workspaceId, path, content, mime) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const p = normalizeWsPath(path);
    if (!p) throw new Error('文件路径为空');
    const existing = await readWorkspaceFile(wsId, p);
    let text = null;
    let blob = null;
    let size = 0;
    const guessed = mime || guessMime(p, existing?.mime);
    if (content instanceof Blob) {
        blob = content;
        size = content.size;
        if (isProbablyTextMime(guessed, p) && size < 2_000_000) {
            text = await content.text();
        }
    } else if (typeof content === 'string') {
        text = content;
        size = content.length;
        if (!isProbablyTextMime(guessed, p)) blob = new Blob([content], { type: guessed });
    } else if (content && typeof content === 'object') {
        text = JSON.stringify(content, null, 2);
        size = text.length;
    } else {
        text = String(content ?? '');
        size = text.length;
    }
    const rec = {
        id: existing?.id || uid('file'),
        workspaceId: wsId,
        path: p,
        mime: guessed,
        size,
        text: text != null ? text : existing?.text,
        blob: blob || existing?.blob || null,
        updatedAt: Date.now(),
    };
    const cap = Number(OFAI.settings.maxWorkspaceBytes) || 52428800;
    const files = await listWorkspaceFiles(wsId);
    const used = files.reduce((n, f) => n + (f.path === p ? 0 : (f.size || 0)), 0) + size;
    if (used > cap) {
        throw new Error('工作区体积超过上限（' + cap + ' 字节）。导出或删除部分文件后重试。');
    }
    if (OFAI.idbAvailable) {
        // `existing` 是上面 readWorkspaceFile() 拿到的：那里已经过了 ensureEntityBody 闸门 ——
        // 取不回正文就会抛错，**一个字节都不会写到这里**。storePut 是第二道闸（结构闸）：
        // 它看的是"记录自己带不带 bodyMissing 标记"，不依赖调用点有没有记得调闸门。
        await withStore('files', 'readwrite', (store) => { storePut(store, rec); });
    } else {
        mem.files.set(memFileKey(wsId, p), rec);
    }
    await touchWorkspace(wsId);
    if (p === WS_POLICY_PATH && wsId === OFAI.currentWorkspaceId && typeof rec.text === 'string') {
        try { applyWsPolicyObject(JSON.parse(rec.text), wsId, OFAI.settings.wsPolicyTemplate); } catch { /* 保留上一份有效缓存 */ }
    }
    afterMutate();
    // ── 写一个文件就落一个文件（"文件系统参考酒馆本身"）─────────────────────────
    // 漫游开着时，立刻只回写这一个文件实体，不再等"整库推送"那趟车
    // （那一趟要把整库过三遍，手机上推一次就是一次卡死）。防抖/合并由 sync 侧负责。
    try { import('../sync/sync.js').then((m) => m.pushFileAfterWrite(wsId, p)).catch(() => { }); }
    catch { /* 回写失败不影响这次写入已经成功 */ }
    return rec;
}

/**
 * 把**已经写好的**文件记录原样放回库里（put，不清空别的文件）。
 *
 * 为什么需要这么一个口子：账号同步在"覆盖本机之前"会先写一份恢复点/冲突快照
 * （ws/.ofai/conflicts/**，那是"被丢弃的一边还能找回来"的唯一凭据），但紧接着
 * `replaceAllStores()` 会**清空整个 files store** 再写回它自己那份清单 ——
 * 而那份清单是在写恢复点**之前**就算好的，里面没有刚写下的这几个文件。
 * 结果：设置里留着的 recoveryFile 指针指向一个**已经不存在的文件**（读出来是 null），
 * 用户按指针去捞就扑空（实测被 harness_sync_loss 的 C4b/C4/C5/C5b 抓住）。
 *
 * 顺序上刻意保持"先写、再换、再补"：先写是为了换之前就有凭据（中途崩了也捞得到），
 * 补这一步只是把被 store.clear() 顺手冲掉的那几个记录放回去。
 */
export async function putWorkspaceFileRecords(records) {
    const list = (Array.isArray(records) ? records : []).filter((r) => r && r.workspaceId && r.path);
    if (!list.length) return 0;
    if (OFAI.idbAvailable) {
        await withStoreCommit('files', 'readwrite', (store) => { list.forEach((r) => storePut(store, r)); });
    }
    // 内存那份也同步（和 replaceAllStores 一样两边都维护）：不然后面走"没有 IndexedDB"的
    // 兜底路径时会看到一份缺了这几个文件的清单。
    list.forEach((r) => mem.files.set(memFileKey(r.workspaceId, r.path), r));
    return list.length;
}

export async function moveWorkspaceFile(workspaceId, fromPath, toPath, { overwrite } = {}) {    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const from = assertSafeWsFilePath(normalizeWsPath(fromPath));
    const to = assertSafeWsFilePath(normalizeWsPath(toPath));
    if (!from) throw new Error('源路径为空');
    if (!to) throw new Error('目标路径为空');
    if (from === to) return readWorkspaceFile(wsId, from);
    const rec = await readWorkspaceFile(wsId, from);
    if (!rec) throw new Error('找不到文件：' + citeWsPath(from));
    const dest = await readWorkspaceFile(wsId, to);
    if (dest && dest.id !== rec.id) {
        if (!overwrite) {
            const err = new Error('目标已存在：' + citeWsPath(to));
            err.code = 'ofai_dest_exists';
            throw err;
        }
        await deleteWorkspaceFile(wsId, to);
    }
    rec.path = to;
    rec.updatedAt = Date.now();
    if (OFAI.idbAvailable) {
        // rec 来自上面 readWorkspaceFile（已过闸门，占位记录在那里就被取回来了）：
        // 改路径不会把正文弄丢。storePut 是结构闸（记录带 bodyMissing 时一律拒写）。
        await withStore('files', 'readwrite', (store) => { storePut(store, rec); });
    } else {
        mem.files.delete(memFileKey(wsId, from));
        mem.files.set(memFileKey(wsId, to), rec);
    }
    await touchWorkspace(wsId);
    if (from === WS_POLICY_PATH && wsId === OFAI.currentWorkspaceId) {
        resetWsPolicyToTemplate(wsId, OFAI.settings.wsPolicyTemplate);
    }
    if (to === WS_POLICY_PATH && wsId === OFAI.currentWorkspaceId && typeof rec.text === 'string') {
        try { applyWsPolicyObject(JSON.parse(rec.text), wsId, OFAI.settings.wsPolicyTemplate); } catch { /* 保留上一份有效缓存 */ }
    }
    afterMutate();
    return rec;
}

export async function deleteWorkspaceFile(workspaceId, path) {
    const rec = await readWorkspaceFile(workspaceId, path);
    if (!rec) return false;
    // 删除墓碑（计划 §4）：文件实体的 id 就是 `workspaceId\u0000path`（与清单里的一致）。
    // readWorkspaceFile 已经过 ensureEntityBody 闸门（§3），所以这条记录的 rev 是本机真实
    // 写过的号 —— 拿它去比墓碑，才不会被"本机从没读过正文"的占位记录误导。
    recordTombstones([{ kind: 'file', id: fileEntityKey(rec.workspaceId, rec.path), rev: entityRevOf(rec) }]);
    if (OFAI.idbAvailable) {
        await withStore('files', 'readwrite', (store) => { store.delete(rec.id); });
    } else {
        mem.files.delete(memFileKey(rec.workspaceId, rec.path));
    }
    forgetPlaceholder('file', fileEntityKey(rec.workspaceId, rec.path));
    if (normalizeWsPath(path) === WS_POLICY_PATH && rec.workspaceId === OFAI.currentWorkspaceId) {
        resetWsPolicyToTemplate(rec.workspaceId, OFAI.settings.wsPolicyTemplate);
    }
    afterMutate();
    return true;
}

// ── 目录（文件夹）────────────────────────────────────────────────────────
//
// 目录列表**挂在工作区记录上**（`workspace.dirs = ['notes','notes/archive']`），
// 不往 files 表里塞 kind:'dir' 的假文件。理由：
//   ① files 表的每条记录都会被"列文件 / 读文件 / 导出 / 预览 / 同步"这几条路径当成真文件，
//      塞假文件要挨个加判断，漏一处就会把目录当文件读；
//   ② 工作区本身就是一个**账号同步实体**（`entityJson('workspace', w)` 会把它整个序列化出去），
//      所以目录跟着同步走是免费的，不用另做一套同步；
//   ③ 空的目录只有存在记录里才可能存在 —— 文件路径反推不出来空目录。
//
// 老存档没有 `dirs`：**从现有文件路径反推**，不报错。反推出来的目录只在"用户真的做了
// 目录操作（建/改名/删）"时才写回记录，避免每次列目录都白写一次库。

/** 目录路径规范化：去前导/尾随斜杠、折叠重复斜杠、去掉 `.`/`..` 段。空串=根。 */
export function normalizeDirPath(path) {
    const raw = String(path == null ? '' : path).replace(/\\/g, '/');
    const out = [];
    raw.split('/').forEach((seg) => {
        const s = seg.trim();
        if (!s || s === '.') return;
        if (s === '..') { out.pop(); return; }
        out.push(s);
    });
    return out.join('/');
}

/** 一段路径的所有祖先目录（不含自己、不含根）：'a/b/c.txt' → ['a','a/b']。 */
export function ancestorDirs(path) {
    const p = normalizeDirPath(path);
    if (!p) return [];
    const segs = p.split('/');
    const out = [];
    for (let i = 1; i < segs.length; i++) out.push(segs.slice(0, i).join('/'));
    return out;
}

/** 目录的父目录（顶层目录的父是根，返回 ''）。 */
export function parentDir(path) {
    const p = normalizeDirPath(path);
    const i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
}

/** 在若干条文件记录里，找出所有"显式目录 + 路径反推目录"。 */
export function inferDirs(files, explicit) {
    const set = new Set();
    (explicit || []).forEach((d) => { const n = normalizeDirPath(d); if (n) set.add(n); });
    (files || []).forEach((f) => { ancestorDirs(f && f.path).forEach((d) => set.add(d)); });
    return [...set].sort();
}

/** 读一个工作区的目录表（显式 ∪ 反推）。返回 { dirs, explicit }。 */
export async function listWorkspaceDirs(workspaceId) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) return { dirs: [], explicit: [] };
    const ws = await getWorkspace(wsId);
    const explicit = Array.isArray(ws && ws.dirs) ? ws.dirs.map(normalizeDirPath).filter(Boolean) : [];
    const files = await listWorkspaceFiles(wsId);
    return { dirs: inferDirs(files, explicit), explicit };
}

/** 把一份目录表写回工作区记录（同时更新 updatedAt，这样账号同步会带上它）。 */
export async function writeWorkspaceDirs(wsId, dirs) {
    const clean = [...new Set((dirs || []).map(normalizeDirPath).filter(Boolean))].sort();
    if (OFAI.idbAvailable) {
        await withStore('workspaces', 'readwrite', async (store) => {
            const cur = await idbRequest(store.get(wsId));
            if (!cur) throw new Error('工作区不存在');
            cur.dirs = clean;
            cur.updatedAt = Date.now();
            store.put(cur);
        });
    } else {
        const w = mem.workspaces.get(wsId);
        if (!w) throw new Error('工作区不存在');
        w.dirs = clean;
        w.updatedAt = Date.now();
        mem.workspaces.set(wsId, w);
    }
    afterMutate();
    return clean;
}

/**
 * 建目录：父目录自动补齐；已存在就原样返回（不报错）。
 */
export async function createWorkspaceDir(workspaceId, path) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const p = normalizeDirPath(path);
    if (!p) throw new Error('目录名为空');
    const cur = await listWorkspaceDirs(wsId);
    // 目录 p 的祖先 = 想象成 p 下面还有个文件，取它的祖先链再去掉最后一项
    const chain = ancestorDirs(p + '/__x');
    const need = chain.slice(0, Math.max(0, chain.length - 1)).concat([p]);
    const saved = await writeWorkspaceDirs(wsId, [...cur.dirs, ...need]);
    return { path: p, dirs: saved };
}

/**
 * 整目录改名/移动：目录自己 + **它下面所有文件的路径前缀**一起改。
 * 只改目录记录不改子文件，会让那些文件变成"孤儿"（列表里挂在不存在的父目录下）。
 *
 * 冲突处理：先把所有目标位置算出来，发现"目标位置已经有别的文件"就**整体不动**并抛
 * ofai_dest_exists（半改状态比失败更糟）。overwrite=true 时才覆盖。
 * 返回 { dir, files, dirs }。
 */
export async function renameWorkspaceDir(workspaceId, fromPath, toPath, { overwrite } = {}) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const from = normalizeDirPath(fromPath);
    const to = normalizeDirPath(toPath);
    if (!from) throw new Error('源目录为空');
    if (!to) throw new Error('目标目录名为空');
    if (from === to) return { dir: to, files: 0, dirs: (await listWorkspaceDirs(wsId)).dirs };

    const cur = await listWorkspaceDirs(wsId);
    const under = (p) => p === from || p.startsWith(from + '/');
    const all = await listWorkspaceFiles(wsId);
    const moved = all.filter((f) => under(normalizeWsPath(f.path)));
    const targetOf = (p) => to + normalizeWsPath(p).slice(from.length);

    // 哪些目标位置会被"我们自己搬过去的文件"占掉（这些不算冲突）
    const movingTo = new Set(moved.map((f) => targetOf(f.path)));
    const external = all
        .map((f) => normalizeWsPath(f.path))
        .filter((p) => !under(p) && movingTo.has(p));
    if (external.length && !overwrite) {
        const err = new Error('目标位置已有同名文件：' + external.slice(0, 3).map((p) => citeWsPath(p)).join('、')
            + (external.length > 3 ? ' 等 ' + external.length + ' 个' : ''));
        err.code = 'ofai_dest_exists';
        err.paths = external;
        throw err;
    }

    // 先挪文件（逐条），再写目录表。中途失败会留下"文件挪了一部分"的状态，
    // 所以调用方（界面）出错时要提示用户"再点一次改名不会更糟"。
    for (const f of moved) {
        const fromP = normalizeWsPath(f.path);
        const toP = targetOf(fromP);
        // eslint-disable-next-line no-await-in-loop
        await moveWorkspaceFile(wsId, fromP, toP, { overwrite: !!overwrite });
    }
    const remap = (d) => (under(d) ? to + d.slice(from.length) : d);
    const chain = ancestorDirs(to + '/__x');
    const need = chain.slice(0, Math.max(0, chain.length - 1)).concat([to]);
    const saved = await writeWorkspaceDirs(wsId, [...cur.dirs.map(remap), ...need]);
    return { dir: to, files: moved.length, dirs: saved, overwritten: external.length };
}

/**
 * 删目录。**非空默认拒绝**（返回 blocked，让界面去问用户），
 * 只有显式 recursive 才连子文件一起删（破坏性，必须由界面上"我已经问过用户"来驱动）。
 */
export async function deleteWorkspaceDir(workspaceId, path, { recursive = false } = {}) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const p = normalizeDirPath(path);
    if (!p) throw new Error('目录名为空');
    const cur = await listWorkspaceDirs(wsId);
    const under = (q) => q === p || q.startsWith(p + '/');
    /* 判空必须「索引 + 本地表」一起看。
     * listWorkspaceFiles 优先返回**服务器索引**（60 秒缓存），而刚 library_write 写进来的文件
     * 还没进索引 —— 于是出现过：写在 ws/抽屉-x/a.md 里 → rmdir 认定目录是空的、删了目录，
     * 文件记录留在本地（library_read 还读得到），侧栏列表里却再没有入口（真界面实测，§88）。
     * 这里补一次本地表的前缀扫描：只在**判空/删**这条路上用，不动 listWorkspaceFiles 的语义。 */
    const all = await listWorkspaceFiles(wsId);
    let 本地 = [];
    try {
        if (OFAI.idbAvailable) {
            // 判空只要路径（原来这里也把整个工作区的文件正文 getAll 出来，白付内存）
            本地 = await withStore('files', 'readonly', async (store) => new Promise((resolve, reject) => {
                const out = [];
                const req = store.index('workspaceId').openCursor(IDBKeyRange.only(wsId));
                req.onsuccess = () => {
                    const cur = req.result;
                    if (!cur) { resolve(out); return; }
                    out.push({ path: (cur.value || {}).path });
                    cur.continue();
                };
                req.onerror = () => reject(req.error || new Error('IndexedDB 失败'));
            }));
        } else {
            本地 = [...mem.files.values()].filter((f) => f.workspaceId === wsId);
        }
    } catch { /* 本地表读不到就只按索引判，至少不比以前差 */ }
    const 合并 = new Map();
    for (const f of all || []) 合并.set(normalizeWsPath(f.path), f);
    for (const f of 本地 || []) {
        const k = normalizeWsPath(f.path);
        if (k && !合并.has(k)) 合并.set(k, { path: f.path });
    }
    const inside = [...合并.values()].filter((f) => under(normalizeWsPath(f.path)));
    if (inside.length && !recursive) {
        return { blocked: true, path: p, files: inside.length, dirs: cur.dirs.filter(under).length };
    }
    // 删除墓碑（计划 §4）：整目录删除 = 逐个文件的删除，所以每个文件各记一条墓碑 ——
    // 而 deleteWorkspaceFile() 自己就会记（它也是先过 ensureEntityBody 闸门再读 rev 的
    // 唯一一处），这里**不预记一遍**：预记会让计数器白涨一轮，还可能拿到"没过闸门"的 rev。
    for (const f of inside) {
        // eslint-disable-next-line no-await-in-loop
        await deleteWorkspaceFile(wsId, f.path);
    }
    const saved = await writeWorkspaceDirs(wsId, cur.dirs.filter((d) => !under(d)));
    return { blocked: false, path: p, files: inside.length, dirs: saved };
}

// ── 结构操作的路径安全 + 建/删/迁/拷 ────────────────────────────────────────
//
// 为什么另起一套「严格」校验，而不是把 normalizeWsPath 改成会拒 `..`：
//   normalizeWsPath 是**落盘键的折叠规则**，历史上已经被写进 IndexedDB 的键里
//   （有些人就是拿它当"随手规整"用的）。在这里改行为 = 已经存过的记录可能对不上号。
//   所以新建的这套只服务于**新工具**：拒绝（而不是悄悄折叠）带 `..` 的路径。
//   为什么拒绝而不是折叠：`ws/../a` 折叠成 `a` 之后，"用户看到的目标"和"实际写的位置"
//   就不是同一个字符串了 —— 对建/删/迁移这类操作，含糊比报错危险得多。用户
//   想写工作区顶层就直接写 `ws/a`，不需要绕。
//
// 另外这套校验只认 `/`：`\` 当作普通字符会让人以为在写子目录、其实写了个怪文件名，
// 所以直接不认，让调用方改用 `/`。

/** 文件路径严格校验。返回规整后的相对路径（不含 ws/ 前缀）。 */
export function assertSafeWsFilePath(path) {
    return segsOfRawWsPath(stripWsPrefix(path), 'file');
}

/** 目录路径严格校验。'' 或 '/' 表示根（返回 ''）。 */
export function assertSafeWsDirPath(path) {
    return segsOfRawWsPath(stripWsPrefix(path), 'dir');
}

/**
 * 严格校验的公共实现。
 *
 * 为什么必须在**折反斜杠之前**先看原始字符串（这里踩过一次，测试台抓出来的）：
 * 老的 normalizeWsPath 会把 `\` 折成 `/`、把前导 `/` 去掉。先折再校验的话：
 *   · `ws/a\b.txt` 折完成了 `ws/a/b.txt` —— 看上去"安全"，其实用户以为写的是一个文件名，
 *     实际在 a 目录下建了个文件；调用方拿到的字符串里那个 `\` 已经消失，断言也就看不出问题。
 *   · `/etc/passwd` 折完成了 `etc/passwd` —— 它确实落在工作区里（网页里没有真的 /etc 可越），
 *     但"绝对路径"这种写法该在工具边界上说清楚"不支持"，而不是悄悄当成相对路径。
 * 所以这套校验只看**原始入参**：`\` 直接拒、绝对路径直接拒、`.` / `..` 段直接拒。
 */
export function segsOfRawWsPath(path, kind) {
    const raw = String(path == null ? '' : path);
    if (raw.indexOf('\\') >= 0) {
        throw new Error('路径分隔符须为 /，不可使用 \\\\。收到：' + raw);
    }
    if (raw.charAt(0) === '/') {
        throw new Error('路径要用相对工作区根的写法，不要用绝对路径。收到的路径：' + raw
            + '。工作区文件写作 ws/<相对路径>，例如 ws/notes/a.md。');
    }
    const body = raw.replace(/^(?:\.\/)+/, '');
    const segs = body.split('/').filter((s) => s !== '');
    if (kind === 'file' && !segs.length) throw new Error('文件路径为空');
    for (const s of segs) {
        if (s === '.' || s === '..') {
            throw new Error('路径里不允许 . 或 .. 段。收到的路径：' + raw
                + '。工作区路径是相对工作区根的：写 ws/a/b.txt 就到 a/b.txt，不需要往上走。');
        }
    }
    return segs.join('/');
}

/** 去掉可选的 ws/ / files/ 前缀（不做其它规整，校验交给 segsOfRawWsPath）。 */
export function stripWsPrefix(raw) {
    return String(raw == null ? '' : raw).replace(/^(?:ws\/|files\/)+/, '');
}

/**
 * 解析树上的路径（文件或目录）。
 * 存在但**不是**合法树路径的（`.ofai/...`）→ 文件解析返回 path=null：
 * 权限文件是真实存在的，读它必须照旧可用，只是"拿它当文件来复制/改名/看属性"不允许。
 */
export function resolveTreePathStrict(raw, kind) {
    const path = kind === 'file' ? assertSafeWsFilePath(raw) : assertSafeWsDirPath(raw);
    if (kind === 'file' && path.split('/')[0] === '.ofai') return { path: null, abs: 'ws/' + path };
    return { path, abs: path ? 'ws/' + path : 'ws/' };
}

/** 整棵目录树里有哪些目录（相对 workspaceId 的根）：显式记录 ∪ 文件路径反推。 */
export async function wsDirTree(wsId) {
    const cur = await listWorkspaceDirs(wsId);
    return cur;
}

export function underDir(path, dir) {
    const p = normalizeWsPath(path);
    return !!dir && (p === dir || p.startsWith(dir + '/'));
}

/**
 * 按路径改名/移动，文件和目录都走这一个入口。
 *
 * 为什么不在工具层先判"这是文件还是目录"：判断依据在工作区记录（dirs 表）和文件表里，
 * 只有存储层能权威地回答。工具层猜错一次就是"目录当文件移"，而且会**静默地**只改一条记录。
 */
export async function renameWorkspacePath(workspaceId, fromRaw, toRaw, { overwrite = false } = {}) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const from = resolveTreePathStrict(fromRaw, 'dir').path;
    const to = resolveTreePathStrict(toRaw, 'dir').path;
    if (!from) throw new Error('源路径为空');
    if (!to) throw new Error('目标路径为空');
    if (from === to) throw new Error('源路径和目标路径相同：ws/' + from + '，不用改名。');

    if (to === from || to.startsWith(from + '/')) {
        throw new Error('不能把 ws/' + from + ' 移到它自己里面（ws/' + to + '）。');
    }
    const asFile = await readWorkspaceFile(wsId, from);
    const dirsAll = (await wsDirTree(wsId)).dirs;
    const isDir = dirsAll.includes(from);
    if (isDir && asFile) {
        throw new Error('ws/' + from + ' 既有目录记录又有一个同名文件，路径冲突。先 library_ls path="ws/" 看清现状，再说要动哪一个。');
    }
    if (isDir) {
        const r = await renameWorkspaceDir(wsId, from, to, { overwrite });
        return { type: 'dir', from: 'ws/' + from, to: 'ws/' + to, files: r.files, overwritten: r.overwritten || 0 };
    }
    if (!asFile) {
        throw new Error('找不到 ws/' + from + '（文件或目录不存在）。用 library_ls path="ws/" 查看可用路径。');
    }
    // 源是文件、目标位置却已经是个目录：移过去会变成"目录里同名的一条记录"，语义含糊，直接拒
    const destIsDir = dirsAll.includes(to);
    if (destIsDir) {
        throw new Error('不能把文件 ws/' + from + ' 移到已存在的目录 ws/' + to + ' 上。要移动到目录内，指定包含文件名的目标路径，例如 ws/' + to + '/文件名。');
    }
    await moveWorkspaceFile(wsId, from, to, { overwrite });
    return { type: 'file', from: 'ws/' + from, to: 'ws/' + to, files: 1, bytes: asFile.size || 0 };
}

/** 复制单个文件。二进制原样搬（优先复用原 blob），不经过文本编解码。 */
export async function copyWorkspaceFile(workspaceId, fromRaw, toRaw, { overwrite = false } = {}) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const fromR = resolveTreePathStrict(fromRaw, 'file');
    const toR = resolveTreePathStrict(toRaw, 'file');
    for (const r of [fromR, toR]) {
        if (!r.path) throw new Error('不能把权限文件 ws/.ofai/ 当普通文件复制/改名/看属性。读它用 library_read path="ws/.ofai/settings.json"。');
    }
    const from = fromR.path;
    const to = toR.path;
    if (from === to) throw new Error('，不用复制。' + from + '，不用复制。');

    const src = await readWorkspaceFile(wsId, from);
    if (!src) throw new Error('找不到文件 ws/' + from + '。用 library_ls path="ws/" 列出可用路径。');
    const dest = await readWorkspaceFile(wsId, to);
    if (dest) {
        if (!overwrite) {
            const err = new Error('目标已存在：ws/' + to);
            err.code = 'ofai_dest_exists';
            throw err;
        }
        await deleteWorkspaceFile(wsId, to);
    }
    // 优先搬原 blob（二进制不会被当文本读坏）；没有 blob 就搬 text。
    const content = src.blob ? src.blob : (src.text != null ? src.text : '');
    const rec = await writeWorkspaceFile(wsId, to, content, src.mime || undefined);
    // writeWorkspaceFile 会把新记录也塞进 files 表；复制**不该**顺手建目录记录（跟 write 一致）。
    return { path: 'ws/' + to, from: 'ws/' + from, size: rec.size || 0, mime: rec.mime || '' };
}

/** 整目录复制：目录记录（含空目录）+ 里面所有文件。 */
/**
 * 撤回/重做一次 ws/ 内部的复制。
 * 
 * 为什么单独一个函数：复制本身走 ws_op cp，而 cp 刻意不占撤销栈（纯增加，额度只有 200 笔）。
 * 但 copy 工具是「用户让搬东西」，撤不回来就会变成「想撤一次得自己找副本删掉」。
 * 所以 copy 自己记一笔 ws_copy：撤回删掉复制出来的那份，重做再复制一次。源永远不动。
 */
export async function applyWsCopyUndo(entry, direction) {
    const wsId = entry.wsId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const from = String(entry.from || '');
    const to = String(entry.to || '');
    if (!to) throw new Error('这笔复制没记目标路径，撤不回来');
    if (direction === 'redo') {
        await copyWorkspacePath(wsId, from, to, { overwrite: true });
        return;
    }
    if (entry.type === 'dir') {
        await deleteWorkspaceDir(wsId, to, { recursive: true });
        return;
    }
    await deleteWorkspaceFile(wsId, to);
}
export async function copyWorkspacePath(workspaceId, fromRaw, toRaw, { overwrite = false } = {}) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    const from = resolveTreePathStrict(fromRaw, 'dir').path;
    const to = resolveTreePathStrict(toRaw, 'dir').path;
    if (!from) throw new Error('源目录为空（不能整根复制）。');
    if (!to) throw new Error('目标目录为空。');
    if (from === to) throw new Error('源路径和目标路径相同：ws/' + from + '，不用复制。');
    if (to.startsWith(from + '/')) throw new Error('复制到它自己里面（ws/' + from + ' 复制到它自己里面（ws/' + to + '）。');

    const cur = await wsDirTree(wsId);
    const srcDirs = cur.dirs.filter((d) => underDir(d, from));
    const all = await listWorkspaceFiles(wsId);
    const srcFiles = all.filter((f) => underDir(f.path, from));
    const isDir = srcDirs.includes(from);
    if (!isDir && !srcFiles.length) {
        throw new Error('找不到 ws/' + from + '（既不是文件也不是目录）。下一步：library_ls path="ws/" 看有什么。');
    }
    if (!isDir) {
        const r = await copyWorkspaceFile(wsId, from, to, { overwrite });
        return { type: 'file', from: 'ws/' + from, to: 'ws/' + to, files: 1, dirs: 0, bytes: r.size || 0 };
    }

    const mapPath = (p) => to + normalizeWsPath(p).slice(from.length);
    if (!overwrite) {
        // 会被我们搬过去的文件（这些不算冲突）
        const movingTo = new Set(srcFiles.map((f) => mapPath(f.path)));
        const clashFile = all.map((f) => normalizeWsPath(f.path)).filter((p) => !underDir(p, from) && movingTo.has(p));
        const clashDir = cur.dirs.filter((d) => !underDir(d, from) && (d === to || d.startsWith(to + '/')));
        if (clashFile.length || clashDir.length) {
            const err = new Error('目标位置已有内容：'
                + (clashDir.length ? 'ws/' + clashDir[0] : 'ws/' + clashFile[0])
                + '。要合并/覆盖就带 overwrite=true。');
            err.code = 'ofai_dest_exists';
            throw err;
        }
    }
    // 先建目录（含空目录），再逐条拷文件。目录顺序按深度排，父目录一定先建。
    const targetDirs = srcDirs.map(mapPath).sort((a, b) => a.split('/').length - b.split('/').length);
    for (const d of targetDirs) {
        // eslint-disable-next-line no-await-in-loop
        await createWorkspaceDir(wsId, d);
    }
    let bytes = 0;
    for (const f of srcFiles) {
        // eslint-disable-next-line no-await-in-loop
        const r = await copyWorkspaceFile(wsId, f.path, mapPath(f.path), { overwrite });
        bytes += r.size || 0;
    }
    return { type: 'dir', from: 'ws/' + from, to: 'ws/' + to, files: srcFiles.length, dirs: targetDirs.length, bytes };
}

/** UTF-8 字节数。已有的 size 字段是**字符数**（writeWorkspaceFile 里用 String.length 算的），
 *  中文正文下两者会差一倍多；看属性的读者要的是"占多大"，所以两个都给，不混用。 */
export function utf8Bytes(text) {
    const s = String(text == null ? '' : text);
    try {
        return new TextEncoder().encode(s).length;
    } catch {
        return s.length;
    }
}

/** 一个文件/目录的属性。行数按 `\n` 数（和 library_read 的行号一致）。 */
export async function statWorkspacePath(workspaceId, rawPath) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区');
    // 先按目录规则严格校验一次（拒 `..` / 绝对路径 / 反斜杠），再看它到底是文件还是目录。
    // 顺序很重要：先校验再读，不能让一个没校验过的路径进到 readWorkspaceFile。
    const dirP = assertSafeWsDirPath(rawPath);
    const fileP = dirP.split('/')[0] === '.ofai' ? null : dirP;
    const rec = fileP ? await readWorkspaceFile(wsId, fileP) : null;
    if (rec) {
        const size = rec.size || 0;
        const text = typeof rec.text === 'string' ? rec.text : '';
        return {
            type: 'file',
            path: 'ws/' + rec.path,
            size,
            mime: rec.mime || '',
            updatedAt: rec.updatedAt || 0,
            updatedAtText: rec.updatedAt ? new Date(rec.updatedAt).toLocaleString() : '',
            lines: text ? text.split('\n').length : 0,
            chars: text.length,
            bytes: rec.blob ? size : utf8Bytes(text),
            hasText: !!text,
            hasBlob: !!rec.blob,
        };
    }
    const cur = await wsDirTree(wsId);
    if (cur.dirs.includes(dirP)) {
        const all = await listWorkspaceFiles(wsId);
        const files = all.filter((f) => underDir(f.path, dirP));
        return {
            type: 'dir',
            path: 'ws/' + dirP,
            explicit: cur.explicit.includes(dirP),
            files: files.length,
            dirs: cur.dirs.filter((d) => underDir(d, dirP)).length,
            bytes: files.reduce((n, f) => n + (f.size || 0), 0),
            updatedAt: 0,
            updatedAtText: '',
            hasText: false,
            hasBlob: false,
        };
    }
    throw new Error('找不到 ws/' + (dirP || '') + '（既不是文件也不是目录）。下一步：library_ls path="ws/" 看有什么。');
}

export async function loadWsPolicy(workspaceId) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    const tpl = OFAI.settings.wsPolicyTemplate;
    if (!wsId) return resetWsPolicyToTemplate('', tpl);
    /* 权限文件也可能"只有索引没有正文"（新设备第一次打开会话必然遇到）。
     * 以前这里直接读 → 闸门抛错 → 整条打开链路失败（实测报"这条文件还没从服务器取回来"）。
     * 现在：读不到就先按文件实体重取一次；还读不到就**只在内存里用模板**、绝不写回
     * —— 远端可能真有一份策略，用模板覆盖上去等于把设置改掉。 */
    let rec = null;
    let readErr = null;
    try {
        rec = await readWorkspaceFile(wsId, WS_POLICY_PATH);
    } catch (e) {
        readErr = e;
        try {
            const { forceRefreshEntity } = await import('../sync/sync.js');
            await forceRefreshEntity('file', fileEntityKey(wsId, WS_POLICY_PATH));
            rec = await readWorkspaceFile(wsId, WS_POLICY_PATH);
        } catch { /* 还是取不到就按"没有策略文件"处理 */ }
    }
    if (!rec && readErr) return applyWsPolicyObject({}, wsId, tpl);
    if (rec && typeof rec.text === 'string' && rec.text.trim()) {
        try {
            return applyWsPolicyObject(JSON.parse(rec.text), wsId, tpl);
        } catch {
            return applyWsPolicyObject({}, wsId, tpl);
        }
    }
    const policy = resetWsPolicyToTemplate(wsId, tpl);
    await writeWorkspaceFile(wsId, WS_POLICY_PATH, formatWsPolicyFile(policy), 'application/json');
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏未开 */ }
    return policy;
}

// 「恢复默认设置」用：把当前工作区的权限文件写回出厂模板。
// 权限是存在工作区文件 ws/.ofai/settings.json 里的，跟全局设置分开，
// 所以清空 OFAI.settings 不会带走它 —— 必须在恢复默认时显式调一次。
export async function resetWsPolicyFileToTemplate(workspaceId) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    const tpl = OFAI.settings.wsPolicyTemplate;
    const policy = resetWsPolicyToTemplate(wsId, tpl);
    if (!wsId) return policy;
    await writeWorkspaceFile(wsId, WS_POLICY_PATH, formatWsPolicyFile(policy), 'application/json');
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏未开 */ }
    return policy;
}

export async function saveWsPolicy(patch, workspaceId) {
    const wsId = workspaceId || OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('没有当前工作区，无法写 ws/.ofai/settings.json');
    const tpl = OFAI.settings.wsPolicyTemplate;
    let base = templateWsPolicy(tpl);
    /* 权限文件也可能"只有索引没有正文"（新设备第一次打开会话必然遇到）。
     * 以前这里直接读 → 闸门抛错 → 整条打开链路失败（实测报"这条文件还没从服务器取回来"）。
     * 现在：读不到就先按文件实体重取一次；还读不到就**只在内存里用模板**、绝不写回
     * —— 远端可能真有一份策略，用模板覆盖上去等于把设置改掉。 */
    let rec = null;
    let readErr = null;
    try {
        rec = await readWorkspaceFile(wsId, WS_POLICY_PATH);
    } catch (e) {
        readErr = e;
        try {
            const { forceRefreshEntity } = await import('../sync/sync.js');
            await forceRefreshEntity('file', fileEntityKey(wsId, WS_POLICY_PATH));
            rec = await readWorkspaceFile(wsId, WS_POLICY_PATH);
        } catch { /* 还是取不到就按"没有策略文件"处理 */ }
    }
    if (!rec && readErr) return applyWsPolicyObject({}, wsId, tpl);
    if (rec && typeof rec.text === 'string' && rec.text.trim()) {
        try { base = applyWsPolicyObject(JSON.parse(rec.text), wsId, tpl); } catch { /* 用模板 */ }
    }
    const next = applyWsPolicyObject({ ...base, ...(patch && typeof patch === 'object' ? patch : {}) }, wsId, tpl);
    await writeWorkspaceFile(wsId, WS_POLICY_PATH, formatWsPolicyFile(next), 'application/json');
    try {
        const { refreshFileList } = await import('../ui/files.js');
        refreshFileList();
    } catch { /* 侧栏未开 */ }
    return next;
}

export async function findWorkspaceByName(name) {
    const all = await listWorkspaces();
    const hit = all.find((w) => String(w.name) === String(name) || w.id === name);
    return hit || null;
}

/**
 * 当前有没有"活着"的活：正在生成的一轮，或者还在跑的后台代理。
 *
 * 为什么这决定了切对话能不能"真的切"：OFAI.convHistory / workers / watchRules / todos
 * 这些**只有一份**，正在跑的那一轮全都挂在这上面。真切换 = 把这份活状态换成另一条对话的，
 * 于是跑着的那一轮就被打断了（这是以前切对话必须 stopGeneration 的原因）。
 * 现在改成：有活的时候切对话 = 只读预览另一条，活的那份原地不动；等活干完再真切过去。
 */
export function runActive() {
    if (OFAI.isGenerating) return true;
    return (OFAI.workers || []).some((w) => w && w.status === 'running');
}

export function clearConversationPreview() {
    if (!OFAI.viewConversation) return false;
    OFAI.viewConversation = null;
    try { import('../ui/log.js').then((m) => m.syncVisibleStatus?.()).catch(() => {}); } catch { /* ignore */ }
    return true;
}

/**
 * 只读预览另一条对话：只加载一份**快照**用来画，绝不碰活状态。
 * 刻意不写 lastConversationId 指针 —— 指针要一直指向正在跑的那条，
 * 否则页面里任何"按设置重新绑定工作区"的路径（账号同步等）都可能把活状态换成别的对话。
 */
export async function previewConversation(id) {
    /* ── 本机还没有正文：先把它取回来，再打开 ──────────────────────────────
     * 现场（换到另一台设备）：点一条会话，屏幕上没反应或报"切换工作区失败"；
     * 再点一次才开 —— 因为第一次只在后台排了一次拉取，正文还没到，
     * getConversation 直接抛"这条内容还没从服务器取回来"。
     * 服务端权威的语义是**取回来再显示**，不是拒绝打开。 */
    let conv = null;
    try {
        conv = await getConversation(id);
    } catch (e) {
        try { setSyncStatus('busy', '正在从服务器取回这一条…'); } catch { /* 没有这个入口就算了 */ }
        try {
            // 用"从服务器重取"那条已经验证过的路（forceRefreshEntity 会按清单的 path 取正文、
            // 覆盖本机记录、再补写同步摘要）。pullEntityIfStale 在这条路上只是"比一下要不要拉"，
            // 占位记录会让它一步就走空（实测：等了 5.5 秒仍然读不到）。
            const { forceRefreshEntity } = await import('../sync/sync.js');
            const r = await forceRefreshEntity('conv', id);
            if (!r || r.ok !== true) throw new Error('reget-failed:' + String((r && r.error) || '?'));
        } catch (e2) {
            try { setSyncStatus('err', '这条没能从服务器取回来'); } catch { /* ignore */ }
            throw e;   // 取不回来就如实报原来那个错（比"对话不存在"有信息量）
        }
        try { setSyncStatus('ok', ''); } catch { /* ignore */ }
        conv = await getConversation(id);
    }
    if (!conv) throw new Error('对话不存在');
    // 看过 = 用过：只读预览也算"这条刚被用过"，否则最近列表里永远缺那一批。
    // 这里**不动** lastConversationId 指针（下面那段注释解释了为什么），只记最近列表。
    await noteRecent(conv);
    const ws = await getWorkspace(conv.workspaceId);
    const live = OFAI.convHistory;
    /* 这条会话要是**正在后台跑**（runs.js），预览必须贴它此刻的活内容，而不是存档里
     * 那份"开跑之前"的快照 —— 否则用户点开一条正在跑的会话，看到的是几轮之前的样子。 */
    const 活轮 = runForConv(conv.id);
    const next = 活轮 ? 会话态(活轮) : (conv.session || createEmptySession());
    OFAI.viewConversation = {
        id: conv.id,
        workspaceId: conv.workspaceId,
        workspaceName: ws?.name || '',
        title: conv.title || '',
        session: next,
    };
    // 快照必须和活状态是**两个不同**的数组，否则渲染的临时替换会指向同一份
    if (OFAI.viewConversation.session.convHistory === live) {
        OFAI.viewConversation.session = { ...OFAI.viewConversation.session, convHistory: [...(live || [])] };
    }
    /* 发送键按"这一条会话"算：预览一条没在跑的会话，键子该是「发送」，不是上一个界面留下的
     * 「停止」。实测就是这么撞上的 —— 甲在跑，点开乙，键子还写着"停止"。 */
    try {
        const { updateSendBtn } = await import('../ui/dom.js');
        if (typeof updateSendBtn === 'function') updateSendBtn();
    } catch { /* 按钮刷不出来不影响预览 */ }
    try { const L = await import('../ui/log.js'); L.syncVisibleStatus?.(); } catch { /* 状态行晚一拍重画不影响预览 */ }
    return conv;
}

/**
 * 用索引条目重建一个工作区记录（正文缺失时的兜底）。
 * 只写本机：正文里就 name/createdAt/updatedAt 这几样，索引里都有。
 */
async function 用索引重建工作区(id) {
    const { fetchRemoteEntityIndexCached } = await import('../src/account-sync.js');
    const idx = await fetchRemoteEntityIndexCached(0, {});
    const ent = ((idx && idx.entities) || []).find((x) => x && String(x.kind) === 'workspace' && String(x.id) === String(id));
    if (!ent) return null;
    const rec = {
        id: String(id),
        name: String(ent.title || ('（恢复）' + String(id).slice(-6))),
        createdAt: Number(ent.createdAt) || Number(ent.updatedAt) || Date.now(),
        updatedAt: Number(ent.updatedAt) || Date.now(),
    };
    const { putHydratedRecord } = await import('./core.js');
    await putHydratedRecord('workspace', rec);
    return rec;
}
export async function switchWorkspace(id, conversationId) {
    /* 运行中也可以切工作区。
     *
     * 以前这里挡着，理由是"正在跑的那一轮所有文件写入都按 OFAI.currentWorkspaceId 走"。
     * 现在那条理由不成立了：每一轮把自己的工作区钉在 `run.workspaceId` 上，工具通过
     * execOpts 一路带着它走（见 runs.js 的 工具工作区），待确认的写入还会把它记在 action
     * 上，点「应用」时按那个工作区重放。切走之后那一轮只是变成"后台轮"，该怎么写还怎么写
     * ——写进它自己那个工作区。 */
    if (runActive()) {
        try { addLog('还有一轮在跑，它继续在自己那个工作区里干活', String(OFAI.currentWorkspaceName || '')); } catch { /* 日志写不上不影响切换 */ }
    }
    /* 新设备上工作区记录也只有索引没有正文：先取回来再切。
     * 以前这里直接 getWorkspace → 闸门抛错 → openConversation 的 catch 只弹一句
     * "切换工作区失败"，用户看到的就是"点会话没反应"（实测 cur 一直是空的）。 */
    let ws = null;
    try {
        ws = await getWorkspace(id);
    } catch (e) {
        try {
            const { forceRefreshEntity } = await import('../sync/sync.js');
            await forceRefreshEntity('workspace', id);
            ws = await getWorkspace(id);
        } catch {
            /* 服务器上**根本没有这个工作区的正文**（实测：80 字节的元数据文件 404，
             * 连 .gz 也没有 —— 被某次清理删掉了，索引条目还在）。
             * 工作区正文只有名字和几个时间戳，完全可以用索引条目重建：
             * 认这个 id 就够切过去了，比"打不开"强得多。 */
            ws = await 用索引重建工作区(id).catch(() => null);
            if (!ws) throw e;
        }
    }
    if (!ws) throw new Error('工作区不存在');
    OFAI.currentWorkspaceId = ws.id;
    OFAI.currentWorkspaceName = ws.name;
    const convs = await listConversations(ws.id);
    let conv = conversationId ? convs.find((c) => c.id === conversationId) : convs[0];
    if (!conv) conv = createLocalDraft(ws.id, '新建会话');
    await switchConversation(conv.id);
    persistPointer();
    await loadWsPolicy(ws.id);
    // 协作偏好的正文在**这个工作区**的文件里，换了工作区必须重读（否则会拿上一个工作区的偏好
    // 去指挥这一轮的模型）。用动态 import：collab-preference.js 反过来要用本模块的
    // readWorkspaceFile，静态 import 会成环。
    try {
        const { refreshCollabPreference } = await import('../src/collab-preference.js');
        await refreshCollabPreference();
    } catch { /* 偏好读不到不影响换工作区 */ }
    return { workspace: ws, conversation: conv };
}

/**
 * 切换酒保对话。
 *
 * 三种情况：
 *   ① 选的就是正在跑的那条 → 什么都不用换（全局状态本来就是它），只要退出预览重新画一遍；
 *   ② 有活在跑、选的是别的 → **只读预览**：活的那份原地继续跑，这里只换"看的"；
 *   ③ 没有活在跑 → 照旧真切换。
 * 注意 ① 里绝不能走 applySession：那会把 workers 的 running 改成 interrupted、
 * 清掉 followup 队列、还会撞掉提示词缓存 —— 正在跑的那一轮会被自己人搞坏。
 */
export async function switchConversation(id) {
    // 本地草稿：不读/不拉服务器、不等 IndexedDB、不写最近列表；只换内存显示和当前指针。
    // 这是“点新建会话立刻切过去”的快路径；发送后 materializeLocalDraft 会沿用同一个 id。
    const draft = localDraftOf(id);
    if (draft) {
        if (OFAI.currentConversationId !== draft.id) runConvScrollSaveHook();
        clearConversationPreview();
        OFAI.currentConversationId = draft.id;
        OFAI.currentWorkspaceId = draft.workspaceId;
        applySession(draft.session || createEmptySession());
        try {
            const { updateSendBtn } = await import('../ui/dom.js');
            if (typeof updateSendBtn === 'function') updateSendBtn();
        } catch { /* 界面还没起来 */ }
        try { const L = await import('../ui/log.js'); L.syncVisibleStatus?.(); } catch { /* ignore */ }
        return { ...draft };
    }
    const liveId = OFAI.currentConversationId;
    if (liveId && id === liveId) {
        clearConversationPreview();
        // ⚠️ 已经在看这一条，也照样要到服务器上核一遍。
        // 以前这里直接 return：而"点开某条会话"十次有九次点的就是**当前这条**
        // （启动后恢复的就是它），于是这条永远不校验、永远显示本机旧正文
        // —— 用户实测："拉不下来，还是只有五条"。拉到新正文由 setEntityPulledHook 重画。
        void (async () => {
            try {
                const { pullEntityIfStale } = await import('../src/account-sync.js');
                const r = await pullEntityIfStale('conv', id, { force: true });
                if (r && r.pulled) runEntityPulledHook({ kind: 'conv', id: String(id), digest: r.digest });
            } catch { /* 同步失败不影响打开 */ }
        })();
        return getConversation(id);
    }
    // 换之前：当前 DOM 画的还是**上一条**对话，它的滚动进度只有现在读得到
    // （画完新对话布局就全变了）。hook 由 ui/conversation.js 提供。
    runConvScrollSaveHook();
    // ── 按需校验（计划「阶段 2」）──────────────────────────────────────────────
    // 点击那一帧必须 16ms 内动，所以这里**不 await**：先按本机内容渲染，
    // 后台拿"本地摘要 vs 远端清单摘要"比一次，只有真的变了才拉这一条回来。
    // 同步的任何失败都不许影响到"能不能打开"。
    void (async () => {
        try {
            const { pullEntityIfStale } = await import('../src/account-sync.js');
            const r = await pullEntityIfStale('conv', id, { force: true });
            if (r && r.pulled) runEntityPulledHook({ kind: 'conv', id: String(id), digest: r.digest });
        } catch { /* 同步的事儿不该影响打开 */ }
    })();
    /* ── 该不该"只读预览"，判据从"全局有没有活"换成了"**这条会话**有没有活" ──────
     * 以前只要有任何一条在跑就不许真切 —— 因为活状态是全局单份。现在每条在跑的都是
     * 自己的 Run（runs.js），界面切到另一条只是"换个看的地方"，那条照跑不误。
     *
     * 仍然只能预览的情况：**界面这条自己挂着正在跑的子 Agent**。workers 是全局一份
     * （离线那一层定的），换会话会把它们判成中断 —— 这条限制等子 Agent 也按会话分开再拆。
     */
    if ((OFAI.workers || []).some((w) => w && w.status === 'running')) return previewConversation(id);
    clearConversationPreview();
    /* ── 本机还没有正文：先把它取回来，再打开 ──────────────────────────────
     * 现场（换到另一台设备）：点一条会话，屏幕上没反应或报"切换工作区失败"；
     * 再点一次才开 —— 因为第一次只在后台排了一次拉取，正文还没到，
     * getConversation 直接抛"这条内容还没从服务器取回来"。
     * 服务端权威的语义是**取回来再显示**，不是拒绝打开。 */
    let conv = null;
    try {
        conv = await getConversation(id);
    } catch (e) {
        try { setSyncStatus('busy', '正在从服务器取回这一条…'); } catch { /* 没有这个入口就算了 */ }
        try {
            // 用"从服务器重取"那条已经验证过的路（forceRefreshEntity 会按清单的 path 取正文、
            // 覆盖本机记录、再补写同步摘要）。pullEntityIfStale 在这条路上只是"比一下要不要拉"，
            // 占位记录会让它一步就走空（实测：等了 5.5 秒仍然读不到）。
            const { forceRefreshEntity } = await import('../sync/sync.js');
            const r = await forceRefreshEntity('conv', id);
            if (!r || r.ok !== true) throw new Error('reget-failed:' + String((r && r.error) || '?'));
        } catch (e2) {
            try { setSyncStatus('err', '这条没能从服务器取回来'); } catch { /* ignore */ }
            throw e;   // 取不回来就如实报原来那个错（比"对话不存在"有信息量）
        }
        try { setSyncStatus('ok', ''); } catch { /* ignore */ }
        conv = await getConversation(id);
    }
    if (!conv) throw new Error('对话不存在');
    OFAI.currentConversationId = conv.id;
    OFAI.currentWorkspaceId = conv.workspaceId;
    /* 工作区记录同样可能"只有索引没有正文"（新设备第一次打开某条会话时必然如此）。
     * 这里以前直接 await getWorkspace：占位记录一样会被闸门拦下来抛错，
     * 结果是会话正文都取回来了、界面却仍然打不开（实测 5.9 秒后报错）。 */
    let ws = null;
    try {
        ws = await getWorkspace(conv.workspaceId);
    } catch {
        try {
            const { forceRefreshEntity } = await import('../sync/sync.js');
            await forceRefreshEntity('workspace', conv.workspaceId);
        } catch { /* 取不回来就按没有工作区名处理 */ }
        ws = await getWorkspace(conv.workspaceId).catch(() => null);
    }
    OFAI.currentWorkspaceName = ws?.name || '';
    /* 切回来的这条要是**正在后台跑**（runs.js 里有它的 Run），就把它活的那份接上界面，
     * 不能拿存档盖上去：存档是它开跑那一刻的样子，盖上去等于"切回来一看，刚才那几轮全没了"，
     * 而且接着跑的那一半会跟界面上的数组分家（界面上永远停在旧内容）。 */
    const 活轮 = runForConv(conv.id);
    if (活轮) 接上界面(活轮);
    else applySession(conv.session || createEmptySession());
    persistPointer();
    await noteRecent(conv);
    await loadWsPolicy(conv.workspaceId);
    /* 发送键跟着**切过来这条会话**走：它没在跑就得显示"发送"。
     * 不刷的话是这个毛病：甲在跑 → 切到空闲的乙 → 键还停在"停止" → 用户点下去
     * 停掉的是甲那条轮，自己的话一个字都没发出去（实测就这么发生了）。 */
    try {
        const { updateSendBtn } = await import('../ui/dom.js');
        if (typeof updateSendBtn === 'function') updateSendBtn();
    } catch { /* 界面还没起来就算了，下一次状态变化会刷 */ }
    try { const L = await import('../ui/log.js'); L.syncVisibleStatus?.(); } catch { /* 状态行晚一拍重画不影响切换 */ }
    return conv;
}

export async function loadSession() {
    await ensureWorkspaceReady();
    if (!OFAI.currentConversationId) {
        applySession(createEmptySession());
        return createEmptySession();
    }
    const conv = await getConversation(OFAI.currentConversationId);
    if (!conv) {
        applySession(createEmptySession());
        return createEmptySession();
    }
    applySession(conv.session || createEmptySession());
    return conv.session;
}

export async function migrateFromChatStateOnce() {
    if (OFAI.settings.migratedFromChatState) return;
    const ctx = getCtx();
    let imported = false;
    try {
        if (typeof ctx.getChatState === 'function') {
            const result = await ctx.getChatState(CHAT_STATE_NS);
            if (result?.ok && result.state && Array.isArray(result.state.convHistory) && result.state.convHistory.length) {
                const ws = await createWorkspace('从酒馆聊天导入');
                const conv = await createConversation(ws.id, '导入的对话');
                conv.session = result.state;
                if (OFAI.idbAvailable) {
                    await withStore('conversations', 'readwrite', (store) => { store.put(conv); });
                } else {
                    mem.conversations.set(conv.id, conv);
                }
                OFAI.settings.lastWorkspaceId = ws.id;
                OFAI.settings.lastConversationId = conv.id;
                imported = true;
            }
        }
    } catch (e) {
        console.warn('[酒保] chatState 迁移失败', e);
    }
    OFAI.settings.migratedFromChatState = true;
    saveSettings();
    return imported;
}

// 一次页面生命周期里只建一次「默认工作区」：这个函数启动时会跑两遍（先本机、再同步后），
// 两边都读到空清单的话，老写法会建出两个同名工作区（实测过）。
// 「清单空」≠「真的没有工作区」——账号同步还没拉的时候也是空的。
// 2026-11-21 用户的会话管理器里出现了 159 个「默认工作区」：每一个"本地库是空的"
// 浏览器/探针页都会往账号里塞一个（同步再把它推上服务器），于是一路涨。
// 现在的规矩：同步开着但这一轮还没拉过清单 → 先不建，等 10 秒兜底再来一次。

/** 调试/自动化开关：这次页面不要自动建默认工作区（探针、测试台用）。 */
export function defaultWorkspaceDisabled() {
    try {
        if (globalThis.__ofaiNoDefaultWorkspace === true) return true;
        return localStorage.getItem('ofai:noDefaultWorkspace') === '1';
    } catch {
        return false;
    }
}
