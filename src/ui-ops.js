import { getCtx, getCapabilities } from './env.js';
import { invokeBrowserDownload } from './export-intercept.js';
import { localRefresh, prepareReload } from './persist.js';
import { clip } from './util.js';
import { canSeeOtherExtensions } from './ws-policy.js';

const MAX_NODES = 260;

function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
}

function fieldInfo(el) {
    const tag = el.tagName.toLowerCase();
    const info = {
        tag,
        id: el.id || '',
        name: el.getAttribute('name') || '',
        label: '',
        value: '',
        disabled: !!el.disabled,
        expanded: null,
    };
    const lab = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : el.closest('label');
    info.label = (lab && lab.textContent || el.getAttribute('aria-label') || el.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        info.value = clip(el.type === 'password' || /pass|secret|token|key/i.test(el.name + el.id) ? '[已过滤]' : String(el.value || ''), 80);
        if (el.type === 'checkbox' || el.type === 'radio') info.value = String(!!el.checked);
    } else if (el.getAttribute('aria-expanded')) {
        info.expanded = el.getAttribute('aria-expanded') === 'true';
    }
    if (el.classList.contains('open') || el.classList.contains('selected')) info.expanded = true;
    return info;
}

function listPluginDrawers() {
    const out = [];
    document.querySelectorAll('.drawer, .inline-drawer').forEach((el) => {
        const title = (
            el.querySelector('.drawer-icon')?.getAttribute('title')
            || el.querySelector('.inline-drawer-header')?.textContent
            || el.id
            || ''
        ).replace(/\s+/g, ' ').trim().slice(0, 80);
        const content = el.querySelector('.drawer-content, .inline-drawer-content');
        const open = el.classList.contains('openDrawer')
            || el.classList.contains('open')
            || (content && !content.classList.contains('closedDrawer') && content.style.display !== 'none');
        out.push({
            id: el.id || '',
            title,
            open: !!open,
            inExtensions: !!(el.closest('#extensions_settings, #extensions_settings2, #rm_extensions_block')),
        });
    });
    return out.slice(0, 80);
}

export function inspectUi() {
    const seeOthers = canSeeOtherExtensions();
    const coreSels = [
        '#left-nav-panel',
        '#right-nav-panel',
        '#WorldInfo',
        '#rm_ch_create',
        '#form_create',
        '#dialogue_popup',
        '.popup:not([style*="display: none"])',
        '#character_popup',
        '#completion_prompt_manager',
    ];
    const extSels = seeOthers
        ? ['#extensions_settings', '#extensions_settings2', '#rm_extensions_block', '#extensionsMenu', '#extensions-settings-button']
        : [];
    const roots = [];
    const addRoot = (el, requireVisible) => {
        if (!el || roots.includes(el)) return;
        if (requireVisible && !isVisible(el)) return;
        roots.push(el);
    };
    coreSels.forEach((sel) => {
        try { addRoot(document.querySelector(sel), true); } catch { /* ignore */ }
    });
    extSels.forEach((sel) => {
        try { addRoot(document.querySelector(sel), false); } catch { /* ignore */ }
    });
    if (seeOthers) {
        document.querySelectorAll('.drawer').forEach((el) => addRoot(el, false));
    }

    const nodes = [];
    const walk = (root, requireVisible) => {
        const list = root.querySelectorAll('input, textarea, select, button, [aria-expanded], .drawer, .inline-drawer, .inline-drawer-header, details, h2, h3, .menu_button');
        for (const el of list) {
            if (nodes.length >= MAX_NODES) break;
            const isDrawerHead = el.classList.contains('inline-drawer')
                || el.classList.contains('inline-drawer-header')
                || el.classList.contains('drawer');
            if (requireVisible && !isVisible(el) && !isDrawerHead) continue;
            if (!requireVisible && !isDrawerHead && !isVisible(el) && el.tagName !== 'BUTTON' && !el.classList.contains('menu_button')) {
                if (el.tagName !== 'H2' && el.tagName !== 'H3') continue;
            }
            nodes.push(fieldInfo(el));
        }
    };
    roots.forEach((root) => {
        const extHost = !!(root.id && /extension/i.test(root.id));
        walk(root, !extHost);
    });
    return JSON.stringify({
        note: seeOthers
            ? '可见抽屉/表单，以及扩展设置页与其他插件加的抽屉（不限于核心抽屉）；不是截图。'
            : '可见核心抽屉/表单；当前工作区 otherExtensions=false，未列出其他插件面板。',
        roots: roots.map((r) => r.id || r.className),
        drawers: seeOthers ? listPluginDrawers() : [],
        count: nodes.length,
        truncated: nodes.length >= MAX_NODES,
        nodes,
    }, null, 2);
}

function findDrawerEl(sel) {
    const raw = String(sel || '').trim();
    if (!raw) return null;
    let el = document.getElementById(raw.replace(/^#/, ''));
    if (el) return el;
    try { el = document.querySelector(raw); } catch { el = null; }
    if (el) return el;
    const lower = raw.toLowerCase();
    const headers = document.querySelectorAll('.inline-drawer-header, .drawer-icon, .extension_block .extension_name');
    for (const h of headers) {
        const t = (h.textContent || h.getAttribute('title') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (t && t.includes(lower)) return h.closest('.inline-drawer, .drawer, .extension_block') || h;
    }
    return null;
}

function clickToggle(el) {
    const toggle = el.querySelector?.('.drawer-toggle, .inline-drawer-toggle, .drawer-icon') || el;
    const before = isDrawerOpen(el);
    toggle.click();
    const after = isDrawerOpen(el);
    return { id: el.id || '', className: el.className || '', open_before: before, open_after: after, state_changed: before !== after };
}

/**
 * 抽屉现在是不是打开的。只在**读得出来**的时候给出布尔值，读不出来给 null ——
 * 猜一个 false 会让"我点开了但读不出状态"被误报成失败，猜一个 true 就退回"点了就算成功"。
 */
function isDrawerOpen(el) {
    try {
        if (!el) return null;
        const toggle = el.querySelector?.('.drawer-toggle, .inline-drawer-toggle, .drawer-icon') || el;
        const expanded = toggle.getAttribute?.('aria-expanded');
        if (expanded === 'true') return true;
        if (expanded === 'false') return false;
        const content = el.querySelector?.('.drawer-content, .inline-drawer-content');
        if (content) {
            return !content.classList.contains('closedDrawer') && content.style.display !== 'none';
        }
        if (el.classList?.contains('openDrawer')) return true;
        if (el.classList?.contains('closedDrawer')) return false;
        return null;
    } catch {
        return null;
    }
}

function resolveAction(name) {
    const ctx = getCtx();
    const caps = getCapabilities();
    const n = String(name || '').trim();
    const table = {
        print_messages: () => {
            if (typeof ctx.printMessages !== 'function') throw missing('printMessages');
            // 走 localRefresh('chat')：它会在重画之后补发每一层的渲染事件。
            // 直接调 ctx.printMessages() 是不行的 —— 那样靠事件驱动的美化（选项栏那类）会全掉。
            return localRefresh('chat');
        },
        reload_chat_local: () => localRefresh('chat'),
        reload_worldinfo_editor: () => {
            const fn = ctx.reloadWorldInfoEditor || ctx.reloadEditor;
            if (typeof fn !== 'function') throw missing('reloadWorldInfoEditor');
            return fn();
        },
        reload_character_panel: () => localRefresh('character'),
        prepare_reload: () => prepareReload(),
        full_reload: async () => {
            await prepareReload();
            // location.reload() 是"已经发出跳转请求"，不是"已经刷新完成"：页面可能被拦下、
            // 也可能这一条结果根本回不到模型手里。所以这里不写完成时。
            try { location.reload(); } catch { /* 浏览器允许拦截 */ }
            return { ok: true, note: '会话已保存，正在刷新页面。进行中的生成和脚本无法续跑。' };
        },
        select_character: async (args) => {
            if (typeof ctx.selectCharacterById !== 'function') throw missing('selectCharacterById');
            const id = args.id ?? args.characterId;
            if (id == null) throw new Error('select_character 需要 id');
            return ctx.selectCharacterById(id);
        },
        stop_generation: () => {
            if (typeof ctx.stopGeneration === 'function') return ctx.stopGeneration();
            throw missing('stopGeneration');
        },
        open_extensions: () => {
            const btn = document.querySelector('#extensions-settings-button .drawer-toggle')
                || document.querySelector('#extensions-settings-button .drawer-icon')
                || document.querySelector('#extensions-settings-button');
            if (!btn) throw new Error('找不到扩展设置抽屉');
            const block = document.querySelector('#rm_extensions_block');
            const closed = !block || block.classList.contains('closedDrawer');
            if (closed) btn.click();
            // 点完要回读：读得出状态就以真实状态为准（opened 不再是无条件 true）；
            // 读不出状态就说"读不出"，不替界面断言"已打开"。
            const open = block ? !block.classList.contains('closedDrawer') : null;
            return {
                ok: open !== false,
                opened: open,
                clicked: closed,
                note: open === true
                    ? '扩展设置抽屉现在是展开的。'
                    : (open === false
                        ? '点了开关，但 #rm_extensions_block 仍是关闭状态，界面没有打开。'
                        : '点了开关；这台酒馆上读不出 #rm_extensions_block 的开关状态，无法确认有没有打开。'),
            };
        },
        open_drawer: (args) => {
            const sel = args.id || args.selector || args.target || args.name || '';
            const el = findDrawerEl(sel);
        if (!el) throw new Error('找不到抽屉: ' + sel + '。');
            const toggled = clickToggle(el);
            // 只有"读出来的状态确实变了"才算打开；读不出状态就不声称已打开。
            if (toggled.state_changed === false) {
                return { ok: false, ...toggled, note: '点击后回读到的开关状态没有变化，这个抽屉没有打开。' };
            }
            return {
                ok: true,
                ...toggled,
                note: toggled.state_changed === true ? '抽屉开关状态已改变。' : '点了开关；读不出这个抽屉的开关状态，无法确认。',
            };
        },
        browser_download: (args) => invokeBrowserDownload(args),
        download_local: (args) => invokeBrowserDownload(args),
        save_local: (args) => invokeBrowserDownload(args),
    };
    if (!table[n]) {
        return null;
    }
    return { run: table[n], caps };
}

function missing(fn) {
    return new Error('当前 fork 没有挂到 window/getContext 的函数 ' + fn + '。不退回点 DOM。');
}

export async function invokeAction(args) {
    const name = args.action || args.name || '';
    const resolved = resolveAction(name);
    if (!resolved) {
        throw new Error('invoke 不在白名单: ' + name + '。可用: print_messages, reload_chat_local, reload_worldinfo_editor, reload_character_panel, prepare_reload, full_reload, select_character, stop_generation, open_extensions, open_drawer, browser_download。没挂到 getContext 的闭包动作宁缺，不点 DOM。刷新类必须走保活。');
    }
    const result = await resolved.run(args);
    // 顶层 ok 不能无条件写 true：被调方有自己的失败契约（例如 localRefresh 返回
    // { ok:false, error:'…不要假装刷新成功。' }、open_drawer 回读发现开关没变）。
    // 顶层说"成功"而内层说"失败"，等于把内层的失败信号盖掉。
    const ok = !(result && typeof result === 'object' && result.ok === false);
    return JSON.stringify({ ok, action: name, result: result && typeof result === 'object' ? result : String(result ?? '') }, null, 2);
}
