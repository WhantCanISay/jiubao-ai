// 一次性维护 v2：收掉旧 full-push 复制循环留下的「（本机副本 …）」。
//
// v1 只看本机 IndexedDB：只在服务器索引里留着、本机没有占位键的副本永远看不见；它还会把不同
// 工作区里同名的“新对话”合成一组，并且可能留下一条正文已 404 的幽灵当“保留项”。v2 改为以
// 服务器分片清单为盘点依据，本机键只作补充；按【工作区 + 原名】分组，只认固定后缀，保留项必须
// 有可读正文。真正的「（分支 …）」冲突分支、普通会话、手工改名都不碰。
//
// v2 的新增键会让旧版误写 done 的设备重新盘点一次。v1 的 stop 仍是人工刹车；
// localStorage 可设 STOP_KEY='stop' 停手。只处理有正文的旧副本（走正常删除→墓碑→同步），
// 或确认正文不在的悬空索引（只撤索引/本地占位，绝不把别的读取错误当删除理由）。
import { dumpStoreKeys, readConversationRaw_ } from '../src/persist.js';
import { bootMark, busyNow, heapPressure, lowMemoryMode } from '../src/low-memory.js';
import { addLog } from '../ui/log.js';
import { OFAI } from '../src/state.js';

const KEY = 'ofai_branch_cleanup_v2';
const STOP_KEY = 'ofai_branch_cleanup_v1';
const LEGACY = /（本机副本 \d{2}-\d{2} \d{2}:\d{2}[^）]*）\s*$/;
const STAMP = /（本机副本 (\d{2}-\d{2} \d{2}:\d{2})[^）]*）\s*$/;
const BATCH = lowMemoryMode() ? 8 : 40;
const GAP_MS = lowMemoryMode() ? 600 : 80;
const BIG_SKIP = lowMemoryMode() ? 6 * 1024 * 1024 : 0;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const readFlag = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } };
const writeFlag = (value) => { try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* 下次重试 */ } };
const retiredIds = new Set(); // 本轮已处理，服务器推送可能还在路上，别把旧清单里的同一条当新受害者

export function legacyCopyInfo(title) {
    const raw = String(title || '');
    if (!LEGACY.test(raw)) return null;
    const m = STAMP.exec(raw);
    return { base: raw.replace(LEGACY, '').trim() || '(无标题)', stamp: m ? m[1] : '' };
}

const groupKey = (wsId, base) => String(wsId || '') + '\u0000' + base;
const newestFirst = (a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0)
    || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)) || String(a.id).localeCompare(String(b.id));

/**
 * 纯规划：不删任何东西。classify(id) 只能回 'ok' | 'missing' | 'error'。
 * 原会话有可读正文时不保留副本；否则留最新一条可读副本。遇到暂时读不了(error)的最靠前候选就
 * 保守留它、不冒险选一条更旧的来替代；只有确认 missing 的悬空条目才继续往旧候选找。
 */
export async function planLegacyVictims(all, classify, currentId = '') {
    const groups = new Map();
    for (const raw of all || []) {
        if (!raw || raw.kind === 'file' || !raw.id) continue;
        const info = legacyCopyInfo(raw.title);
        if (!info) continue;
        const key = groupKey(raw.workspaceId, info.base);
        if (!groups.has(key)) groups.set(key, { key, wsId: String(raw.workspaceId || ''), base: info.base, copies: [], original: null, keep: null, reason: '' });
        groups.get(key).copies.push({ ...raw, id: String(raw.id), stamp: info.stamp });
    }
    const victims = [];
    for (const g of groups.values()) {
        g.copies.sort(newestFirst);
        g.original = (all || []).find((x) => x && x.id && x.kind !== 'file' && String(x.workspaceId || '') === g.wsId
            && String(x.title || '') === g.base && !legacyCopyInfo(x.title)) || null;
        let originalState = g.original ? await classify(g.original) : 'none';
        g.reason = originalState === 'ok' ? '原会话可读，全部副本可清' : '没有可读原会话，保留一条完整副本';
        if (String(currentId) && g.copies.some((c) => c.id === String(currentId))) {
            g.keep = g.copies.find((c) => c.id === String(currentId));
            g.reason = '正在使用的副本永不删';
        } else if (originalState === 'ok') {
            g.keep = null; // 原会话完好，名字带本机副本的都是复制循环产物
        } else {
            for (const c of g.copies) {
                const st = await classify(c);
                if (st === 'missing') continue;
                // ok 是真正最新的可读副本；error 不能证明它坏，保守留住它而不是删除或换一条。
                g.keep = c;
                if (st === 'error') g.reason = '最新候选暂时读不出来（非确认丢失），保守保留';
                break;
            }
            if (!g.keep) g.reason = '整组都没有正文，只撤悬空索引';
        }
        for (const c of g.copies) if (!g.keep || c.id !== g.keep.id) victims.push(c);
    }
    return { victims, groups: [...groups.values()] };
}

/** 服务器索盘 + 本机键补充。返回的条目只有元数据，不把正文一并读进来。 */
async function inventory() {
    const byId = new Map();
    let serverOk = false;
    try {
        const { readShardRoot, readShard } = await import('./shard-io.js');
        const root = await readShardRoot(0);
        if (root && Array.isArray(root.shards)) {
            serverOk = true;
            for (const sh of root.shards) {
                if (!sh || !sh.path || !(Number(sh.convCount) > 0)) continue;
                const got = await readShard(String(sh.path), String(sh.digest || ''));
                if (!got || !Array.isArray(got.list)) continue;
                for (const e of got.list) {
                    if (!e || e.kind !== 'conversation' || !e.id) continue;
                    byId.set(String(e.id), {
                        id: String(e.id), kind: 'conversation', title: String(e.title || ''),
                        workspaceId: String(e.workspaceId || ''), updatedAt: Number(e.updatedAt) || 0,
                        rev: Number(e.rev) || 0, size: Number(e.size) || 0, origin: 'server',
                    });
                }
            }
        }
    } catch { /* 服务器索引读不到时仍清本机看得到的旧副本 */ }
    try {
        const keys = await dumpStoreKeys();
        for (const rawId of ((keys && keys.conversationIds) || [])) {
            const id = String(rawId);
            if (retiredIds.has(id)) continue;
            let rec = null;
            try { rec = await readConversationRaw_(id); } catch { rec = null; }
            if (!rec) continue;
            const prev = byId.get(id) || {};
            byId.set(id, {
                ...prev, id, kind: 'conversation',
                title: String(rec.title || prev.title || ''), workspaceId: String(rec.workspaceId || prev.workspaceId || ''),
                updatedAt: Number(rec.updatedAt || prev.updatedAt || 0), rev: Number(rec.rev || prev.rev || 0),
                size: Number(prev.size || rec.size || 0),
                origin: prev.origin === 'server' ? 'both' : 'local',
            });
        }
    } catch { /* 本地键读不全不阻止处理服务器已盘到的 */ }
    return { serverOk, all: [...byId.values()].filter((e) => !retiredIds.has(e.id)) };
}

const isDefiniteMissing = (e) => !!(e && (e.name === 'EntityBodyMissingError' || e.code === 'ofai_entity_body_missing'));

/** 先真正取回正文再判可读；不能把 timeout/403 当作“没有正文”。 */
async function classifyBody(item) {
    const { ensureEntityBody, isPlaceholderRecord } = await import('../persist/core.js');
    let pulled = false;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const live = await ensureEntityBody('conversation', item.id);
            if (live && !isPlaceholderRecord(live)) return 'ok';
        } catch (e) {
            if (isDefiniteMissing(e)) return 'missing';
            return 'error';
        }
        if (pulled) break;
        pulled = true;
        try {
            const sync = await import('../src/account-sync.js');
            if (typeof sync.pullEntityIfStale !== 'function') return 'error';
            const r = await sync.pullEntityIfStale('conv', item.id, { force: true });
            if (!r || r.ok === false) return 'error';
        } catch { return 'error'; }
    }
    return 'error'; // 仍只有占位：取不回来不等于正文不存在，留给用户判断
}

async function runOnce() {
    let deleted = 0, ghosts = 0;
    const failed = new Set();
    // 一次维护可能有数百条合法删除。墓碑文件日常只发最近200条；若整批删完才推，较早的墓碑会被截掉，
    // 服务器并集便把那些条目又补回来（表现为“清理报成功、刷新后又回来”）。维护会话明确提高本次发布上限；
    // 只影响当前页面的这一轮，不降回、不改服务器保存的内容，后续设备仍按自己的上限整理历史记录。
    try { globalThis.__ofaiDelRetention = Math.max(Number(globalThis.__ofaiDelRetention) || 200, 4096); } catch { /* ignore */ }
    for (;;) {
        if (busyNow()) { bootMark('cleanup:pause-busy'); return { done: false, deleted, ghosts, reason: 'busy' }; }
        if (heapPressure()) { bootMark('cleanup:pause-heap'); return { done: false, deleted, ghosts, reason: 'heap' }; }
        bootMark('cleanup:v2-batch-start', { deleted, ghosts });
        let inv;
        try { inv = await inventory(); } catch (e) { return { done: false, deleted, ghosts, reason: 'inventory:' + String((e && e.message) || e).slice(0, 80) }; }
        let plan;
        try { plan = await planLegacyVictims(inv.all, classifyBody, OFAI.currentConversationId); } catch (e) { return { done: false, deleted, ghosts, reason: 'plan:' + String((e && e.message) || e).slice(0, 80) }; }
        if (!plan.victims.length) {
            writeFlag({ done: true, at: Date.now(), deleted: (Number(readFlag().deleted) || 0) + deleted, ghosts });
            if (deleted || ghosts) addLog('维护：旧冲突副本已收尾', '本轮删除 ' + deleted + ' 条有完整正文的旧副本，撤回 ' + ghosts + ' 条悬空索引。');
            return { done: true, deleted, ghosts };
        }
        let ok = 0, retiredGhost = 0, fail = 0;
        for (const v of plan.victims.slice(0, BATCH)) {
            if (busyNow()) break;
            if (BIG_SKIP && Number(v.size) > BIG_SKIP) {
                fail += 1; failed.add(v.id); retiredIds.add(v.id);
                addLog('维护：跳过一条超大旧副本', v.id + '（' + Math.round(Number(v.size) / 1048576) + ' MB；低内存设备不碰）');
                continue;
            }
            const state = await classifyBody(v);
            if (state === 'error') { fail += 1; failed.add(v.id); retiredIds.add(v.id); continue; } // 本轮不反复碰读不出的，更不删；下次页面再校验
            try {
                if (state === 'missing') {
                    const p = await import('../persist/settings.js');
                    await p.retireMissingConversationIndexEntry(v.id, v.rev);
                    retiredGhost += 1; ghosts += 1;
                } else {
                    const p = await import('../persist/settings.js');
                    await p.deleteConversation(v.id);
                }
                if (state === 'missing') { /* 只计入 ghosts，不冒充删了有正文的会话 */ }
                else ok += 1;
                retiredIds.add(v.id);
            } catch (e) {
                fail += 1; failed.add(v.id); retiredIds.add(v.id); // 删除失败本轮不空转；墓碑/正文都未丢失，下次页面再试
                if (fail <= 3) addLog('维护：一条旧副本这轮没删成', v.id + '：' + ((e && e.message) || e));
            }
        }
        deleted += ok;
        const old = readFlag();
        writeFlag({ done: false, at: Date.now(), deleted: (Number(old.deleted) || 0) + ok, ghosts: (Number(old.ghosts) || 0) + retiredGhost });
        addLog('维护：收旧冲突副本', '这一批删除 ' + ok + ' 条有正文的旧副本，另撤回悬空索引 ' + retiredGhost + ' 条（失败/读不出 ' + fail
            + '）；涉及 ' + plan.groups.length + ' 组，都是自动复制的「本机副本」，正常会话与「分支」不动。');
        if (ok + retiredGhost === 0) return { done: false, deleted, ghosts, failed: failed.size, reason: 'no-progress' };
        await sleep(GAP_MS);
    }
}

/** 可重复调用；暂停由 index.js 的定时器再唤起，写完标记的 done 才跳过。 */
export async function runBranchCleanupOnce() {
    const old = readFlag();
    if (old.stop || old.done) return { done: true, deleted: 0, ghosts: 0 };
    try { if (localStorage.getItem(STOP_KEY) === 'stop') return { done: false, deleted: 0, reason: 'stopped-by-user' }; } catch { /* ignore */ }
    if (!OFAI || !OFAI.idbAvailable) return { done: false, deleted: 0, reason: 'no-idb' };
    if (runBranchCleanupOnce.inFlight) return { done: false, deleted: 0, reason: 'in-flight' };
    runBranchCleanupOnce.inFlight = true;
    try { return await runOnce(); } finally { runBranchCleanupOnce.inFlight = false; }
}
