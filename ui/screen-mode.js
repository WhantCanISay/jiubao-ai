/**
 * 手机端「现在是哪一屏」的唯一真相。
 *
 * 为什么需要这个文件：手机上有三条整屏手势，两条都是横向划，
 * 靠"猜 DOM 状态"来互斥已经被证明不可靠 ——
 *   · 用 `dialog[open]` 猜"有没有浮层" → 酒馆那个弹窗容器**常驻 open**，
 *     判据永远为真，文件页永远打不开；
 *   · 用类名互查 → 时序上总有先后，关闭动画还没走完就已经能开下一个。
 *
 * 所以改成显式记账：谁打开就写自己的名字，谁关闭就写回 'chat'。
 * 两边读同一个变量，不存在"没看见对方"的窗口。
 *
 * 取值：
 *   'chat'    对话流（默认）
 *   'manager' 会话管理器
 *   'files'   文件页（翻页容器的第二屏）
 *   'preview' 文件预览页（翻页容器的第三屏，在文件页右边）
 *
 * 'preview' 之所以也要单独记一笔：预览页上"往右划"是翻回文件列表，
 * 而管理器的手势在同一位置也是"往右划" —— 不记账的话，在预览页上一划就会
 * 既翻回列表、又把管理器拉出来。
 *
 * 互斥规则（用户明确要的）：只有对方关着的时候才能打开自己。
 */

/** @type {'chat'|'manager'|'files'|'preview'} */
let mode = 'chat';

export function getScreenMode() {
    return mode;
}

export function setScreenMode(next) {
    mode = next;
    /* 同时镜像到 body 上供 CSS/诊断读取；取值 chat / manager / files / preview。
     * v2.5.73 起不再用 manager 值隐藏手机顶栏：会话抽屉右侧仍要保留那排按钮。 */
    try {
        if (typeof document !== 'undefined' && document.body) document.body.dataset.ofaiScreen = next;
    } catch { /* 没有 body（极少）就算了，功能不受影响 */ }
}

/** 方便调用处读意思，比 `getScreenMode() === 'files'` 好读。 */
export function screenIs(name) {
    return mode === name;
}

/**
 * 按**界面上到底什么样**重算一次屏幕记账（只用来收拾"记账没跟上界面"的现场）。
 *
 * 为什么需要：会话管理器把设置面板递出去之后，自己只是 `.ofai-sm-behind`（藏起来但没关），
     * 记账就一直停在 'manager'；设置面板关掉时谁也没把它写回去。现在顶栏不再按
     * manager 隐藏，但正确的屏幕记账仍决定后续手势归属，所以这里继续从 DOM 自愈。
 *
 * 判据全部来自 DOM，不猜：
 *   · 管理器面板真的显示着（.ofai-sm-modal.on 且没被推到屏外）→ 'manager'
 *   · 否则看翻页容器停在哪一页（translateX / 屏宽）→ chat / files / preview
 *   · 都读不到就回 'chat'（最保守：顶栏该露出来）
 *
 * 只做一件事：在"某个浮层让位"的收尾处调一次，别拿它当日常记账用。
 */
export function syncScreenModeFromDom() {
    let next = 'chat';
    try {
        const sm = document.querySelector('.ofai-sm-modal');
        /* `.ofai-sm-behind`（把设置面板递出去时管理器自己的姿态）虽然还挂着 `.on`，
         * 但整块是 visibility:hidden —— 直接问算出来的样式，别靠类名列表去穷举姿态。 */
        const smShown = !!sm
            && sm.classList.contains('on')
            && !sm.classList.contains('ofai-sm-offstage')
            && getComputedStyle(sm).visibility !== 'hidden';
        if (smShown) {
            next = 'manager';
        } else {
            const pager = document.getElementById('ofai-pager');
            const w = window.innerWidth || 0;
            if (pager && w > 0) {
                const t = getComputedStyle(pager).transform;
                const m = /matrix\(([^)]+)\)/.exec(t || '');
                const tx = m ? parseFloat(m[1].split(',')[4]) : 0;
                const page = Math.round(Math.abs(tx) / w);
                if (page === 1) next = 'files';
                else if (page >= 2) next = 'preview';
            }
        }
    } catch { next = 'chat'; }
    if (next !== mode) setScreenMode(next);
    // 记账本来就对的时候也要把 body 镜像补一次：属性可能被别的代码抹掉了，而下面没人再写。
    else setScreenMode(mode);
    return next;
}
