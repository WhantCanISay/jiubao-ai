import { $, isMobileLayout, onSidebarToggle, setAfterLayout } from './dom.js';
import { OFAI } from '../src/state.js';
import { overlayEscapeSuppressed, shellLocalEscape } from './overlay-tabs.js';

// ── 悬浮窗外壳（子 agent 面板 / 文件预览共用）────────────────────────────
//
// 原先这套壳只长在 agent-panel.js 里：DOM 结构写死 id、几何计算（停靠 / 弹出到侧栏左边）
// 也写死那个 id。文件预览要复用同一套观感（scrim / panel / head / actions / conv + popout），
// 所以把"壳"抽出来 —— **CSS 类名和 DOM 结构与原来一模一样**，子 agent 那边只是换成走这里创建。
// 不这么做的话就会长出第二个模态，两个壳的样式和定位逻辑各写一遍，必然越走越歪。

const MIN_POPOUT_LEFT = 360;
const NARROW_MQ = '(max-width: 768px)';
// 模态态的门槛：只按宽度（窄屏仍旧走『侧栏内部整块替换』）。
// 为什么不带 pointer:fine —— 无头浏览器 / 部分环境里它报 none，会把整条模态静默关掉。
// 1000px 是"放得下 min(1120px, 94vw) 那张卡片、四周还能留出空白"的下限。
const MODAL_MQ = '(min-width: 1000px)';
const REGISTRY = new Set();      // 参与布局同步的 overlay
let layoutWatchBound = false;
let layoutRaf = 0;
let soloUnderlay = null;
// 侧栏的 transform 过渡是 0.3s。solo 进出这一段不抢着改宽度：浮层先挂到侧栏下面的
// underlay 父层里，由真实、不透明的侧栏/文件列在合成层移动时自然遮住右半部分。
const SOLO_HANDOFF_MS = 340;
let soloHoldOpen = false;   // 点球开回侧栏：等侧栏/文件列走到位再恢复窗口/停靠布局
let soloMotion = false;     // 进/出过渡期间高档也不许抬到侧栏上面，否则失去遮挡会露缝
let soloMotionTimer = 0;

function currentSidebarWidth() {
    const sidebar = $('ofai-sidebar');
    if (sidebar && sidebar.style.width) {
        const n = parseFloat(sidebar.style.width);
        if (n > 0) return n;
    }
    const stored = Number(OFAI.sidebarWidth);
    return stored > 0 ? stored : 440;
}

function leftoverLeftOfSidebar() {
    if (!OFAI.sidebarOpen) return 0;
    if (window.matchMedia(NARROW_MQ).matches) return 0;
    return Math.max(0, Math.round(window.innerWidth - currentSidebarWidth()));
}

function canPopoutLeft() {
    if (!OFAI.sidebarOpen) return false;
    if (window.matchMedia(NARROW_MQ).matches) return false;
    if (leftoverLeftOfSidebar() < MIN_POPOUT_LEFT) return false;
    if (currentSidebarWidth() >= window.innerWidth - 16) return false;
    return true;
}

function clearOverlayGeom(overlay) {
    if (!overlay) return;
    overlay.style.top = '';
    overlay.style.left = '';
    overlay.style.right = '';
    overlay.style.bottom = '';
    overlay.style.width = '';
    overlay.style.height = '';
}

/** 把 overlay 停靠回侧栏内部的 host 里（顺带保住里面那个滚动容器的位置）。 */
function reparentOverlay(overlay, parent, scrollSel) {
    if (!overlay || !parent || overlay.parentNode === parent) return;
    const sc = scrollSel ? overlay.querySelector(scrollSel) : null;
    const top = sc ? sc.scrollTop : 0;
    parent.appendChild(overlay);
    if (sc) sc.scrollTop = top;
}

/**
 * 注册一个 overlay 参与"停靠 / 弹出"的布局同步。
 * opts: { overlay, isOpen(), scrollSel, hostId, sidebarId, modalOnDesktop, modalWhen, modelessWhen }
 *
 * 两种"要不要模态"的说法：
 *   · `modalOnDesktop: true` —— 死规矩：电脑端永远是模态窗（子 agent 这块就是）；
 *   · `modalWhen: () => bool` —— 活的：每次算布局现问一次。文件预览用这个，
 *     因为它的"浮动 / 停靠"是用户点组操作里那颗按钮切的（dockview 的 Float / Dock 那一对），
 *     切完调一次 syncOverlayLayouts() 就位。
 *   · `modelessWhen: () => bool` —— 活的非模态浮窗：可拖可缩、不锁底层页面、不铺遮罩。
 *     文件预览浮起用这一档；子 agent 仍由 modalOnDesktop / modalWhen 走原来的模态档。
 */
export function registerOverlayLayout({ overlay, isOpen, scrollSel = '', hostId = 'ofai-conv-host', sidebarId = 'ofai-sidebar', modalOnDesktop = false, modalWhen = null, modelessWhen = null }) {
    if (!overlay) return;
    const entry = { overlay, isOpen, scrollSel, hostId, sidebarId, modalOnDesktop, modalWhen, modelessWhen };
    REGISTRY.add(entry);
    bindLayoutWatch();
    applyOne(entry);
    syncSoloClass();
    if (syncEdgeGeometry()) wakeEdgeFollow();
}

/**
 * 桌面收起侧栏时，当前打开的共用浮层（文件预览 / 子 agent 等）不跟着消失，
 * 而是转成独占整个视口的 solo 态。只改这一个仍在显示的壳；其它隐藏标签、
 * 已关视图不受影响。悬浮球的提层也只看 body 上这一个类，侧栏/文件列表的原层级不动。
 */
function syncSoloClass() {
    let solo = false;
    let top = false;
    for (const entry of REGISTRY) {
        const ov = entry.overlay;
        if (ov && ov.isConnected && ov.classList.contains('ofai-agent-overlay-solo') && !ov.hidden) {
            solo = true;
            if (ov.classList.contains('ofai-agent-overlay-solo-top')) top = true;
        }
    }
    document.body.classList.toggle('ofai-solo-overlay', solo);
    document.body.classList.toggle('ofai-solo-overlay-top', solo && top);
    document.body.classList.toggle('ofai-solo-overlay-motion', solo && soloMotion);
    if (!solo && soloUnderlay) {
        try { soloUnderlay.remove(); } catch { /* ignore */ }
        soloUnderlay = null;
    }
}

function ensureSoloUnderlay() {
    if (soloUnderlay && soloUnderlay.isConnected) return soloUnderlay;
    soloUnderlay = document.getElementById('ofai-solo-underlay');
    if (!soloUnderlay) {
        soloUnderlay = document.createElement('div');
        soloUnderlay.id = 'ofai-solo-underlay';
        soloUnderlay.dataset.ofaiOverlayLayer = 'under-sidebar';
        document.body.appendChild(soloUnderlay);
    }
    return soloUnderlay;
}

function finishSoloMotion() {
    if (soloMotionTimer) { clearTimeout(soloMotionTimer); soloMotionTimer = 0; }
    soloHoldOpen = false;
    soloMotion = false;
    syncOverlayLayouts();
}

function armSoloMotion() {
    if (soloMotionTimer) clearTimeout(soloMotionTimer);
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    soloMotionTimer = setTimeout(finishSoloMotion, reduce ? 0 : SOLO_HANDOFF_MS);
}

// ── 非窗口浮层的右边跟随 ───────────────────────────────────────────────────
//
// popout（侧栏左边的整高面板）不是浮动小窗：它的右边就是“工作区文件列表的左缘；
// 文件列表不在时就退到侧栏左缘”。（solo 已改用侧栏下面的父层遮挡，不再跑这段。）
// 文件列自己是用 Web Animations 的 transform 滑入/滑出的，侧栏也有 transform
// 过渡，所以在类名切换时写死一次 calc(...) 会领先/落后于真实边缘。这里不给
// 浮层另设 transition/easing，也不倒放别人的动画：每个绘制帧读那两条真实边
// 当前的 getBoundingClientRect().left，直接写成本帧右缘宽度。谁在动、怎么动
// （打开、关闭、中途折返、拖侧栏宽、开回侧栏），它都只是同一帧的同一条线。
//
// 只有至少一块 popout 浮层实际在屏上时才跑 rAF；退出这些形态立即摘类、
// 清变量，原窗口/停靠几何与所有层级规则原样接管。
let edgeFollowRaf = 0;
const EDGE_LAST_WIDTH = new WeakMap();

function followBoundaryLeft() {
    const sidebar = $('ofai-sidebar');
    const filePanel = $('ofai-file-panel');
    if (sidebar && filePanel
        && (filePanel.classList.contains('ofai-filecol') || filePanel.classList.contains('ofai-filecol-leaving'))) {
        const r = filePanel.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) return Math.max(0, r.left);
    }
    if (sidebar) return Math.max(0, sidebar.getBoundingClientRect().left);
    return Math.max(0, Number(window.innerWidth) || 0);
}

function isEdgeFollowing(overlay) {
    if (!overlay || !overlay.isConnected || overlay.hidden || !overlay.classList.contains('ofai-open')) return false;
    const layout = overlay.dataset.ofaiLayout;
    if (layout !== 'popout') return false;
    // 极窄桌面下文件预览会变成带遮罩的整屏模态卡片（ofai-fpv-modal），那是窗口态，
    // 继续由原 narrow 规则铺满，不参与“非窗口全高浮层”的边跟随。
    if (overlay.classList.contains('ofai-fpv-modal') && document.body.classList.contains('ofai-filecol-narrow')) return false;
    return true;
}

function syncEdgeGeometry() {
    let active = false;
    let boundary = null;
    for (const entry of REGISTRY) {
        const overlay = entry.overlay;
        if (!overlay) continue;
        if (isEdgeFollowing(overlay)) {
            active = true;
            if (boundary === null) boundary = followBoundaryLeft();
            overlay.classList.add('ofai-overlay-edge-follow');
            const width = boundary.toFixed(3) + 'px';
            // 停住时不在每帧重复写同一个值；只有右缘真的动了才更新变量。
            if (EDGE_LAST_WIDTH.get(overlay) !== width) {
                overlay.style.setProperty('--ofai-overlay-edge-w', width);
                EDGE_LAST_WIDTH.set(overlay, width);
            }
        } else {
            if (overlay.classList.contains('ofai-overlay-edge-follow')) overlay.classList.remove('ofai-overlay-edge-follow');
            if (overlay.style.getPropertyValue('--ofai-overlay-edge-w')) {
                overlay.style.removeProperty('--ofai-overlay-edge-w');
                EDGE_LAST_WIDTH.delete(overlay);
            }
        }
    }
    return active;
}

function edgeFollowTick() {
    edgeFollowRaf = 0;
    if (!syncEdgeGeometry()) return;
    edgeFollowRaf = requestAnimationFrame(edgeFollowTick);
}

function wakeEdgeFollow() {
    if (edgeFollowRaf || typeof requestAnimationFrame !== 'function') return;
    edgeFollowRaf = requestAnimationFrame(edgeFollowTick);
}

// ── 布局旁听 ───────────────────────────────────────────────────────────────
// 浮动窗那套（ui/float-window.js）要知道"这块面板现在是不是模态态"，但它不该反过来被
// 这个壳依赖：壳只管算布局，旁听者自己决定要不要动手。所以做成一个登记表，
// 每次算完挨个喊一声 —— 旁听者抛错也不许把布局带崩。
const LAYOUT_HOOKS = new Set();

/** 登记一个旁听者：fn(overlay, layout)，layout ∈ 'modal' | 'modeless' | 'popout' | 'dock' | 'closed'。 */
export function onOverlayLayout(fn) {
    if (typeof fn === 'function') LAYOUT_HOOKS.add(fn);
}

function notifyLayout(overlay, layout) {
    LAYOUT_HOOKS.forEach((fn) => {
        try { fn(overlay, layout); } catch { /* 旁听者出错不能影响布局本身 */ }
    });
}

function applyOne(entry) {
    const { overlay, isOpen, scrollSel, hostId, sidebarId, modalOnDesktop, modalWhen, modelessWhen } = entry;
    if (!overlay || !overlay.isConnected) return;
    /* hostId 可以是**函数**：手机端文件预览的停靠点不是 .ofai-conv-host，而是翻页容器里
     * 的第三页（见 file-drawer.js 的 ensurePreviewPage）。而"是手机还是电脑"是随时能变的
     * （转屏、改窗口宽），所以这里每次算布局现问一次，跟 modalWhen 同一套思路。 */
    const host = typeof hostId === 'function' ? hostId() : $(hostId);
    const sidebar = $(sidebarId);

    const open = !!isOpen();
    const desktop = !isMobileLayout();
    // 开回侧栏的过渡里，原本就在显示的那块 solo 先留在 underlay 父层里跟到终点，
    // 不能因为 OFAI.sidebarOpen 先变 true 就抢先复位成窗口，那会在侧栏移动中露出接缝。
    const keepSoloOpenHandoff = !!(soloHoldOpen && desktop && overlay.classList.contains('ofai-agent-overlay-solo'));
    const solo = !!(open && desktop && (!OFAI.sidebarOpen || keepSoloOpenHandoff));
    const visible = !!(open && (OFAI.sidebarOpen || solo));
    overlay.classList.toggle('ofai-open', visible);
    overlay.toggleAttribute('hidden', !visible);
    overlay.classList.toggle('ofai-agent-overlay-solo', solo);
    // 模态窗在普通态本来就压在引用/设置/确认之上，solo 沿用这一高档；文件预览这种
    // 非模态阅读窗保持普通 3270 档，不能借 solo 偷偷盖住确认框等其它对话界面。
    const wantsModal = typeof modalWhen === 'function' ? !!modalWhen() : !!modalOnDesktop;
    const wideEnough = !!window.matchMedia(MODAL_MQ).matches;
    overlay.classList.toggle('ofai-agent-overlay-solo-top', !!(solo && wantsModal && wideEnough));
    if (!visible) notifyLayout(overlay, 'closed');

    // 电脑端把侧栏藏起来，但文件预览 / 子 agent 这些已经打开的界面还在：
    // 不跟着 ofai-open 一起消失，也不再自己逐帧追边。把壳放进 underlay 固定父层：
    //   body
    //    ├─ #ofai-solo-underlay (fixed inset0, z 3098；高档静止时3370) → 全视口 solo 壳
    //    └─ #ofai-sidebar       (fixed z3100, transform 滑动) → 不透明背景 + 子文件列
    // 侧栏/文件列在合成层走到哪就遮到哪，solo 的可见右缘天然与它们同一帧，无需 JS 重写宽度。
    // solo 只借用现有壳和内容；关闭浮层 / 重新打开侧栏时，原来的 dock/popout/
    // modal/modeless 会由下面同一套逻辑恢复，浮窗保存的几何与模式不被 solo 覆盖。
    if (solo) {
        overlay.classList.remove('ofai-agent-overlay-popout', 'ofai-agent-overlay-modal', 'ofai-agent-overlay-modeless');
        overlay.dataset.ofaiLayout = 'solo';
        const underlay = ensureSoloUnderlay();
        if (overlay.parentNode !== underlay) reparentOverlay(overlay, underlay, scrollSel);
        clearOverlayGeom(overlay);
        notifyLayout(overlay, 'solo');
        return;
    }

    // ── 模态态（电脑端）：铺满视口的是 scrim，窗口本体是居中定宽高的卡片 ──
    // 用户口径：「电脑端不应是这样，而应该是一个单独的模态窗」。
    // 不这么做的话走的就是下面 popout 那套：宽 = 视口 − 侧栏宽、上下贴边，
    // 左侧整块屏幕被糊满，看起来像换了一页而不是开了一个窗。
    const modal = !!(wantsModal && visible && wideEnough);
    const modeless = !modal && !!(typeof modelessWhen === 'function' && modelessWhen() && visible && wideEnough);
    overlay.classList.toggle('ofai-agent-overlay-modal', modal);
    overlay.classList.toggle('ofai-agent-overlay-modeless', modeless);
    if (modal) {
        overlay.classList.remove('ofai-agent-overlay-popout');
        overlay.dataset.ofaiLayout = 'modal';
        // 挂到 body：fixed 定位不能待在会被 transform / filter 影响的祖先里
        //（侧栏那边有没有这类祖先不该由这里去赌，body 最保险）。
        if (overlay.parentNode !== document.body) reparentOverlay(overlay, document.body, scrollSel);
        // 几何全交给 CSS（.ofai-agent-overlay-modal 那几条）：这里必须清掉内联值，
        // 否则会留着上一轮 popout 写下的 width / left / top。
        // （浮动窗自己的几何写在**面板**上，不受这里 clearOverlayGeom 影响。）
        clearOverlayGeom(overlay);
        notifyLayout(overlay, 'modal');
        return;
    }

    // ── 非模态浮窗（电脑端宽屏）：同样 fixed 挂 body、可拖动缩放，但不铺 scrim、不拦窗外点击 ──
    // 几何仍归 float-window：它存 left/top/width/height；默认值由 CSS 给（贴左上的紧凑阅读窗）。
    if (modeless) {
        overlay.classList.remove('ofai-agent-overlay-popout');
        overlay.dataset.ofaiLayout = 'modeless';
        if (overlay.parentNode !== document.body) reparentOverlay(overlay, document.body, scrollSel);
        clearOverlayGeom(overlay);
        notifyLayout(overlay, 'modeless');
        return;
    }

    const popout = visible && canPopoutLeft();
    overlay.classList.toggle('ofai-agent-overlay-popout', popout);
    overlay.dataset.ofaiLayout = popout ? 'popout' : 'dock';

    if (popout) {
        const leftover = leftoverLeftOfSidebar();
        const parent = (sidebar && sidebar.parentNode) || document.body;
        if (overlay.parentNode !== parent || (sidebar && overlay.nextElementSibling !== sidebar)) {
            const sc = scrollSel ? overlay.querySelector(scrollSel) : null;
            const top = sc ? sc.scrollTop : 0;
            parent.insertBefore(overlay, sidebar || null);
            if (sc) sc.scrollTop = top;
        }
        overlay.style.top = '0';
        overlay.style.left = '0';
        overlay.style.bottom = '0';
        overlay.style.width = leftover + 'px';
        overlay.style.right = '';
        overlay.style.height = '';
        notifyLayout(overlay, 'popout');
        return;
    }

    if (host) reparentOverlay(overlay, host, scrollSel);
    clearOverlayGeom(overlay);
    notifyLayout(overlay, 'dock');
    // 这里**不再**按标签栏高度给 overlay 让位：标签栏现在是面板**自己内部**的一行
    // （插在 .ofai-agent-overlay-panel 的 head 与 -conv 之间，见 ui/overlay-tabs.js 顶部），
    // 它在面板的纵向 flex 流里，内容区自然被挤下去 —— 不需要、也不该再从外面推 overlay 的 top
    // （那样会在面板顶上凭空留一条空白）。原来那个 applyTabBarOffset 因此整个删掉了。
}

/** 重新算一次所有已注册 overlay 的停靠 / 弹出。 */
export function syncOverlayLayouts() {
    REGISTRY.forEach(applyOne);
    syncSoloClass();
    if (syncEdgeGeometry()) wakeEdgeFollow();
}

/**
 * 按 kind（= 壳在 registerOverlayTab 里报的那个 kind）找回"这个视图的壳"，
 * 并把它的 Esc 回调原样交出去 —— 关掉当前视图的唯一入口在标签层，
 * 但"关掉这个面板"这件事的实现仍然归各面板自己（回调是它们挂上来的）。
 * 找不到就返回 null：宁可这次 Esc 什么都不做，也不要在这里猜一个别的面板去关。
 */
export function activeShellOf(kind) {
    const k = String(kind || '');
    if (!k) return null;
    const el = document.querySelector('.ofai-agent-overlay[data-ofai-escape-shell="' + cssEscapeAttr(k) + '"]');
    if (!el || typeof el.__ofaiOnEscape !== 'function') return null;
    return { overlay: el, onEscape: el.__ofaiOnEscape };
}

/** 属性选择器里要用的转义（kind 里可能有引号 / 反斜杠）。 */
function cssEscapeAttr(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}

function bindLayoutWatch() {
    if (layoutWatchBound) return;
    layoutWatchBound = true;
    const schedule = () => {
        if (layoutRaf) return;
        layoutRaf = requestAnimationFrame(() => {
            layoutRaf = 0;
            syncOverlayLayouts();
        });
    };
    window.addEventListener('resize', schedule);
    // 必须同步算一次：点最小化那一拍就转 solo，不能让内容在等 rAF 的空档先被藏掉。
    // 开回时若有一块 solo 正在屏上，先保它 0.34s：主线程再忙，宽度/位置也不再由 rAF
    // 追，遮挡由侧栏自己的合成动画完成；过渡结束才一次性恢复它的原窗口/停靠布局。
    onSidebarToggle((open) => {
        if (open) {
            const hadSolo = [...REGISTRY].some((entry) => entry.overlay
                && entry.overlay.classList.contains('ofai-agent-overlay-solo')
                && !entry.overlay.hidden);
            if (hadSolo) {
                soloHoldOpen = true;
                soloMotion = true;
                armSoloMotion();
            }
        } else {
            soloHoldOpen = false;
            soloMotion = true;
            armSoloMotion();
        }
        syncOverlayLayouts();
    });
    setAfterLayout(schedule);
}

/**
 * 建壳（或复用已存在的同 id 壳）。返回 { overlay, panel, title, meta, actions, body }。
 * 结构与类名与原来的子 agent 壳一致。
 * kind 是"这个壳属于哪个视图"（跟 registerOverlayTab 报的同一个词）—— 只用来给 Esc 分发认门，
 * 不参与 DOM 结构。
 */
export function mountOverlayShell({ id, host, kind = '', onScrim, onEscape }) {
    let overlay = $(id);
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = id;
        overlay.className = 'ofai-agent-overlay ofai-root';
        overlay.innerHTML = ''
            + '<div class="ofai-agent-overlay-scrim" data-ofai-collapse="1"></div>'
            + '<div class="ofai-agent-overlay-panel">'
            + '<div class="ofai-agent-overlay-head">'
            + '<div class="ofai-agent-overlay-title"></div>'
            + '<div class="ofai-agent-overlay-meta"></div>'
            + '<div class="ofai-agent-overlay-actions"></div>'
            + '</div>'
            + '<div class="ofai-conv ofai-agent-overlay-conv" id="' + id + '-conv"></div>'
            + '</div>';
        if (!host || typeof host.appendChild !== 'function') throw new Error('挂载点不可用：' + String(id));
        host.appendChild(overlay);
        overlay.querySelector('.ofai-agent-overlay-scrim')?.addEventListener('click', () => {
            if (typeof onScrim === 'function') onScrim();
        });
        // Esc 的"关掉这个面板"回调**存在壳自己身上**，由标签层那**一处** document 监听统一调用
        // （见 overlay-tabs.js 的 bindLayer）。
        // 为什么不再每个壳各挂一个 document 监听：两个壳都挂的话，一次 Esc 会两处回调都跑到 ——
        // 两个面板一起被关掉。收成一处之后这个 bug 从结构上就不存在了，各面板也不必再加
        // "我现在是不是当前那一个"的守卫（那种守卫在标签句柄对不上时会把 Esc 变成空操作）。
        if (typeof onEscape === 'function' && shellLocalEscape()) {
            // 反向控制档（?break=escfiresboth）专用：忠实装回"每个壳各挂一个 document 监听"的旧世界，
            // 用来证明"一次 Esc 只关一个"那条断言真的在盯这件事。生产代码永远走不到这里。
            // 必须是**捕获**阶段（第三个参数 true）：护盾在酒保根节点上做的是冒泡阶段
            // stopPropagation，冒泡阶段的 document 监听就再也收不到键盘事件 ——
            // 焦点在壳里时按 Esc 会关不掉面板。捕获阶段跑在护盾之前，不受影响。
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape') return;
                // 测试台摆状态期间让开：反向档里"打开视图"这条路会顺手触发这个分支，
                // 状态还没摆好就先被自己关掉了（见 overlayTabsEscapeSuppress）。
                if (overlayEscapeSuppressed()) return;
                if (e.target && e.target.closest && e.target.closest('.ofai-input-box, .ofai-settings-modal, .ofai-ask-host')) return;
                onEscape();
            }, true);
        }
        // 标记"这个壳参与 Esc 分发"，值是它的 kind：标签层靠它按当前视图找回对应的壳
        // （见 activeShellOf）。没登记 kind 的壳拿不到 Esc 分发 —— 那是显式的"我不参与"。
        if (kind) overlay.dataset.ofaiEscapeShell = String(kind);
        overlay.__ofaiOnEscape = typeof onEscape === 'function' ? onEscape : null;
    } else if (typeof onEscape === 'function') {
        overlay.__ofaiOnEscape = onEscape;
    }
    overlay.classList.add('ofai-root');
    return {
        overlay,
        panel: overlay.querySelector('.ofai-agent-overlay-panel'),
        title: overlay.querySelector('.ofai-agent-overlay-title'),
        meta: overlay.querySelector('.ofai-agent-overlay-meta'),
        actions: overlay.querySelector('.ofai-agent-overlay-actions'),
        body: overlay.querySelector('#' + id + '-conv'),
    };
}

/** 侧栏里那块"壳该停靠进来的位置"。没有就建一个（跟子 agent 用的是同一个 host）。 */
export function ensureOverlayHost(hostId = 'ofai-conv-host') {
    const conv = $('ofai-conv');
    if (!conv) return null;
    let host = $(hostId);
    if (!host) {
        host = document.createElement('div');
        host.id = hostId;
        host.className = 'ofai-conv-host';
        conv.parentNode.insertBefore(host, conv);
        host.appendChild(conv);
    }
    return host;
}
