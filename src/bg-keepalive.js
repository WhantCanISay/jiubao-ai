// 后台保活：标签页切到后台时，让"必须按时发生的事"照常发生，回到前台立刻补齐。
//
// 为什么要专门做（三条都是浏览器官方文档里的行为）：
//  ① 定时器节流（Chrome 88 起的"强化节流"）：页面隐藏超过 5 分钟、期间没出声、又没用 WebRTC，
//     并且**定时器链 ≥ 5** 时，主线程的 setTimeout/setInterval 会被压到 **1 次/分钟**。
//     而"定时器链"是**整页共享**的 —— 一个长跑的美化计时器就能把整页拖进去，
//     连累真正干活的等待、超时、落盘、同步。
//  ② 冻结（Chrome 133+ / Edge 的"休眠标签页"）：后台**耗 CPU** 的页面会被冻结，
//     连**网络回调和 promise 都停**（官方原文：Event handlers (for example, input, network,
//     and sensor)、Timers、Promise resolvers）。也就是说 AI 的流式输出会直接停住。
//     官方给的豁免之一是"持有 Web Lock"；注意 Web Locks 只在安全上下文可用，
//     局域网 http:// 部署拿不到 —— 所以这里做成"有就用，没有也不依赖"。
//  ③ 回收（Memory Saver / Sleeping tabs）：整页被卸载，只能事后发现（document.wasDiscarded）。
//
// 这个模块做四件事：
//  1) 节拍器：用一个 **Worker** 里的 setInterval 当心跳（Worker 的定时器不受页面那套节流影响），
//     它 postMessage 给主线程，主线程在**消息回调**里跑到期的任务 —— 消息回调不是定时器任务，
//     既不限速也不累加定时器链。Worker 不可用时退回 MessageChannel 自触发 + 低频定时器兜底。
//     任务按到期时间排序，每次节拍把**所有已到期**的一次跑完，所以节拍被拖慢也不会漏、不会漂。
//  2) 忙时持锁：有活干时向 Web Locks 要一把锁换"不被冻结"；空闲立刻放掉
//     （一直持锁等于不让系统省电，那是耍流氓）。
//  3) 切后台先落盘：隐藏/冻结之前，把待写的会话和待推的同步**立刻**写掉，
//     别指望那个可能被压到 1 次/分钟的防抖定时器。
//  4) 回前台补齐：可见/恢复时立刻跑掉到期任务、刷新待画的界面、重启美化计时器，
//     并用大白话说明后台期间发生了什么。

const TICK_MS = 250;
const LOCK_NAME = 'ofai-busy-' + Math.random().toString(36).slice(2, 10);

const jobs = new Map();          // id -> { id, fn, at, every }
const resumeHooks = [];          // 回到前台要补做的事
const hideHooks = [];            // 切到后台要先做的事（落盘/推送）
let seq = 1;
let tickerOn = false;
let ticks = 0;
let worker = null;
let channel = null;
let heartbeat = null;
let usingWorker = false;
let hiddenSince = 0;
let hiddenForMs = 0;
let busyReasons = new Map();
let lockHeld = false;
let lockRelease = null;
let sawDiscard = false;

function nowMs() {
    return Date.now();
}

function jobsDue(t) {
    const out = [];
    for (const j of jobs.values()) if (j.at <= t) out.push(j);
    out.sort((a, b) => a.at - b.at);
    return out;
}

/** 跑到期任务。任何一次节拍、任何一条消息到来时都会调它 —— 所以不会漏。 */
function runDue() {
    if (!jobs.size) { stopTicker(); return 0; }
    const t = nowMs();
    const due = jobsDue(t);
    for (const j of due) {
        if (j.every) j.at = t + j.every;      // 周期任务从"现在"重新计时，避免追补风暴
        else jobs.delete(j.id);
        try { j.fn(); } catch (e) {
            console.warn('[酒保] 后台定时任务出错', e);
        }
    }
    if (!jobs.size) stopTicker();
    return due.length;
}

function startWorker() {
    if (usingWorker || worker) return !!worker;
    try {
        if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined') return false;
        const src = 'setInterval(function(){postMessage(0)},' + TICK_MS + ');';
        const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(url);
        worker.onmessage = () => { ticks += 1; runDue(); };
        worker.onerror = () => { /* 出错就靠兜底心跳 */ };
        usingWorker = true;
        return true;
    } catch {
        worker = null;
        usingWorker = false;
        return false;
    }
}

function startChannelFallback() {
    if (channel || typeof MessageChannel !== 'function') return false;
    try {
        channel = new MessageChannel();
        channel.port1.onmessage = () => { ticks += 1; runDue(); };
        const pump = () => {
            if (!jobs.size) return;
            try { channel.port2.postMessage(0); } catch { /* ignore */ }
        };
        // 消息任务是"尽快"执行，没有延迟语义；所以自触发之间要留个间隔，
        // 这里用最慢的兜底定时器来定节奏（被限速也不会丢，只是慢）。
        const pumpTimer = setInterval(() => { pump(); }, TICK_MS);
        channel._pump = pumpTimer;
        return true;
    } catch {
        channel = null;
        return false;
    }
}

function startTicker() {
    if (tickerOn) return;
    tickerOn = true;
    const ok = startWorker() || startChannelFallback();
    // 兜底心跳：即使节拍器被限速，也至少每秒看一次；没有任务时它会被 stopTicker 清掉。
    heartbeat = setInterval(() => { runDue(); }, 1000);
    if (!ok && !heartbeat) tickerOn = false;
}

function stopTicker() {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    if (channel && channel._pump) { clearInterval(channel._pump); channel._pump = null; }
    if (worker) { try { worker.terminate(); } catch { /* ignore */ } worker = null; }
    usingWorker = false;
    tickerOn = false;
}

/** 后台安全的 setTimeout（不受隐藏标签页的定时器节流影响）。 */
export function bgSetTimeout(fn, ms) {
    const id = seq++;
    jobs.set(id, { id, fn, at: nowMs() + Math.max(0, Number(ms) || 0), every: 0 });
    startTicker();
    return id;
}

export function bgClearTimeout(id) {
    jobs.delete(id);
    if (!jobs.size) { stopTicker(); maybeReleaseLock(); }
}

/** 后台安全的 setInterval。 */
export function bgSetInterval(fn, ms) {
    const every = Math.max(16, Number(ms) || 1000);
    const id = seq++;
    jobs.set(id, { id, fn, at: nowMs() + every, every });
    startTicker();
    return id;
}

export function bgClearInterval(id) {
    bgClearTimeout(id);
}

/** 立刻把已经到期的任务全部跑掉（回前台、被冻结后恢复时用）。 */
export function bgCatchUpNow() {
    const n = runDue();
    return n;
}

export function keepAliveStats() {
    return {
        worker: usingWorker,
        ticks,
        jobs: jobs.size,
        busy: busyReasons.size > 0,
        lockHeld,
        locksAvailable: typeof navigator !== 'undefined' && !!navigator.locks,
        hiddenForMs,
        discarded: sawDiscard,
    };
}

/** 注册"回到前台要补做的事"。 */
export function onBgResume(fn) {
    if (typeof fn === 'function') resumeHooks.push(fn);
}

/** 注册"切到后台要先做的事"（落盘、推送这类）。 */
export function onBgHide(fn) {
    if (typeof fn === 'function') hideHooks.push(fn);
}

function runHooks(list, label) {
    for (const fn of list) {
        try { fn(); } catch (e) { console.warn('[酒保] ' + label + '失败', e); }
    }
}

// ── 忙时持锁（拿不到就跳过；只在安全上下文可用）─────────────────────────
function acquireLock() {
    if (lockHeld || lockRelease) return;
    if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) return;
    try {
        navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, () => new Promise((resolve) => {
            lockHeld = true;
            lockRelease = () => { lockHeld = false; lockRelease = null; resolve(); };
        })).catch(() => { /* 拿不到就算了 */ });
    } catch { /* ignore */ }
}

function releaseLock() {
    const r = lockRelease;
    lockRelease = null;
    lockHeld = false;
    if (r) { try { r(); } catch { /* ignore */ } }
}

/** 标记"有活干"（引用计数）。有活时持 Web Lock，换"不被冻结"。 */
export function markBusy(reason) {
    const key = String(reason || 'busy');
    busyReasons.set(key, (busyReasons.get(key) || 0) + 1);
    acquireLock();
}

function maybeReleaseLock() {
    if (!busyReasons.size && !jobs.size) releaseLock();
}

export function clearBusy(reason) {
    const key = String(reason || 'busy');
    const n = (busyReasons.get(key) || 0) - 1;
    if (n > 0) busyReasons.set(key, n);
    else busyReasons.delete(key);
    maybeReleaseLock();
}

let busyProbe = null;

/** 注册"现在有没有活干"的判定。由 index.js 提供，本模块不依赖 state。 */
export function setBusyProbe(fn) {
    busyProbe = typeof fn === 'function' ? fn : null;
    refreshBusy();
}

/** 重新判定忙闲：有活 → 持锁；没活 → 立刻放锁（一直持锁等于不让系统省电）。 */
export function refreshBusy() {
    let busy = false;
    if (busyProbe) {
        try { busy = !!busyProbe(); } catch { busy = false; }
    }
    if (busy) {
        busyReasons.set('run', 1);
        acquireLock();
    } else {
        busyReasons.delete('run');
        maybeReleaseLock();
    }
    return busy;
}

function busyList() {
    return [...busyReasons.keys()].join('、');
}

// ── 生命周期接线 ────────────────────────────────────────────────────────
let installed = false;

export function installKeepAlive() {
    if (installed || typeof document === 'undefined') return;
    installed = true;
    try { sawDiscard = !!document.wasDiscarded; } catch { sawDiscard = false; }

    const onHide = () => {
        hiddenSince = nowMs();
        runHooks(hideHooks, '后台保存进度');
    };
    const onShow = () => {
        hiddenForMs = hiddenSince ? (nowMs() - hiddenSince) : 0;
        hiddenSince = 0;
        const n = bgCatchUpNow();
        runHooks(resumeHooks, '回到前台后补做');
        return n;
    };

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') onShow();
        else onHide();
    });
    // Page Lifecycle：冻结前落盘、恢复后补齐（冻结时连 promise 都会停，所以必须提前写）
    document.addEventListener('freeze', onHide);
    document.addEventListener('resume', onShow);
    window.addEventListener('pageshow', (e) => { if (e && e.persisted) onShow(); });
    window.addEventListener('focus', () => { if (document.visibilityState === 'visible' && hiddenSince) onShow(); });

    if (typeof document.hidden === 'boolean' && document.hidden) hiddenSince = nowMs();
}
