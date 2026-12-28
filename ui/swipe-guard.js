/*
 * 手机横向滑动导航守卫。
 *
 * 酒保用左右跟手切屏（会话管理器 ↔ 对话流 ↔ 文件列表 ↔ 预览）。部分手机浏览器把同样的
 * 左/右划认成历史返回/前进。这里只做手势仲裁，不改浏览器历史、不改路由：
 *
 *   ① 酒保打开且处于手机布局：根元素挂 ofai-swipe-guard，overscroll-behavior-x:none 阻止
 *      页面边界链到浏览器。苹果移动端再给非 passive 的 touchmove 在横划已被酒保消费时
 *      preventDefault 兜底；其他现代内核不再挂会阻塞滚动线程的非 passive 监听，
 *      纵划一根手指都不碰。
 *   ② 已经处于最左（会话管理器）继续往右、或最右（无预览的文件页 / 预览页）继续往左：
 *      这一次越界滑仍由酒保吃掉，结束后把该方向标为 armed。下一次同方向滑动在 touchstart
 *      就撤掉根禁用、且不 preventDefault，让浏览器原生手势接管；解锁机会只给一次，不刷新。
 *   ③ 从内部滑到边界（对话流右滑开会话管理器 / 左滑开文件页 / 文件页左滑开预览）：手势本身
 *      由酒保播完到位，等界面落定后标 armed；下一次越界滑才交给浏览器。
 *   ④ 手指标在可实际横向滚动的区域（overflow-x:auto/scroll 且 scrollWidth>clientWidth），
 *      或输入/编辑控件：整根触摸不参与守卫，不消费、不计数、不消耗已 armed 的机会。
 *      横向滚动区域使用自身滚动；是否真的滚到底不属于酒保切屏的边界。
 *   ⑤ 浮层/模态/桌面/酒保关闭：不接管。桌面不改变既有鼠标/滚轮/路由行为。
 *
 * 浏览器系统级边缘手势有的根本不下发给网页；那种情况任何网页脚本都看不到，不能“阻止首次”。
 * 本守卫覆盖的是被网页收到的触摸及支持 overscroll-behavior-x 的浏览器；不支持的原生系统
 * 手势不会被假称已拦截。解锁后浏览器是返回还是前进由它自己的历史栈决定，酒保不伪造历史。
 */
import { OFAI } from '../src/state.js';
import { isMobileLayout } from './dom.js';
import { drawerOpen, onPreviewPage, findHScroller } from './file-drawer.js';
import { isOwnedGestureTarget } from './gesture-ownership.js';

const LOCK_PX = 10;
const ROOT_GUARD = 'ofai-swipe-guard';
const ROOT_UNLOCK = 'ofai-swipe-unlock';
const DIRECTIONS = ['left', 'right'];
const BLOCK_OVERLAYS = '.ofai-settings-modal.on, .ofai-diff-modal.on, .ofai-confirm-modal.on, '
    + '#ofai-about-modal.on, .ofai-error-modal.on, #ofai-onboarding-modal.on';
const EDITABLE = 'input,textarea,select,[contenteditable=""],[contenteditable="true"]';

let installed = false;
let observer = null;
let timers = [];
// 现代 Chromium/Firefox 由根 overscroll-behavior-x:none 在合成器侧拦住历史手势，触摸监听
// 保持 passive，不拖慢纵向滚动。苹果移动端 WKWebView/Safari 的历史边缘手势不看这条 CSS，
// 才启用非 passive touchmove + preventDefault 兜底；只拦已被酒保消费的横划，纵划不取消。
const APPLE_MOBILE = (() => {
    try {
        const ua = String(navigator.userAgent || '');
        return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    } catch { return false; }
})();
const NON_PASSIVE_FALLBACK = APPLE_MOBILE;
const armed = { left: false, right: false };
const spent = { left: false, right: false };       // 本轮边界已解锁过一次，离开边界前不反复放行
let touch = null;
let last = { reason: 'idle', axis: '', direction: '', prevented: 0, released: 0, armedAt: '' };
const seen = { starts: 0, moves: 0, ends: 0, cancels: 0 };

const docEl = () => document.documentElement;
const open = () => !!document.body.classList.contains('ofai-open');
const wanted = () => open() && isMobileLayout();

function managerOpen() {
    const m = document.getElementById('ofai-sm-modal');
    return !!(m && m.classList.contains('on') && !m.classList.contains('ofai-sm-offstage'));
}

/** 当前屏真正无路可走的方向。方向指手指移动方向：right=往右，left=往左。 */
function boundaryDirections() {
    const b = { left: false, right: false };
    if (managerOpen()) {
        b.right = true;                          // 管理器已在最左，再往右没东西可开
    } else if (onPreviewPage()) {
        b.left = true;                           // 预览已是第三屏最右，再往左没东西可开
    } else if (drawerOpen()) {
        b.left = !OFAI.filePreviewOpen;         // 文件页能去预览时左划仍在内部；没有预览才是右边界
    }
    return b;
}

function setRoot(unlock) {
    if (!installed) return;
    const on = wanted();
    if (!on) {
        for (const d of DIRECTIONS) { armed[d] = false; spent[d] = false; }
    }
    docEl().classList.toggle(ROOT_GUARD, on);
    docEl().classList.toggle(ROOT_UNLOCK, !!(on && unlock));
}

/** 手势由内部走到边界后，等打开/落定再 arm。定时点覆盖拖放 220ms 与管理器延迟打开路径。 */
function scheduleBoundaryRefresh() {
    for (const t of timers) clearTimeout(t);
    timers = [];
    for (const ms of [0, 140, 280, 460]) {
        timers.push(setTimeout(() => {
            if (!wanted()) return;
            if (touch) return;
            const b = boundaryDirections();
            for (const d of DIRECTIONS) {
                if (!b[d]) { armed[d] = false; spent[d] = false; }
                else if (!spent[d] && !armed[d]) { armed[d] = true; last.armedAt = d; }
            }
        }, ms));
    }
}

function editableTarget(target) {
    try { return !!(target && (target.isContentEditable || (target.closest && target.closest(EDITABLE)))); } catch { return false; }
}

function onStart(e) {
    seen.starts += 1;
    touch = null;
    // 新一根手指开始：上一轮落定刷新的延迟计时全部作废。否则上一轮的460ms定时可能在
    // 本轮抬手之后才跑，拿新界面临时态去改本轮刚 arm 的方向（一次性解锁会被误续期/误清）。
    for (const t of timers) clearTimeout(t);
    timers = [];
    if (!installed || !wanted()) { setRoot(false); return; }
    setRoot(false);                              // 静态守卫态；若上一根释放了原生手势，这里先收回解锁
    if (e.touches && e.touches.length > 1) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    // 模态是酒馆/酒保自己的页面层，不让底层切屏守卫吞它的触摸，也不让历史守卫干扰它。
    if (document.querySelector(BLOCK_OVERLAYS)) {
        for (const d of DIRECTIONS) { armed[d] = false; spent[d] = false; }
        last = { ...last, reason: 'overlay', axis: '', direction: '', prevented: 0, released: 0 };
        return;
    }
    const target = t.target;
    // 提醒横幅的 Pointer 手势属于它自己；原生历史导航守卫也不接管这根触摸。
    if (isOwnedGestureTarget(target)) {
        last = { ...last, reason: 'owned-gesture', axis: '', direction: '', prevented: 0, released: 0 };
        return;
    }
    if (editableTarget(target)) {
        last = { ...last, reason: 'editable', axis: '', direction: '', prevented: 0, released: 0 };
        return;
    }
    // 手指标在真实横向滚动区域：整根手指让给内容。不计数，不消耗上一轮 armed 机会。
    if (findHScroller(target)) {
        last = { ...last, reason: 'h-scroller', axis: '', direction: '', prevented: 0, released: 0 };
        return;
    }
    const boundaries = boundaryDirections();
    for (const d of DIRECTIONS) {
        if (!boundaries[d]) { armed[d] = false; spent[d] = false; }
    }
    touch = {
        sx: t.clientX, sy: t.clientY, axis: '', direction: '', hit: '', released: '', prevented: 0,
        boundaries, wasArmed: { ...armed },
        potential: !!(boundaries.right && armed.right) || !!(boundaries.left && armed.left),
    };
    // 已到达边界并 armed：在浏览器决定手势之前先解除根禁用。若实际纵划/往内划，move 再收回。
    if (touch.potential) setRoot(true);
    last = { ...last, reason: 'tracking', axis: '', direction: '', prevented: 0, released: 0 };
}

function onMove(e) {
    seen.moves += 1;
    if (!installed || !touch) return;
    if (e.touches && e.touches.length > 1) {
        touch.axis = 'y'; setRoot(false); return;
    }
    const t = e.touches && e.touches[0];
    if (!t) return;
    const dx = t.clientX - touch.sx;
    const dy = Math.abs(t.clientY - touch.sy);
    if (!touch.axis) {
        if (Math.max(Math.abs(dx), dy) < LOCK_PX) return;
        if (Math.abs(dx) > dy * 1.1) touch.axis = 'x';
        else if (dy > Math.abs(dx) * 1.1) touch.axis = 'y';
        else return;
        last.axis = touch.axis;
    }
    if (touch.axis !== 'x') { setRoot(false); return; }
    const dir = dx < 0 ? 'left' : 'right';
    touch.direction = dir;
    const outward = !!touch.boundaries[dir];
    // 这一根已经判定为边界外“下一次滑动”：后续所有 move 都必须继续归浏览器。不能再落入
    // 下面的消费分支把 unlock 收回或 preventDefault，否则浏览器原生手势会在途中被掐断。
    if (touch.released) { setRoot(true); return; }
    if (outward && touch.wasArmed[dir] && !touch.released) {
        // 这是边界外“下一次滑动”：浏览器自己的手势窗口，不 preventDefault，根上也不挂 none。
        touch.released = dir;
        touch.hit = '';
        armed[dir] = false;
        last.direction = dir; last.released = 1;
        setRoot(true);
        return;
    }
    // 仍在非法定放行的手势：酒保消费，浏览器不得拿它去历史导航。
    if (NON_PASSIVE_FALLBACK && e.cancelable) {
        try { e.preventDefault(); touch.prevented += 1; last.prevented = touch.prevented; } catch { /* 老内核取消不了时由根 overscroll 兜底 */ }
    }
    setRoot(false);
    if (outward) touch.hit = dir;
    last.direction = dir;
}

function onEnd(e) {
    if (e.type === 'touchcancel') seen.cancels += 1; else seen.ends += 1;
    if (!installed || !touch) return;
    const cur = touch;
    touch = null;
    const cancelled = e.type === 'touchcancel';
    last.hit = cur.hit;
    last.endedReleased = cur.released;
    if (cur.axis === 'x') {
        if (cur.released) {
            // armed 已在 move 消费；本轮不再自动重新 arm。下次必须重新滑到边界（离开再回来）才有机会。
            spent[cur.released] = true;
            armed[cur.released] = false;
            scheduleBoundaryRefresh();
        } else if (!cancelled && cur.hit) {
            // 已在极边再向外划：第一次被吃掉，下一次放行。
            armed[cur.hit] = true;
            spent[cur.hit] = false;
            last.armedAt = cur.hit;
        } else if (!cur.released) {
            // 往内收/从内部出发：旧 armed 作废；若本次把界面送到了新边界，等落定再 arm。
            for (const d of DIRECTIONS) armed[d] = false;
            scheduleBoundaryRefresh();
        }
    }
    setRoot(false);
}

export function installHorizontalSwipeGuard() {
    if (installed) return false;
    installed = true;
    // 必须早于现有切屏识别器注册：touchstart 先决定是否解锁；touchmove 非 passive 才能给旧内核兜底。
    window.addEventListener('touchstart', onStart, { passive: true, capture: true });
    window.addEventListener('touchmove', onMove, { passive: !NON_PASSIVE_FALLBACK, capture: true });
    window.addEventListener('touchend', onEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onEnd, { passive: true, capture: true });
    try {
        observer = new MutationObserver(() => setRoot(false));
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    } catch { /* 没有观察器也会在每次触摸时同步 */ }
    window.addEventListener('resize', () => setRoot(false));
    setRoot(false);
    return true;
}

/** 隔离验收/故障诊断用只读快照；不参与任何逻辑。 */
export function inspectSwipeGuard() {
    return {
        installed, wanted: wanted(), appleFallback: NON_PASSIVE_FALLBACK, armed: { ...armed }, spent: { ...spent },
        seen: { ...seen },
        guardClass: docEl().classList.contains(ROOT_GUARD), unlockClass: docEl().classList.contains(ROOT_UNLOCK),
        touch: touch ? { axis: touch.axis, direction: touch.direction, hit: touch.hit, released: touch.released, prevented: touch.prevented, boundaries: { ...touch.boundaries } } : null,
        last: { ...last },
    };
}
