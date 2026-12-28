// 低内存设备（手机/平板/小内存笔记本）的公共判据 + 启动阶段留痕。
//
// 为什么要有这一层：手机端浏览器给一个标签页的 JS 堆比电脑小得多（Android Chrome 常见
// 512 MB 一档，iOS Safari 整页也就 1 GB 上下），同一份库在电脑上只是"卡一下"，在手机上
// 就是"加载完就崩"。所以插件里凡是**为了快**而做的事（预热、批量补正文、整库扫一遍、
// 批量删副本），在低内存设备上都应该降级成"少做一点、慢一点"。
//
// 判据三条，任一成立就算低内存：
//   ① navigator.deviceMemory ≤ 4（浏览器自己报的物理内存档位，单位 GB）；
//   ② 明显是手机/平板 UA；
//   ③ 用户自己锁了开关：localStorage['ofai_low_memory'] = '1' / '0'（覆盖自动判断）。
//
// 另外提供 bootMark()：把启动阶段同步写进 localStorage。渲染进程被 OOM 杀掉时，
// JS 变量、console、性能录制全都跟着没，只有 localStorage 这条线还在 —— 手机端"崩在哪一步"
// 只能靠它回答。
import { OFAI } from './state.js';

const LM_KEY = 'ofai_low_memory';
const BOOT_KEY = 'ofai_boot_trace_v1';
const BOOT_LAST_KEY = 'ofai_boot_last_v1';        // {stage, at} 本次加载走到哪一步
const BOOT_PREV_KEY = 'ofai_boot_trace_prev_v1';  // 上一次加载的完整阶段（崩溃定位就靠它）
const BOOT_STREAK_KEY = 'ofai_boot_crash_streak_v1';   // 连续几次没走到 ready
const SAFE_KEY = 'ofai_safe_boot';

function uaLooksMobile() {
    try {
        const ua = String(navigator.userAgent || '');
        if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MiuiBrowser/i.test(ua)) return true;
        // iPadOS 13+ 自称 Macintosh：用触摸点区分
        if (/Macintosh/.test(ua) && Number(navigator.maxTouchPoints) > 1) return true;
        return false;
    } catch { return false; }
}

/** 自动判断（不看用户开关）。 */
export function isLowMemoryDevice() {
    try {
        const dm = Number(navigator.deviceMemory);
        if (dm && dm <= 4) return true;
    } catch { /* 没有这个字段就按 UA 判 */ }
    return uaLooksMobile();
}

/** 生效的判据（用户开关优先）。 */
export function lowMemoryMode() {
    try {
        const v = localStorage.getItem(LM_KEY);
        if (v === '1') return true;
        if (v === '0') return false;
    } catch { /* 读不到 localStorage 就用自动判断 */ }
    return isLowMemoryDevice();
}

/** 给用户/我用的开关：OutfieldAI.lowMemory(true|false|'auto') */
export function setLowMemoryMode(v) {
    try {
        if (v === 'auto' || v === undefined || v === null) localStorage.removeItem(LM_KEY);
        else localStorage.setItem(LM_KEY, v ? '1' : '0');
    } catch { /* ignore */ }
    return lowMemoryMode();
}

/** 当前堆占用（MB）/ 上限（MB）；拿不到就返回 null。 */
export function heapNow() {
    try {
        const m = performance.memory;
        if (!m || !Number(m.usedJSHeapSize)) return null;
        return { used: Math.round(m.usedJSHeapSize / 1048576), limit: Math.round(m.jsHeapSizeLimit / 1048576) };
    } catch { return null; }
}

/**
 * 现在是不是"内存已经吃紧"。低内存设备阈值更低（50% vs 75%），
 * 因为手机上到 80% 基本就没有回转余地了。
 */
export function heapPressure() {
    const h = heapNow();
    if (!h || !h.limit) return false;
    const ratio = h.used / h.limit;
    return ratio >= (lowMemoryMode() ? 0.5 : 0.75);
}

/**
 * 极简启动判定。
 *
 * 为什么需要它：手机上崩的是**加载过程本身**，用户唯一的自救是"加载期间把扩展关掉"——
 * 那等于不能用。所以这里数一下"连续几次加载没走到 ready"：
 *   · 上一次停在 ready 之前 → 记账 +1；
 *   · 连续 2 次都这样 → 本次自动按极简启动（不预热、不清理、不上传、不装实时镜像）；
 *   · 只要走到 ready 一次，就清零（说明这次活下来了，不必再降级）。
 * 这是**自动恢复**，不需要用户开控制台、也不需要他手动关插件。
 */
export function bootCrashStreak() {
    try { return Number(localStorage.getItem(BOOT_STREAK_KEY) || 0) || 0; } catch { return 0; }
}

/** 极简启动是否生效：连续崩过 ≥2 次，或用户自己在设置里打开了。 */
export function safeBootMode() {
    try {
        if (localStorage.getItem(SAFE_KEY) === '1') return true;
        if (localStorage.getItem(SAFE_KEY) === '0') return false;
    } catch { /* 读不到就按自动 */ }
    return bootCrashStreak() >= 2;
}

/** 用户手动开关极简启动：true / false / 'auto'。 */
export function setSafeBootMode(v) {
    try {
        if (v === 'auto' || v === undefined || v === null) { localStorage.removeItem(SAFE_KEY); localStorage.setItem(BOOT_STREAK_KEY, '0'); }
        else localStorage.setItem(SAFE_KEY, v ? '1' : '0');
    } catch { /* ignore */ }
    return safeBootMode();
}

/** 启动阶段留痕（同步写，崩了也留得住）。 */
export function bootMark(stage, extra) {
    try {
        // 本次加载的第一笔：先结算上一次走到哪儿了
        if (stage === 'init:start') {
            let prev = null;
            try { prev = JSON.parse(localStorage.getItem(BOOT_LAST_KEY) || 'null'); } catch { prev = null; }
            if (prev && prev.stage && prev.stage !== 'ready') {
                try { localStorage.setItem(BOOT_STREAK_KEY, String(bootCrashStreak() + 1)); } catch { /* ignore */ }
            }
            // 把上一次那趟完整留一份再清空本轮 —— bootTracePrev() 读的是这一份，
            // 否则新一轮一开记，读出来就变成"本轮走到哪"了（那就失去意义）。
            try {
                const old = localStorage.getItem(BOOT_KEY);
                if (old) localStorage.setItem(BOOT_PREV_KEY, old);
                localStorage.setItem(BOOT_KEY, '[]');
            } catch { /* ignore */ }
        }
        try { localStorage.setItem(BOOT_LAST_KEY, JSON.stringify({ stage: String(stage), at: Date.now() })); } catch { /* ignore */ }
        if (stage === 'ready') {
            try { localStorage.setItem(BOOT_STREAK_KEY, '0'); } catch { /* ignore */ }
        }
        const arr = JSON.parse(localStorage.getItem(BOOT_KEY) || '[]') || [];
        arr.push(Object.assign({ t: Date.now(), stage: String(stage), lm: lowMemoryMode() }, extra || {}));
        while (arr.length > 60) arr.shift();
        localStorage.setItem(BOOT_KEY, JSON.stringify(arr));
    } catch { /* 存不下就算了，绝不能因为留痕影响启动 */ }
}

/** 上一次页面加载留下的阶段记录（本次会话的排除掉）。 */
export function bootTracePrev() {
    try {
        const arr = JSON.parse(localStorage.getItem(BOOT_PREV_KEY) || '[]') || [];
        if (!arr.length) return [];
        // 用"最后一条 ready 之后的部分"当作"上一次没走完的那一程"
        const lastReady = arr.map((x) => x && x.stage).lastIndexOf('ready');
        const tail = lastReady >= 0 ? arr.slice(lastReady + 1) : arr;
        return tail.filter((x) => x && x.t);
    } catch { return []; }
}

export function bootTracePrevClear() {
    try { localStorage.removeItem(BOOT_KEY); } catch { /* ignore */ }
}

/** 空闲时再跑（低内存设备上尤其重要：别和"画界面"抢主线程）。 */
export function whenIdle(fn, timeoutMs) {
    const t = Number(timeoutMs) || 4000;
    if (typeof requestIdleCallback === 'function') {
        try { requestIdleCallback(() => { try { fn(); } catch { /* ignore */ } }, { timeout: t }); return; } catch { /* 落下去走 setTimeout */ }
    }
    setTimeout(() => { try { fn(); } catch { /* ignore */ } }, 1200);
}

/** 正在生成时就别做后台重活（手机上生成期间内存最紧）。 */
export function busyNow() {
    try { return !!(OFAI && OFAI.isGenerating); } catch { return false; }
}
