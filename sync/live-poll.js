/**
 * 低延迟跨端同步（每 LIVE_POLL_MS 问一次服务器）。
 *
 * 为什么要有它：账号同步原来只在「打开页面 / 切回标签页（focus、visibilitychange）」时
 * 拉一次。两台设备同时开着的时候，另一端建了工作区、发了消息、加了文件，这边只有
 * 切窗口才会变 —— 用户看到的就是"电脑上明明有，手机上不显示，点刷新也没用"。
 *
 * 现在这一层每 5 秒问一次：
 *   ① 先让 `pullAccountIfNewer()` 走它那条老路（探针 220 字节 → 一致就返回）。
 *      没变化时整个 tick 只发一个探针请求，不读清单、不读分片、不碰正文。
 *   ② 变化了 → 拉取并应用（`pullAccountIfNewer` 内部就是按 id 合并，不会覆盖本机独有内容）。
 *   ③ 应用之后补一步「当前会话正文」：默认 `PULL_BODY_BUDGET = 0`，拉取只更新元数据 /
 *      建占位，正在看的那条会话的正文不会跟着下来。这里按需拉一次（`pullEntityIfStale`），
 *      拉到了就走现有的 `runEntityPulledHook` 重画（见 ui/conversation/scroll.js）。
 *   ④ 再广播一个 `ofai-account-applied` 事件，让会话管理器这类「自己有一份缓存」的界面
 *      跟着重新读。侧栏和文件列表在 `pullAccountIfNewer` 收尾里本来就会刷新。
 *
 * 另外每 LIVE_AUDIT_MS 对一次账：本机存在、服务器索引里完全没有的工作区（且不是占位记录、
 * 也不是刚建还没推完的）→ 补推一次。现场：12-15 那次「工作区111」只在电脑本机、
 * 服务器索引 8 个工作区里没有它，手机当然列不出来；这条对账就是那种情况的兜底。
 */
import { ST, accountSyncEnabled } from './base.js';
import { OFAI } from '../src/state.js';
import { addLog } from '../ui/log.js';
import { pullAccountIfNewer } from './account-apply.js';
import { pushAccountPack } from './sync.js';
import { readIndex } from './shard-io.js';
import { dumpWorkspaces } from '../src/persist.js';
import { safeBootMode } from '../src/low-memory.js';
import { settingsSyncTick, settingsSyncStats } from './live-settings.js';
import { startHeartbeatWatch, stopHeartbeatWatch } from '../src/connectivity.js';

/** 轮询间隔。用户口径：几秒延迟可以接受，每 5 秒查一次就行。 */
export const LIVE_POLL_MS = 5000;

/** 对账间隔（本机有、服务器索引没有的工作区 → 补推）。 */
export const LIVE_AUDIT_MS = 60000;

/** 新工作区多久之内不算「丢了」（给推送防抖/上传留时间，别刚建就补推一遍）。 */
const AUDIT_MIN_AGE_MS = 120000;

const LIVE = {
    started: false,
    timer: 0,
    busy: false,
    ticks: 0,
    pulls: 0,
    applied: 0,
    auditRuns: 0,
    auditPushes: 0,
    skipped: { off: 0, hidden: 0, generating: 0, busy: 0 },
    lastAt: 0,
    lastAppliedAt: 0,
    lastAuditAt: 0,
    lastError: '',
    lastResult: '',
    lastRefresh: null,
};

/** 测试台读状态用：这些数字就是「这一层到底动了没有」的判据。 */
export function liveSyncStats() {
    return {
        ...LIVE,
        skipped: { ...LIVE.skipped },
        settings: settingsSyncStats(),
    };
}

function isVisible() {
    try {
        if (typeof document === 'undefined') return true;
        return document.visibilityState === 'visible';
    } catch { return true; }
}

/**
 * 一次轮询。`opts.force` = 不管页面可见性（测试台/刚切回来时用）。
 */
export async function liveSyncTick(opts = {}) {
    LIVE.ticks += 1;
    LIVE.lastAt = Date.now();
    if (!accountSyncEnabled()) { LIVE.skipped.off += 1; return { skipped: 'off' }; }
    // 在线名册心跳（约 3 秒一次）：只给 AI 查“现在有哪些端、谁是操作者”，不参与锁胜负。
    // 发送键的连通性另行走标准 /api/ping，不依赖这里的账号文件上传是否被宿主允许。
    if (!opts.noPresence && Date.now() - Number(LIVE.lastPresenceAt || 0) > 3000) {
        LIVE.lastPresenceAt = Date.now();
        try { import('../src/operator-right.js').then((m) => m.publishPresence()).catch(() => { }); } catch { /* ignore */ }
    }
    // 目标端轮询 AI 多端工具下发的本机编辑命令（只有当前服务器操作者签发的才执行）。
    if (!opts.noCommands && !LIVE.cmdBusy && Date.now() - Number(LIVE.lastCmdPollAt || 0) > 1000) {
        LIVE.lastCmdPollAt = Date.now(); LIVE.cmdBusy = true;
        try { import('../src/multi-device.js').then((m) => m.pollDeviceCommands()).catch(() => { }).finally(() => { LIVE.cmdBusy = false; }); }
        catch { LIVE.cmdBusy = false; }
    }
    if (!opts.force && !isVisible()) { LIVE.skipped.hidden += 1; return { skipped: 'hidden' }; }
    // 正在生成：拉取会 applySession 把正在跑的那一轮换掉（store 里那份还没写完）。
    // 等这一轮结束的下一拍再来，那时服务器上已经是最新的一份。
    if (OFAI.isGenerating) {
        LIVE.skipped.generating += 1;
        /* 本机正持有这条会话的发送租约（生成中或刚落盘 saving）：此刻自己就是合法写者，
         * 下一拍 live-poll 再强制 reconcile 只会拿到自己刚推上去的版本/旧快照，并在
         * applySession 时把刚创建的 Run 和本轮用户消息一起换掉（实测 33 第二轮：B 拿锁
         * 后 15ms 被自己的 live tick 拉了一次，生成 328ms 就“成功”结束，历史里没有乙轮）。
         * 租约在写回并放锁之前不拉；放锁后的下一拍再正常对账。对端真实写入若绕过租约，
         * 由生成收尾的发布校验发现并走 server-wins，不靠生成中每 5 秒替换内存来发现。 */
        try {
            const RC = await import('../src/realtime-claim-send.js');
            if (typeof RC.hasHeldSendLease === 'function' && RC.hasHeldSendLease(String(OFAI.currentConversationId || ''))) {
                return { skipped: 'generating', serverWins: { id: String(OFAI.currentConversationId || ''), pulled: false, fresh: false, skipped: 'holding-lease' } };
            }
        } catch { /* 判不了就按原路核对 */ }
        // 正在生成也不能对另一台设备的新版本视而不见：只检查当前打开的这条会话。
        // 若服务器已经变了，reconcile 会调用服务端优先协调器：停本轮、撤工具改动、再拉服务器覆盖。
        let sw = null;
        try { sw = await reconcileOpenConversationWithServer(); } catch { sw = null; }
        return { skipped: 'generating', serverWins: sw };
    }
    if (LIVE.busy) { LIVE.skipped.busy += 1; return { skipped: 'busy' }; }
    LIVE.busy = true;
    try {
        const beforeDigest = String(ST.lastAppliedDigest || '');
        const beforeRev = Number(ST.lastAppliedRev) || 0;
        const beforeTomb = Number(ST.lastAppliedTombstoneSeq) || 0;
        // 绕过 12 秒的拉取节流：低延迟同步本来就是「每 5 秒问一次」。
        // 没变化时 pullAccountIfNewer 只读一个探针就返回，不会因此多读任何东西。
        ST.lastPullAt = 0;
        LIVE.pulls += 1;
        let swe = null;
        try { swe = await reconcileOpenConversationWithServer(); } catch { swe = null; }
        await pullAccountIfNewer();
        const afterDigest = String(ST.lastAppliedDigest || '');
        const afterRev = Number(ST.lastAppliedRev) || 0;
        // 只删了东西的那一轮内容指纹不变，但删除记录水位会动 —— 也算「应用了」。
        const applied = afterDigest !== beforeDigest || afterRev !== beforeRev
            || (Number(ST.lastAppliedTombstoneSeq) || 0) !== beforeTomb;
        let bodyPulled = false;
        if (applied) {
            LIVE.applied += 1;
            LIVE.lastAppliedAt = Date.now();
            bodyPulled = await refreshOpenConversationBody();
            notifyApplied(afterRev);
        }
        LIVE.lastResult = applied ? ('applied' + (bodyPulled ? '+body' : '')) : 'same';
        // 设置（同一份第 5 秒节拍）：服务器上那个字段的 etag 变了才取，没变只花一个 304。
        let settings = null;
        try { settings = await settingsSyncTick({ force: !!opts.force }); } catch { settings = null; }
        // 对账：低频（60 秒），只在真有「本机有、服务器没有」的工作区时才推送。
        let audit = null;
        try { audit = await auditLocalOnlyWorkspaces(); } catch { audit = null; }
        return { applied, bodyPulled, settings, audit, serverWins: swe };
    } catch (e) {
        LIVE.lastError = String((e && e.message) || e);
        return { error: LIVE.lastError };
    } finally {
        LIVE.busy = false;
    }
}

/**
 * 服务端优先的每拍核对：只看用户当前打开的会话，强制拿服务器权威版本比一次。
 * 正常没变时只读索引/摘要，不会写库；本机已分歧（或生成中撞上另一台设备保存）时：
 *   pullEntityIfStale(serverWins) → 若是生成冲突先停本轮并撤工具 → 拉服务器版覆盖 → 重画。
 * 这是“发现存的时候变了”的自动入口，不依赖根版本号一定比本机记录的新。
 */
async function reconcileOpenConversationWithServer() {
    const id = String(OFAI.currentConversationId || '');
    if (!id) return null;
    try {
        try {
            const RC = await import('../src/realtime-claim-send.js');
            if (typeof RC.hasHeldSendLease === 'function' && RC.hasHeldSendLease(id)) {
                return { id, pulled: false, fresh: false, skipped: 'holding-lease', error: '', stopped: false };
            }
        } catch { /* 模块不可用不阻断原来的只读核对 */ }
        const { pullEntityIfStale } = await import('../src/account-sync.js');
        // background：定时核对可以拉服务器权威版本，但不能因为本机旧摘要/占位而排整包上传。
        const r = await pullEntityIfStale('conv', id, { force: true, serverWins: true, background: true });
        const out = { id, pulled: !!(r && r.pulled), fresh: !!(r && r.fresh), skipped: (r && r.skipped) || '', error: (r && r.error) || '', stopped: false };
        if (r && r.pulled) {
            try { const P = await import('../src/persist.js'); if (typeof P.runEntityPulledHook === 'function') await P.runEntityPulledHook({ kind: 'conv', id, digest: r.digest || '' }); } catch { /* 下一次重画兜底 */ }
        }
        try {
            const W = globalThis.__ofaiServerWins || (globalThis.__ofaiServerWins = {});
            (W.ticks || (W.ticks = [])).push(Object.assign({ at: Date.now() }, out));
            if (W.ticks.length > 80) W.ticks.splice(0, W.ticks.length - 80);
        } catch { /* ignore */ }
        return out;
    } catch (e) { return { id, error: String((e && e.message) || e).slice(0, 120) }; }
}

/**
 * 应用远端改动之后，把「正在看的这条会话」的正文也取回来并重画。
 * 返回是否真的拉到（测试台据此断言正文跟着走了）。
 */
async function refreshOpenConversationBody() {
    const id = String(OFAI.currentConversationId || '');
    if (!id) return false;
    const dbg = { at: Date.now(), id, pulled: false, changed: false, reason: '', memN: -1, storeN: -1, hook: '', hookErr: '' };
    try {
        const { pullEntityIfStale } = await import('../src/account-sync.js');
        const r = await pullEntityIfStale('conv', id, { force: true });
        dbg.pulled = !!(r && r.pulled === true);
        dbg.reason = (r && (r.skipped || r.error || '')) || '';
        /* 2026-12-18 实测（跨端同步/33）：值守的乙端让位后，甲端（本机正开着这条会话）
         * 的库里已经到了乙端的回复（n=4），但界面内存还停在 n=2。原因：applyPackToStores
         * 已经把当前会话正文写进 store 了，`pullEntityIfStale` 看一眼"本机已是这一版"就
         * 返回 pulled:false —— 于是原来这里直接 return，不触发重画钩子。用户看到的是
         * "对面明明回了、我这边没显示"，接着打字还会把旧历史盖回去。
         * 所以即使不用再拉正文，也要比较一下界面内存与库里的当前会话；不一致就走重画钩子。 */
        let changed = !!(r && r.pulled === true);
        if (!changed) {
            try {
                const P0 = await import('../src/persist.js');
                const rec = await P0.getConversation(id);
                const storeHist = rec && rec.session && Array.isArray(rec.session.convHistory) ? rec.session.convHistory : null;
                const memHist = Array.isArray(OFAI.convHistory) ? OFAI.convHistory : [];
                dbg.memN = memHist.length;
                dbg.storeN = storeHist ? storeHist.length : -1;
                if (storeHist && JSON.stringify(memHist) !== JSON.stringify(storeHist)) { changed = true; dbg.reason = 'mem-differs-store'; }
            } catch (e) { dbg.hookErr = 'compare:' + String((e && e.message) || e); }
        }
        dbg.changed = changed;
        if (!changed) { LIVE.lastRefresh = dbg; return false; }
        const P = await import('../src/persist.js');
        if (P && typeof P.runEntityPulledHook === 'function') {
            try {
                const PC = await import('../persist/core.js');
                const fn = PC && PC.ST && PC.ST.entityPulledHook;
                dbg.hook = typeof fn === 'function' ? 'installed' : 'missing';
                if (typeof fn === 'function') {
                    const before = Array.isArray(OFAI.convHistory) ? OFAI.convHistory.length : -1;
                    await fn({ kind: 'conv', id, digest: (r && r.digest) || '' });
                    dbg.memBefore = before;
                    dbg.memAfter = Array.isArray(OFAI.convHistory) ? OFAI.convHistory.length : -1;
                }
            } catch (e) { dbg.hookErr = 'hook:' + String((e && e.message) || e); }
            if (dbg.hook !== 'installed') {
            await P.runEntityPulledHook({ kind: 'conv', id, digest: (r && r.digest) || '' });
            }
        }
        LIVE.lastRefresh = dbg;
        return true;
    } catch (e) {
        dbg.hookErr += ' outer:' + String((e && e.message) || e);
        LIVE.lastRefresh = dbg;
        LIVE.lastError = 'body:' + String((e && e.message) || e);
        try { addLog('实时同步：更新当前会话正文失败', (e && e.message) || String(e)); } catch { /* ignore */ }
        return false;
    }
}

/** 告诉界面层「远端内容已经应用到本机了」。会话管理器连着这个事件刷新自己的列表。 */
function notifyApplied(rev) {
    try {
        if (typeof document === 'undefined' || !document || typeof document.dispatchEvent !== 'function') return;
        document.dispatchEvent(new CustomEvent('ofai-account-applied', {
            detail: { at: Date.now(), rev: Number(rev) || 0 },
        }));
    } catch { /* 没有 DOM / 事件失败不影响同步本身 */ }
}

/**
 * 对账：本机有、服务器索引里没有的工作区 → 补推一次。
 *
 * 判据刻意收得很紧，宁可这次不对，也不要误推：
 *   · 名字不是占位名（「（恢复）xxxx」）且不是 bodyMissing 的占位记录；
 *   · 建了至少 AUDIT_MIN_AGE_MS（给正常推送留时间，避免刚建好就抢着推）；
 *   · 极简启动时不做（那档的承诺就是「这次不上传」）。
 */
export async function auditLocalOnlyWorkspaces(opts = {}) {
    if (!accountSyncEnabled()) return { skipped: 'off' };
    const now = Date.now();
    if (!opts.force && now - (LIVE.lastAuditAt || 0) < LIVE_AUDIT_MS) return { skipped: 'too-soon' };
    if (safeBootMode()) return { skipped: 'safe-boot' };
    LIVE.lastAuditAt = now;
    LIVE.auditRuns += 1;
    let idx = null;
    try { idx = await readIndex({ withRoot: true, maxAgeMs: 0 }); } catch { return { skipped: 'no-index' }; }
    if (!idx || !idx.ok) return { skipped: 'no-index' };
    const remoteIds = new Set((idx.workspaces || []).map((w) => String(w && w.id)));
    let local = [];
    try { local = await dumpWorkspaces(); } catch { return { skipped: 'no-local' }; }
    const extra = (local || []).filter((w) => {
        if (!w || !w.id) return false;
        if (remoteIds.has(String(w.id))) return false;
        if (w.bodyMissing === true) return false;
        if (/^（恢复）/.test(String(w.name || w.title || ''))) return false;
        const at = Number(w.updatedAt) || 0;
        return at > 0 && at < now - AUDIT_MIN_AGE_MS;
    });
    if (!extra.length) return { extra: 0 };
    LIVE.auditPushes += 1;
    try {
        addLog('实时同步：本机有 ' + extra.length + ' 个工作区服务器索引里没有，正在补传',
            extra.map((w) => String(w.name || w.title || w.id)).join('、'));
    } catch { /* ignore */ }
    try {
        // 清掉「上次推过的指纹」，否则 full-push 的便宜预检会把这一轮当"没变化"跳过。
        ST.lastPushedMetaFp = '';
        const r = await pushAccountPack();
        return { extra: extra.length, pushed: !!(r && r.ok), reason: (r && r.reason) || '' };
    } catch (e) {
        return { extra: extra.length, error: String((e && e.message) || e) };
    }
}

/** 开始轮询（幂等）。页面隐藏时不发请求，切回来自动继续。 */
export function startAccountSyncPoll() {
    if (LIVE.started) return false;
    LIVE.started = true;
    try { startHeartbeatWatch(); } catch { /* 心跳起不来不影响原有同步 */ }
    try { import('../src/native-guard.js').then((m) => m.installNativeGuard()).catch(() => { }); } catch { /* 原生只读保护不影响同步主流程 */ }
    const loop = async () => {
        LIVE.timer = 0;
        if (!LIVE.started) return;
        try { await liveSyncTick(); } catch (e) { LIVE.lastError = String((e && e.message) || e); }
        if (!LIVE.started) return;
        LIVE.timer = setTimeout(loop, LIVE_POLL_MS);
    };
    LIVE.timer = setTimeout(loop, LIVE_POLL_MS);
    return true;
}

export function stopAccountSyncPoll() {
    LIVE.started = false;
    if (LIVE.timer) { clearTimeout(LIVE.timer); LIVE.timer = 0; }
    try { stopHeartbeatWatch(); } catch { /* */ }
}

/** 测试台用：把统计和计时器清干净（不影响已排的同步链）。 */
export function resetLiveSyncForTest() {
    stopAccountSyncPoll();
    LIVE.busy = false;
    LIVE.ticks = 0;
    LIVE.pulls = 0;
    LIVE.applied = 0;
    LIVE.auditRuns = 0;
    LIVE.auditPushes = 0;
    LIVE.skipped = { off: 0, hidden: 0, generating: 0, busy: 0 };
    LIVE.lastAt = 0;
    LIVE.lastAppliedAt = 0;
    LIVE.lastAuditAt = 0;
    LIVE.lastError = '';
    LIVE.lastResult = '';
}
