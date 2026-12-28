/**
 * 右滑文件抽屉（手机端专用）。
 *
 * ── 要的东西 ────────────────────────────────────────────────────────────
 * 在聊天界面从**右往左**划，文件列表从右边推进来。
 * 关键是**推拉，不是覆盖**：主界面跟着一起往左走，被文件面板"推"出屏幕一部分，
 * 两者始终紧贴、中间不留缝。覆盖式的话主界面原地不动，文件面板压在上面，
 * 看起来像盖了块布；推拉像两张卡片一起挪，用户能感觉到"我还在那个页面上"。
 *
 * ── 为什么不用侧栏里那棵树 ────────────────────────────────────────────────
 * 手机端侧栏里的文件面板是 `.ofai-file-panel.ofai-filecover`，它长在侧栏**内部**，
 * 位置由侧栏的 transform 决定。抽屉是独立的一层、从屏幕右边进来，
 * 两者没有共同的坐标系。所以抽屉里是**第二棵**文件列表（容器 id `ofai-fd-list`），
 * 数据走 `refreshDrawerFileList()`，和侧栏那份各刷各的。
 *
 * ── 推的是谁 ────────────────────────────────────────────────────────────
 * 直接给这些容器写 inline transform：
 *   #sheld                 聊天区（absolute，内部没有 fixed 后代，平移安全）
 *   #top-bar               顶栏（fixed）
 *   #top-settings-holder   顶栏图标组（absolute）
 *   #bg1                   背景图（absolute）
 *   #ofai-float-btn        悬浮按钮（fixed，不推的话它会浮在抽屉上面）
 * 一个一个写而不是套一层 wrapper：这些东西是酒馆自己的 DOM，套 wrapper 要改父子关系，
 * 出事就是整页塌。逐个写 transform 最坏也只是某一层没动，不会连累别的。
 *
 * ── 只给手机端 ──────────────────────────────────────────────────────────
 * 电脑端有自己那套文件列（独立列 + 固定挤压，见 files.js 顶部）。那套已经跑通了，
 * 这里一律 `isMobileLayout()` 挡掉，绝不改桌面端的任何行为。
 */

import { isMobileLayout, ofaiMainOpen, onSidebarToggle } from './dom.js';
import { paintFileListFromCache, refreshDrawerFileList, toggleHiddenDirsFlow } from './files.js';
import { OFAI } from '../src/state.js';
import { setScreenMode } from './screen-mode.js';
import { addLog } from './log.js';
import { createDragSmoother } from './drag-smoothing.js';
import { iconSvg } from './icons.js';
import { 转一圈 } from './spin.js';
import { isOwnedGestureTarget } from './gesture-ownership.js';
import { pushOfaiOverlay, dismissOfaiOverlay, isOfaiRouteApplying } from './hash-router.js';

/**
 * 这一页的宽度 = **整屏宽**。
 *
 * 第一版这里是屏宽的 86%（跟会话管理器那个抽屉一个口径），
 * 结果做出来是一块盖在聊天上面的窄栏 —— 那不是用户要的东西。
 * 用户要的是「翻页」：对话流是第一屏，文件列表是第二屏，两屏一样宽、一样高，
 * 往左一推整屏换过去，跟手机桌面的左右翻页完全同构。所以宽度就是 100vw。
 */
function pageWidth() {
    return window.innerWidth || 390;
}

/**
 * 会话管理器现在是不是**真的**开在屏幕上。
 *
 * 判据只用 DOM：`.on` 在、且没被推到屏外（`ofai-sm-offstage`）。
 *
 * 为什么不再用 screen-mode 的记账来判这一条：
 * 记账是"我记着它开着"，DOM 是"它确实开着"。两者不一致时，错的永远是记账 ——
 * 会话管理器有一条打开失败的收场路径（拖到一半松手但没开成），
 * 那条路不经过 closeModal()，于是记账停在 'manager' 再也不回来，
 * 文件页就被永久锁死 —— 用户看到的正是"从右往左怎么划都打不开"。
 * 所以这一条改成认 DOM，记账只留给反方向（文件页 → 管理器）用。
 */
function managerVisible() {
    return !!document.querySelector('.ofai-sm-modal.on:not(.ofai-sm-offstage)');
}

/** 自家别的全屏浮层（设置 / 差异 / 确认 / 关于 / 错误）。同样只认「真的开着」。 */
function blockedByOverlay() {
    return !!document.querySelector(
        '.ofai-settings-modal.on, .ofai-diff-modal.on, .ofai-confirm-modal.on, #ofai-about-modal.on, .ofai-error-modal.on',
    );
}

/* ── 翻页容器：整个酒保页面变成两页宽 ──────────────────────────────────── */

/**
 * 酒保主页面就是 `#ofai-sidebar`（fixed、z=2147483100、手机上盖满整屏）。
 *
 * 上一版把文件页当成一层独立浮窗、去推酒馆的 `#sheld` / `#top-bar` —— 全错：
 * 那一整层都压在 `#ofai-sidebar` 下面，推它屏幕上什么都看不出来；
 * 文件页则靠 z-index 硬拼，一旦拼输就永远看不见。用户一句就说中了：
 * 「整个文件页面的层级都低于酒保主页面，且酒保主页面也不会响应推拉动效」。
 *
 * 现在改成用户给的模型 —— 一整页，两屏宽：
 *
 *   #ofai-pager  (fixed, 宽 200vw, 高 100dvh)
 *     ├─ #ofai-sidebar        left:0      宽 100vw   ← 左半屏：现有的全部界面
 *     └─ #ofai-fd-panel       left:100vw  宽 100vw   ← 右半屏：文件页
 *
 * 翻页 = 把 `#ofai-pager` 整体位移 -100vw。左半屏滑出去、右半屏滑进来，
 * 两者的边界永远重合，中间没有缝。
 *
 * 关键取舍：`#ofai-sidebar` 的子元素**一个都不搬**。样式表里有一批
 * `#ofai-sidebar.ofai-tight-1 > .ofai-file-panel > .ofai-file-body` 这类直接子级选择器，
 * 一旦把子元素塞进一层新的"左页"包装，那些规则会全部失效。所以套的是**外面**：
 * sidebar 仍在原来的位置上、仍是它那些子元素的直接父级，只是多了一个会移动的爷爷。
 */
const PAGER_ID = 'ofai-pager';
/* 第三页：文件预览。用户口径「把文件预览页整个放在文件列表的右面」——
 * 手机上的预览不再是盖在聊天上面的模态框，而是翻页容器里的**第三屏**：
 *
 *   #ofai-pager  fixed，宽 300vw（有第三页时）
 *     ├─ #ofai-sidebar       left:0        宽 100vw   ← 第一屏：对话流
 *     ├─ #ofai-fd-panel      left:100vw    宽 100vw   ← 第二屏：文件列表
 *     └─ #ofai-fd-pv         left:200vw    宽 100vw   ← 第三屏：文件预览
 *
 * 预览的壳（`#ofai-file-overlay`）不搬 DOM 结构、不改里面的标签层，
 * 只是**停靠点**变了：手机端停到这一页里（overlay-shell 的 hostId 支持函数，见那边）。
 * 于是"翻到预览"和"翻到文件页"是同一个动作 —— 整页位移 −100vw。 */
const PV_PAGE_ID = 'ofai-fd-pv';

let pager = null;         // #ofai-pager
let pvPage = null;        // #ofai-fd-pv（第三页）
let onPv = false;         // 现在停在第 2 页（预览）
let curOffset = 0;        // 最近一次写到 pager 上的位移（px，负数向左）
let refs = null;          // { panel, list, ... }
let pushing = [];         // 现在只有一个元素：pager
let openAnim = null;      // 当前推进来的动画
let isOpen = false;
let installed = false;
let listLoaded = false;   // 右半屏的内容加载过没有（视口裁剪用）
let smoother = null;      // 拖拽补间（见 drag-smoothing.js）
let smoothW = 0;          // 本次拖拽的页宽，apply 里要用
let axis = '';          // 方向锁：'x' 横着拖、'y' 让给滚动、'' 还没定性

/**
 * 建出第三页（文件预览）并把整页宽度撑成三屏。
 *
 * 幂等：已经建过就直接返回。**只建一个空容器**，预览的内容不归这里管
 * （`#ofai-file-overlay` 由 overlay-shell 停靠进来，见 ui/file-preview.js 的 ensureShell）。
 * 在手机上，这一步的代价就是一次 createElement + appendChild，可以放心在打开预览前调。
 */
export function ensurePreviewPage() {
    const p = ensurePager();
    if (!p) return null;
    if (pvPage && pvPage.isConnected) return pvPage;
    let el = document.getElementById(PV_PAGE_ID);
    if (!el) {
        el = document.createElement('div');
        el.id = PV_PAGE_ID;
        el.className = 'ofai-fd-pv';
        el.setAttribute('aria-hidden', 'true');
        p.appendChild(el);
    }
    pvPage = el;
    /* 宽度交给 CSS：`#ofai-pager.ofai-pager-3 { width: 300vw }`。
     * 这个类一旦挂上就不再摘 —— 第三页是常驻的空容器，摘了类反而会让还在里面的东西
     * （预览壳）被压到 200vw 的边界外面去。 */
    p.classList.add('ofai-pager-3');
    return pvPage;
}

/** 第三页的元素（没建过就返回 null，**不会**顺手建）。 */
export function previewPageEl() {
    if (pvPage && pvPage.isConnected) return pvPage;
    return document.getElementById(PV_PAGE_ID);
}

/** 现在是不是停在预览那一页上。 */
export function onPreviewPage() {
    return onPv;
}

/** 停到第 page 页：0 对话流 / 1 文件列表 / 2 预览。 */
function pageOffsetPx(page) {
    return -page * pageWidth();
}

/* ── 屏外的页不画 ─────────────────────────────────────────────────────────
 *
 * 三屏是常驻 DOM（翻页要求它们随时能在位），但**只有一屏会被看到**。
 * 静止时让另外两屏继续参与样式计算与绘制是纯浪费 —— 预览页那份带高亮的
 * 代码 DOM 就是最大的一块。`.ofai-page-away` 用 content-visibility:hidden
 * 把它们按暂停键：DOM 和状态（滚动位置、输入框内容）都还在，只是不画。
 *
 * 两条铁律：
 *   ① 要切过去之前必须先把类摘掉（`showAllPages`），否则页面是"滑进来才开始画"，
 *      会看到空白闪一下；
 *   ② 里面有焦点的页不跳过 —— 跳过等于把它藏起来，输入法会被收掉。
 */
const 屏外类 = 'ofai-page-away';
const 隐身类 = 'ofai-page-hidden';
const 三屏序 = ['ofai-sidebar', 'ofai-fd-panel', 'ofai-fd-pv'];

function pageEls() {
    const p = ensurePager();
    if (!p) return [];
    const out = [];
    for (const id of 三屏序) {
        const el = document.getElementById(id);
        if (el && el.parentElement === p) out.push(el);
    }
    return out;
}

/** 翻页之前 / 拖动之中：三屏都要画（拖动时两页同时露在屏幕上）。 */
export function showAllPages() {
    if (收工定时器) { clearTimeout(收工定时器); 收工定时器 = 0; }
    for (const el of pageEls()) {
        if (el.classList.contains(屏外类)) el.classList.remove(屏外类);
        if (el.classList.contains(隐身类)) el.classList.remove(隐身类);
    }
}

/**
 * 落定之后：只留当前那一页在画。page 传 -1 表示"一页都不留"（全收起时用）。
 *
 * 两档手法，按"恢复起来贵不贵"分：
 *   · 文件页（内容收起时就清空了）：content-visibility，连布局都省；
 *   · 对话流（最重，打开要走它）：只停绘制（visibility），布局一直算着。
 * 预览页不参与 —— 它整页重排太贵，重新露出来那一下会卡成幻灯片。
 */
export function markAwayPages(page) {
    const keepId = page >= 0 ? 三屏序[Math.min(2, page | 0)] : '';
    /* 对话流那一屏还要看侧栏开没开：全收起的时候（body 上没有 ofai-open）
       它虽然停在 0 位，其实整个是透明的，没必要再画。 */
    const 侧栏开着 = document.body.classList.contains('ofai-open');
    const act = document.activeElement;
    for (const el of pageEls()) {
        if (el.id === 'ofai-fd-pv') {      // 预览页一律不碰（重排代价太大）
            el.classList.remove(屏外类);
            el.classList.remove(隐身类);
            continue;
        }
        let away = el.id !== keepId;
        if (!away && el.id === 'ofai-sidebar' && !侧栏开着) away = true;
        if (away && act && el.contains(act)) away = false;     // 有焦点的页不藏
        if (el.id === 'ofai-sidebar') {
            el.classList.remove(屏外类);
            el.classList.toggle(隐身类, away);
        } else {
            el.classList.remove(隐身类);
            el.classList.toggle(屏外类, away);
        }
    }
}

/* 收工不急：落定之后先让三屏都醒着，过一阵子没人动再让它们睡。
 *
 * 为什么要拖这一下：让文件页睡下去（content-visibility）能省布局，可**叫醒**它要重算
 * 一千多个元素 —— trace 里单次 25~32ms。放在每次划动的第一帧上，240Hz 的 4.17ms 预算
 * 立刻就破了。连着划的时候这一下本来没必要付：手指还在屏幕上，下一页随时要用。
 * 5 秒没人动才睡，既保住静置时的省电，也把"一拖就顿一下"从每次划动降到"隔一会儿第一下"。 */
let 收工定时器 = 0;
function 排收工(page, 毫秒 = 5000) {
    if (收工定时器) clearTimeout(收工定时器);
    收工定时器 = setTimeout(() => {
        收工定时器 = 0;
        markAwayPages(page);
    }, 毫秒);
}

/* 侧栏一开就得**立刻**恢复绘制（同步，赶在 adjustLayout 量几何之前）；
 * 收起要等滑出的过渡走完再按暂停键，否则收起的动画会当场定格。 */
let 收起定时器 = 0;
onSidebarToggle((开) => {
    if (开) {
        if (收起定时器) { clearTimeout(收起定时器); 收起定时器 = 0; }
        showAllPages();
        return;
    }
    if (收起定时器) clearTimeout(收起定时器);
    收起定时器 = setTimeout(() => {
        收起定时器 = 0;
        if (document.body.classList.contains('ofai-open')) return;
        markAwayPages(0);
    }, 520);
});

/**
 * 把整页滑到第 page 页。
 *
 * `viaDrag` = 手指已经把它带到位了（手势那边自己写位置、自己补间），这里只记账不搬。
 * 其余情况从**当前位置**开始过渡：预览多半是从文件页翻过来的（-1w → -2w），
 * 写死从 0 开始的话，会先跳回对话流再滑两屏。
 */
function goPage(page, opts = {}) {
    const p = ensurePager();
    if (!p) return;
    showAllPages();          // 要切过去的那一页现在就得开始画，别等露头才画
    acquireLayer();
    pushing = collectPushTargets();
    const target = pageOffsetPx(page);
    const finish = () => {
        curOffset = target;
        for (const el of pushing) el.style.transition = '';
        核对落位(target);        // 先确认画面真的到位了，再松手
        releaseLayer();
        排收工(page);             // 落定：先都醒着，过 5 秒没人动再让另外两页睡
        if (typeof opts.onDone === 'function') {
            try { opts.onDone(); } catch { /* 收尾回调不能把翻页带崩 */ }
        }
    };
    if (opts.viaDrag) {
        pushMain(target, false, 170);   // 补间走动画对象，不写 style 属性
        setTimeout(finish, 190);
        return;
    }
    const from = curOffset;
    if (from === target) { pushMain(target); finish(); return; }
    if (p && typeof p.animate === 'function') {
        try {
            const a = p.animate(
                [{ transform: 'translateX(' + from + 'px)' }, { transform: 'translateX(' + target + 'px)' }],
                { duration: opts.duration || 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'both' },
            );
            openAnim = a;
            a.finished.catch(() => { }).then(() => {
                if (openAnim !== a) return;
                openAnim = null;
                pushMain(target);
                try { a.cancel(); } catch { /* 已经结束 */ }
                finish();
            });
            return;
        } catch { /* 落到下面直接摆位 */ }
    }
    pushMain(target, false, opts.duration || 240);
    setTimeout(finish, (opts.duration || 240) + 20);
}

/**
 * 翻到预览那一页（手机端打开文件预览时调）。
 * 落定后顺便把 `aria-hidden` 打开：这一页里有可聚焦的元素，藏着的页不该被读屏读到。
 */
/**
 * 回到对话页（手机三页里的第一页）。
 *
 * 为什么需要：手机端"文件列表 / 文件预览"是往左翻的两页。跳转落到文件第 37 行之后，
 * 想回到刚才那段正文，用户得自己一路往右滑两格；验收脚本也得能回到同一处再点下一颗。
 * 这里把"翻回对话页"收成一句话：清掉预览标志、屏幕模式切 chat、pager 归零。
 */
export function backToConversation(opts = {}) {
    onPv = false;
    const pv = previewPageEl();
    if (pv) pv.setAttribute('aria-hidden', 'true');
    setScreenMode('chat');
    goPage(0, opts);
    return true;
}

export function openPreviewPage(opts = {}) {
    const pv = ensurePreviewPage();
    if (!pv) return false;
    if (!onPv && opts.fromRoute !== true && !isOfaiRouteApplying()) {
        try { pushOfaiOverlay('preview', null, { claim: true }); } catch { /* 路由失败不拦预览 */ }
    }
    pv.setAttribute('aria-hidden', 'false');
    onPv = true;
    setScreenMode('preview');
    goPage(2, opts);
    return true;
}

/**
 * 从预览页翻回文件列表（用户口径：预览在列表右边，所以"返回"就是往右翻一格）。
 * `onDone` 留给调用方收尾 —— 预览壳要等翻完了才隐藏，否则会翻到一页空白。
 */
export function closePreviewPage(opts = {}) {    if (!onPv) {
        if (typeof opts.onDone === 'function') opts.onDone();
        return false;
    }
    if (opts.fromRoute !== true && !isOfaiRouteApplying()) {
        try { dismissOfaiOverlay('preview'); } catch { /* 视觉关闭照常 */ }
    }
    onPv = false;
    setScreenMode('files');
    const pv = previewPageEl();
    if (pv) pv.setAttribute('aria-hidden', 'true');
    goPage(1, opts);
    return true;
}

function ensurePager() {
    if (pager && pager.isConnected) return pager;
    const sidebar = document.getElementById('ofai-sidebar');
    if (!sidebar) return null;
    let p = document.getElementById(PAGER_ID);
    if (!p) {
        p = document.createElement('div');
        p.id = PAGER_ID;
        // 占住 sidebar 原来的位置，再把 sidebar 收进来：父元素链只多一层，别的不变
        sidebar.parentNode.insertBefore(p, sidebar);
        p.appendChild(sidebar);
    }
    pager = p;
    return pager;
}

/**
 * 动之前才把这一页提成合成层，停下就撤。
 *
 * 为什么不留常驻的 `will-change: transform`：那等于让浏览器给一整页常驻开一块合成层，
 * 收起来放在屏幕外也一样在占着。实测（同一台机器、同一个页面，关会话管理器滑出的耗时）：
 *   翻页前 122ms → 翻过文件页之后 199ms → 把整块摘掉 113ms。
 */
function acquireLayer() {
    if (pager) pager.style.willChange = 'transform';
}
function releaseLayer() {
    if (pager) pager.style.willChange = '';
}

/**
 * 回到左半屏之后，把右半屏的**内容**清空（容器留着）。
 *
 * 容器不能删：它是 pager 的第二个孩子，位置就靠它把 pager 撑成两屏宽。
 * 但里面那几十行文件树可以清掉 —— 用户要的就是「右半部分的内容再加载」，
 * 不清的话一整屏看不见的 DOM 一直挂着，白白参与样式计算。
 */
function destroyPanel(W) {
    if (!W || !W.list) return;
    /* **不再清空列表**（以前是 `W.list.textContent = ''`）。
     * 清空的代价全在"下一次翻开"上：那些行得在拖拽那几帧里重建一遍 —— 160 个文件就是
     * 一次几十毫秒的长任务，正是用户说的卡。面板本来就停在屏外（翻页容器 200vw，
     * 这一页在 left:100vw），留着内容谁也看不见，再翻开时直接就在。
     * 换工作区/内容变了由 files.js 的指纹比对自己处理（不一样才重画）。 */
    listLoaded = false;   // 下次翻开还是要对一次账（网络那趟）
}

/**
 * 把整页推到 offset（负值 = 往左翻，露出右半屏）。
 *
 * `noTransition` 是拖动跟手用的：手指每移动一像素就要立刻反映到位置上，
 * 这时候如果元素身上还留着上一次落定时写的那条 240ms 过渡，整页就会落后手指半拍。
 *
 * 拖动期间写之前先取整、再跟上一帧比：位置没变就一个字节都不写。
 * 补间是按帧追的，追到"差得看不见"时会对齐到同一个像素上，那种帧如果照样写
 * transform，浏览器就得白白重算一次样式、再交一帧完全一样的画面 —— 这就是
 * 用户看到的"重复帧"。取整还有个附带好处：整页位移不会停在半个像素上，
 * 文字不会因为位置带小数而发虚。
 */
let 上次写的位移 = null;   // 上一次真的写进去的值（px，已取整）

/* 位置不再写 style.transform，而是挂一个"暂停的动画"去带。
 *
 * 为什么：酒馆自己的 style.css 里有 245 条 `:has()` 规则。`:has()` 在浏览器里是一份
 * "祖先失效集合"——页面上任何一处 style 属性被改写，它都要连带重算一遍那一大片元素。
 * 实测（trace）：拖动翻页时每帧写一次 style.transform，就会触发一次 ~1022 个元素的
 * 重算，单次 30~43ms；240Hz 一帧只有 4.17ms，这种尖峰就是用户说的"一拖就卡"。
 *
 * 改成动画对象后，位置由动画效果给出，**一个 DOM 属性都不改**，失效集合自然没有被惊动。
 * 补间（落定、关闭）也走动画对象，所以两条路径的表现仍然一致。 */
let 滑位动画 = null;       // 暂停着的动画，一直提供当前位移
let 滑位元素 = null;       // 它挂在哪一个元素上
let 落定动画 = null;       // 补间动画（有它的时候，帧值不再写）

/**
 * 取"位置载体"那条暂停动画。
 *
 * `v` 是重建时的起手值（不传就用元素上次记的位移）—— 只在**缓存那条已经死了**的时候用得上。
 *
 * 为什么必须查 playState：`closeFileDrawer()` 里有一手"把 pager 上所有动画都 cancel 掉"，
 * 它会把这条暂停着的载体一起 cancel 掉。cancel 过的动画是死的：`effect.setKeyframes()`
 * 照收不误、`playState` 却是 `idle`，**一个像素都不会画出来**。而记账（`el.__ofaiX`、
 * `curOffset`）仍在一路往前走 —— 于是第二次翻页就成了用户报的样子：
 * 记账说"已经在文件页了"、屏幕上还是对话流，往回滑也回不来（两边状态分了家）。
 * 判据只用 `playState !== 'idle'`：paused / running 都是活的。
 */
function 取位移动画(el, v) {
    if (滑位动画 && 滑位元素 === el && 滑位动画.playState !== 'idle') return 滑位动画;
    try { if (滑位动画) 滑位动画.cancel(); } catch { /* 已经没了 */ }
    const 起 = typeof v === 'number' && Number.isFinite(v) ? v
        : (typeof el.__ofaiX === 'number' ? el.__ofaiX : 0);
    /* 固定的线性长轨道，位置=播放头：0 → -8192px，10ms 走 1px（远大于三屏）。
     * 不再每帧 effect.setKeyframes：那会重建整份关键帧模型，连续来回拖动时每帧都在改动画效果。
     * 现在只 seek 已暂停动画的 currentTime，关键帧/时序/效果对象始终同一份。 */
    滑位动画 = el.animate(
        [{ transform: 'translateX(0px)' }, { transform: 'translateX(-8192px)' }],
        { duration: 81920, fill: 'both', easing: 'linear' },
    );
    滑位动画.pause();
    try { 滑位动画.currentTime = Math.max(0, Math.min(8192, -起)) * 10; } catch { /* 老引擎写位移时退回关键帧 */ }
    滑位元素 = el;
    return 滑位动画;
}

function 写位移(el, v) {
    const 值 = 'translateX(' + v + 'px)';
    if (typeof el.animate !== 'function') {   // 没有 WAAPI 的环境退回直接写
        el.style.transform = v ? 值 : '';
        return;
    }
    el.__ofaiX = v;      // 给探针读的：一个 expando，不产生任何 DOM 变更
    const a = 取位移动画(el, v);
    try {
        // 只移动播放头；与上面同一条轨道，不新建/替换关键帧。
        a.currentTime = Math.max(0, Math.min(8192, -v)) * 10;
    } catch {
        try { a.effect.setKeyframes([{ transform: 值 }, { transform: 值 }]); }
        catch { el.style.transform = v ? 值 : ''; }
    }
}

/** 从 `from` 补间到 `v`（毫秒）。走动画对象，不产生属性写入。 */
function 滑到(el, from, v, ms) {
    if (typeof el.animate !== 'function') {
        el.style.transition = 'transform ' + ms + 'ms cubic-bezier(0.32, 0.72, 0, 1)';
        el.style.transform = 'translateX(' + v + 'px)';
        return;
    }
    取位移动画(el, from);
    try { if (落定动画) 落定动画.cancel(); } catch { /* 上一段已经结束 */ }
    const a = el.animate(
        [{ transform: 'translateX(' + from + 'px)' }, { transform: 'translateX(' + v + 'px)' }],
        { duration: ms, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'both' },
    );
    落定动画 = a;
    a.finished.catch(() => { }).then(() => {
        if (落定动画 !== a) return;
        落定动画 = null;
        上次写的位移 = v;
        写位移(el, v);
        try { a.cancel(); } catch { /* 已经结束 */ }
    });
}

function pushMain(offset, noTransition, ms) {
    const v = Math.round(offset);
    const 起点 = curOffset;
    curOffset = offset;
    if (!noTransition && ms) {                    // 补间：交给动画对象
        for (const el of pushing) 滑到(el, 起点, v, ms);
        return;
    }
    if (noTransition && 上次写的位移 === v) return;   // 同一帧的重复值：不写
    上次写的位移 = v;
    for (const el of pushing) 写位移(el, v);
}

function collectPushTargets() {
    const p = ensurePager();
    return p ? [p] : [];
}

/**
 * 落位自检：动画说"到了"，就问一次实际画在哪。
 *
 * 只在出错那一帧才动手（正常情况下算出来的 translateX 就是 target，直接 continue）。
 * 治的是"记账和画面分家"这类问题 —— 只要是位置载体被谁 cancel / 覆盖了，这里一量就露，
 * 就地用内联样式硬钉一次，比让用户对着半截页面划来划去强。
 */
function 核对落位(target) {
    for (const el of pushing) {
        if (!el || !el.isConnected) continue;
        const t = getComputedStyle(el).transform;
        const m = /matrix\(([^)]+)\)/.exec(t || '');
        const tx = m ? parseFloat(m[1].split(',')[4]) : 0;
        if (Math.abs(tx - target) <= 2) continue;
        try { if (滑位动画) 滑位动画.cancel(); } catch { /* 已经没了 */ }
        滑位动画 = null; 滑位元素 = null;
        上次写的位移 = null;                 // 下次写同一个值也要真的写
        try { el.style.transform = target ? 'translateX(' + target + 'px)' : ''; } catch { /* 写不上就算了 */ }
        写位移(el, target);
        try { addLog('翻页落位自检：画面没跟上记账，已就地钉回', '期望 ' + target + 'px，实测 ' + Math.round(tx) + 'px'); } catch { /* 记日志失败不影响翻页 */ }
    }
}

/* ── 建面板 ─────────────────────────────────────────────────────────────── */

function buildPanel() {
    const panel = document.createElement('div');
    panel.className = 'ofai-fd-panel';
    panel.id = 'ofai-fd-panel';
    panel.setAttribute('aria-hidden', 'true');

    const head = document.createElement('div');
    head.className = 'ofai-fd-head';

    /* 返回不是一个"按钮"，而是**这一页的标题**：箭头在上、标题在下，整块可点，
     * 点了就退回对话流。手机上点标题就返回是最顺手的路径（不用去够左上角那颗小图标），
     * 而箭头本身留在上面，告诉用户"往下是回去的方向"。
     * 顺带把顶栏压矮：一块两行文字（14+15px）比原来"一行标题 + 36px 高的方按钮"低 ~12px。 */
    const close = document.createElement('button');
    close.className = 'ofai-fd-close';
    close.type = 'button';
    close.title = '返回对话流';
    close.setAttribute('aria-label', close.title);

    const arrow = document.createElement('span');
    arrow.className = 'ofai-fd-back';
    arrow.innerHTML = iconSvg('arrow-left', 15);
    arrow.setAttribute('aria-hidden', 'true');

    const ttl = document.createElement('span');
    ttl.className = 'ofai-fd-title';
    ttl.textContent = '工作区文件';

    close.appendChild(arrow);
    close.appendChild(ttl);
    close.onclick = () => closeFileDrawer();
    head.appendChild(close);

    const refresh = document.createElement('button');
    refresh.className = 'ofai-fd-refresh';
    refresh.type = 'button';
    refresh.innerHTML = iconSvg('refresh-cw', 18);
    refresh.title = '刷新文件列表';
    refresh.setAttribute('aria-label', refresh.title);
    /* 反馈：图标转一圈（缓动）+ 震一下。
     * 不再用强调色闪一下 —— 闪烁读起来像"切换状态"，而这是"正在重新取列表"。 */
    refresh.onclick = () => {
        转一圈(refresh.querySelector('svg') || refresh);
        // force：用户明确要"现在去读一次"，跳过 30 秒的列表缓存
        void refreshDrawerFileList({ force: true });
    };
    head.appendChild(refresh);

    /* 「显示隐藏目录」这一页也得有。
     * 空状态那句提示本来就写着"点击上方「显示隐藏目录」"，
     * 可第一版这一页上只有「返回 / 刷新」两颗按钮 —— 用户照着提示找，找不到。
     * 走的是侧栏那颗同一个 toggleHiddenDirsFlow()，两边状态不可能不一致。
     * 图标与电脑端同一个判据：显示着是睁眼，藏起来是闭眼。 */
    const hidden = document.createElement('button');
    hidden.className = 'ofai-fd-hidden';
    hidden.type = 'button';
    hidden.id = 'ofai-fd-hidden';
    /* 图标/文字由 paintDrawerHidden() 一处负责：面板是常驻的，电脑端标题栏那颗开关
     * 也会改同一个状态，两边各画各的就会对不上。 */
    paintDrawerHidden();
    hidden.onclick = () => {
        toggleHiddenDirsFlow();
        paintDrawerHidden();
    };
    head.appendChild(hidden);

    panel.appendChild(head);

    const list = document.createElement('div');
    list.className = 'ofai-fd-list ofai-file-list';
    list.id = 'ofai-fd-list';
    panel.appendChild(list);

    /* 不挂到 body：挂进翻页容器，作为整页的右半屏（由 ensure() 放进去）。 */
    return { panel, list };
}

/**
 * 让顶栏那颗眼睛跟当前状态对齐。
 *
 * 图标可能在**别处**被改掉：电脑端标题栏那颗开关也调 `toggleHiddenDirsFlow()`，
 * 两条入口改的是同一个 `OFAI.fileTreeShowHidden`，但各自只画自己那颗按钮 ——
 * 面板是常驻的，不在这里补一刀，手机上就会看到"眼睛一直是闭的，可隐藏目录明明显示着"。
 */
function paintDrawerHidden() {
    const btn = document.getElementById('ofai-fd-hidden');
    if (!btn) return;
    const on = !!OFAI.fileTreeShowHidden;
    btn.innerHTML = iconSvg(on ? 'eye' : 'eye-off', 18);
    btn.title = on ? '隐藏 .ofai/ 等隐藏目录' : '显示 .ofai/、cache/ 等隐藏目录';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('ofai-switch-on', on);
}

function ensure() {
    if (refs && refs.panel && refs.panel.isConnected) return refs;
    refs = buildPanel();
    /* 面板必须落在翻页容器里，成为整页的右半屏。
     * 容器建不出来（比如 sidebar 还没挂上）就退回 body —— 那时候宁可位置不对，
     * 也不能让整块功能直接报错。 */
    const p = ensurePager();
    (p || document.body).appendChild(refs.panel);
    paintDrawerHidden();     // 挂进 DOM 之后才查得到那颗按钮
    return refs;
}

/**
 * 预热：把面板和翻页容器**提前**建好，并把缓存里那版列表先铺上。
 *
 * 为什么：建面板不是免费的 —— 一次性建出面板骨架、把它塞进翻页容器（顺带把侧栏
 * 包进 200vw 的容器里），再叠上列表的首次绘制。原来这些全发生在"手指已经划出 8px、
 * 判定为翻页"的那一帧里，那几帧就被这一串同步工作吃掉，表现是刚起手就顿一下。
 * 提前到空闲时做完，拖拽阶段就只剩写 transform。
 *
 * 返回 false 表示"现在建不了"（不是手机布局 / 侧栏还没挂上），调用方不用管。
 */
export function primeFileDrawer() {
    if (!isMobileLayout()) return false;
    // 翻页容器是把侧栏包进 200vw 的壳里建出来的；侧栏都还没有就等下一次机会。
    if (!document.getElementById('ofai-sidebar')) return false;
    if (refs && refs.panel && refs.panel.isConnected) return true;
    try {
        ensure();
    } catch {
        return false;
    }
    try { paintFileListFromCache('ofai-fd-list'); } catch { /* 没缓存就只预热骨架 */ }
    return true;
}

/* ── 开 / 关 ────────────────────────────────────────────────────────────── */

export function drawerOpen() {
    return isOpen;
}

/** 打开抽屉。`viaDrag` 为真表示手指已经把它带到位置上了，这里不再放动画。 */
export async function openFileDrawer(opts = {}) {
    if (!isMobileLayout()) return false;      // 电脑端不参与
    /* viaDrag 时**不能**因为"已经开着"就 return。
     * 手势那边在松手判定为"要开"之后会先把 isOpen 置真（那是逻辑状态），
     * 然后才调这里落位；如果这里一看到 isOpen 就返回，
     * 面板会停在手指离开时的位置（比如露出 63px），主界面也只推了 272px ——
     * 半开半不开，而且看起来像"滑了一半就卡住了"。
     * 所以 viaDrag 一律走过去把位置写死。 */
    if (isOpen && !opts.viaDrag) return true;
    if (opts.fromRoute !== true && !isOfaiRouteApplying()) {
        try { pushOfaiOverlay('files', null, { claim: true }); } catch { /* 路由失败不拦翻页 */ }
    }
    const W = ensure();
    paintDrawerHidden();     // 每次翻开都跟当前状态对齐（别处可能刚改过）
    const w = pageWidth();
    acquireLayer();          // 马上要动，提成合成层
    pushing = collectPushTargets();
    isOpen = true;
    /* 记账：现在这一屏是文件页。会话管理器在 onStart 里读同一个变量让开，
     * 所以翻到文件页时它不会再被划出来（反之亦然）。 */
    setScreenMode('files');
    W.panel.setAttribute('aria-hidden', 'false');
    /* 记一条几何。这条能区分两种"打不开"：
     *   · 日志里没有这一行 → 手势压根没走到这里（绑定/判据问题）
     *   · 有这一行但宽高是 0 → 页面建出来了，只是在真机上量出来是零尺寸（显示问题） */
    try {
        const r = W.panel.getBoundingClientRect();
        addLog('左滑翻页：已打开', '面板 ' + Math.round(r.width) + '×' + Math.round(r.height)
            + '，x=' + Math.round(r.x) + '，屏 ' + window.innerWidth + '×' + window.innerHeight);
    } catch { /* 日志不影响功能 */ }

    if (!opts.viaDrag) {
        /* 整页从当前位置推到 −w：左半屏（现有界面）滑出去，右半屏（文件页）滑进来。
         * 只有**一个**元素在动，所以两层永远不会错位、也不会露缝。
         * 从第三页（预览）往回翻到文件页的路径也走这里 —— goPage 从 curOffset 起算，
         * 不会先跳回 0 再滑。 */
        goPage(1);
    } else {
        /* 手指已经带到这儿了：从当前位置**滑**到完全打开，不要瞬跳。
         * 不设过渡的话，松手那一刻页面会从手指停的地方一格跳到 −w（实测 111px），
         * 前面补得再顺，这一下就把手感全毁了。 */
        goPage(1, { viaDrag: true });
    }

    /* 右半屏的内容按需加载。
     *
     * 这里**不再** await 网络：原来写成 `await refreshDrawerFileList()`，
     * 也就是抽屉落位之后还要等两个接口 + 整棵树重建，期间右半屏是空的 ——
     * 用户看到的是"翻过来了，但那一页什么都没有"，几百毫秒后才一次性刷出来。
     *
     * 现在分三步，每一步都不占动画的帧：
     *   ① 缓存：同步铺一版（已经有内容，翻过去立刻能看）；
     *   ② 手势那边在刚露头时已经发过一趟 prefetch，数据进了缓存；
     *   ③ 落定后空闲时再对一次（内容没变就不重画，指纹比对在 files.js 里做）。
     * `listLoaded` 只管"要不要发那趟 prefetch"，不再管这里铺不铺。 */
    paintFileListFromCache('ofai-fd-list');
    const 对一次 = () => { void refreshDrawerFileList(); };
    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(对一次, { timeout: 600 });
    } else {
        setTimeout(对一次, 320);
    }
    return true;
}

/** 关闭抽屉。`viaDrag` 为真表示手指已经把它带出屏外了。 */
export function closeFileDrawer(opts = {}) {
    // 同理：viaDrag 时不看 isOpen（手势那边可能已经先把它置假了），
    // 该落的位置一定要落，否则会停在"露出小半截"的姿态上。
    if (!isOpen && !opts.viaDrag) return;
    if (opts.fromRoute !== true && !isOfaiRouteApplying()) {
        try { dismissOfaiOverlay('files'); } catch { /* 视觉关闭照常 */ }
    }
    const W = refs;
    isOpen = false;
    // 记账：回到对话流。写在这里而不是等动画收尾 ——
    // 一松手用户就已经在往对话流方向看了，下一根手指落下时状态必须已经是对的。
    setScreenMode('chat');
    if (openAnim) { try { openAnim.cancel(); } catch { } openAnim = null; }
    for (const el of pushing) {
        el.getAnimations().forEach((x) => {
            /* 位置载体那条不能 cancel：它是"整页停在第几页"的唯一来源，cancel 掉之后
             * 页面会瞬回 0，而记账（curOffset / __ofaiX）还停在原来那一页 —— 下一次
             * 翻页就变成"记账动了、屏幕不动"。载体留着，下面 pushMain(0) 会把它的
             * 关键帧改回 0，位置照样归零。 */
            if (x === 滑位动画) return;
            try { x.cancel(); } catch { }
        });
    }
    if (!W || !W.panel) { pushMain(0); pushing = []; return; }
    const w = pageWidth();
    W.panel.setAttribute('aria-hidden', 'true');

    if (opts.viaDrag) {
        /* 手指已经带到位了：从当前位置**滑**回 0，不再瞬跳。
         * 和打开那边同一个道理 —— 补间把拖动段变连续了，收尾一跳就白补了。 */
        pushMain(0, false, 180);   // 同上：补间交给动画对象
        destroyPanel(W);        // 右半屏的内容清掉，容器留着（它撑着整页的宽度）
        setTimeout(() => {
            for (const el of pushing) el.style.transition = '';
            pushing = [];
            releaseLayer();     // 动画结束，撤掉合成层
            排收工(0);          // 回到对话流：文件页/预览页过一会儿再停画
        }, 200);
        return;
    }

    /* 整页滑回 0：右半屏出去、左半屏回来。
     * 过渡必须**在**写回位之前设上，否则位置已经瞬跳回去，之后挂过渡也没有东西可动。 */
    pushMain(0, false, 240);
    setTimeout(() => {
        if (isOpen) return;                   // 期间又被打开了：别把新的那一段清掉
        for (const el of pushing) el.style.transition = '';
        pushing = [];
        releaseLayer();                       // 动画结束，撤掉合成层
        destroyPanel(W);                      // 再把右半屏的内容清掉，别留负担
        排收工(0);                            // 停稳了：另外两页过一会儿再睡
    }, 260);
}

/* ── 手势 ───────────────────────────────────────────────────────────────── */

/**
 * 装手势。和 `installSwipeToOpenManager` 是镜像关系：
 *   · 左边 26px 往右划 → 会话管理器（那边已经在管）
 *   · 右边 26px 往左划 → 文件抽屉（这里管）
 *
 * 两条互斥得很好：起手位置差着整整一个屏幕宽，不会打架。
 */
export function installSwipeToOpenFiles() {
    if (installed) return false;
    installed = true;

    /* 构建标记。真机上的问题有一半是"跑的还是旧脚本"，
     * 光看界面看不出来，所以装好的时候往日志里写一行带编号的：
     * 日志里有这一行 → 说明新代码已经生效，问题在别处；
     * 没有这一行 → 先解决缓存，别在代码里找。 */
    const BUILD = 'pageturn-4';
    try { addLog('文件页手势已安装（' + BUILD + '）'); } catch { /* 日志没准备好也不影响手势 */ }

    /* 灵敏度四个数逐字照抄会话管理器（那边已经按真机手感调过好几轮了）：
     * 往右划多少算"划够了"，往左划同样的距离就该有同样的结果。
     * 镜像的只是方向，门槛一个都没动。 */
    const OPEN_RATIO = 0.14;     // 拖过这个比例就翻（原来 0.22，往回吸太爱弹）
    const OPEN_PX = 56;           // 或者拖过这么多像素（原来 88）
    const FLING_SPEED = 0.22;    // px/ms，超过就算"甩"（原来 0.30）
    const FLING_MIN_PX = 10;     // 甩也得拖出这段距离（原来 18）
    const BEGIN_PX = 8;
/* 方向锁的判定门槛：手指一共走了这么多像素就必须定下这次是横还是竖。
 * 定下来以后整次触摸都不再改判 —— 边滚边漂的手势，逐帧重新判会左右摇摆。 */
const AXIS_LOCK_PX = 10;

    let sx = 0; let sy = 0;
let sl = 0; let stLast = 0;
let stStart = 0;   // 起手时刻（performance.now），算全程平均速度用
    let slPrev = 0; let stPrev = 0; let hasPrev = false;
    let mode = 'idle';            // idle | opening | closing
    let tracking = false;
    let panelW = 0;
    /* 被挡时的诊断：记下原因和起手位置。
     * 手势被挡时用户看到的就是"完全没反应"，从界面上不可能分辨是没绑上、
     * 被别的浮层挡住、还是根本没收到触摸。所以这里留一份原因，
     * 等用户确实往左划出一段距离时再写进日志（不是每根手指都写，否则日志会被刷爆）。 */
    let blockReason = '';
    let blockSx = 0;
    let lastBlockLog = 0;

    const BLOCK = 'input,textarea,select,[contenteditable=""],[contenteditable="true"]';

    const speedOf = () => {
/* 两种口径取大的那个。
         *
         * 最近两点：跟得上"先慢慢挪、最后甩一下"的手势。
         * 但它要求至少两个采样点（hasPrev）。短距离快滑常常只送到一两个采样，
         * 这条永远算出 0 —— 于是一次又快又果断的短划被当成"没划够"，弹回去。
         * 用户说的"短距离快速滑动被误判成取消"，就是这一支。
         *
         * 全程平均：起手到现在。一个采样都没有也成立（sl 的初值就是起手位置）。
         * 两边取最大，短快划和长慢拖都能正确表达。 */
        const dtLast = stLast - stPrev;
        const vLast = (hasPrev && dtLast > 0) ? Math.abs(sl - slPrev) / dtLast : 0;
        const dtAll = stLast - stStart;
        const vAll = dtAll > 6 ? Math.abs(sl - sx) / dtAll : 0;
        /* 手指停住超过 40ms 再松手，算不到速度：那一下是"停住后抬起"，不是甩。
         * Flutter 的 VelocityTracker 用的是同一个兜底值（assumePointerMoveStopped）。 */
        if (performance.now() - stLast > 40) return 0;
        return Math.max(vLast, vAll);
        const dt = stLast - stPrev;
        if (dt <= 0) return 0;
        // 往左是负的，取绝对值才是"甩"的力度
        return Math.abs(sl - slPrev) / dt;
    };
    /** 记一次采样。t 用事件自带的 timeStamp：它是单调的、和 performance.now 同源，
     *  比在回调里再取一次 now 更接近"手指真正在那一刻的位置"。 */
    const tick = (x, t) => {
        /* 事件时间戳只有在和 performance.now 同一根时间轴时才能用：
         * 合成触摸（CDP、某些自动化）送来的 timeStamp 可能自成一个起点，
         * 直接拿去和 stLast 比会把采样全判成太密、速度永远是 0。 */
        const nowNow = performance.now();
        const now = (typeof t === 'number' && t > 0 && Math.abs(t - nowNow) < 1000) ? t : nowNow;
        if (now - stLast < 8) return;
        slPrev = sl; stPrev = stLast;
        sl = x; stLast = now;
        hasPrev = true;
    };

    const onStart = (e) => {
        if (!isMobileLayout()) return;
        /* 停在预览页（第三屏）时这一整套手势整个让开：那一页由 installSwipePreview 管，
         * 往右是"翻回文件列表"。两边各管一页，判据只用 onPv 一个变量，不会互相抢。 */
        if (onPv) { tracking = false; return; }
        const t = e.touches && e.touches[0];
        if (!t) return;
        axis = '';                     // 每一根新手指都重新定性
        const blocked = (why) => {
            tracking = false; mode = 'idle';
            blockReason = why; blockSx = t.clientX;
        };
        // 提醒横幅是独立交互控件：左右/上划属于它自己，不参与文件页打开/关闭/预览翻页。
        // 放在 isOpen 分支之前，文件页已经开着时同样不会把提醒上的滑动当成“关闭文件页”。
        if (isOwnedGestureTarget(t.target)) { blocked(''); return; }
        if (t.target && t.target.closest && t.target.closest(BLOCK)) { blocked('起手在输入框上'); return; }

        if (isOpen) {
            // 已经在文件页上：整屏都是这一页，屏幕上任何地方起手都算"要翻走"
            mode = 'closing';
            blockReason = '';
            panelW = pageWidth();
        } else {
            /* 关着的时候在对话流上翻页。
             *
             * 两层守卫：
             * ① 会话管理器真的开在屏幕上 → 让开。那条的**关闭**手势也是「往左划」，
             *    方向一模一样，不让的话一次左划两个动作。
             * ② 自家别的全屏浮层开着 → 让开。
             *
             * ⚠ 这里**绝不能**再查 `dialog[open]`。上一轮加过，结果文件页彻底打不开：
             * 酒馆自身有一个常驻的 `<dialog open class="popup wide_dialogue_popup">`
             * （实测 374×146、display:flex、visibility:visible），
             * 它是弹窗的**容器**，不是"正在显示某个弹窗"，但 open 属性一直挂着。
             * 那条判据永远为真，等于把功能关死。
             *
             * ⚠ 右边 26px 也不拦。原来写了一条「起手点靠近右边缘就放弃」，
             * 防的是系统手势导航吃掉的触摸 —— 可那种触摸根本到不了网页，
             * 这条守卫永远等不到它，只会误伤真正送到的那些（3 键导航、边距较窄的机型）。
             * 现在起手位置完全不限制。 */
            if (managerVisible()) { blocked('会话管理器开着'); return; }
            if (blockedByOverlay()) { blocked('别的浮层开着'); return; }
            /* 这一根手指如果可能翻页，就顺手把面板预热了（建好过一次以后是空跑）。
             * 放在判据之后：被挡下的触摸不该白白建一块整屏 DOM。 */
            primeFileDrawer();
            /* 主内容区没开 → 屏幕上根本不是我这一页，横滑属于下面那层（就是这条修：
             * 用户报的「只有打开酒保主内容区时，左滑右滑才该生效」）。
             * 关的手势不走这里（上面 `if (isOpen)` 那一支），所以收尾永远能收。 */
            if (!ofaiMainOpen()) { blocked('酒保主内容区没开'); return; }
            blockReason = '';
            mode = 'idle';                     // 等 move 决定是翻页还是让给滚动
            /* 这里**不建页面**。会话管理器也是等确认要开了才建窗口。
             * 每根手指按下来就建一次 DOM 在真机上要几毫秒，
             * 正好压在"手指刚开始动"那一帧上，起手会一顿。 */
            panelW = pageWidth();
        }
        sx = t.clientX; sy = t.clientY;
sl = t.clientX; stLast = performance.now(); stStart = stLast;
        slPrev = t.clientX; stPrev = stLast; hasPrev = false;
        tracking = true;
        /* 拖动时会有两页同时在屏幕上，先把三屏都唤回来画
         * （平时另外两屏是暂停绘制的，见 markAwayPages）。 */
        showAllPages();
    };

    const onMove = (e) => {
        const t = e.touches && e.touches[0];
        if (!t) return;
        /* 两根手指以上一律不认：那是缩放或者双指滚动，不是翻页。 */
        if (e.touches && e.touches.length > 1) {
            axis = 'y';
            if (smoother) smoother.stop();
            return;
        }

        if (mode === 'opening') {
            const W = refs;
            if (!W) return;
            const w = panelW || pageWidth();
            // 手指往左走多少，整页就往左翻多少：右半屏露出 show 像素
            const dx = Math.min(0, t.clientX - sx);
            const show = Math.max(0, Math.min(w, w + dx));
            /* 视口裁剪：右半屏刚露出一小条，就先把数据请求发出去。
             * 等完全翻开才拉，用户会先看见一块空列表；现在划到位时数据已经在路上。
             * `prefetch` = 只把结果塞进缓存、**不画**：这会儿手指还在拖，
             * 画一棵几百行的树等于往拖拽帧里塞几十毫秒 DOM。铺出来由落定后的那一版负责。 */
            if (show > 40 && !listLoaded) {
                listLoaded = true;
                void refreshDrawerFileList({ prefetch: true });
            }
            if (smoother) smoother.feed(show); else pushMain(-(w - show), true);
            tick(t.clientX, e.timeStamp);
            return;
        }
        if (mode === 'closing') {
            const w = panelW || pageWidth();
            /* 从这个页面出发有**两个**方向：往右回对话流，往左去预览（预览页在文件列表右边）。
             * 两个方向共用一套补间：传进去的是"相对文件页的位移"（右正左负），
             * 摆位置的时候再叠上文件页自己的基准 −w。 */
            const dxr = t.clientX - sx;
            const dyr = Math.abs(t.clientY - sy);
            if (axis === '') {
                if (Math.max(Math.abs(dxr), dyr) >= AXIS_LOCK_PX) {
                    /* 三向定性：明显偏横才算横、明显偏竖才算竖，
                     * 45° 那种两不像就继续等，松手时还没定性就不提交。
                     * 两向写法（不是竖就算横）会把"斜着滚列表"判成横划 —— 实测 45° 就把页关了。 */
                    const axr = Math.abs(dxr);
                    if (axr > dyr * 1.1) axis = 'x';
                    else if (dyr > axr * 1.1) { axis = 'y'; if (smoother) smoother.stop(); }
                }
            }
            if (axis !== 'x') return;      // 纵向滚：一点都不跟手
            if (Math.abs(dxr) < BEGIN_PX) return;      // 手指抖两下不算
            /* 往左只有"预览页真开着文件"时才跟手。没有可看的东西还跟手，
             * 松手就只能弹回来 —— 那是一段纯浪费的位移。 */
            if (dxr < 0 && !OFAI.filePreviewOpen) return;
            const show = Math.max(-w, Math.min(w, dxr));
            if (!smoother) smoother = createDragSmoother({ apply: (v) => pushMain(-smoothW + v, true) });
            /* 关闭方向是按需启动的：方向锁定成横向才开始补间。
             * 不这么做，纵向滚列表时每一帧都会白写一次同样的 transform。 */
            if (!smoother.isRunning()) { smoothW = w; smoother.start(0); }
            smoother.feed(show);
            tick(t.clientX, e.timeStamp);
            return;
        }
        if (!tracking) {
            /* 被挡住时也留一条证据。
             * 这里能走到说明触摸**已经送到了网页**，只是被上边的守卫拦下了 ——
             * 换句话说：手势绑上了、事件收到了，是判据的问题，不是绑定或缓存的问题。
             * 要求真的往左划出 40px 才记，避免手指一碰就写一行；两秒内不重复写。 */
            if (blockReason && blockSx - t.clientX > 40 && Date.now() - lastBlockLog > 2000) {
                lastBlockLog = Date.now();
                try { addLog('左滑翻页被挡：' + blockReason, '起手 x=' + Math.round(blockSx) + '，已左划 ' + Math.round(blockSx - t.clientX) + 'px'); } catch { }
                blockReason = '';
            }
            return;
        }

        const dx = t.clientX - sx;
        const dy = Math.abs(t.clientY - sy);

        /* 以下四条判定是会话管理器那套的**镜像**，一个数没改，只是把符号反过来：
         * 那边认 dx > 0（往右），这边认 dx < 0（往左）。
         * 同构的好处是手感完全一致 —— 用户已经习惯了往右划多重算"划够了"，
         * 往左划同样的距离就该有同样的结果。 */
        /* 先定方向，再谈距离。
         * 逐帧重新判（老写法）会左右摇摆：一次边滚边漂的纵向滚动，
         * 只要某一帧横向量暂时超过纵向，就被判成"要翻页"，页面跟着抖一下。
         * 定下来以后整次触摸不再改判。 */
        if (axis === '') {
            if (Math.max(Math.abs(dx), dy) >= AXIS_LOCK_PX) {
                const ax = Math.abs(dx);
                if (ax > dy * 1.1) axis = 'x';
                else if (dy > ax * 1.1) axis = 'y';
            }
        }
        if (axis === 'y') { tracking = false; return; }       // 纵向滚：这根手指让给页面
        if (-dx < BEGIN_PX) return;                       // 还没走够，可能只是手指抖
        if (-dx < dy * 1.15) return;                      // 斜着划，还不够横

        mode = 'opening';
        /* 建页面这一步单独兜住：真机上万一这里抛了（DOM 结构不同、样式表没加载…），
         * 原来会安静地死在触摸回调里，界面完全没有反应，看上去和"手势没绑上"一模一样。
         * 现在至少往日志里留一行，答不上来时能靠它定位。 */
        let W;
        try {
            W = ensure();
            /* 有缓存就先铺满：拖拽阶段右半屏不再是白板。
             * 这一版是同步画的（分块绘制，第一块立刻上屏），拖拽帧里只多几毫秒。 */
            paintFileListFromCache('ofai-fd-list');
        } catch (err) {
            try { addLog('左滑翻页：建页面失败', String(err && err.stack || err)); } catch { }
            tracking = false; mode = 'idle';
            return;
        }
        panelW = pageWidth();
        acquireLayer();          // 手指已经在拖了，从现在到落定都需要合成层
        pushing = collectPushTargets();
        W.panel.setAttribute('aria-hidden', 'false');
        const show = Math.max(0, Math.min(panelW, panelW + dx));
        /* 从这里开始，位置不再由事件直接写，而是交给补间：
         * 事件只报坐标，真正写 transform 的是每帧一次的 rAF。
         * 浏览器的输入采样会被合并（实测中位 29~38ms 一次，而帧是 4ms 一帧），
         * 逐事件写就成了"一格一格跳"。 */
        smoothW = panelW;
        if (!smoother) {
            smoother = createDragSmoother({ apply: (v) => pushMain(-(smoothW - v), true) });
        }
        /* 起始值要用「还没翻开」的那个数：show 是**离完全打开还差多少**，
         * 不是"露出多少"。写成 0 就等于"已经全开"，第一帧整页会直接跳到 −w。
         * 这一处写反过一次：实测拖拽刚开始就跳了 95px。 */
        smoother.start(panelW);
        // 立刻按当前位置摆一次（会话管理器那边也这么收尾）：
        // 不补这一下，第一次能看见的位置要等到**下一帧 move** 才出现，
        // 手指已经走了 20px 而抽屉还停在屏外，看起来就是"慢半拍"。
        onMove({ touches: [t] });
    };

    const onEnd = (e) => {
        if (!tracking) return;
        const wasMode = mode;
        tracking = false;
        mode = 'idle';
        /* 松手先停补间：下面的代码会把位置一次性摆到终态，
         * 补间的 rAF 再跑就会跟它抢同一个 transform。 */
        if (smoother) smoother.stop();
        const t = e.changedTouches && e.changedTouches[0];
        /* 被系统抢走的触摸（`touchcancel`）一律不提交。
         *
         * 换成捕获阶段以后，我们会收到更多本来被别的处理器吃掉的事件，
         * 其中就包括"从边缘起手、中途被系统返回手势接管"的那一类：
         * 它照样会送来 changedTouches，位置甚至还划过了门槛 ——
         * 但它不是用户想开这一页，用户想的是返回。
         * 认事件类型，别认距离：cancel 就弹回去，只有真正的 touchend 才算数。
         * 有了这一条，"起手点离屏幕边太近就干脆不认"那种按坐标设的守卫就不需要了。 */
        const cancelled = e.type === 'touchcancel';

        if (!t) {
            // 没有触点信息（touchcancel 的常见形态）：一律收回，别留半开的抽屉
            if (wasMode === 'opening') closeFileDrawer({ viaDrag: true });
            else if (wasMode === 'closing') { void openFileDrawer({ viaDrag: true }); }
            return;
        }

        const speed = speedOf();
        const w = panelW || pageWidth();

        if (wasMode === 'opening') {
            const moved = sx - t.clientX;                 // 往左走了多少
            const fast = t.clientX < sx && speed >= FLING_SPEED && moved >= FLING_MIN_PX;
            const shouldOpen = !cancelled && axis === 'x' && (moved >= w * OPEN_RATIO || moved >= OPEN_PX || fast);
            if (shouldOpen) {
                isOpen = true;
                void openFileDrawer({ viaDrag: true });
            } else {
                // 没到门槛：缩回屏外，主界面也回位
                const W = refs;
                /* 位置一律经过 pushMain：goPage 从 curOffset 起算，
                 * 绕开记账就会从"手指松开时的位置"去算下一次翻页。 */
                pushMain(0, false, 240);
                setTimeout(() => {
                    if (isOpen) return;
                    for (const el of pushing) el.style.transition = '';
                    pushing = [];
                    releaseLayer();      // 没划够，吸回屏外了，合成层也撤掉
                    /* 这一页只是"划了一半又松开"，从来没真正打开过，
                     * 却已经在 DOM 里建好了。留着就是一块常驻的整屏元素，摘掉。 */
                    if (W) destroyPanel(W);
                    排收工(0);           // 还是停在对话流：另外两页过一会儿再睡
                }, 260);
            }
            return;
        }

        if (wasMode === 'closing') {
            const dx = t.clientX - sx;                    // 右正左负
            const toLeft = dx < 0;
            const moved = Math.abs(dx);
            const fast = ((toLeft && t.clientX < sx) || (!toLeft && t.clientX > sx))
                && speed >= FLING_SPEED && moved >= FLING_MIN_PX;
            const pass = !cancelled && axis === 'x' && (moved >= w * OPEN_RATIO || moved >= OPEN_PX || fast);
            if (pass && toLeft && OFAI.filePreviewOpen) {
                /* 往左翻到预览页。这里**不**给 pager 写过渡：
                 * goPage 会从手指停的位置开始滑，写死 −2w 会瞬跳一屏。 */
                openPreviewPage({ viaDrag: true });
            } else if (pass && !toLeft) {
                isOpen = false;
                closeFileDrawer({ viaDrag: true });
            } else {
                // 没划够：吸回文件页（往左吸回来时也是回这一页，不是回对话流）
                pushMain(-w, false, 240);   // 同上：位置一律经过 pushMain
                setTimeout(() => {
                    for (const el of pushing) el.style.transition = '';
                    releaseLayer();
                    }, 260);
            }
        }
    };

    /* 四个监听必须走**捕获阶段**，和会话管理器逐字一致。
     *
     * 这不是风格问题，是能不能用的问题。上一版这里只写了 `{ passive: true }`，
     * 也就是默认的冒泡阶段 —— 只要页面里任何一处对触摸事件调了 stopPropagation()，
     * 事件就再也冒不到 window，这四个回调一次都不会跑，界面表现就是"完全没反应"。
     *
     * 会话管理器一直用 capture，所以同样的情况下它照常工作 ——
     * 这正是用户看到的那件怪事：从左往右能开，从右往左怎么划都不行。
     *
     * 实测（在 body 上挂一个 stopPropagation 的触摸监听，再用真实触摸划一次）：
     *   冒泡阶段 window 收到 touchstart 0 次 / touchmove 0 次 → 文件页打不开
     *   捕获阶段 window 收到 touchstart 1 次 / touchmove 12 次 → 正常
     *
     * 捕获阶段还有一个附带好处：手指按下的第一刻就能定性，
     * 不必等事件穿过整棵组件树，起手反应更快。 */
    window.addEventListener('touchstart', onStart, { passive: true, capture: true });
    window.addEventListener('touchmove', onMove, { passive: true, capture: true });
    window.addEventListener('touchend', onEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onEnd, { passive: true, capture: true });
    // 转屏 / 改窗口大小：宽度变了，开着的抽屉要重新对位
    window.addEventListener('resize', () => {
        if (!isOpen && !onPv) return;
        /* 宽度变了要按**现在这一页**重新摆位：预览开着时是第 2 页，
         * 写死 -w 会把正在看的预览页在转屏的一瞬间换成文件列表。 */
        pushMain(pageOffsetPx(onPv ? 2 : 1));
    });
    /* 空闲预热一次：等页面空下来先把面板和翻页容器建好。
     * 侧栏这时可能还没挂上（返回 false），那就等下面那条"第一次触摸"再建 —— 两条路都通。 */
    const 预热 = () => { primeFileDrawer(); };
    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(预热, { timeout: 4000 });
    } else {
        setTimeout(预热, 1500);
    }
    /* 第一次触摸就预建：用户往往先点一下再翻页，而空闲回调多半早在侧栏挂上之前就跑完了
     * （侧栏是后来才开的），那时 prime 会返回 false。这条一直留着，直到真的建成一次为止 ——
     * 建好之后每次触摸只是走一次 `isConnected` 判断。 */
    const 首次触摸 = () => {
        if (primeFileDrawer()) window.removeEventListener('touchstart', 首次触摸, true);
    };
    window.addEventListener('touchstart', 首次触摸, { passive: true, capture: true });
    return true;
}

/* ── 预览页的手势：往右翻回文件列表 ──────────────────────────────────────── */

/* "返回文件列表"这件事的实现在 file-preview.js（它才知道怎么收预览壳）。
 * 这里反过来 import 会成环（file-preview 已经 import 了本文件），所以登记一个回调。 */
let previewBackHandler = null;
export function setPreviewBackHandler(fn) {
    previewBackHandler = typeof fn === 'function' ? fn : null;
}

let pvInstalled = false;

/**
 * 从手指落点往上找"真正能横向滚"的那一层，找不到返回 null。
 *
 * 为什么按计算样式 + 真实溢出来判，而不是记死 `.ofai-fpv-scroll`：
 * 预览里的内容有四类（不折行代码、折行代码、md 正文、图片条），能横滚的层各不相同，
 * 将来还会加新的。溢出量用 `scrollWidth > clientWidth + 1` 卡一下 ——
 * 只写了 `overflow-x:auto` 但内容没溢出的层不算，否则整个内容区都会被当成横滚区。
 */
export function findHScroller(node) {
    let el = node;
    while (el && el !== document.body && el !== document.documentElement) {
        const st = getComputedStyle(el);
        const ox = st.overflowX;
        if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1) return el;
        el = el.parentElement;
    }
    return null;
}

/**
 * 装"预览页 → 文件列表"的右划手势。
 *
 * 为什么单独一个安装器、而不是塞进 installSwipeToOpenFiles：
 * 那个函数的一整套判据（预热、建面板、managerVisible、ofaiMainOpen）全是"从对话流起手"的前提，
 * 在预览页上一条都不成立。分开之后两边各管一页、判据只有一个 `onPv`，
 * 谁也不会在下一次改动里悄悄抢到对方的手势。灵敏度四个数照抄文件页那一套，手感一致。
 */
export function installSwipePreview() {
    if (pvInstalled) return false;
    pvInstalled = true;

    /* 跟文件页那一套**逐字一致**的门槛：翻页的手感不该因为"往哪个方向"而变。
     * 那几个数原本是 installSwipeToOpenFiles 里的局部常量，这里是同一个词的同一份值。 */
    const OPEN_RATIO = 0.14;
    const OPEN_PX = 56;
    const AXIS_LOCK_PX = 10;

    let sx = 0; let sy = 0; let axis = '';
    let tracking = false;
    let w = 0;

    /* 手指底下那个"能横向滚的东西"（没有就是 null）。预览里最典型的是
     * `.ofai-fpv-scroll`：不折行时一行能比屏幕宽四倍 —— 那种情况下往右划是
     * "把内容滚回去"，不是"回文件列表"。判据看计算样式 + 真实溢出，不看类名。 */
    let 横滚 = null;
    /* 这一次触摸是不是已经由我们接管（接管之后内容区不再滚，页面跟着手指走）。 */
    let 接管 = false;
    /* 接管发生在"手指已经走了多少 px"那一刻：阈值与位移都从这里算起。 */
    let 接管起点 = 0;
    /* 内容已经在最左边时也得先走这么多才算"要翻页"，
     * 否则轻轻蹭一下整页就翻走，用户会觉得自己点错了。 */
    const 接管余量 = 12;
    /* 跟手位移交给平滑器：事件回调只记坐标，真正写样式是每帧一次。
     * 文件页那条链早就这么干了，这里原来还是"来一个事件写一次 transform" ——
     * 采样密的时候一帧要写好几遍同一个属性，纯属浪费主线程。 */
    let 平滑 = null;

    const BLOCK = 'input,textarea,select,[contenteditable=""],[contenteditable="true"]';

    const onStart = (e) => {
        if (!isMobileLayout() || !onPv) return;
        const t = e.touches && e.touches[0];
        if (!t) return;
        axis = '';
        if (isOwnedGestureTarget(t.target)) { tracking = false; return; }
        /* 在输入框上起手让开：预览里有"改名 / 搜索 / 跳行"这类输入，
         * 那些地方横划是选文字，不是翻页。 */
        if (t.target && t.target.closest && t.target.closest(BLOCK)) { tracking = false; return; }
        sx = t.clientX; sy = t.clientY;
        w = pageWidth();
        /* 每一下触摸都重新问一次"这底下能不能横滚"：预览里 md、代码、图片三种
         * 内容可横滚的层各不相同，起手那一刻问最准。 */
        横滚 = findHScroller(t.target);
        接管 = false;
        接管起点 = 0;
        tracking = true;
        /* 可能会有两页同时在屏幕上（拖动时），先把三屏都唤回来画。 */
        showAllPages();
        if (!平滑) 平滑 = createDragSmoother({ apply: (v) => pushMain(-2 * w + v, true), min: 0, max: Infinity });
    };

    const onMove = (e) => {
        if (!tracking) return;
        const t = e.touches && e.touches[0];
        if (!t) return;
        if (e.touches && e.touches.length > 1) { axis = 'y'; return; }
        const dx = t.clientX - sx;
        const dy = Math.abs(t.clientY - sy);
        if (axis === '') {
            if (Math.max(Math.abs(dx), dy) >= AXIS_LOCK_PX) {
                const adx = Math.abs(dx);
                if (adx > dy * 1.1) axis = 'x';
                else if (dy > adx * 1.1) axis = 'y';
            }
        }
        if (axis !== 'x') return;
        /* 往左：那是"看右边的内容"，永远归内容自己（翻页从来没抢过这个方向）。
         * 已经接管过又往回拉，就把这一页放回原位、把控制权还给内容。 */
        if (dx <= 0) {
            if (接管) {
                接管 = false; 接管起点 = 0;
                if (平滑) 平滑.stop();
                pushMain(-2 * w, true);
            }
            return;
        }
        if (!接管) {
            /* 内容还没滚到最左：这一下是"把内容滚回去"，不能翻页 —— 这就是用户报的那个误操作。
             * 让浏览器自己滚（我们的监听是 passive），等它滚到 0 再说。 */
            if (横滚 && 横滚.scrollLeft > 0.5) return;
            /* 已经在最左：还要再走一点才算"要翻页"，避免手抖。 */
            if (dx < 接管余量) return;
            接管 = true;
            接管起点 = dx;
        }
        /* 只把坐标递给平滑器，它每帧写一次样式（不在这里碰 DOM）。 */
        if (平滑) {
            const 目标 = Math.min(w, dx - 接管起点);
            if (!平滑.isRunning()) 平滑.start(目标);
            else 平滑.feed(目标, e.timeStamp || performance.now());
        } else {
            pushMain(-2 * w + Math.min(w, dx - 接管起点), true);
        }
    };

    const onEnd = (e) => {
        if (!tracking) return;
        tracking = false;
        const t = e.changedTouches && e.changedTouches[0];
        const cancelled = e.type === 'touchcancel';
        const dx = t ? t.clientX - sx : 0;
        /* 只算"接管之后"走过的那一段：内容区滚了 200px 之后才接管的话，
         * 那 200px 是内容的位移，不该算进翻页的行程里。 */
        const 行程 = 接管 ? dx - 接管起点 : 0;
        /* 松手第一步：把画出来的位置一步对齐到手指最后的位置（平滑器会落后几毫秒）。 */
        if (平滑) 平滑.flush(Math.max(0, Math.min(w, 行程)));
        const pass = !cancelled && axis === 'x' && 接管 && 行程 >= Math.min(w * OPEN_RATIO, OPEN_PX);
        if (pass) {
            /* 收掉预览壳 + 翻回文件页都交给 file-preview 那边。
             * 顺序是"先翻、翻完再收壳"：立刻收会让 240ms 的滑动过程变成翻到一页空白。 */
            if (previewBackHandler) {
                try { previewBackHandler(); return; } catch { /* 收壳抛了就走下面的兜底 */ }
            }
            /* 兜底：回调没登记上（模块是环状依赖，静态 import 在那一刻可能还没就位），
             * 现 import 一份再收 —— 这条路在真机上不一定用得上，但没有它，
             * 手势会把用户送到文件列表页，却把预览壳留在第三页亮着。 */
            closePreviewPage({
                onDone: () => {
                    /* 走标签层的"关这一块"：它会连标签一起收掉。
                     * 只调 closeFilePreview() 是不够的 —— 显示与否由标签层判。 */
                    void import('./overlay-tabs.js')
                        .then((M) => { try { M.requestOverlayClose('file'); } catch { /* 已经关了 */ } })
                        .catch(() => { });
                },
            });
            return;
        }
        // 没划够：吸回预览页
        goPage(2, { viaDrag: true });
    };

    window.addEventListener('touchstart', onStart, { passive: true, capture: true });
    window.addEventListener('touchmove', onMove, { passive: true, capture: true });
    window.addEventListener('touchend', onEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', onEnd, { passive: true, capture: true });
    return true;
}
