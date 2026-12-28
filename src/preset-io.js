/**
 * 补全预设的读 / 存 —— 把"两个分支各自怎么给预设"收在一个地方。
 *
 * A 档 · Luker：它给了一套专门的预设接口，而且能读"内存里那份"
 *      （用户改了还没保存的版本 —— 那才是他此刻看到的东西）。
 * A 档 · 官方主分支：没有那套接口，但有通用的「预设管理器」。它一次给三样东西：
 *        所有预设的正文数组、名字→下标表、以及**当前选中那本的内存设置**；
 *      还能按名字取某本、以及存盘。
 *      **关键**：它的"存盘"会顺手把内存数组和界面下拉框一起更新 ——
 *      也就是说通路层要求的"四步收尾"，平台自己就做全了，我们不用额外补。
 * 两个都没有：如实报错，不假装。
 *
 * 一个坑：主分支的 savePreset 存完之后会把**你存的那本切成当前选中**（平台的正常行为）。
 * 如果我们存的是"没被选中的那一本"，就会把用户正在用的预设换掉 —— 所以下面存完会切回来。
 */
import { getCtx } from './state.js';
import { cloneJson, namesEqual } from './util.js';

const COMPLETION = 'openai';

/** 拿上游那个通用预设管理器（没有就给 null）。 */
function mgr() {
    try {
        const ctx = getCtx();
        if (typeof ctx.getPresetManager !== 'function') return null;
        return ctx.getPresetManager(COMPLETION) || null;
    } catch { return null; }
}

/** 这台酒馆能不能读 / 写补全预设。 */
export function presetIoAvailable() {
    const ctx = getCtx();
    if (ctx.presets) return true;
    return !!mgr();
}

/** 当前选中的补全预设叫什么（拿不到给空串）。 */
export function presetCurrentName() {
    const ctx = getCtx();
    try {
        const sel = ctx.presets?.getSelected?.(COMPLETION) || ctx.presets?.getSelected?.();
        if (sel?.name) return String(sel.name);
    } catch { /* 往下试 */ }
    const m = mgr();
    if (m && typeof m.getSelectedPresetName === 'function') {
        try {
            const n = String(m.getSelectedPresetName() || '');
            if (n) return n;
        } catch { /* 往下试 */ }
    }
    try {
        const fromOai = ctx.chatCompletionSettings?.preset_settings_openai
            || ctx.openai?.preset_settings_openai
            || ctx.oai_settings?.preset_settings_openai;
        if (fromOai) return String(fromOai);
        if (ctx.openai?.promptManager?.name) return String(ctx.openai.promptManager.name);
    } catch { /* ignore */ }
    return '';
}

/** 所有补全预设的名字。 */
export function presetNames() {
    const ctx = getCtx();
    try {
        if (typeof ctx.presets?.list === 'function') {
            const refs = ctx.presets.list(COMPLETION) || [];
            const names = (Array.isArray(refs) ? refs : []).map((r) => r && r.name).filter(Boolean).map(String);
            if (names.length) return [...new Set(names)];
        }
    } catch { /* 往下试 */ }
    const m = mgr();
    if (m && typeof m.getPresetList === 'function') {
        try {
            const { preset_names: pn } = m.getPresetList(COMPLETION);
            // 有的分支给的是名字数组，有的是 {名字: 下标} 的表 —— 两种都要认
            if (Array.isArray(pn)) return [...new Set(pn.map(String))];
            if (pn && typeof pn === 'object') return [...new Set(Object.keys(pn))];
        } catch { /* 往下试 */ }
    }
    try {
        const names = ctx.openai?.settingNames;
        if (names && typeof names === 'object') return Object.keys(names);
    } catch { /* ignore */ }
    return [];
}

/**
 * 读一本预设的正文。
 * 返回 { name, body, isSelected, via }；找不到就抛（带一句能照着做的下一步）。
 */
export function presetReadBody(name) {
    const ctx = getCtx();
    const want = String(name == null ? '' : name).trim();
    if (!want) throw new Error('提供预设名称。可用 library_ls path="presets" 查询现有预设。');

    // A 档 · Luker
    if (ctx.presets) {
        const selected = ctx.presets.getSelected?.(COMPLETION);
        const isSelected = !!(selected && namesEqual(selected.name, want));
        const live = ctx.presets.getLive?.(COMPLETION);
        const stored = ctx.presets.getStored?.({ collection: COMPLETION, name: want });
        const raw = (isSelected && live?.body) ? live.body : (stored?.body || live?.body);
        if (raw && typeof raw === 'object') {
            return { name: want, body: cloneJson(raw), isSelected, via: 'presets' };
        }
    }

    // A 档 · 官方主分支的通用预设管理器
    const m = mgr();
    if (m) {
        let body = null;
        const isSelected = namesEqual(presetCurrentName(), want);
        if (isSelected && typeof m.getPresetList === 'function') {
            // 当前选中那本：优先给**内存里那份**（用户可能改了还没保存）
            try { body = m.getPresetList(COMPLETION)?.settings || null; } catch { body = null; }
        }
        if (!body && typeof m.getCompletionPresetByName === 'function') {
            try { body = m.getCompletionPresetByName(want) || null; } catch { body = null; }
        }
        if (body && typeof body === 'object') {
            return { name: want, body: cloneJson(body), isSelected, via: 'preset-manager' };
        }
        throw new Error('当前酒馆中找不到「' + want + '」补全预设。用 library_ls path="presets" 查询现有名称，再选择可用预设。');
    }

    // 最后一条：老版本那种"名字表 + 正文数组"的形态
    try {
        const settingNames = ctx.openai?.settingNames || {};
        const settingsList = ctx.openai?.settings || [];
        const idx = settingNames[want];
        const raw = Number.isInteger(idx) ? settingsList[idx] : null;
        if (raw && typeof raw === 'object') {
            return {
                name: want,
                body: cloneJson(raw),
                isSelected: namesEqual(presetCurrentName(), want),
                via: 'openai-arrays',
            };
        }
    } catch { /* ignore */ }

    if (!presetIoAvailable()) {
        throw new Error('当前酒馆没有可用的补全预设读取接口，预设管理器也未提供此功能。未读取到预设内容，请勿用推测内容代替。');
    }
    throw new Error('找不到补全预设： ' + want);
}

/**
 * 存一本预设。
 * isSelected 表示"这本本来就是当前选中的" —— 只有这种才该保持选中。
 * 存完如果发现平台把它切成了当前选中、而它本来不是，就切回去（别动用户正在用的那本）。
 */
export async function presetWriteBody(name, body, isSelected) {
    const ctx = getCtx();

    // A 档 · Luker
    if (typeof ctx.presets?.save === 'function') {
        const result = await ctx.presets.save({ collection: COMPLETION, name }, body, { select: !!isSelected });
        if (!result?.ok) throw new Error('保存补全预设失败： ' + (result?.mode || 'unknown'));
        const pm = ctx.openai?.promptManager || ctx.promptManager;
        if (isSelected && pm && typeof pm.render === 'function') {
            try { pm.render(false); } catch { /* 渲染失败不影响已经存好的数据 */ }
        }
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        return { via: 'presets' };
    }

    // A 档 · 官方主分支
    const m = mgr();
    if (m && typeof m.savePreset === 'function') {
        const wasSelected = !!isSelected;
        let prevValue = null;
        if (!wasSelected && typeof m.getSelectedPreset === 'function') {
            try { prevValue = m.getSelectedPreset(); } catch { prevValue = null; }
        }
        await m.savePreset(name, body);   // 平台自己会更新内存数组 + 界面下拉框 + 落盘
        if (!wasSelected && prevValue != null && typeof m.selectPreset === 'function') {
            try { await m.selectPreset(prevValue); } catch { /* 切不回去也不该让"已保存"变成失败 */ }
        }
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        return { via: 'preset-manager' };
    }

    // 最后一条：老版本那种直接存
    if (typeof ctx.openai?.savePreset === 'function') {
        await ctx.openai.savePreset(name, body);
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        return { via: 'openai.savePreset' };
    }

    throw new Error('当前酒馆没有可用的补全预设写入接口。本次未写入。');
}
