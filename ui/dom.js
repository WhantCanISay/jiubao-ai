import { OFAI } from '../src/state.js';
import { runForConv } from '../src/runs.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';
import { iconEl, iconSvg } from './icons.js';
import { connectivitySnapshot } from '../src/connectivity.js';

export function $id(id) {
    return document.getElementById(id);
}

export const $ = $id;

export function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function tryRepairJson(str) {
    let s = String(str).trim();
    if (s.startsWith('```')) {
        s = s.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    }
    s = s.replace(/,\s*([}\]])/g, '$1');
    s = s.replace(/'/g, '"');
    s = s.replace(/(\w+)\s*:/g, '"$1":');
    s = s.replace(/""/g, '"');
    return s;
}

/** 系统是不是深色（取不到就当浅色：面板的默认档一直是浅色）。 */
function systemPrefersDark() {
    try { return !!window.matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
}

/**
 * 当前生效的主题档：'light' | 'dark' | 'system'。
 *
 * 为什么不是直接读 ofai-light 这个类：类是**结果**，档位是**选择** ——
 * "跟随系统"在系统切成深色之后，类会变，档位不能跟着变（不然用户再打开面板
 * 就发现选项自己跳到「深色」了，那是谎报）。
 * 老数据只有 darkMode 一个布尔：读到 themeMode 为空就按它迁移，只迁移一次的机会在写入时。
 */
export function currentThemeMode() {
    const s = OFAI.settings || {};
    if (s.themeMode === 'light' || s.themeMode === 'dark' || s.themeMode === 'system') return s.themeMode;
    return s.darkMode ? 'dark' : 'light';
}

let sysWatcherBound = false;
/** 跟随系统时，系统换主题要当场跟上（不绑的话要等下次刷新才变）。 */
function bindSystemThemeWatcher() {
    if (sysWatcherBound) return;
    sysWatcherBound = true;
    try {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        const on = () => { if (currentThemeMode() === 'system') applyDarkMode(); };
        if (mq.addEventListener) mq.addEventListener('change', on);
        else if (mq.addListener) mq.addListener(on);
    } catch { /* 老浏览器没有 matchMedia：跟随系统就退化成浅色 */ }
}

export function applyDarkMode() {
    bindSystemThemeWatcher();
    const mode = currentThemeMode();
    const dark = mode === 'system' ? systemPrefersDark() : mode === 'dark';
    // Chromium Android 的 TopUiThemeColorProvider 会拒绝 HSL 亮度 > 94% 的 theme-color，
    // 纯白因此被丢掉并退回系统默认带淡紫的工具栏。判定保留下来只用于：给这一内核的
    // 顶部酒保标题栏／底部输入栏做一条34px的极短边缘渐变，和 Chrome 原生底色接顺；
    // 页面自身不再染灰，浅色维持纯白。其他 Safari/桌面不启用这条补偿。
    try {
        const ua = String(navigator.userAgent || '');
        document.body.classList.toggle('ofai-chrome-android', /Android/i.test(ua) && /(?:Chrome|Chromium)\//i.test(ua));
    } catch { /* 极老环境没有 navigator 也不影响取色 */ }
    document.body.classList.toggle('ofai-dark', dark);
    document.body.classList.toggle('ofai-light', !dark);
    syncMobileTabTheme();
}

// ── 手机标签页／地址栏底色 ─────────────────────────────────────────────────
// 浏览器只认 <meta name="theme-color">。以前这里用 rAF 每帧手算混色并改 meta，结果
// Chrome 每次都收到一次“主题改变”通知并重启自己的工具栏颜色动画，录屏里表现为地址栏
// 抽动、整页掉帧、颜色一格一格跳。Chromium 的 onDidChangeThemeColor 本来就以
// shouldAnimate=true 交给主题动画层（和会话管理器只写目标值、让 CSS 过渡去插值同一个道理）：
//   酒保开始打开：把 meta 从酒馆色写成酒保画布色一次；Chrome 自己平滑过渡。
//   酒保开始关闭：写回酒馆色一次；Chrome 自己平滑退回。
// 不逐帧写 meta，不另跑时钟；半途折返再从浏览器当前色过渡到新目标即可。
let mobileTabState = null;

function parseThemeRgb(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    const h = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (h) {
        let x = h[1];
        if (x.length === 3 || x.length === 4) x = x.slice(0, 3).split('').map((c) => c + c).join('');
        if (x.length === 6 || x.length === 8) return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16));
    }
    let computed = '';
    try {
        const probe = document.createElement('span');
        probe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;display:none;color:#010203';
        probe.style.color = s;
        (document.body || document.documentElement).appendChild(probe);
        computed = getComputedStyle(probe).color;
        probe.remove();
    } catch { return null; }
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(computed);
    return m ? [m[1], m[2], m[3]].map((x) => Math.max(0, Math.min(255, Math.round(Number(x))))) : null;
}

/** 两个 sRGB 颜色按进度加权后相加；返回不透明 #rrggbb。保留为纯函数供旧采集/测试换算。 */
export function mixMobileTabColors(tavernRgb, outfieldRgb, progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const rgb = [0, 1, 2].map((i) => Math.round(tavernRgb[i] * (1 - p) + outfieldRgb[i] * p));
    return '#' + rgb.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
}

function mobileTabColorHex(rgb) {
    return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function mobileTabColorsWanted() {
    try { return !!(window.matchMedia && window.matchMedia(MOBILE_LAYOUT_MQ).matches); } catch { return false; }
}

function writeMobileTabColor(state, value) {
    if (!state || state.meta.getAttribute('content') === value) return;
    state.lastWritten = value;
    state.meta.setAttribute('content', value);
}

function acquireMobileTabState() {
    if (mobileTabState) return mobileTabState;
    let meta = document.querySelector('meta[name="theme-color"]');
    let created = false;
    if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'theme-color';
        meta.setAttribute('content', '#333');
        (document.head || document.documentElement).appendChild(meta);
        created = true;
    }
    const original = meta.getAttribute('content') || '#333';
    const state = {
        meta, original, created, lastWritten: null,
        baseRgb: parseThemeRgb(original) || [51, 51, 51],
        targetRaw: '', targetRgb: [17, 17, 17], writes: 0, source: 'sidebar',
        observer: null, uiObserver: null,
    };
    // 酒馆切换深色/浅色或模糊底色时会写同一个 meta。别把酒馆的新颜色当成自己的输出；
    // 看见第三个值就把它记成新的基色，混色仍按当前打开进度继续。
    try {
        state.observer = new MutationObserver(() => {
            if (mobileTabState !== state) return;
            const now = meta.getAttribute('content') || '';
            if (now === state.lastWritten) return;
            const rgb = parseThemeRgb(now);
            if (rgb) state.baseRgb = rgb;
            state.original = now || state.original;
            state.lastWritten = null;
            // 酒保开着时酒馆运行中改色：记住它的最新值，但画面仍保持酒保画布色；
            // 等酒保关闭恢复这个最新值，而不是打开前的旧快照。
            syncMobileTabTheme();
        });
        state.observer.observe(meta, { attributes: true, attributeFilter: ['content'] });
    } catch { /* 没有 MutationObserver 也能正常开合，只是不追酒馆运行中的改色 */ }
    // 深色时不同层本来就允许有明度差：#111 是底，设置/会话管理器的 #1a1a1a
    // 用来把前景面板从背景里分出来。v2.5.73 起只让设置面板接管标签目标；打开
    // 会话管理器不改标签（主界面仍 #111），避免抽屉一开地址栏就跟着变色。
    // 只盯 class/节点增删，不盯拖拽时每帧的 inline transform；同一目标色不重写。
    try {
        state.uiObserver = new MutationObserver(() => {
            // 浅色各表面都是 #fff，根本没有需要跟进的目标；深色才可能是 #111↔#1a。
            // 先做这个零布局的便宜判断，别让聊天区平时刷新 class 时也反复取计算样式。
            if (mobileTabState === state && document.body.classList.contains('ofai-dark')) {
                syncMobileTabTheme();
            }
        });
        state.uiObserver.observe(document.body, {
            childList: true, subtree: true, attributes: true, attributeFilter: ['class'],
        });
    } catch { /* 老环境仍会在主题切换/开合时同步 */ }
    mobileTabState = state;
    return state;
}

function resetMobileTabTheme() {
    const state = mobileTabState;
    mobileTabState = null;
    if (!state) return;
    try { if (state.observer) state.observer.disconnect(); } catch { /* 已断开 */ }
    try { if (state.uiObserver) state.uiObserver.disconnect(); } catch { /* 已断开 */ }
    if (state.created) {
        try { state.meta.remove(); } catch { /* 已移除 */ }
        return;
    }
    // 如果最后写入的不是我们，说明酒馆刚换了主题色：保留酒馆的新值，别用旧快照盖回去。
    try {
        const now = state.meta.getAttribute('content') || '';
        if (now === state.lastWritten) state.meta.setAttribute('content', state.original);
    } catch { /* 页面已卸载 */ }
}

function syncMobileTabTheme() {
    if (!mobileTabColorsWanted()) { resetMobileTabTheme(); return; }
    const open = document.body.classList.contains('ofai-open');
    if (!open) { resetMobileTabTheme(); return; }
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return;
    const state = acquireMobileTabState();
    let surface = sidebar;
    let source = 'sidebar';
    const pick = (selector, name) => {
        if (surface !== sidebar) return;
        const el = document.querySelector(selector);
        if (el) { surface = el; source = name; }
    };
    // 真设置面板的 DOM/样式还在组装（ofai-building、暂时不可见）时它已经挂进文档；
    // 此时仍应保持设置的 #1a 目标。若等 building 摘掉才认，骨架与真面板交接的几帧
    // 会误闪回侧栏 #111，再由观察器写回 #1a，原生标签动画就白折返一次。
    pick('#ofai-settings-modal .ofai-settings-panel', 'settings');
    pick('.ofai-settings-veil.on .ofai-settings-panel', 'settings-veil');
    // v2.5.73 用户口径：手机深色打开会话管理器无需改标签背景色；管理器仍保持自己的
    // #1a 面板，但标签只在设置面板真正接管前景时跟随，其余时刻维持主界面/当前目标。
    let raw = '';
    try { raw = getComputedStyle(surface).backgroundColor; } catch { /* 取不到就保留上次目标 */ }
    if (raw && raw !== state.targetRaw) {
        const rgb = parseThemeRgb(raw);
        if (rgb) { state.targetRgb = rgb; state.targetRaw = raw; state.source = source; }
    }
    if (raw) state.source = source;
    const value = mobileTabColorHex(state.targetRgb);
    const before = state.meta.getAttribute('content');
    if (before !== value) state.writes += 1;
    writeMobileTabColor(state, value);
}

/** 现场诊断只读快照：用于核对记录到的酒馆原值、当前目标与写入次数，不参与样式。 */
export function inspectMobileTabTheme() {
    const s = mobileTabState;
    return s ? {
        active: true, original: s.original, lastWritten: s.lastWritten,
        targetRgb: s.targetRgb.slice(), targetRaw: s.targetRaw, writes: s.writes, source: s.source,
    } : { active: false };
}

let afterLayout = null;

export function setAfterLayout(fn) {
    afterLayout = typeof fn === 'function' ? fn : null;
}

/* 开合侧栏时，主栏（以及顶栏、设置条、世界书面板）的居中位置会横移一段：
   视口 1440、主栏 792、侧栏 440 时，是按"整屏居中"(left 324) 变成"侧栏左边那块居中"(left 104)。

   以前这件事靠 CSS 的 `transition: right 0.3s`：`right` 是布局属性，动画期间**每一帧都要
   重新布局**（40 层富内容实测 16~20 次布局），主栏越重越卡 —— 这就是"侧栏滑得不卡、主栏很卡"。

   现在几何一步到位（1 次布局），再用 `transform` 把面板先摆回原来的位置、滑回去：
   合成器负责平移，动画期间 0 次布局，画面上走的还是同一条曲线（324 → 104，0.3 秒）。 */
const SLIDE_IDS = ['sheld', 'top-bar', 'top-settings-holder', 'WorldInfo'];
let slideTimer = 0;
/* 侧栏开合的通知名单（见 adjustLayout）。翻页容器登记一条，用来给屏外页按暂停键。 */
const sidebarToggleHooks = [];
export function onSidebarToggle(fn) {
    if (typeof fn === 'function' && !sidebarToggleHooks.includes(fn)) sidebarToggleHooks.push(fn);
}

function readSlideLefts() {
    return SLIDE_IDS.map((id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 ? r.left : null;   // 隐藏/宽度为 0 的面板不参与
    });
}

function animatePanelSlide(prevLefts) {
    const els = SLIDE_IDS.map((id) => document.getElementById(id));
    // 先清掉上一轮可能残留的 transform，再读几何终点。
    // 不清就会读到"带着旧位移"的位置，连点时位移算错，面板会先跳到不认识的地方再滑回来。
    // 清空和重新摆位都在同一个任务里，中间不会绘制，用户看不到这一瞬。
    els.forEach((el) => {
        if (!el) return;
        el.style.transition = 'none';
        el.style.transform = '';
    });
    const deltas = els.map((el, i) => {
        const prev = prevLefts ? prevLefts[i] : null;
        if (!el || prev === null || prev === undefined) return 0;
        const r = el.getBoundingClientRect();
        if (!r.width) return 0;
        return prev - r.left;
    });
    if (!deltas.some((d) => Math.abs(d) > 0.5)) return;   // 位置没变就不演

    els.forEach((el, i) => {
        if (!el || Math.abs(deltas[i]) <= 0.5) return;
        el.style.transition = 'none';
        el.style.willChange = 'transform';
        el.style.transform = 'translateX(' + deltas[i].toFixed(1) + 'px)';
        void el.offsetWidth;   // 把"先站回去"这一步提交出去，否则会被合并成没发生
        el.style.transition = 'transform 0.3s ease';
        el.style.transform = '';
    });

    clearTimeout(slideTimer);
    slideTimer = setTimeout(() => {
        els.forEach((el) => {
            if (!el) return;
            el.style.transition = '';
            el.style.willChange = '';
            el.style.transform = '';
        });
    }, 360);
}

export function adjustLayout() {
    // 只在真的变了才写：往 body 上写自定义属性会让整页样式失效重算，
    // 而 adjustLayout 在换会话、开关面板、滚动兜底这些地方都会被调到。
    const wVal = OFAI.sidebarWidth + 'px';
    if (document.body.style.getPropertyValue('--ofai-w') !== wVal) {
        document.body.style.setProperty('--ofai-w', wVal);
    }
    const wasOpen = document.body.classList.contains('ofai-open');
    const willOpen = !!OFAI.sidebarOpen;
    // 状态要变的这一拍，先记下现在的位置，切完类名再拿它算位移（只在这种时候多读一次布局）
    const prevLefts = wasOpen !== willOpen ? readSlideLefts() : null;
    if (willOpen) document.body.classList.add('ofai-open');
    else document.body.classList.remove('ofai-open');
    /* 侧栏开合时通知登记过的模块（翻页容器用它给屏外页按暂停/恢复绘制）。
     * 用登记而不是直接 import：两边互相 import 会成环，而这里必须**同步**跑完 ——
     * 恢复绘制要赶在同一次 adjustLayout 里做，不然几何量出来是零。 */
    if (wasOpen !== willOpen) {
        for (const fn of sidebarToggleHooks) {
            try { fn(willOpen); } catch { /* 通知失败不能拦住布局 */ }
        }
    }
    if (prevLefts) animatePanelSlide(prevLefts);
    applyMobileSidebarGeometry();
    if (wasOpen !== willOpen) syncMobileTabTheme();
    if (typeof afterLayout === 'function') afterLayout();
}

const MOBILE_LAYOUT_MQ = '(max-width: 768px)';
const COARSE_POINTER_MQ = '(pointer: coarse)';

let mobileViewportBound = false;
let mobileViewportRaf = 0;

function needsMobileViewportPin() {
    if (!window.matchMedia) return false;
    // 窄屏（手机竖屏的整屏侧栏）或触屏设备（横屏手机 / 平板）都需要。
    return window.matchMedia(MOBILE_LAYOUT_MQ).matches
        || window.matchMedia(COARSE_POINTER_MQ).matches;
}

/** 是不是手机/触屏那套布局。给"别自动 focus，免得弹输入法把画面顶起来"这类判断用。 */
export function isMobileLayout() {
    return needsMobileViewportPin();
}

/**
 * 酒保的「主内容区」是不是真的开在屏幕上。
 *
 * 手机上这条判据管两件事：
 *   ① 横向手势（左滑开文件页、右滑开会话管理器）**只在我们的页面上生效**。主内容区
 *      没开时屏幕上就是酒馆自己的界面，那上面的横滑不该被我们截走（用户报的
 *      「只有打开酒保主内容区时，左滑右滑才能生效」就是这条）。
 *   ② 关的手势不看它：划走文件页 / 会话管理器时，那条手势必须总能收尾，否则
 *      窗口会停在半路、遮罩一直搭着。
 *
 * 为什么读 body 上的类名而不是 `OFAI.sidebarOpen`：后者是记账值，关闭动画途中、
 * 或者某次打开抛异常时都会和界面脱节；`body.ofai-open` 是 sidebar.js 每次开合都按
 * "界面上到底什么样"同步维护的那一份。还要再确认 `#ofai-sidebar` 仍在 DOM 里 ——
 * 类名残留而节点被移走的情况实测出现过。
 */
export function ofaiMainOpen() {
    return document.body.classList.contains('ofai-open') && !!document.getElementById('ofai-sidebar');
}

// 有没有真的钉过（手机端钉在视觉视口上时才是 true）。
// 桌面端每次滚动都会走一遍 applyMobileSidebarGeometry，如果无脑 removeProperty，
// 就等于每帧让整块侧栏失效重排 —— 没钉过就什么都不用清。
let mobilePinned = false;
// 手机键盘/地址栏的视觉视口变化：连续逐帧上报时直接跟；浏览器只报一两个大台阶时，
// 保持一整块不透明侧栏当纸面，仅把置底输入区放在这块纸面的底部留白里，并用 transform
// 合成动画从旧位置滑到新位置。动画不改侧栏/纸面高度，也不再逐帧调用 fitSidebarToViewport。
//
// 曲线来自公开的逐帧实测（2026-10）：
//   Android Chrome + Gboard：上收 267ms cubic-bezier(.1,0,0,1)，收起 167ms
//     cubic-bezier(.3,.1,.2,.9)。Chrome 的 visualViewport 报告分别约晚 25ms / 33ms，
//     第一帧补在键盘已经走过的位置，只跑剩余时长，避免网页慢半拍。
//   iOS 26 UIKit：show/hide 都由临界阻尼弹簧驱动（stiffness 555.0265, mass 1,
//     damping≈47.118），通知时长 383.3ms 时截断；用采样后的 CSS linear() 交给 WAAPI。
//   iOS 26 之前：UIKit 的键盘弹簧按临界阻尼播放（等效 mass 3, stiffness 1000），
//     通知时长 250ms；旧环境没有 linear() 时退回接近的 cubic-bezier。
export const MOBILE_VV_MOTION_MS = 200; // 非 Android/iOS 手机的保守兜底
const MOBILE_VV_COARSE_JUMP = 120;

function cubicBezierValue(x1, y1, x2, y2, t) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i += 1) {
        const u = (lo + hi) / 2;
        const x = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
        if (x < t) lo = u; else hi = u;
    }
    const u = (lo + hi) / 2;
    return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
}

function criticallyDampedProgress(ms, omega) {
    const s = omega * ms / 1000;
    return 1 - (1 + s) * Math.exp(-s);
}

/** UIKit 临界阻尼弹簧离散成 WAAPI 能直接用的线性折线，48段（每段约5–8ms），误差远低于一个物理像素。 */
function springLinearEasing(durationMs, omega) {
    const end = criticallyDampedProgress(durationMs, omega);
    const parts = [];
    const n = 48;
    for (let i = 0; i <= n; i += 1) {
        if (i === 0) { parts.push('0'); continue; }
        if (i === n) { parts.push('1'); continue; }
        const ms = durationMs * i / n;
        const p = Math.max(0, Math.min(1, criticallyDampedProgress(ms, omega) / end));
        parts.push(p.toFixed(5) + ' ' + (100 * i / n).toFixed(3) + '%');
    }
    return 'linear(' + parts.join(', ') + ')';
}

const IOS26_KEYBOARD_PROFILE = Object.freeze({
    id: 'ios26-uikit-spring', duration: 383.3, reportLagMs: 0,
    easing: springLinearEasing(383.3, Math.sqrt(555.0265 / 1)),
    cubicFallback: 'cubic-bezier(0.328, 0.672, 0.117, 1)', // 无法解析 linear() 的老 WebKit：拟合误差更小且不过冲
});
const IOS_LEGACY_KEYBOARD_PROFILE = Object.freeze({
    id: 'ios-legacy-uikit-spring', duration: 250, reportLagMs: 0,
    easing: springLinearEasing(250, Math.sqrt(1000 / 3)),
    cubicFallback: 'cubic-bezier(0.205, 0.043, 0.332, 0.871)',
});

/** Android 的浏览器报告晚于键盘出发；把原曲线从报告时刻之后截取并归一化，首帧直接接上。 */
function lagJoinedLinearEasing(durationMs, points, lagMs) {
    const [x1, y1, x2, y2] = points;
    const start = cubicBezierValue(x1, y1, x2, y2, lagMs / durationMs);
    const remain = Math.max(0.0001, 1 - start);
    const parts = [];
    const n = 40;
    for (let i = 0; i <= n; i += 1) {
        if (i === 0) { parts.push('0'); continue; }
        if (i === n) { parts.push('1'); continue; }
        const ms = lagMs + (durationMs - lagMs) * i / n;
        const p = Math.max(0, Math.min(1, (cubicBezierValue(x1, y1, x2, y2, ms / durationMs) - start) / remain));
        parts.push(p.toFixed(5) + ' ' + (100 * i / n).toFixed(3) + '%');
    }
    return 'linear(' + parts.join(', ') + ')';
}

const ANDROID_SHOW_POINTS = Object.freeze([0.1, 0, 0, 1]);
const ANDROID_HIDE_POINTS = Object.freeze([0.3, 0.1, 0.2, 0.9]);

/**
 * 返回本次键盘运动所用曲线。direction='show' 是键盘上收（视口变矮），'hide' 是落下。
 * 纯函数式读取 UA，不改任何 DOM；非 iOS/Android 给保守200ms兜底。
 */
export function mobileKeyboardMotionProfile(direction = 'show', ua = '') {
    const agent = String(ua || '');
    const apple = /iPad|iPhone|iPod/.test(agent) || (/Macintosh/.test(agent) && Number(navigator.maxTouchPoints) > 1);
    if (apple) {
        const m = /(?:CPU|iPhone|iPad|iPod) OS (\d+)[_.]/.exec(agent) || /Version\/(\d+)/.exec(agent);
        const major = m ? Number(m[1]) : 0;
        const p = major >= 26 ? IOS26_KEYBOARD_PROFILE : IOS_LEGACY_KEYBOARD_PROFILE;
        return { ...p, direction };
    }
    if (/Android/i.test(agent)) {
        if (direction === 'hide') {
            return {
                id: 'android-gboard-hide', direction, duration: 167, reportLagMs: 33,
                points: ANDROID_HIDE_POINTS, easing: lagJoinedLinearEasing(167, ANDROID_HIDE_POINTS, 33),
                cubicFallback: 'cubic-bezier(0.3, 0.1, 0.2, 0.9)',
            };
        }
        return {
            id: 'android-gboard-show', direction, duration: 267, reportLagMs: 25,
            points: ANDROID_SHOW_POINTS, easing: lagJoinedLinearEasing(267, ANDROID_SHOW_POINTS, 25),
            cubicFallback: 'cubic-bezier(0.1, 0, 0, 1)',
        };
    }
    return {
        id: 'generic-transform', direction, duration: MOBILE_VV_MOTION_MS, reportLagMs: 0,
        easing: 'cubic-bezier(0.2, 0, 0, 1)', cubicFallback: 'cubic-bezier(0.2, 0, 0, 1)',
    };
}

/** 报告迟到时，第一帧应直接接在 OS 已经走过的位置：返回耗时占比内的进度。 */
function motionProgressAtReport(profile) {
    const lag = Number(profile.reportLagMs) || 0;
    if (!(lag > 0) || !profile.id.startsWith('android-')) return 0;
    if (!profile.points) return 0;
    const [x1, y1, x2, y2] = profile.points;
    return cubicBezierValue(x1, y1, x2, y2, Math.min(1, lag / profile.duration));
}

let mobileVvTarget = null;
let mobileDockAnimation = null;
let mobileDockToken = 0;

/** 取消输入区位移；取消是同步清掉 transform，随后调用方要么立即布局到终态，要么马上重新起动画。 */
function stopMobileDockMotion(sidebar) {
    mobileDockToken += 1;
    const anim = mobileDockAnimation;
    mobileDockAnimation = null;
    if (anim) {
        try { anim.cancel(); } catch { /* 已结束或已取消 */ }
    }
    if (sidebar) sidebar.classList.remove('ofai-vv-ease');
}

function clearMobileSidebarGeometry(sidebar) {
    stopMobileDockMotion(sidebar);
    mobileVvTarget = null;
    if (!mobilePinned) return;
    mobilePinned = false;
    ['top', 'bottom', 'height', 'max-height', 'min-height', 'padding-bottom'].forEach((prop) => {
        sidebar.style.removeProperty(prop);
    });
}

function setPinnedStyle(el, prop, value) {
    if (el.style.getPropertyValue(prop) === value) return;
    el.style.setProperty(prop, value, 'important');
}

// 手机端：把侧栏钉在“视觉视口”上。地址栏收放、软键盘弹出改的都是 visualViewport，
// 只有按它来定位，底部输入栏才会始终贴着用户真正能看到的底边。
function applyMobileSidebarGeometry() {
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return;
    const vv = window.visualViewport;
    const mobile = needsMobileViewportPin();
    // 双指缩放过（scale > 1）时布局换算不再成立，交回 CSS。
    if (!mobile || !vv || vv.scale > 1.02) {
        clearMobileSidebarGeometry(sidebar);
        if (!mobile) resetMobileTabTheme();
        fitSidebarToViewport();
        return;
    }
    // 问卷打开时不按键盘缩短侧栏：卡片自己会贴到键盘上沿、把底部输入栏整个盖住，
    // 侧栏保持原来的高度和比例 —— 键盘只是把上半部分挤出可视区，界面不重排。
    // 例外：可见高度不到 240px 时硬撑原比例只会让卡片被切掉顶，这时退回按视觉视口钉。
    const askOpen = !!document.querySelector('#ofai-ask-host.ofai-ask-open');
    const askKeepScale = askOpen && Math.round(vv.height) >= 240;
    const vvH = Math.round(Number(vv.height) || 0);
    const top = askKeepScale ? 0 : Math.max(0, Math.round(Number(vv.offsetTop) || 0));
    const height = Math.max(askKeepScale ? 160 : 80, askKeepScale
        ? Math.round(window.innerHeight || vvH)
        : vvH);
    const targetBottom = top + height;
    const targetWidth = Math.round(Number(vv.width) || 0);
    // 关键：侧栏这整张“纸”只增不缩到键盘以下。resizes-visual 时 innerHeight 仍是整屏；
    // resizes-content 时两者已是键盘上方高度。用较大者作画布高度，再以底部留白把内容区
    // 和输入栏收到真实可见底边。这样键盘动画途中不管浏览器把报告压到多矮，纸面一直
    // 盖到旧屏底/物理键盘上沿，绝不会露出下面的酒馆；留白又会随整张侧栏一起被拖走，
    // 不像独立 fixed 底板那样挡住下拉手势要露出的下层内容。
    const layoutH = Math.max(
        Math.round(Number(window.innerHeight) || 0),
        Math.round(Number(document.documentElement && document.documentElement.clientHeight) || 0),
        height,
    );
    const coverHeight = askKeepScale ? height : Math.max(height, layoutH);
    const bottomInset = Math.max(0, coverHeight - height);
    const prev = mobileVvTarget;
    const sizeChanged = !!prev && Math.abs(targetWidth - prev.width) > 2;
    const changed = !prev || targetWidth !== prev.width || top !== prev.top
        || height !== prev.height || targetBottom !== prev.bottom;
    // vv 的 scroll/resize 可能重复报同一目标，window.scroll 也会顺带调度到这里；同目标不能
    // 重启输入区动画，否则一次键盘开合会被无关节流事件不断续命。
    if (!changed && mobileDockAnimation) return;
    const deltaBottom = prev ? targetBottom - prev.bottom : 0;
    const keyboardLikeJump = !askKeepScale && !!prev && !sizeChanged && Math.abs(deltaBottom) >= MOBILE_VV_COARSE_JUMP;
    const open = document.body.classList.contains('ofai-open');
    // 已在打开状态时横竖屏切换可能跨过手机断点；进入手机布局也要补上标签色接管。
    if (open) syncMobileTabTheme();
    const canEase = mobile && open && !askKeepScale && sidebar.clientHeight > 0;
    const continuing = !!mobileDockAnimation;
    let reduced = false;
    try { reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { /* 取不到按不减少 */ }
    const shouldMove = changed && canEase && !reduced && !sizeChanged && (keyboardLikeJump || continuing);
    const inputArea = sidebar.querySelector(':scope > .ofai-input-area');
    const motion = shouldMove
        ? mobileKeyboardMotionProfile(targetBottom < (prev ? prev.bottom : targetBottom) ? 'show' : 'hide', String(navigator.userAgent || ''))
        : null;
    // 新动画起点必须取“眼睛此刻看到的位置”：首次粗跳是旧布局底边；重定向时是上一段
    // WAAPI 动画的当前合成位置（getBoundingClientRect 含正在进行的 transform）。
    // 首次跳变已经包含浏览器报告迟到的那一段：从 OS 此刻应到的位置接手，而不是从零再来。
    const joinRemaining = continuing || !motion ? 1 : Math.max(0, 1 - motionProgressAtReport(motion));
    const oldVisualBottom = continuing ? inputArea.getBoundingClientRect().bottom : targetBottom - deltaBottom;
    const fromVisualBottom = shouldMove && inputArea
        ? targetBottom + (oldVisualBottom - targetBottom) * joinRemaining
        : 0;
    if (continuing && (changed || !shouldMove)) stopMobileDockMotion(sidebar);
    setPinnedStyle(sidebar, 'top', top + 'px');
    setPinnedStyle(sidebar, 'bottom', 'auto');
    setPinnedStyle(sidebar, 'height', coverHeight + 'px');
    setPinnedStyle(sidebar, 'max-height', coverHeight + 'px');
    setPinnedStyle(sidebar, 'min-height', '0px');
    setPinnedStyle(sidebar, 'padding-bottom', bottomInset + 'px');
    mobilePinned = true;
    mobileVvTarget = { width: targetWidth, top, height, bottom: targetBottom, coverHeight, bottomInset };
    // 布局一次到位并在同一任务内收紧面板；之后的动画不再改这些尺寸，不会每帧重排。
    fitSidebarToViewport();
    if (!shouldMove || !inputArea) return;
    // transform 相对底部留白内的最终内容底边：键盘上收时 dy>0（从旧屏底上收），
    // 键盘落下时 dy<0（从键盘上沿落回整屏底）。只动输入区合成层，背景纸面始终不露底。
    const newLayoutBottom = inputArea.getBoundingClientRect().bottom;
    const dy = fromVisualBottom - newLayoutBottom;
    if (Math.abs(dy) < 0.5) return;
    sidebar.classList.add('ofai-vv-ease');
    const token = ++mobileDockToken;
    let anim;
    try {
        anim = inputArea.animate([
            { transform: `translate3d(0, ${dy.toFixed(2)}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
        ], {
            duration: continuing ? motion.duration : Math.max(1, motion.duration - motion.reportLagMs),
            easing: motion.easing,
        });
    } catch {
        // 很老的 WebKit 可能不认 linear() 弹簧采样；退回三次贝塞尔，曲线略粗但仍是合成层。
        try {
            anim = inputArea.animate([
                { transform: `translate3d(0, ${dy.toFixed(2)}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
            ], {
                duration: continuing ? motion.duration : Math.max(1, motion.duration - motion.reportLagMs),
                easing: motion.cubicFallback,
            });
        } catch {
            sidebar.classList.remove('ofai-vv-ease');
            return;
        }
    }
    mobileDockAnimation = anim;
    let doneTimer = 0;
    const finish = () => {
        if (token !== mobileDockToken) return;
        if (doneTimer) { clearTimeout(doneTimer); doneTimer = 0; }
        mobileDockAnimation = null;
        sidebar.classList.remove('ofai-vv-ease');
    };
    anim.finished.then(finish, () => { /* cancel 由 stop/新动画接管，不碰新状态 */ });
    // 个别内核对“暂停后直接 seek 到末尾再 play”不派发 finished promise；真实动画正常结束
    // 也会走到这里。只负责摘掉动画态与记账，不改布局/样式，绝不让上一段残余锁住下一次键盘曲线。
    const sealMs = continuing ? motion.duration : Math.max(1, motion.duration - motion.reportLagMs);
    doneTimer = setTimeout(() => {
        doneTimer = 0;
        if (token === mobileDockToken && anim.playState === 'finished') finish();
    }, Math.ceil(sealMs) + 80);
}

// 侧栏里的工作区栏 / 文件面板 / 日志面板都是 flex-shrink:0 的固定高度块，可见高度不够时
// （手机键盘弹出、或窗口很矮）它们加起来会超过侧栏高度，把最后的输入区顶到屏幕外面去。
// 这里**按实测结果**逐级收起上面的面板，保证输入框始终留在可见范围内；高度恢复后自动还原。
// 用独立类名（ofai-tight-N），不去碰用户自己收起/展开的状态。
const SIDEBAR_TIGHT_CLASSES = ['ofai-tight-1', 'ofai-tight-2', 'ofai-tight-3'];

// 上一次算完的结论：侧栏高度 → 收紧档位。
// 为什么可以记：能决定档位的只有"侧栏有多高"和"上面那些面板有多高"，
// 前者没变、后者也没人动过（有人动的时候调用方会带 force），重算一定是同一个答案。
// 而重算的代价是：先摘 3 个类（样式失效）+ 逐级读 rect（强制重排）。手机上键盘一弹、
// 或者桌面端滚动侧栏时这个函数每帧都会被叫到，不记就等于每帧整块重排。
let fitEl = null;
let fitMemoH = -1;
let fitMemoPad = -1;
let fitMemoLevel = 0;

/**
 * 按实测结果收紧/还原上面那些固定高度面板，保证输入区留在可见范围内。
 * @param {boolean} [force] 面板内容/可见性刚变过时为 true：高度没变也要重算。
 */
export function fitSidebarToViewport(force) {
    const sidebar = $('ofai-sidebar');
    if (!sidebar) return -1;
    if (fitEl !== sidebar) { fitEl = sidebar; fitMemoH = -1; fitMemoPad = -1; }
    const hNow = sidebar.clientHeight;
    if (!hNow) return -1;                       // 还没布局好／侧栏没打开
    const padNow = mobilePinned ? (parseFloat(getComputedStyle(sidebar).paddingBottom) || 0) : 0;
    if (!force && hNow === fitMemoH && padNow === fitMemoPad) return fitMemoLevel;
    SIDEBAR_TIGHT_CLASSES.forEach((c) => sidebar.classList.remove(c));
    if (!sidebar.clientHeight) return -1;          // 还没布局好／侧栏没打开

    const fits = () => {
        const inputArea = sidebar.querySelector(':scope > .ofai-input-area');
        if (!inputArea) return true;
        const sb = sidebar.getBoundingClientRect();
        const ib = inputArea.getBoundingClientRect();
        return ib.bottom <= sb.bottom - padNow + 1;
    };

    let level = 0;
    while (level < SIDEBAR_TIGHT_CLASSES.length && !fits()) {
        sidebar.classList.add(SIDEBAR_TIGHT_CLASSES[level]);
        level += 1;                                 // 加完类再量一次，不够就再收一级
    }
    fitMemoH = sidebar.clientHeight;
    fitMemoPad = padNow;
    fitMemoLevel = level;
    return level;
}

export function syncMobileViewport() {
    if (!$('ofai-sidebar')) return;
    // 不透明底板是 body 直接子节点，和 sidebar 在不在 #ofai-pager 里无关；
    // 只在手机断点显示，桌面 display:none，不参与面板布局。
    let backdrop = $('ofai-mobile-backdrop');
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'ofai-mobile-backdrop';
        backdrop.setAttribute('aria-hidden', 'true');
        document.body.insertBefore(backdrop, document.body.firstChild);
    }
    applyMobileSidebarGeometry();
    if (mobileViewportBound) return;
    mobileViewportBound = true;
    const schedule = () => {
        if (mobileViewportRaf) return;
        mobileViewportRaf = requestAnimationFrame(() => {
            mobileViewportRaf = 0;
            applyMobileSidebarGeometry();
        });
    };
    const vv = window.visualViewport;
    if (vv) {
        vv.addEventListener('resize', schedule);
        vv.addEventListener('scroll', schedule);
    }
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule);
    window.addEventListener('orientationchange', schedule);
    const mq = window.matchMedia ? window.matchMedia(MOBILE_LAYOUT_MQ) : null;
    if (mq) {
        if (mq.addEventListener) mq.addEventListener('change', schedule);
        else if (mq.addListener) mq.addListener(schedule);
    }
}

export function updateSendBtn() {
    const btn = $('ofai-send-btn');
    if (!btn) return;
    /* 这个键显示"停止"还是"发送"，只看**界面上这一条会话**有没有在跑（runs.js）——
     * 别的会话在跑不该把它变成停止键（按下去停的是别人的活）。
     *
     * 预览态下永远是"发送"：在预览的会话里打字 = 给它开一轮（它自己没在跑）或排队
     * （它自己在跑）；停止在那条会话自己的横幅上，两个动作各有各的入口。
     */
    const 预览id = OFAI.viewConversation ? String(OFAI.viewConversation.id || '') : '';
    const 这条在跑 = !!runForConv(预览id || OFAI.currentConversationId);
    const net = connectivitySnapshot();
    btn.dataset.connectivity = net.phase;
    btn.removeAttribute('aria-haspopup');
    if (这条在跑 && !OFAI.viewConversation) {
        btn.className = 'ofai-send-btn ofai-send-stop';
        btn.innerHTML = iconSvg('square', 16);
        // 「正在停止…」和「停止」分开写：按下之后这一轮还要花一两百毫秒撤请求、存下已生成的部分，
        // 这期间再点一次不会更慢，但按钮上得看得出"已经按过了"。
        btn.title = OFAI.stopping ? '正在停止…' : '停止';
        btn.setAttribute('aria-label', btn.title);
    } else if (net.phase === 'checking' && net.manualBusy) {
        // 手动重连进行中：原地转圈，别让用户以为点了没反应。
        btn.className = 'ofai-send-btn is-checking';
        btn.innerHTML = iconSvg('refresh-cw', 17);
        btn.title = '正在重新连接服务器…';
        btn.setAttribute('aria-label', btn.title);
    } else if (net.phase === 'offline') {
        // 连不上服务器：发送键换成断网符号，点它只弹三选一提示，不丢草稿、不硬发。
        btn.className = 'ofai-send-btn is-offline';
        btn.innerHTML = iconSvg('wifi-off', 18);
        btn.title = '连不上服务器 · 点击查看';
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-haspopup', 'dialog');
    } else {
        btn.className = 'ofai-send-btn';
        btn.innerHTML = iconSvg('send', 18);
        btn.title = (OFAI.viewConversation && 这条在跑)
            ? '排队发送（这条会话当前那一轮结束后发送）'
            : '发送';
        btn.setAttribute('aria-label', btn.title);
    }
}

// ── 页面滚动守卫 ──────────────────────────────────────────────────────────
/**
 * 把**文档**的滚动位置钉住：这段时间里只许容器自己滚，页面不许被顺带滚走。
 *
 * 治的是这个毛病（用户口径）：「手机上点跳转按钮，整个界面往上挪了几十 px，
 * 得打开键盘才回来」。
 *
 * 链条是这样的：
 *   ① 跳转靠 `el.scrollIntoView()` 把目标带到眼前，而这个 API 滚的是**所有能滚的祖先** ——
 *      包括文档本身。手机上的文档确实滚得动（地址栏收放、固定顶栏底下那点余量），
 *      于是被顺带滚走了几十 px。
 *   ② 我们的界面是 `position: fixed` + 按 `visualViewport` 定位的浮层：页面一滚，
 *      `vv.offsetTop` 变大，浮层跟着往下摆，**它底下的酒馆界面整体看起来就上移了**。
 *   ③ 键盘一弹，浏览器重新对齐视觉视口，`offsetTop` 回 0 —— 所以"开键盘就恢复"。
 *
 * 所以这里不猜是谁滚的，直接在跳转这零点几秒里守住：文档一被滚动就按回原位。
 * 用 `scroll` 事件驱动（不是逐帧采样），没有布局开销；守卫会自己过期，不需要调用方收拾。
 *
 * 为什么按回"原位"而不是按回 0：用户平时在酒馆里滚到哪儿是哪儿，
 * 我们只负责"别因为我这次跳转把它挪了"。
 *
 * @param {number} ms 守卫存活时长（毫秒）。重复调用会延长，不会叠监听器。
 * @returns {() => void} 立即按回原位并解除守卫。
 */
let guardScrollTimer = 0;
let guardScrollReset = null;
/* 只在这段里才回正：守卫的**有效期**可以很长（收摊要等跳转落定），
 * 但"页面被滚了要按回去"这件事只可能是 `scrollIntoView` 干的，也就发生在调用后的这一小段。
 * 分开两个时钟，是为了不再把用户自己后来的滚动当成跳转的副作用按回去。 */
let guardArmedUntil = 0;
let guardFixCount = 0;
const GUARD_ARM_MS = 600;      // 每次 guardPageScroll() 之后 600ms 内算"跳转窗口"
const GUARD_MAX_FIX = 6;       // 一个窗口里最多按回 6 次（3 轮 scrollTargetIntoSight 够用）
const GUARD_EPS = 2;           // 少于 2px 的偏差不动它（子像素抖动、地址栏收放都在这以内）

export function guardPageScroll(ms = 900) {
    const none = () => { };
    if (typeof window === 'undefined' || typeof document === 'undefined') return none;
    const se0 = document.scrollingElement || document.documentElement;
    if (!se0) return none;
    const homeX = se0.scrollLeft || 0;
    /* 原位就是**进守卫那一刻**的位置，手机上也一样。
     * 以前手机上一律按回 0 —— 那等于"不管你滚到哪儿，我一开守卫就把页面归零"，
     * 用户看到的就是"划一下，整个界面弹回去了"。守卫只该负责"别因为我这次跳转把它挪了"，
     * 所以记下原位、只把偏差拉回来。 */
    const homeY = se0.scrollTop || 0;

    const 是页面级滚动 = (e) => {
        const t = e && e.target;
        if (!t) return true;
        // iOS 上页面滚动有时只体现在视觉视口上（offsetTop 变了而 scrollTop 没变）
        if (window.visualViewport && t === window.visualViewport) return true;
        // 文档 / 根元素 / body 上的滚动 = 页面级
        return t === document || t === document.documentElement || t === document.body || t === se0;
    };

    const 回正 = (e) => {
        // ① 只处理页面级滚动：内层容器（#ofai-conv、文件正文、酒馆自己的消息列表）滚自己的，
        //    跟"页面被顺带滚走"是两回事。以前的写法是"任何 scroll 事件都回正"，
        //    于是用户在对话区里滑一下，页面也被拽回去一次。
        if (e && !是页面级滚动(e)) return;
        // ② 只在跳转窗口里动手：窗口之外的滚动不是我们造成的，不该管
        if (performance.now() > guardArmedUntil) return;
        if (guardFixCount >= GUARD_MAX_FIX) return;
        const se = document.scrollingElement || document.documentElement;
        if (!se) return;
        const dy = Math.abs(se.scrollTop - homeY);
        const dx = Math.abs(se.scrollLeft - homeX);
        if (dy <= GUARD_EPS && dx <= GUARD_EPS) return;    // 没偏（或只差亚像素）就不写
        guardFixCount += 1;
        if (dy > GUARD_EPS) se.scrollTop = homeY;
        if (dx > GUARD_EPS) se.scrollLeft = homeX;
    };

    if (!guardScrollReset) {
        guardScrollReset = 回正;
        // capture: true —— scroll 不冒泡，但捕获阶段能听到所有子容器的滚动；
        // 回正() 第一句就把内层容器的滚动挡掉了。
        window.addEventListener('scroll', guardScrollReset, { capture: true, passive: true });
        if (window.visualViewport) {
            window.visualViewport.addEventListener('scroll', guardScrollReset, { passive: true });
        }
    }
    // 每次调用都重开一个跳转窗口（跳转是分几拍走的：揭示 → scrollIntoView → 下一轮）
    guardArmedUntil = performance.now() + Math.min(Math.max(200, Number(ms) || 900), GUARD_ARM_MS);
    guardFixCount = 0;
    if (guardScrollTimer) clearTimeout(guardScrollTimer);
    const 收摊 = () => {
        if (guardScrollTimer) { clearTimeout(guardScrollTimer); guardScrollTimer = 0; }
        const fn = guardScrollReset;
        guardScrollReset = null;
        guardArmedUntil = 0;
        if (!fn) return;
        window.removeEventListener('scroll', fn, true);
        if (window.visualViewport) window.visualViewport.removeEventListener('scroll', fn);
        // 收摊时按当前视觉视口重新钉一次侧栏：
        // 万一守卫生效期间 offsetTop 变过又回 0（iOS 上常见），定位可能是按那一刻算的，
        // 这里补一次免得留下"整体偏了几十 px"的残余。一次布局，只发生一次。
        try { applyMobileSidebarGeometry(); } catch { /* 钉不上就交给下次 vv 事件 */ }
    };
    guardScrollTimer = setTimeout(收摊, Math.max(200, Number(ms) || 900));
    return () => { 回正(); 收摊(); };
}

/**
 * 只把浮层按当前视觉视口重新摆一次（不挂监听、不做清理）—— 给"已经钉过、现在只要刷新"的
 * 场景用（比如每次重算框子位置前先让遮罩跟上）。重复调不会堆积监听器。
 */
export function syncModalToVisualViewport(modal) {
    if (!modal) return null;
    const vv = window.visualViewport;
    if (!vv) return null;
    modal.style.position = 'fixed';
    modal.style.top = vv.offsetTop + 'px';
    modal.style.left = vv.offsetLeft + 'px';
    modal.style.right = 'auto';
    modal.style.bottom = 'auto';
    modal.style.width = vv.width + 'px';
    modal.style.height = vv.height + 'px';
    modal.style.maxHeight = vv.height + 'px';
    return {
        top: Number(vv.offsetTop) || 0,
        left: Number(vv.offsetLeft) || 0,
        width: Number(vv.width) || 0,
        height: Number(vv.height) || 0,
    };
}

/**
 * 把一个浮层钉在"视觉视口"上（手机地址栏收放、软键盘弹出改的都是它，不是窗口）。
 *
 * 返回钉住后的几何值 { top, left, width, height }（都是相对布局视口左上角的坐标，能直接当
 * fixed 元素的 style.top/left 用）。调用方如果还有子元素要自己摆位置，**必须减掉这里的
 * top/left** —— 子元素是相对这个浮层量的，不减就会多偏移一份。返回 null 表示没钉
 * （拿不到 visualViewport，按 CSS 兜底）。
 *
 * 只挂一次监听：需要"只刷新"时用 syncModalToVisualViewport()，别再调这个（会重复挂）。
 */
export function pinModalToVisualViewport(modal) {
    if (!modal) return null;
    let last = null;
    const apply = () => {
        const vv = window.visualViewport;
        if (!vv) {
            modal.style.top = '0';
            modal.style.left = '0';
            modal.style.right = '0';
            modal.style.bottom = '0';
            modal.style.width = '';
            modal.style.height = '100dvh';
            last = null;
            return null;
        }
        last = syncModalToVisualViewport(modal);
        return last;
    };
    apply();
    const vv = window.visualViewport;
    if (vv) {
        vv.addEventListener('resize', apply);
        vv.addEventListener('scroll', apply);
    }
    window.addEventListener('resize', apply);
    const obs = new MutationObserver(() => {
        if (modal.isConnected) return;
        obs.disconnect();
        if (vv) {
            vv.removeEventListener('resize', apply);
            vv.removeEventListener('scroll', apply);
        }
        window.removeEventListener('resize', apply);
    });
    obs.observe(document.body, { childList: true });
    return last;
}

export function showConfirm(message, callback) {
    buildConfirm(message, {}, callback, null);
}

/**
 * Promise 版确认框：按钮文案可改，返回 true/false。
 * 用途是"要不要切聊天再跳"这类需要等用户决定的动作——回调版在那里会把
 * 后续流程全塞进回调里，跳转逻辑就没法顺序写。
 */
export function askConfirm(opts = {}) {
    return new Promise((resolve) => {
        buildConfirm(String(opts.message || ''), opts, (v) => resolve(v), (v) => resolve(v));
    });
}

function buildConfirm(message, opts, onYes, onNo) {
    const existing = $('ofai-confirm-modal');
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.className = 'ofai-confirm-modal';
    modal.id = 'ofai-confirm-modal';
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box';
    const text = document.createElement('div');
    text.className = 'ofai-confirm-text';
    text.textContent = message;
    const btns = document.createElement('div');
    btns.className = 'ofai-confirm-btns';
    // 三个关闭入口（确定 / 取消 / 点遮罩）收口成一个：漏掉任何一条都会出现
    // "用某种方式关掉确认框后光标回不去酒馆"。手机不还焦点，理由见 shield.js。
    const closeModal = () => { modal.remove(); restoreTavernFocusIfDesktop(); };
    const yesBtn = document.createElement('button');
    yesBtn.className = 'ofai-confirm-yes';
    yesBtn.textContent = String(opts.okText || '确定');
    yesBtn.onclick = () => { closeModal(); if (onYes) onYes(true); };
    const noBtn = document.createElement('button');
    noBtn.className = 'ofai-confirm-no';
    noBtn.textContent = String(opts.cancelText || '取消');
    noBtn.onclick = () => { closeModal(); if (onNo) onNo(false); };
    btns.appendChild(yesBtn);
    btns.appendChild(noBtn);
    box.appendChild(text);
    box.appendChild(btns);
    modal.appendChild(box);
    modal.onclick = (e) => { if (e.target === modal) { closeModal(); if (onNo) onNo(false); } };
    document.body.appendChild(modal);
    // 确认框自己就是个弹窗：里面点确定/取消不该把酒馆抽屉关掉、也不该抢焦点
    mountInputShield(modal);
    pinModalToVisualViewport(modal);
    try { yesBtn.focus({ preventScroll: true }); } catch { /* 焦点抢不到不致命 */ }
}

export function parseAttrs(str) {
    const attrs = {};
    const re = /(\w+)="([^"]*)"/g;
    let m;
    while ((m = re.exec(str)) !== null) attrs[m[1]] = m[2];
    const re2 = /(\w+)='([^']*)'/g;
    while ((m = re2.exec(str)) !== null) attrs[m[1]] = m[2];
    return attrs;
}

export function parseAttrsLoose(str) {
    const attrs = parseAttrs(str);
    const tail = String(str || '');
    const unclosed = tail.match(/(\w+)="([^"]*)$/) || tail.match(/(\w+)='([^']*)$/);
    if (unclosed && attrs[unclosed[1]] == null) attrs[unclosed[1]] = unclosed[2];
    return attrs;
}

export function parseStreamingFuncCalls(raw) {
    const src = String(raw || '');
    const calls = [];
    const seen = [];
    const overlaps = (start, end) => seen.some((r) => start < r.end && end > r.start);
    const mark = (start, end) => seen.push({ start, end });
    let m;
    const closed = /<ofai_func\s+name="(\w+)"([^>]*)>([\s\S]*?)<\/ofai_func>/g;
    while ((m = closed.exec(src)) !== null) {
        mark(m.index, m.index + m[0].length);
        const args = parseAttrsLoose(m[2]);
        if (m[3].trim()) args.content = m[3].trim();
        calls.push({ name: m[1], args, content: m[3].trim(), partial: false });
    }
    const self = /<ofai_func\s+name="(\w+)"([^>/]*)\/>/g;
    while ((m = self.exec(src)) !== null) {
        if (overlaps(m.index, m.index + m[0].length)) continue;
        mark(m.index, m.index + m[0].length);
        calls.push({ name: m[1], args: parseAttrsLoose(m[2]), content: '', partial: false });
    }
    const lastOpen = src.lastIndexOf('<ofai_func');
    if (lastOpen >= 0 && !overlaps(lastOpen, lastOpen + 10)) {
        const rest = src.slice(lastOpen);
        const nameM = rest.match(/<ofai_func\s+name="(\w+)"/);
        if (nameM) {
            const gt = rest.indexOf('>');
            if (gt < 0) {
                calls.push({ name: nameM[1], args: parseAttrsLoose(rest.replace(/^<ofai_func\s+name="\w+"/, '')), content: '', partial: true });
            } else if (!/<\/ofai_func>/i.test(rest)) {
                const args = parseAttrsLoose(rest.slice(0, gt));
                const content = rest.slice(gt + 1).replace(/\/>$/, '');
                if (content.trim()) args.content = content;
                calls.push({ name: nameM[1], args, content, partial: true });
            }
        }
    }
    return calls;
}

export function stripCodexTags(text) {
    const keep = [];
    let s = String(text || '');
    // <ofai_ui>…</ofai_ui> 是"要渲染成 iframe"的内容，渲染层还要用它，不能当自家标记吃掉。
    // （原来那条 <ofai_\w+> 正则连它一起删，于是走 content 渲染的消息里渲染段整块消失。）
    // 先把它们抠出来存好、换成哨兵，等其它标记删完再原样放回去。
    s = s.replace(/<ofai_ui[\s\S]*?<\/ofai_ui>/gi, (m) => {
        keep.push(m);
        return '\u0000OFAIKEEP' + (keep.length - 1) + '\u0000';
    });
    s = s.replace(/<ofai_\w+[^>]*>[\s\S]*?<\/ofai_\w+>/g, '')
        .replace(/<ofai_\w+[^/]*\/>/g, '');
    s = s.replace(/\u0000OFAIKEEP(\d+)\u0000/g, (_, i) => keep[Number(i)] || '');
    return s.trim();
}

export function stripFuncTags(text) {
    return stripFuncTagsBase(text);
}

export function stripThinkingTags(text) {
    return String(text || '').replace(/<thinking>[\s\S]*?<\/thinking>/g, '');
}

// ── 思维链锚点的识别 ──────────────────────────────────────────────────
// 用户实测的 bug（截图 bug_fence_tail.png / bug_thinking_anchor.png）：
// AI 在回复里**提到**预设里那个思维链锚点标签（中间、行内代码里、或围栏代码块里），
// 老实现把它当成真锚点，于是"从锚点到消息结尾"整段被抽进 thinking，正文只剩前半截 ——
// 用户看到的是"半条消息没了"，还以为是模型输出被截断。
// 老实现的两个缺陷：
//   ① `src.search(/<thinking>/i)` 对**未闭合**的锚点无条件把后面所有内容吞掉；
//   ② 完全不认 Markdown 代码 —— 写在围栏/行内代码里的锚点照样当真锚点。
// 另外围栏代码块里的**成对**锚点还会把代码块内容整段搬进思维链（代码块被掏空）。
//
// 开围栏：行首（最多 3 空格缩进）+ 至少 3 个 ` 或 ~，其后是信息串。
// 与 render.js 的 parseBodySegments 用同一套 CommonMark 规则，免得两处对"代码块"的判断打架。
// 收围栏：同样最多缩进 3 空格、字符相同、长度不少于开围栏、其后只有空白。
// ↓↓ 下面到 MIRROR_END 之间的代码，harness_thinking_parse.html 里有一份**逐字**镜像（详见那边的说明）
/* MIRROR_START */
// 与上面导出的 stripFuncTags 同一份实现：这里再写一遍，是为了让镜像块自带依赖。
// 导出的那个改成一行转调（行为完全一样；stripFuncTagsBase 不是导出名，不对外暴露）。
function stripFuncTagsBase(text) {
    return String(text || '')
        .replace(/<ofai_func\s+[^>]*>[\s\S]*?<\/ofai_func>/g, '')
        .replace(/<ofai_func\s+[^/]*\/>/g, '');
}
const THINK_FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const THINK_FENCE_CLOSE_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
/**
 * 找出所有**围栏代码块**区间 [start, end)。
 * 未闭合的围栏一路算到结尾：那多半是模型正在往下吐代码块（或自己写错了一个孤零零的 ```），
 * 无论哪种，里面的锚点都只是"代码里的字"，不能当锚点 —— 宁可少抽一次思维链，
 * 也不能把用户该看到的正文吞掉。
 */
function thinkingFenceRanges(s) {
    const ranges = [];
    let i = 0;
    while (i < s.length) {
        const open = findThinkingFenceOpen(s, i);
        if (!open) break;
        const lineEnd = s.indexOf('\n', open.index);
        const bodyStart = lineEnd < 0 ? s.length : lineEnd + 1;
        const close = findThinkingFenceClose(s, bodyStart, open);
        if (!close) {
            ranges.push([open.index, s.length]);
            break;
        }
        const closeLineEnd = s.indexOf('\n', close.index);
        i = closeLineEnd < 0 ? s.length : closeLineEnd + 1;
        ranges.push([open.index, i]);
    }
    return ranges;
}

function findThinkingFenceOpen(s, from) {
    let p = from;
    while (p <= s.length) {
        const nl = s.indexOf('\n', p);
        const end = nl < 0 ? s.length : nl;
        const m = s.slice(p, end).match(THINK_FENCE_OPEN_RE);
        if (m) {
            // 反引号围栏的信息串里不能再出现反引号，否则它是普通正文（CommonMark）
            const info = m[3] || '';
            if (m[2][0] !== '`' || info.indexOf('`') < 0) {
                return { index: p, indent: m[1].length, char: m[2][0], len: m[2].length };
            }
        }
        if (nl < 0) return null;
        p = nl + 1;
    }
    return null;
}

function findThinkingFenceClose(s, from, open) {
    let p = from;
    while (p <= s.length) {
        const nl = s.indexOf('\n', p);
        const end = nl < 0 ? s.length : nl;
        const m = s.slice(p, end).match(THINK_FENCE_CLOSE_RE);
        if (m && m[2][0] === open.char && m[2].length >= open.len) return { index: p };
        if (nl < 0) return null;
        p = nl + 1;
    }
    return null;
}

/**
 * 把**不该被当成锚点**的写法抠成哨兵，让后面的锚点扫描看不见它们：
 *   ① 围栏代码块内部；
 *   ② 行内代码 `` `…` ``（只认同一行内成对的反引号；没闭合的行内代码不算，避免一个孤立反引号
 *      把它后面整段正文都屏蔽掉 —— 那又是另一种"正文丢失"）。
 * 哨兵用 \u0000 包起来：正则会把它当普通字符，且真实消息里不会出现。
 * 返回 { masked, lit }：lit[i] 是第 i 个哨兵对应的**原文**，还原时按序拼回去。
 */
function maskThinkingLiteralRegions(src) {
    const lit = [];
    const fenceMasked = [];
    for (const [a, b] of thinkingFenceRanges(src)) {
        lit.push(src.slice(a, b));
        fenceMasked.push([a, b, '\u0000THKLIT' + (lit.length - 1) + '\u0000']);
    }
    let out = src;
    for (let i = fenceMasked.length - 1; i >= 0; i--) {
        const [a, b, ph] = fenceMasked[i];
        out = out.slice(0, a) + ph + out.slice(b);
    }
    // 行内代码在围栏外才处理：围栏里的 ``` 已经被上面整段换掉了，这里扫不到。
    out = out.replace(/`[^`\n]*<thinking[^`\n]*`/gi, (m) => {
        lit.push(m);
        return '\u0000THKLIT' + (lit.length - 1) + '\u0000';
    });
    return { masked: out, lit };
}

export function parseThinkingAndBody(raw) {
    const src = String(raw || '');
    const { masked, lit } = maskThinkingLiteralRegions(src);
    // 把哨兵还原成原文。正文和思维链都要走这一步：围栏/行内代码里的锚点是"普通文字"，
    // 必须一字不差地回到正文里，而不是消失。
    const restore = (s) => String(s).replace(/\u0000THKLIT(\d+)\u0000/g, (_, i) => lit[Number(i)] || '');
    const takes = [];
    // 被抽走的思维链内容里可能含**代码块**（模型常在思维链里写代码），
    // 所以入账前先把哨兵还原成原文，别把哨兵字符写进折叠面板。
    // 闭对直接删空：内容已经进 takes 了，正文这边删掉正好是"没损失"。
    const stripped = masked.replace(/<thinking>([\s\S]*?)<\/thinking>/gi, (_, inner) => {
        takes.push(restore(inner));
        return '';
    });
    // stripped 里残留的 <thinking> 一定是**未闭合**的那个。拿它回 masked 里定位：
    // 不靠下标映射（闭对被删掉会让下标偏移、绕一圈容易错），直接用同一个标签字面量找回原位置。
    const strayM = stripped.match(/<thinking>/i);
    let thinking = '';
    // 正文默认取 **stripped**（闭对已经被删掉的那份），不是 src：
    // 否则闭对的内容会同时出现在 thinking 和正文里（复制一份，等于渲染错）。
    let body = stripped;
    const openIdx = strayM ? masked.indexOf(strayM[0]) : -1;
    // ── 判据：一个**未闭合**的锚点，什么时候算"模型真的开始吐思维链"？──────────
    // 只在它出现在**消息最前面**（前面只有空白）时才算。理由是两类文本的分布完全不同：
    //   · 真思维链是模型"先想后说"的产物，必然在最前面，正文一个字都还没写；
    //   · 而 AI **提到/引用/解释**这个标签时，前面必然已经有解释性正文（用户截图就是
    //     "……我在回复里原样写了 `thinking` 标签……"），它出现在正文中间。
    // 判据取最保守的形式（要求"最前面"）而不是"第一段/第一行"：宁可漏抽一次思维链
    // （内容照样以普通正文显示给用户看），也绝不把用户该看的正文吞进折叠面板 ——
    // 前者只是可恢复的显示差异，后者是实打实的内容丢失。
    if (openIdx >= 0 && /^\s*$/.test(masked.slice(0, openIdx))) {
        thinking = masked.slice(openIdx).replace(/<thinking>/i, '');
        body = masked.slice(0, openIdx);
    }
    // 其余情况（中间提到锚点、代码里的锚点）一律不算锚点：原样留在正文里。
    thinking = restore(thinking) + takes.join('');
    // stripFuncTags 也必须作用在 **masked** 上：否则写在围栏代码块里的 `<ofai_func …>`
    // 会被删掉 —— 那和思维链锚点是同一类"代码框里的字被当成标记吃掉"的内容丢失。
    // 注意：这一行本身没动（原来怎么写还是怎么写），只是喂给它的字符串换成了带哨兵的那份，
    // 之后 restore 把围栏原文一字不差地放回来。
    body = restore(stripFuncTagsBase(body).replace(/<ofai_func\b[\s\S]*$/i, ''));
    return { thinking, body: body.trim() };
}
/* MIRROR_END */

export function parseCodexActions(text) {
    const actions = [];
    const re = /<ofai_(\w+)([^>]*)>([\s\S]*?)<\/ofai_\1>/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        actions.push({ type: m[1], attrs: parseAttrs(m[2]), content: m[3].trim() });
    }
    const reSelf = /<ofai_(\w+)([^/]*?)\/>/g;
    while ((m = reSelf.exec(text)) !== null) {
        actions.push({ type: m[1], attrs: parseAttrs(m[2]), content: '' });
    }
    return actions;
}
