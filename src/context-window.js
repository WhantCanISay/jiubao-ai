/**
 * 上下文预算：窗口从哪来、阈值在哪、逐字保留多少。
 *
 * 数值全部对齐 DeepSeek harness 的 `dsh-compaction-basic`（包内 `resolveCompactSpec`）：
 *
 *   W = 这套接口的上下文窗口，O = 这次请求的输出上限，B = 余量
 *   触发阈值 = floor(min(W × thresholdRatio, W − O − headroomTokens))   thresholdRatio = 0.8
 *   逐字保留 = floor((W − O) × retainRatio)                             retainRatio    = 0.16
 *   余量     = 65536
 *   默认窗口 = 1,000,000（DSH 的 DEFAULT_CONTEXT_WINDOW = 1e6，deepseek-flash / v4-pro 都用它）
 *
 * 为什么单独一个文件：`api.js` 要用它算状态栏那个"分母"，`context-compact.js` 要用它算阈值，
 * 而 api.js 不能反过来 import context-compact.js（那边要 import api.js，就成环了）。
 *
 * 窗口的优先级（从高到低）：推荐子agent 卡片上填的 → 设置里给这份接口单独填的 → 全局默认。
 * 留空（0 / '' / null）= 用下一级，所以不加设置时行为和 DSH 的默认值一致。
 */
import { OFAI } from './state.js';

export const THRESHOLD_RATIO = 0.8;
export const RETAIN_RATIO = 0.16;
export const HEADROOM_TOKENS = 65536;
export const DEFAULT_CONTEXT_WINDOW = 1000000;
/** 上限防手滑：填 1e9 也认，但不让它把算术撑到溢出。 */
const MAX_TOKENS = 10000000;

export function clampTokens(raw) {
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, MAX_TOKENS);
}

/**
 * 这套接口的上下文窗口。
 *
 * ⚠️ 三个键必须**按设置页写进去的那一个**先查。
 * 设置页（`ui/settings.js`）把「最大上下文」存在 `maxContextByPreset[<下拉框选中项>]`，
 * 而那个下拉框的 value 是**连接配置的 id**（`listConnectionProfileOptions` 里 `const value = id || name`），
 * 选「跟随酒馆当前 API」时是空串。运行时 `snap.profileName` 却是**显示名**（"deepseek - (1)" 这种）。
 * 早先这里只按名字查，于是设置页填的数**一次都没生效过**（实测：填 200000，查回来 1000000）。
 * 现在按 presetKey（下拉框那个值）→ profileId（当前连接配置 id）→ profileName（老存档/按名字写的）
 * 的顺序找，三个都空才退到全局默认。
 *
 * @param {{agentTokens?: number, profileId?: string, profileName?: string, presetKey?: string}} opts
 * @returns {{window: number, source: 'agent'|'preset'|'global'|'default', key?: string}}
 */
export function resolveContextWindow(opts = {}) {
    const s = (OFAI && OFAI.settings) || {};
    const agent = clampTokens(opts.agentTokens);
    if (agent) return { window: agent, source: 'agent', key: 'agent' };
    const map = s.maxContextByPreset && typeof s.maxContextByPreset === 'object' ? s.maxContextByPreset : {};
    const clean = (v) => String(v == null ? '' : v).trim().replace(/^profile:/, '');
    const seen = new Set();
    for (const key of [clean(opts.presetKey), clean(opts.profileId), clean(opts.profileName)]) {
        // 空串不跳过：设置页在「跟随酒馆当前 API」时**就是**用空串当键存的值。
        if (seen.has(key)) continue;
        seen.add(key);
        const per = clampTokens(map[key]);
        if (per) return { window: per, source: 'preset', key };
    }
    const global = clampTokens(s.maxContextTokens);
    if (global) return { window: global, source: 'global' };
    return { window: DEFAULT_CONTEXT_WINDOW, source: 'default' };
}

/**
 * 一个快照该按哪几个键去查窗口（给 api.js / context-compact.js 共用，免得各写一份）。
 * `presetKey` 就是设置页那个下拉框的值（`mainApiPreset`，''=跟随酒馆）。
 */
export function windowKeysOf(snap, presetKey) {
    return {
        profileId: (snap && snap.profileId) || '',
        profileName: (snap && snap.profileName) || '',
        presetKey: presetKey == null ? '' : presetKey,
    };
}

/**
 * 由窗口与输出上限算出阈值 / 保留预算。
 *
 * `ok: false` 时不要压缩：那是"窗口都装不下一次输出"的配置错误（DSH 对这种情况是报配置错误，
 * 我们这边只记一条日志并跳过 —— 用户填错一个数字不该让整轮发不出去）。
 */
export function resolveBudget(windowTokens, outputTokens) {
    const window = clampTokens(windowTokens) || DEFAULT_CONTEXT_WINDOW;
    const output = Math.max(0, Math.min(clampTokens(outputTokens) || 0, window - 1));
    const ratio = Math.floor(window * THRESHOLD_RATIO);
    const reserve = window - output - HEADROOM_TOKENS;
    const threshold = Math.floor(Math.min(ratio, reserve));
    const retain = Math.floor((window - output) * RETAIN_RATIO);
    const ok = reserve > 0 && retain > 0 && retain < threshold;
    return {
        window,
        output,
        threshold: Math.max(0, threshold),
        retain: Math.max(0, retain),
        ok,
        reason: ok ? '' : '窗口装不下一次输出（W − O − 65536 ≤ 0）或不满足 保留 < 阈值',
    };
}

/** 摘要输出的绝对下限：九节检查点再短也得有这么多，否则模型只会吐半截。 */
export const SUMMARY_OUTPUT_FLOOR = 1024;

/**
 * 一次摘要调用给多少输出预算：跟 DSH 一样跟着余量走，但不吃满整份余量。
 *
 * **两道上限取小**（t330）：
 *   ① 余量这条 = `min(65536, max(1024, retain/2))` —— 与 DSH 一致，不吃满整份余量；
 *   ② 接口这条 = **这套接口实际能吐多少**，来源 `snapshot.maxTokens`（`readLiveApiSnapshot()`，
 *      现场 `openai_max_tokens=50000`）。
 *
 * 早先只有 ①，于是摘要调用**恒定按 65,536 要输出**。对"输出上限小于 65,536"的接口（现场 50,000）
 * 这一条自己就越界了 —— §48.9 / §49.6 那条"summarizeBudget 可能超提供方输出上限"的存疑就是它。
 *
 * 第二参数缺省 / 非法（`0`、负数、`NaN`、非数字）= 没有接口上限可依 → 退回 65,536（= 改前行为），
 * 所以老的调用点（只传 budget）语义不变。
 *
 * 下限 `SUMMARY_OUTPUT_FLOOR = 1024`：接口上限真的比 1,024 还小的时候仍按 1,024 发 ——
 * 宁可赌一次 400，也不发一份注定被截断的检查点（实测接口档位最小也在万级，这条是兜底）。
 *
 * @param {{retain: number}} budget resolveBudget() 的结果
 * @param {number} [outputCapTokens] 这套接口的输出上限（`snapshot.maxTokens`）
 */
export function summarizeBudget(budget, outputCapTokens = 0) {
    const retainHalf = Math.max(SUMMARY_OUTPUT_FLOOR, Math.floor((Number(budget && budget.retain) || 0) / 2));
    const band = Math.min(HEADROOM_TOKENS, retainHalf);
    const iface = clampTokens(outputCapTokens) || HEADROOM_TOKENS;
    return Math.min(band, Math.max(SUMMARY_OUTPUT_FLOOR, iface));
}

/**
 * 摘要**输入**的硬上限（已经扣掉指令那一份）。
 *
 * 口径：**整包实测输入**（这一轮真发的 messages + 那条 COMPACT_INSTRUCTION）≤ 本函数返回值。
 * 所以调用方拿它当"不含指令的副本"的预算时必须**再减一次指令**（再加一段兜底余量），
 * 否则整包能顶到 `cap + 指令` —— t320 之前 b 场景就是这么超了 277 token（799,414 vs 799,137）。
 *
 * 为什么可以直接拿阈值当源头 —— 算术是闭合的：
 *   threshold = min(W×0.8, W − O − 65536) ≤ W − O − 65536
 *   summarizeBudget ≤ 65536
 *   ⇒ threshold + summarizeBudget ≤ W − O ≤ W
 * 也就是"输入 ≤ 阈值"必然推出"输入 + 输出 ≤ 窗口"，连 O（用户设的回复上限）都不会被挤掉。
 * 再扣一层"整包 ≤ cap = 阈值 − 指令"与"cap − 指令 − 余量"只会更宽松，不会更紧。
 *
 * 早先没有这个上限：摘要输入是"被压那段历史的拍平转写"，逐条截断但没有总量上限，
 * 撞超窗时它自己就是几十万到上百万 token —— 那次调用先炸，救援哑火。
 *
 * @param budget resolveBudget() 的结果
 * @param envelopeTokens 指令的开销（实测值，调用方数出来再传）
 */
export function summaryInputCap(budget, envelopeTokens = 0) {
    const threshold = Math.max(0, Math.floor(Number(budget && budget.threshold) || 0));
    const env = Math.max(0, Math.floor(Number(envelopeTokens) || 0));
    return Math.max(0, threshold - env);
}
