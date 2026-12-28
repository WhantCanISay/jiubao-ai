/**
 * 整页刷新前后的「界面快照」。
 *
 * 为什么需要它：整页刷新会把界面状态全丢掉 —— 你开着哪几个面板、聊天滚到哪儿、
 * 扩展设置展开了哪几栏，回来全没了。AI 自己按刷新的时候要是不管这些，
 * 用户回来看到的就是一个被重置过的酒馆。
 *
 * 做法：**只记能可靠恢复的东西；恢复不了的如实报出来**，不假装恢复了。
 *   记并恢复：左右主面板开没开、扩展设置栏开没开、各抽屉展开没展开、
 *            聊天区滚动位置、侧栏对话区滚动位置。
 *   只记不动：世界书面板的可见性（它没有稳定的开关按钮，拿不准就别去点）。
 *   完全不碰：弹窗里打到一半的输入、编辑中没保存的内容、渲染到一半的卡片。
 *
 * 每条恢复结果都会带一句人话说明（restored / missed / notes），
 * 调用方要把 missed 原样告诉用户 —— 「没能恢复」和「恢复了」一样重要。
 */
import { addLog } from '../ui/log.js';

const MAX_DRAWERS = 200;

/**
 * 这个元素"该不该看得见"。
 *
 * **只按样式链判断，不碰布局。** 以前用了 `offsetParent === null`，那在**标签页不在前台**时
 * 会一律返回 null（浏览器可能还没做/还没更新布局），于是所有面板都会被判成"关着" ——
 * 还原的时候就会把用户本来开着的面板全给关掉。
 * 改成从元素往上走一遍祖先，看有没有谁 display:none / visibility:hidden：
 * 结果跟"这一帧有没有渲染"完全无关。实测真酒馆那几个面板就是被自己的 display:none 藏起来的。
 */
function isVisible(el) {
    let node = el;
    while (node && node.nodeType === 1) {
        let st = null;
        try { st = getComputedStyle(node); } catch { return false; }
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        node = node.parentElement;
    }
    return !!el;
}

function drawerTitle(el) {
    const head = el.querySelector('.inline-drawer-header, .drawer-icon, .extension_name, .drawer-toggle');
    const raw = (head && (head.getAttribute('title') || head.textContent)) || '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 80);
}

/**
 * 一个抽屉现在是展开还是收起。
 *
 * 类名**不可靠**：实测真酒馆那 57 个抽屉里，`.openDrawer` 一个都没有，而
 * `.closedDrawer` 只覆盖 9 个 —— 真正的依据是**内容自己算出来的 display**：
 * 收起 = display:none（48 个），展开 = block/flex（9 个，它们只是所在的整个面板关着，
 * 所以看起来不可见，但它们自己是展开的）。
 * 注意要用元素**自己**的计算 display，不能用"可不可见" —— 面板一关，
 * 里面所有抽屉的 offsetParent 都会是 null，那样就把"展开着的抽屉"全判成收起了。
 */
function drawerOpen(el) {
    if (el.classList.contains('openDrawer') || el.classList.contains('open')) return true;
    const content = el.querySelector('.drawer-content, .inline-drawer-content');
    if (!content) return false;
    if (content.classList.contains('closedDrawer')) return false;
    try { return getComputedStyle(content).display !== 'none'; } catch { return false; }
}

/**
 * 抽屉的身份键。优先用 id（最稳），没有 id 就用标题文字。
 * 两者都没有的（既没 id 又没标题）不算键 —— 那种恢复不了，也不该硬猜。
 */
function drawerKey(el) {
    if (el.id) return '#' + el.id;
    const t = drawerTitle(el);
    return t ? 't:' + t : '';
}

/**
 * 点抽屉开关，并**回读状态**。返回 { changed, before, after, clicked }。
 *
 * 以前这里只返回 `toggle.click()` 有没有抛错，调用方就把它当"已恢复"计数 ——
 * 点到无效元素（`|| el` 点容器本身）时界面没变，返回文本却报"已恢复 N 个展开/收起状态"。
 * changed 只说"回读到的状态确实变了"这一件事。
 */
function clickDrawer(el, want) {
    const before = drawerOpen(el);
    const toggle = el.querySelector('.drawer-toggle, .inline-drawer-toggle, .drawer-icon') || el;
    let clicked = true;
    try { toggle.click(); } catch { clicked = false; }
    const after = drawerOpen(el);
    return {
        clicked,
        before,
        after,
        changed: after !== before,
        reachedWant: want == null ? null : after === want,
    };
}

function scrollInfo(el) {
    if (!el) return null;
    return {
        top: Math.round(el.scrollTop),
        // 记"离底部还有多远"：正文高度在恢复后会变，记绝对 top 会跑偏，
        // 而"当时是不是贴着底看"才是用户真正在意的。
        fromBottom: Math.round(Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)),
    };
}

/** 记一份界面快照。拿不到的东西记 null，恢复时按 null 跳过。 */
export function captureUiSnapshot() {
    const drawers = [];
    document.querySelectorAll('.drawer, .inline-drawer').forEach((el) => {
        if (drawers.length >= MAX_DRAWERS) return;
        const key = drawerKey(el);
        if (!key) return;
        drawers.push({ key, open: drawerOpen(el) });
    });
    return {
        v: 1,
        at: Date.now(),
        panels: {
            left: isVisible(document.querySelector('#left-nav-panel')),
            right: isVisible(document.querySelector('#right-nav-panel')),
            extensionsBlock: isVisible(document.querySelector('#rm_extensions_block')),
        },
        worldInfoOpen: isVisible(document.querySelector('#WorldInfo')),
        drawers,
        scroll: {
            chat: scrollInfo(document.getElementById('chat')),
            conv: scrollInfo(document.getElementById('ofai-conv')),
        },
    };
}

const PANEL_DEFS = [
    { key: 'left', sel: '#left-nav-panel', toggle: '#leftNavDrawerIcon' },
    { key: 'right', sel: '#right-nav-panel', toggle: '#rightNavDrawerIcon' },
    { key: 'extensionsBlock', sel: '#rm_extensions_block', toggle: '#extensions-settings-button .drawer-toggle, #extensions-settings-button' },
];

/** 等酒馆自己把界面搭起来。它加载可能很慢（实测这台机器要拉几十 MB 的设置），所以给足时间。 */
async function waitForReady(maxMs) {
    const t0 = Date.now();
    for (;;) {
        if (document.getElementById('chat') && document.querySelector('.drawer, .inline-drawer')) return true;
        if (Date.now() - t0 > maxMs) return false;
        await new Promise((r) => setTimeout(r, 250));
    }
}

/**
 * 按快照恢复界面。
 * opts.waitMs 默认 90 秒 —— 酒馆没搭好就去点它的界面只会点空。
 * 返回 { ok, ready, restored, missed, notes }。
 */
export async function restoreUiSnapshot(snap, opts = {}) {
    const result = { ok: false, ready: false, restored: [], missed: [], notes: [] };
    if (!snap || snap.v !== 1) {
        result.notes.push('没有可用的界面快照，将使用酒馆的默认布局。');
        return result;
    }
    const waitMs = Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 90000;
    result.ready = await waitForReady(waitMs);
    if (!result.ready) {
        result.notes.push('等了 ' + Math.round(waitMs / 1000) + ' 秒后酒馆界面仍未就绪，本次未恢复界面；数据未受影响。');
        return result;
    }

    // ① 主面板：只在"和快照不一致"时才去点它自己的开关
    for (const def of PANEL_DEFS) {
        const want = snap.panels ? snap.panels[def.key] : null;
        if (want == null) continue;
        const el = document.querySelector(def.sel);
        if (!el) { result.missed.push(def.key + '（当前界面中找不到此面板）'); continue; }
        if (isVisible(el) === want) { result.restored.push(def.key + '（当前状态与快照一致）'); continue; }
        const toggle = document.querySelector(def.toggle);
        if (!toggle) { result.missed.push(def.key + '（未找到对应开关，已跳过）'); continue; }
        try {
            toggle.click();
            await new Promise((r) => setTimeout(r, 120));
            if (isVisible(el) === want) result.restored.push(def.key);
            else result.missed.push(def.key + '（点击开关后，状态未改变）');
        } catch (e) {
            result.missed.push(def.key + '（' + ((e && e.message) || e) + '）');
        }
    }

    // ② 抽屉：只动"身份键唯一"的那些 —— 重名的硬猜会点错栏
    const want = new Map();
    (snap.drawers || []).forEach((d) => { if (d && d.key) want.set(d.key, !!d.open); });
    const buckets = new Map();
    document.querySelectorAll('.drawer, .inline-drawer').forEach((el) => {
        const k = drawerKey(el);
        if (!k) return;
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(el);
    });
    let drawerTouched = 0;
    let drawerSkipped = 0;
    let drawerMissed = 0;
    for (const [key, els] of buckets) {
        if (els.length !== 1) { drawerSkipped++; continue; }   // 重名，不猜
        if (!want.has(key)) continue;                          // 快照里没记过它（新出现的栏），不动
        const el = els[0];
        const target = want.get(key);
        if (drawerOpen(el) === target) continue;                // 本来就一致
        const r = clickDrawer(el, target);
        // 只有"回读确认到了目标状态"才算恢复；点了但状态没变要如实记成没恢复。
        if (r.reachedWant === true) drawerTouched++;
        else { drawerMissed++; result.missed.push('抽屉 ' + key + '（点击开关后，检测到的状态仍为' + (r.after ? '展开' : '收起') + '，未达到目标状态）'); }
    }
    // 计数是"回读确认恢复成功"的个数，不是点击次数。
    if (drawerTouched) result.restored.push(drawerTouched + ' 个抽屉的展开或收起状态（已核对结果）');
    if (drawerMissed) result.notes.push('有 ' + drawerMissed + ' 个抽屉在点击开关后状态未改变，未计入恢复数量。');
    if (drawerSkipped) result.notes.push('有 ' + drawerSkipped + ' 组抽屉的标题重复，无法唯一识别，已跳过。');

    // ③ 滚动位置：先按"离底部多远"还原（正文高度会变），贴着底的直接拉到底。
    //    设完 scrollTop 要回读：内容不够长时浏览器会把值夹住（clamp），
    //    这时"已恢复滚动位置"是不成立的，得如实记。
    await new Promise((r) => setTimeout(r, 200));
    const chatEl = document.getElementById('chat');
    if (chatEl && snap.scroll && snap.scroll.chat) {
        const s = snap.scroll.chat;
        try {
            const wantTop = s.fromBottom <= 8
                ? chatEl.scrollHeight
                : Math.max(0, chatEl.scrollHeight - chatEl.clientHeight - s.fromBottom);
            chatEl.scrollTop = wantTop;
            const got = Math.round(chatEl.scrollTop);
            const wanted = Math.round(Math.max(0, Math.min(wantTop, chatEl.scrollHeight - chatEl.clientHeight)));
            if (Math.abs(got - wanted) <= 2) result.restored.push('聊天区滚动位置');
            else result.missed.push('聊天区滚动位置（目标为 ' + wanted + '，浏览器实际停在 ' + got + '；内容高度不足时，滚动位置会受限）');
        } catch { result.missed.push('聊天区滚动位置'); }
    }
    const convEl = document.getElementById('ofai-conv');
    if (convEl && snap.scroll && typeof snap.scroll.conv?.top === 'number') {
        try {
            const wantTop = snap.scroll.conv.top;
            convEl.scrollTop = wantTop;
            const got = Math.round(convEl.scrollTop);
            const wanted = Math.round(Math.max(0, Math.min(wantTop, convEl.scrollHeight - convEl.clientHeight)));
            if (Math.abs(got - wanted) <= 2) result.restored.push('侧栏对话滚动位置');
            else result.missed.push('侧栏对话滚动位置（目标为 ' + wanted + '，实际停在 ' + got + '）');
        } catch { result.missed.push('侧栏对话滚动位置'); }
    }

    // ④ 世界书面板：只报不改（它没有稳定的开关按钮）
    if (snap.worldInfoOpen === true && !isVisible(document.querySelector('#WorldInfo'))) {
        result.notes.push('刷新前 WorldInfo 面板处于打开状态。未找到可可靠操作的开关，本次未恢复该面板。');
    }

    result.ok = result.missed.length === 0;
    return result;
}

/** 给日志用的一句话。 */
export function describeUiRestore(r) {
    if (!r) return '';
    const bits = [];
    if (r.restored.length) bits.push('已恢复：' + r.restored.join('、'));
    if (r.missed.length) bits.push('未恢复：' + r.missed.join('、'));
    if (r.notes.length) bits.push(...r.notes);
    return bits.join('；');
}
