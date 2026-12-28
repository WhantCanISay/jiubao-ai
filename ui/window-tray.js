/**
 * 桌面窗口托盘：Windows 任务栏的轻量替身（只活在电脑端侧栏右上顶栏）。
 *
 * · 没有最小化窗口：整颗按钮隐藏（hidden + display:none），不占位、无空态提示。
 * · 恰好一个：点按钮直接释放那一扇窗（恢复原标签、内容、滚动位置），不弹列表。
 * · 多个：在按钮正下方、靠右对齐弹出一个非模态紧凑列表。点某一行恢复对应窗口；
 *   每行右侧独立的 × 只关闭那一扇窗（连同它的全部标签页），不影响别的窗口。
 * 菜单不铺遮罩、不拦截外部操作；点外面或 Esc 只收起菜单。数据/动作归 overlay-tabs，
 * 这里只管按钮状态、定位与 DOM，不复制窗口状态。
 */
import { iconSvg } from './icons.js';
import { minimizedWindowEntries, restoreMinimizedWindow, requestOverlayClose } from './overlay-tabs.js';

let installed = false;
let menu = null;
let open = false;
let resizeBound = false;

function button() { return document.getElementById('ofai-window-tray-btn'); }

function entries() {
    try { return minimizedWindowEntries(); } catch { return []; }
}

function ensureMenu() {
    if (menu && menu.isConnected) return menu;
    menu = document.createElement('div');
    menu.id = 'ofai-window-tray-menu';
    menu.className = 'ofai-window-tray-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '最小化的窗口');
    menu.hidden = true;
    document.body.appendChild(menu);
    return menu;
}

function closeMenu({ focusButton = false } = {}) {
    open = false;
    if (menu) menu.hidden = true;
    const b = button();
    if (b) {
        b.classList.remove('is-open');
        b.setAttribute('aria-expanded', 'false');
    }
    if (focusButton && b) { try { b.focus(); } catch { /* ignore */ } }
}

function placeMenu() {
    if (!menu || !open) return;
    const b = button();
    if (!b) return;
    const r = b.getBoundingClientRect();
    const margin = 8, gap = 6;
    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    const mw = menu.offsetWidth || 248;
    const mh = menu.offsetHeight || 40;
    const rightAligned = r.right - mw;
    const left = Math.max(margin, Math.min(rightAligned, window.innerWidth - margin - mw));
    let top = r.bottom + gap;
    if (top + mh > window.innerHeight - margin) top = Math.max(margin, r.top - gap - mh);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
}

function menuRow(entry) {
    const row = document.createElement('div');
    row.className = 'ofai-window-tray-item';
    row.dataset.ofaiWindowKind = entry.kind;

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'ofai-window-tray-open';
    openBtn.setAttribute('role', 'menuitem');
    openBtn.title = '打开窗口：' + entry.title;
    const ic = document.createElement('span');
    ic.className = 'ofai-window-tray-icon';
    ic.innerHTML = iconSvg(entry.icon || 'app-window', 16);
    const text = document.createElement('span');
    text.className = 'ofai-window-tray-text';
    const primary = document.createElement('span');
    primary.className = 'ofai-window-tray-title';
    primary.textContent = entry.title;
    const meta = document.createElement('span');
    meta.className = 'ofai-window-tray-meta';
    meta.textContent = entry.typeLabel + ' · ' + entry.tabCount + ' 个标签页';
    text.append(primary, meta);
    openBtn.append(ic, text);
    openBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        restoreMinimizedWindow(entry.kind);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ofai-window-tray-close';
    closeBtn.title = '关闭这个窗口（连同 ' + entry.tabCount + ' 个标签页）';
    closeBtn.setAttribute('aria-label', '关闭窗口：' + entry.title);
    closeBtn.innerHTML = iconSvg('x', 14);
    closeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 先让本次点击完成；事件闭包不依赖重画后的列表节点。
        requestOverlayClose(entry.kind);
        paintWindowTray();
    });

    row.append(openBtn, closeBtn);
    return row;
}

function renderMenu(list) {
    const el = ensureMenu();
    el.replaceChildren(...list.map(menuRow));
    el.hidden = false;
}

/** 重画侧栏按钮，并在列表开着时同步行内容；最小化计数为 0 时整颗隐藏。 */
export function paintWindowTray() {
    const b = button();
    if (!b) return;
    const list = entries();
    const n = list.length;
    b.hidden = n === 0;
    if (n > 0) b.dataset.count = String(n);
    else delete b.dataset.count;
    b.disabled = n === 0;
    b.setAttribute('aria-disabled', n === 0 ? 'true' : 'false');
    b.classList.toggle('ofai-has-windows', n > 0);
    b.classList.toggle('is-open', open);
    const tip = n === 0 ? '没有最小化的窗口（按钮隐藏）'
        : n === 1 ? '恢复最小化的窗口：' + list[0].title
            : '最小化的窗口：' + n + ' 个';
    b.title = tip;
    b.setAttribute('aria-label', tip);
    b.setAttribute('aria-haspopup', n > 1 ? 'menu' : 'false');
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) return;
    if (n < 2) { closeMenu(); return; }
    renderMenu(list);
    placeMenu();
}

/** 点托盘按钮：一个直接恢复；多个开/关紧凑列表；零个无动作。 */
export function toggleWindowTray() {
    const list = entries();
    if (!list.length) { closeMenu(); return; }
    if (list.length === 1) {
        closeMenu();
        restoreMinimizedWindow(list[0].kind);
        return;
    }
    if (open) closeMenu();
    else {
        open = true;
        paintWindowTray();
        // 键盘唤起才把焦点送进菜单；鼠标点开保持像右键菜单一样干净，不凭空画一圈焦点环。
        const b = button();
        let keyboard = false;
        try { keyboard = !!(b && b.matches(':focus-visible')); } catch { /* ignore */ }
        if (keyboard) {
            try { menu?.querySelector('.ofai-window-tray-open')?.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
    }
}

export function closeWindowTray() { closeMenu(); }

/** 只装一次全局旁听：窗口状态变了重画；外部点击/Esc 收起菜单。 */
export function installWindowTray() {
    if (installed || typeof document === 'undefined') return;
    installed = true;
    window.addEventListener('ofai-window-tray-changed', paintWindowTray);
    window.addEventListener('pointerdown', (e) => {
        if (!open) return;
        if (menu && menu.contains(e.target)) return;
        if (button() && button().contains(e.target)) return;
        closeMenu();
    }, true);
    window.addEventListener('keydown', (e) => {
        if (!open || e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        closeMenu({ focusButton: true });
    }, true);
    if (!resizeBound) {
        resizeBound = true;
        window.addEventListener('resize', () => {
            if (!open) return;
            if (entries().length >= 2) placeMenu();
            else closeMenu();
        });
    }
}
