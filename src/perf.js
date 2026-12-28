// 极轻量性能埋点。默认只累积计数与总耗时，几乎零开销；
// 通过 window.OutfieldAI.perf() 查看，用来判断卡顿到底在渲染、同步还是模型往返。
//
// 用法：
//   const t = perfStart('renderConversation');
//   ... 同步代码 ...
//   t.end();                    // 记一次同步耗时
//   const t2 = perfStart('accountPull'); await x; t2.end();
//   perfCount('paintStream', 12);   // 只累加数值（如字节数/次数）

const MAX_SAMPLES = 120;
const SLOW_MS = 50;

const buckets = new Map();
const slowLog = [];
const marks = new Map();

function bucket(name) {
    let b = buckets.get(name);
    if (!b) {
        b = { name, count: 0, total: 0, max: 0, last: 0, sum2: 0 };
        buckets.set(name, b);
    }
    return b;
}

export function perfStart(name) {
    noteOp(name);
    let t0 = 0;
    try { t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); } catch { t0 = Date.now(); }
    return {
        end(extra) {
            const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            const ms = now - t0;
            perfRecord(name, ms, extra);
            return ms;
        },
    };
}

export function perfRecord(name, ms, extra) {
    const b = bucket(name);
    b.count += 1;
    b.total += ms;
    b.sum2 += ms * ms;
    b.last = ms;
    if (ms > b.max) b.max = ms;
    if (ms >= SLOW_MS) {
        slowLog.push({ at: Date.now(), name, ms: Math.round(ms * 10) / 10, extra: extra === undefined ? null : extra });
        if (slowLog.length > MAX_SAMPLES) slowLog.shift();
    }
}

export function perfCount(name, n) {
    const b = bucket(name);
    b.count += 1;
    b.total += Number(n) || 0;
    if ((Number(n) || 0) > b.max) b.max = Number(n) || 0;
}

export function perfMark(name) {
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const prev = marks.get(name);
    marks.set(name, now);
    if (prev == null) return null;
    const ms = now - prev;
    perfRecord(name, ms);
    return ms;
}

function stddev(b) {
    if (!b.count) return 0;
    const mean = b.total / b.count;
    const v = Math.max(0, b.sum2 / b.count - mean * mean);
    return Math.sqrt(v);
}

export function perfSnapshot() {
    const rows = [...buckets.values()].map((b) => ({
        name: b.name,
        count: b.count,
        avg: b.count ? Math.round((b.total / b.count) * 100) / 100 : 0,
        max: Math.round(b.max * 100) / 100,
        last: Math.round(b.last * 100) / 100,
        sd: Math.round(stddev(b) * 100) / 100,
    })).sort((a, b) => b.max - a.max);
    return {
        totals: rows,
        slow: slowLog.slice(-40),
    };
}

// 方便在控制台直接看
export function perfPrint() {
    const snap = perfSnapshot();
    if (typeof console === 'undefined') return snap;
    try {
        console.log('%c[酒保] 性能统计（按最大耗时排序）', 'font-weight:bold');
        if (console.table) console.table(snap.totals);
        else console.log(snap.totals);
        if (snap.slow.length) {
            console.log('%c[酒保] 最近的慢操作（>=' + SLOW_MS + 'ms）', 'font-weight:bold');
            if (console.table) console.table(snap.slow);
            else console.log(snap.slow);
        }
    } catch { /* ignore */ }
    return snap;
}

export function perfReset() {
    buckets.clear();
    slowLog.length = 0;
    marks.clear();
}

/* ── 构建标记 ────────────────────────────────────────────────────────────────
 * 用户问过"是不是我这个版本不对"——ESM 模块进了页面就一直待在内存里，服务器上换了
 * 文件也不会热更，必须重载页面。没有这个标记时就只能靠 trace 里的行号去猜，太费劲。
 * 每次部署改这个字符串，重载后在控制台就能一眼确认跑的是哪一版。
 */
export const BUILD = '2026-12-28.1.0';

/* ── 长任务观察 ─────────────────────────────────────────────────────────────
 * 为什么需要它：DevTools 的 trace 只有勾了对应类别才有采样/网络，而"卡了一下"
 * 这种问题用户不可能每次都录得准。这里用 PerformanceObserver('longtask') 在页面
 * 自己身上盯着：主线程连续占用超过阈值就打一条，并列出这段时间里在跑的埋点名
 * （perfStart 会记一笔），于是"谁卡了 2.8 秒"不用 trace 也能说出来。
 */
const recentOps = [];
function noteOp(name) {
    try {
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        recentOps.push({ name, at: now });
        if (recentOps.length > 240) recentOps.shift();
    } catch { /* 记不上就算了，不能因为它影响主流程 */ }
}

let longTaskOn = false;
export function installPerfLongTask(minMs = 200) {
    if (longTaskOn || typeof PerformanceObserver === 'undefined') return false;
    let po = null;
    try {
        po = new PerformanceObserver((list) => {
            let entries = [];
            try { entries = list.getEntries(); } catch { entries = []; }
            for (const e of entries) {
                const ms = Number(e.duration) || 0;
                if (ms < minMs) continue;
                const from = Number(e.startTime) || 0;
                const to = from + ms;
                const names = [];
                for (const o of recentOps) {
                    if (o.at >= from - 8 && o.at <= to + 8 && names[names.length - 1] !== o.name) names.push(o.name);
                }
                const who = names.length ? names.slice(-6).join(' → ') : '（没有埋点在跑：渲染 / GC / 别的插件）';
                perfRecord('longTask', ms, { 期间在跑: who });
                try { console.warn('[酒保] 主线程被占 ' + Math.round(ms) + ' ms ← ' + who); } catch { /* ignore */ }
            }
        });
        po.observe({ type: 'longtask', buffered: true });
        longTaskOn = true;
        return true;
    } catch { return false; }
}

/** 包一层计时：const x = await timeIt('名字', () => dumpAllStores()); 同步返回值也能用。 */
export async function timeIt(name, fn) {
    const t = perfStart(name);
    try { return await fn(); } finally { t.end(); }
}
