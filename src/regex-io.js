/**
 * 把酒馆的正则脚本套到一段文本上（"美化 / 清洗 / 替换"就是这一层）。
 *
 * A 档 · Luker：`ctx.regex.applyRegex(...)` —— 酒馆自己那套，给的是**只跑了正则的纯文本**。
 *      注意它在命名空间下面（`ctx.regex.applyRegex` / `ctx.regex.placement`），
 *      老版本可能直接挂顶层（`ctx.applyRegex` / `ctx.placement`），两种都认。
 * A 档 · 官方主分支：**没有**单独跑正则的入口 —— 正则引擎只在渲染管线内部用，不往外挂。
 *      退一步用平台的渲染管线 `ctx.messageFormatter.format(...)`：它内部就是
 *      「正则 → Markdown → 清洗」这个顺序，拿到的正是**用户最终看到的那一坨**。
 *      代价必须说清楚：它多跑了 Markdown，所以给回来的是渲染后的 HTML，不是纯文本。
 *      （把它当成"只跑了正则"是错的，所以返回值里带一个 note 让模型知道区别。）
 * 两边都没有 → 如实报错。
 */
import { getCtx } from './state.js';

/** 正则的作用位置常量表（拿不到给 null）。 */
export function regexPlacements() {
    const ctx = getCtx();
    const p = ctx.regex?.placement || ctx.placement;
    return (p && typeof p === 'object') ? p : null;
}

/** 这台酒馆能不能"只跑正则"。 */
export function regexStepAvailable() {
    const ctx = getCtx();
    return typeof ctx.regex?.applyRegex === 'function' || typeof ctx.applyRegex === 'function';
}

/** 这台酒馆能不能用它的整条渲染管线（正则 → Markdown → 清洗）。 */
export function renderPipelineAvailable() {
    const ctx = getCtx();
    return !!(ctx.messageFormatter && typeof ctx.messageFormatter.format === 'function');
}

/**
 * 跑一遍正则。
 * 返回 { text, exact, note, via }：
 *   exact=true  —— 给的就是"只跑了正则"的纯文本（Luker 那条路）。
 *   exact=false —— 这台酒馆没开那一步，给的是整条渲染管线跑完的结果（含 Markdown 渲染）。
 */
export async function runRegex(text, placement) {
    const ctx = getCtx();
    const src = String(text == null ? '' : text);
    const P = regexPlacements();
    const want = placement != null
        ? placement
        : (P && P.AI_OUTPUT != null ? P.AI_OUTPUT : undefined);

    const onNs = typeof ctx.regex?.applyRegex === 'function';
    const fn = onNs ? ctx.regex.applyRegex : (typeof ctx.applyRegex === 'function' ? ctx.applyRegex : null);
    if (fn) {
        const self = onNs ? ctx.regex : ctx;
        const out = await fn.call(self, src, want, { isPluginPrompt: true });
        return { text: String(out ?? ''), exact: true, note: '', via: onNs ? 'regex.applyRegex' : 'applyRegex' };
    }

    // 退一步：平台的整条渲染管线（正则 → Markdown → 清洗）
    const mf = ctx.messageFormatter;
    if (mf && typeof mf.format === 'function') {
        let html;
        try {
            html = mf.format(src, '', false, false, undefined);
        } catch (e) {
            throw new Error('当前酒馆未提供仅运行正则的接口，渲染流程也失败了（'
                + ((e && e.message) || e) + '）。');
        }
        return {
            text: String(html ?? ''),
            exact: false,
            via: 'messageFormatter.format',
            note: '当前酒馆未提供仅运行正则的接口。以下是经过**完整渲染流程**的结果'
                + '（正则 → Markdown → 清洗），格式为渲染后的 HTML，不是纯文本。',
        };
    }

    throw new Error('当前酒馆既未提供仅运行正则的接口，也没有可用的渲染流程。本次未运行正则，没有输出。');
}
