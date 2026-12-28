/**
 * 酒保自己的消息提醒（不是接管全局 toastr）。
 *
 * 原生 toastr 先照常发一次 —— 这样用户/酒馆/其他插件改过位置、主题、动画，都按真实结果算。
 * 等布局稳定后量这枚新 toast 的真实矩形，并用实际命中测试看它是否被酒保UI盖住：
 *   · 大部分可见 → 什么都不做，继续用酒馆自己的提醒（不重复显示）；
 *   · 大部分被酒保UI遮挡 → 移除这枚看不见的原生 toast，改由本模块在最高层显示同样的消息。
 * state.toast() 仅在原生被遮挡时兜底；跳转反馈（announcement）则明确始终用本组件，
 * 不再自建另一种气泡。酒馆或其他扩展主动发出的消息绝不经过这里。
 */
import { iconSvg } from './icons.js';

const HOST_ID = 'ofai-own-reminders';
const MAX_VISIBLE = 4;

// 触屏轻点是自己关掉的：浏览器随后才合成的那个兼容 click 不能落到横幅下面。
// 在 window 捕获阶段拦一次（比任何页面按钮的 document/元素监听都早）；下一次真正的新
// pointerdown 会取消旧守卫，因此不会吞掉用户关掉提醒后马上点按钮的第二次独立操作。
let tapClickGuard = null;
function guardTapCompatibilityClick() {
    try { if (tapClickGuard) tapClickGuard(); } catch { /* 旧守卫已清 */ }
    let timer = 0;
    const cleanup = () => {
        if (timer) { try { clearTimeout(timer); } catch { /* ignore */ } timer = 0; }
        try { window.removeEventListener('click', block, true); } catch { /* ignore */ }
        try { window.removeEventListener('pointerdown', onNewDown, true); } catch { /* ignore */ }
        if (tapClickGuard === cleanup) tapClickGuard = null;
    };
    const block = (e) => {
        try { e.preventDefault(); e.stopImmediatePropagation(); } catch { /* ignore */ }
        cleanup();
    };
    const onNewDown = () => cleanup();
    window.addEventListener('click', block, true);
    window.addEventListener('pointerdown', onNewDown, true);
    timer = setTimeout(cleanup, 700);
    tapClickGuard = cleanup;
}

function trace(entry) {
    try {
        const list = globalThis.__ofaiReminderTrace || (globalThis.__ofaiReminderTrace = []);
        list.push({ at: Date.now(), ...entry });
        if (list.length > 40) list.splice(0, list.length - 40);
    } catch { /* 诊断不参与显示 */ }
}

function normalizeType(type) {
    const t = String(type || 'info').toLowerCase();
    if (t === 'success' || t === 'error' || t === 'warning' || t === 'warn' || t === 'info') return t === 'warn' ? 'warning' : t;
    return 'info';
}

function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (host) return host;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.className = 'ofai-own-reminders';
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', '酒保消息提醒');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
    return host;
}

/**
 * 酒保自己的提醒：最高层、仍会自动消失，但现在本身就是可关闭的交互横幅。
 *
 *   · 电脑端：鼠标点击被点中的那一条，立即收起；不要求拖拽，也不劫持鼠标移动。
 *   · 手机端：轻点整条；或用手指向左/右划走；或向上推走，三种方式都只关被命中的
 *     那一条。横向跟着手指走，向上只认朝上；松手未到距离但形成短促甩动也可关闭。
 *     不满足阈值（包括向下拖、方向不明确的小幅抖动）会弹回原位，仍由原 TTL 自动消失。
 *
 * 手指使用 Pointer Events + pointer capture + touch-action:none，手势从这条开始到抬手
 * 都由它独占；不会滚动底层页面，也不会把松手误传给被提醒盖住的按钮。整个横幅和原先
 * 一样可读屏（role/status/alert）；关闭中的220ms只用于退出动画，不再响应第二次点击。
 */
export function showOwnReminder(type, message) {
    if (typeof document === 'undefined' || !document.body) return null;
    const kind = normalizeType(type);
    const host = ensureHost();
    while (host.children.length >= MAX_VISIBLE) host.firstElementChild.remove();
    const item = document.createElement('div');
    item.className = 'ofai-own-reminder is-' + kind;
    item.setAttribute('role', kind === 'error' || kind === 'warning' ? 'alert' : 'status');
    item.setAttribute('data-ofai-reminder', kind);
    const ico = document.createElement('span');
    ico.className = 'ofai-own-reminder-ico';
    ico.innerHTML = iconSvg(kind === 'success' ? 'check' : kind === 'info' ? 'info' : kind === 'error' ? 'x' : 'alert-triangle', 15);
    const text = document.createElement('span');
    text.className = 'ofai-own-reminder-text';
    // 提醒正文支持语义换行：每个完整句子一行，CSS pre-line 保留；只有某一行在
    // 极窄设备上仍放不下时才 anywhere 兜底，绝不会把长预设名顶出屏幕外。
    const body = String(message == null ? '' : message).replace(/\r\n?/g, '\n').trim();
    const lines = body.split('\n');
    text.textContent = '';
    text.setAttribute('aria-label', body);
    lines.forEach((line, i) => {
        const row = document.createElement('span');
        row.className = 'ofai-own-reminder-line' + (i === 0 && lines.length > 1 ? ' is-title' : '');
        row.textContent = line;
        text.appendChild(row);
    });
    item.dataset.lines = String(lines.length);
    item.append(ico, text);
    host.appendChild(item);
    try { requestAnimationFrame(() => item.classList.add('on')); } catch { item.classList.add('on'); }
    // 多行说明要留足逐行读完的时间（旧单行 6.8 秒上限对 4 行文字太短）。
    const ttl = Math.min(12000, Math.max(2800 + lines.length * 850, 2100 + body.length * 60));
    let gone = false;
    let ttlTimer = 0;
    let removeTimer = 0;
    let drag = null;
    const scheduleRemove = () => {
        if (!gone || drag || removeTimer) return;
        removeTimer = setTimeout(() => {
            removeTimer = 0;
            item.remove();
            try { if (!host.children.length) host.remove(); } catch { /* ignore */ }
        }, 220);
    };
    const releaseDrag = () => {
        const held = drag;
        drag = null;
        if (!held) return;
        try { item.releasePointerCapture(held.id); } catch { /* 已自动释放 */ }
        scheduleRemove();
    };
    const settle = () => {
        releaseDrag();
        if (gone) return;
        item.classList.remove('is-dragging');
        item.style.transform = '';
        item.style.opacity = '';
    };
    /** reason: timeout / click / tap / left / right / up。 */
    const close = (reason = 'timeout') => {
        if (gone) return;
        gone = true;
        try { clearTimeout(ttlTimer); } catch { /* ignore */ }
        ttlTimer = 0;
        item.classList.remove('is-dragging');
        item.classList.add('is-leaving');
        item.dataset.dismissedBy = reason;
        if (reason === 'left' || reason === 'right') {
            // 沿用户划动的方向继续滑出整个视口；从当前手指位置起算，不回跳再消失。
            const dir = reason === 'right' ? 1 : -1;
            const vw = globalThis.innerWidth || 420;
            item.style.transform = 'translate3d(' + (dir * (vw + 48)) + 'px,0,0) scale(.985)';
            item.style.opacity = '0';
        } else if (reason === 'up') {
            const vh = globalThis.innerHeight || 800;
            item.style.transform = 'translate3d(0,-' + Math.max(item.offsetHeight + 48, vh * 0.16, 88) + 'px,0) scale(.985)';
            item.style.opacity = '0';
        } else {
            // 点击/轻点/自动消失仍沿用原来的小幅上收；清掉可能存在的试拖内联值。
            item.style.transform = '';
            item.style.opacity = '';
        }
        // 若手指仍按着，先让它视觉上退出并保留 pointer capture，等抬手后再从 DOM 移除：
        // 半途释放 capture 会把后续触摸交给横幅下方的页面，正是交互横幅要避免的穿透。
        scheduleRemove();
    };
    ttlTimer = setTimeout(() => {
        if (drag) { ttlTimer = setTimeout(close, ttl); return; } // 手指还按着时不让自动计时抢走手势
        close('timeout');
    }, ttl);

    // ── 电脑端：原生 click 就够了。触摸轻点也会在 pointerup 被认领，click 再由 gone 去重。 ──
    item.addEventListener('click', (e) => {
        if (gone) return;
        e.preventDefault();
        e.stopPropagation();
        close('click');
    });

    // ── 手机端：只认触摸指针；鼠标/触控板不启动拖拽。 ────────────────────────────
    const TOUCH_SLOP = 8;
    const edgeDistance = () => Math.min(88, Math.max(44, item.offsetWidth * 0.24));
    const upDistance = () => Math.min(64, Math.max(38, item.offsetHeight * 0.45));
    item.addEventListener('pointerdown', (e) => {
        if (gone || e.pointerType !== 'touch' || !e.isPrimary || drag) return;
        drag = {
            id: e.pointerId, sx: e.clientX, sy: e.clientY, axis: '',
            prevX: e.clientX, prevY: e.clientY, prevT: e.timeStamp, vx: 0, vy: 0,
        };
        // 触屏不要把这次手势再合成一个“迟到的 click”。轻点已在 pointerup 亲手关闭，
        // 若还让浏览器在220ms后向已经移除的横幅派发兼容 click，会落到它下面原本盖住的按钮。
        if (e.cancelable) e.preventDefault();
        try { item.setPointerCapture(e.pointerId); } catch { /* 没有 capture 也仍可在元素内跟手 */ }
    });
    item.addEventListener('pointermove', (e) => {
        if (gone || !drag || drag.id !== e.pointerId) return;
        const dx = e.clientX - drag.sx;
        const dy = e.clientY - drag.sy;
        const dt = Math.max(1, e.timeStamp - drag.prevT);
        drag.vx = (e.clientX - drag.prevX) / dt;
        drag.vy = (e.clientY - drag.prevY) / dt;
        drag.prevX = e.clientX; drag.prevY = e.clientY; drag.prevT = e.timeStamp;
        if (!drag.axis) {
            if (Math.hypot(dx, dy) < TOUCH_SLOP) return;
            if (Math.abs(dx) > Math.abs(dy) * 1.15) drag.axis = 'x';
            else if (dy < 0 && -dy > Math.abs(dx) * 1.15) drag.axis = 'up';
            else drag.axis = 'other'; // 向下或方向不明确：不变成“划走”
        }
        if (drag.axis === 'other') return;
        if (e.cancelable) e.preventDefault();
        item.classList.add('is-dragging');
        if (drag.axis === 'x') {
            const progress = Math.min(1, Math.abs(dx) / edgeDistance());
            item.style.transform = 'translate3d(' + dx + 'px,' + (dy * 0.22) + 'px,0)';
            item.style.opacity = String(Math.max(0.18, 1 - progress * 0.62));
            if (Math.abs(dx) >= edgeDistance()) close(dx < 0 ? 'left' : 'right');
        } else {
            const progress = Math.min(1, Math.max(0, -dy) / upDistance());
            item.style.transform = 'translate3d(' + (dx * 0.12) + 'px,' + dy + 'px,0)';
            item.style.opacity = String(Math.max(0.14, 1 - progress * 0.72));
            if (-dy >= upDistance()) close('up');
        }
    });
    item.addEventListener('pointerup', (e) => {
        if (!drag || drag.id !== e.pointerId) return;
        if (gone) { releaseDrag(); return; }
        if (e.cancelable) e.preventDefault();
        const axis = drag.axis;
        const dx = e.clientX - drag.sx;
        const dy = e.clientY - drag.sy;
        if (axis === 'x') {
            // 位移没到固定阈值，但快速一甩也算“划走”；慢速小拖仍回弹。
            if (Math.abs(dx) >= 18 && Math.abs(drag.vx) >= 0.45) {
                close(drag.vx < 0 ? 'left' : 'right');
                releaseDrag();
                return;
            }
        } else if (axis === 'up') {
            if (-dy >= 14 && drag.vy <= -0.45) { close('up'); releaseDrag(); return; }
        } else if (!axis && Math.hypot(dx, dy) < TOUCH_SLOP) {
            guardTapCompatibilityClick();
            close('tap');
            releaseDrag();
            return;
        }
        settle();
    });
    item.addEventListener('pointercancel', (e) => {
        if (!drag || drag.id !== e.pointerId) return;
        if (gone) releaseDrag();
        else settle();
    });
    return item;
}

function isOfaiUi(el) {
    let n = el;
    while (n && n.nodeType === 1) {
        if (n.id && String(n.id).startsWith('ofai-')) return true;
        const cls = n.classList;
        if (cls) for (const c of cls) if (String(c).startsWith('ofai-')) return true;
        n = n.parentElement;
    }
    return false;
}

/**
 * 用真实渲染位置判断遮挡。不能按屏幕宽度猜：用户可以用插件把酒馆提醒移到左下、底部居中或自定义容器。
 * 返回 { covered, ownHits, sampled, rect }；ownHits 是落在 toast 矩形内、顶层层级属于酒保UI 的采样点数。
 */
export function inspectTavernToastOcclusion(el) {
    const doc = el && el.ownerDocument;
    const win = doc && doc.defaultView;
    if (!doc || !win || typeof el.getBoundingClientRect !== 'function') return { covered: false, ownHits: 0, sampled: 0 };
    const rect = el.getBoundingClientRect();
    const vw = win.innerWidth || doc.documentElement.clientWidth || 0;
    const vh = win.innerHeight || doc.documentElement.clientHeight || 0;
    if (!(rect.width > 0 && rect.height > 0) || !vw || !vh) return { covered: false, ownHits: 0, sampled: 0, rect: null };
    // 5×3 采样：遮挡一半以上就认为原位置不再可读；只压到边角则原生提醒仍可见，保留酒馆自己的。
    const xs = [0.08, 0.29, 0.5, 0.71, 0.92];
    const ys = [0.18, 0.5, 0.82];
    let sampled = 0;
    let ownHits = 0;
    const prevPE = el.style.pointerEvents;
    try { el.style.pointerEvents = 'auto'; } catch { /* ignore */ }
    try {
        for (const fy of ys) {
            const y = Math.round(rect.top + rect.height * fy);
            if (y < 0 || y >= vh) continue;
            for (const fx of xs) {
                const x = Math.round(rect.left + rect.width * fx);
                if (x < 0 || x >= vw) continue;
                sampled += 1;
                let hit = null;
                try { hit = doc.elementFromPoint(x, y); } catch { hit = null; }
                if (!hit || el === hit || el.contains(hit)) continue; // 原生 toast 自己在最上面 → 可见
                if (isOfaiUi(hit)) ownHits += 1;
            }
        }
    } finally {
        try { el.style.pointerEvents = prevPE; } catch { /* ignore */ }
    }
    const rectInfo = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) };
    return { covered: sampled > 0 && ownHits / sampled >= 0.5, ownHits, sampled, rect: rectInfo };
}

function removeTavernToast(el) {
    try {
        const jq = globalThis.jQuery || globalThis.$;
        if (jq && typeof jq === 'function') {
            const wrapped = jq(el);
            if (wrapped && typeof wrapped.stop === 'function') wrapped.stop(true, false);
            if (wrapped && typeof wrapped.remove === 'function') { wrapped.remove(); return; }
        }
    } catch { /* 退回原生 DOM 移除 */ }
    try { el.remove(); } catch { /* ignore */ }
}

/**
 * state.toast() 发出原生 toastr 后的收尾：等待它完成同步挂载/首帧布局，再决定保留还是换成自己的。
 * before 是调用 toastr 前的 `.toast` 节点集合，因此不会误认其他插件已经在显示的提醒。
 */
export async function reconcileTavernToast({ type, message, before }) {
    const waitFrame = () => new Promise((resolve) => {
        try { requestAnimationFrame(() => requestAnimationFrame(resolve)); } catch { setTimeout(resolve, 32); }
    });
    await waitFrame();
    if (typeof document === 'undefined') return { action: 'none' };
    let added = [];
    try { added = [...document.querySelectorAll('.toast')].filter((n) => !(before && before.has(n))); } catch { added = []; }
    if (!added.length) {
        // 原生实现被插件换掉或没有生成标准 .toast：不动任何未知节点，无法证明被遮挡就不另显示。
        trace({ type, action: 'no-new-tavern-toast' });
        return { action: 'none' };
    }
    const native = added[added.length - 1];
    const verdict = inspectTavernToastOcclusion(native);
    if (!verdict.covered) {
        trace({ type, action: 'kept-tavern', ...verdict });
        return { action: 'kept-tavern', ...verdict };
    }
    removeTavernToast(native);
    const own = showOwnReminder(type, message);
    trace({ type, action: 'own-reminder', ...verdict, messageLength: String(message || '').length });
    return { action: 'own-reminder', ...verdict, own };
}
