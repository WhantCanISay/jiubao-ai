/**
 * 浮动窗 —— dockview 那套「floating group」的手感，手写一份。
 *
 * ── 为什么不直接把 dockview-core 装进来 ─────────────────────────────────────
 *
 * 看过它的结构：dockview 是**布局引擎**（gridview → group → panel），核心价值是"把任意面板
 * 拖进任意格子里"；它要接管整块容器的 DOM，面板内容得通过 `api.addPanel({ component })`
 * 交进去。而我们这三块面板（文件列 / 文件预览 / 子 agent）各有自己的挂载、标签栏、几何持久化
 * 和手机端形态（覆盖 / 模态），塞进它的 API 等于把三个模块重写一遍，还要为手机端再留一套。
 * 它还自带一整套主题变量和类名，跟插件现有的 `--ofai-*` 主题是两套皮肤，叠在一起必然打架。
 *
 * 这里真正想要的只有这么几件事：**一条能拖的标题栏、八向缩放、双击/按钮最大化、点谁谁浮上来、
 * 关掉再开位置还在**。不到 300 行，还不必往扩展里塞 500KB 的 core。
 * ⇒ 所以：**抄规范，不抄引擎**。
 *
 * ── 这套规范具体抄了哪几条 ─────────────────────────────────────────────────
 *
 *   1. 只有"组头"（.ofai-agent-overlay-head + 标签栏那几像素）是拖拽把手，正文里怎么选字都不会
 *      把窗口带跑 —— 事件里显式排除 button / input / .ofai-tab / a。
 *   2. 八向缩放的命中区贴在**面板边缘外沿**（不吃内容），光标按方向给 n/s/e/w/ne/…，
 *      拖的时候不选字（body 挂 ofai-fw-busy）。
 *   3. 双击组头 = 最大化 / 还原。最大化铺满"工作区"（overlay 的内边距里那一块，跟窗口默认
 *      居中时的留白对齐），还原回上一次的窗口几何。
 *   4. 点哪层浮到哪层：模态窗在自身档内抬升（起点 2147483370，必须高过侧栏 2147483100）；
 *      非模态窗固定在 2147483270：高于侧栏/标注，但低于引用、设置、确认等真正的对话框。
 *   5. 几何落盘到 `OFAI.settings.floatGeom[key]`，关掉再开原样回来；但如果那个位置在当前视口里
 *      已经不可达（换了显示器 / 缩了窗口），读回来时**先夹进可视区**，不会出现"窗口跑到屏幕外"。
 *   6. 只在电脑端浮动态（`modal` 模态子 agent / `modeless` 非模态文件预览）启用；
 *      popout / dock（窄屏、手机）一律摘掉把手并清掉内联几何，交回给 overlay-shell 那套算。
 *
 * 日期：2026-11-29（Asia/Shanghai）
 */

import { OFAI, getCtx } from '../src/state.js';
import { persistChromePrefs } from '../src/persist.js';
import { onOverlayLayout, syncOverlayLayouts } from './overlay-shell.js';

/** 模态子 agent 的 z 起点。必须 > #ofai-sidebar 的 2147483100（见 shell.css 那几条）。 */
const BASE_Z = 2147483370;
/** 非模态文件窗的固定层：仍高于侧栏/标注，但让引用弹窗(3295)和设置/确认/管理器(3300+)都在它上面。 */
const MODELESS_Z = 2147483270;
/** 面板最小尺寸：再小就塞不下标签栏 + 一行内容了。 */
const MIN_W = 560;
const MIN_H = 340;
/** 拖 / 缩时至少要有这么宽一块留在视口里，保证还抓得回来。 */
const KEEP = 64;
const SIDES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

let zTop = BASE_Z;
/** 当前"聚焦"的那块面板（dockview 里活动组会亮一条强调边）。 */
let focused = null;

/** overlay → 状态。用 WeakMap 是为了面板被摘掉重挂时不留垃圾。 */
const REG = new Map();

/** 拖 / 缩结束后要落盘的脏标记（pointerup 才写一次，不是每帧写）。 */
let saving = 0;

// ── 几何读写 ──────────────────────────────────────────────────────────────

/**
 * 浮窗几何只有一格「最近交互」记忆，不再按 file / agent 各存一份。
 *
 * 规范形状：OFAI.settings.floatGeom = { last: { key, x, y, w, h, max } }。
 * x/y/w/h 始终是**窗口化**的边界；max 只说明这个窗口最后处于最大化。
 * 这样即使最后一下是最大化，原来的窗口化大小/位置也没有被满屏尺寸覆盖，
 * 还原（包括刷新后还原）仍能回到原来的窗口大小。
 *
 * 旧版是 { file: {...}, agent: {...} }，没有时间戳可判定谁最后。升级后由
 * 第一个真正打开/恢复的浮窗认领自己的旧记录并转成单槽；另一份从此不再读取。
 */
const LAST_GEOM = 'last';
const GEOM_PENDING_KEY = 'ofai.floatGeom.pending.v1';
const GEOM_NUM = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : NaN);

function normalizeGeom(raw, keyHint = '') {
    if (!raw || typeof raw !== 'object') return null;
    const key = String(raw.key || keyHint || '').trim();
    const x = GEOM_NUM(raw.x);
    const y = GEOM_NUM(raw.y);
    const w = GEOM_NUM(raw.w);
    const h = GEOM_NUM(raw.h);
    if (!key || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
    const at = Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0;
    return { key, x, y, w, h, max: !!raw.max, at };
}

function allGeom() {
    const g = OFAI.settings && OFAI.settings.floatGeom;
    return g && typeof g === 'object' ? g : {};
}

function pendingGeomRecord() {
    try {
        const raw = JSON.parse(localStorage.getItem(GEOM_PENDING_KEY) || 'null');
        const rec = normalizeGeom(raw);
        return rec && rec.at > 0 ? rec : null;
    } catch { return null; }
}

/** 当前唯一保存的记录：未确认落盘的本地日志比服务器旧设置新时先取日志。 */
function lastGeomRecord() {
    const stored = normalizeGeom(allGeom()[LAST_GEOM]);
    const pending = pendingGeomRecord();
    if (pending && (!stored || pending.at > stored.at)) {
        // 刷新把异步保存打断时，下一次读直接把这份记录接回内存；打开浮窗后会再补写。
        try { OFAI.settings.floatGeom = { [LAST_GEOM]: pending }; } catch { /* 只读环境仍可返回 */ }
        return pending;
    }
    return stored;
}

/** 读某个面板存下来的几何：只有它正是最后交互的那一个才返回，其它窗口没有专属记录。 */
export function floatGeomOf(key) {
    const rec = lastGeomRecord();
    if (!rec || rec.key !== String(key || '')) return null;
    return { x: rec.x, y: rec.y, w: rec.w, h: rec.h, max: rec.max };
}

/** 单次升级迁移：仅当新槽还不存在时，允许当前打开的那一个认领自己的旧 key。 */
function claimLegacyGeom(key) {
    const bag = allGeom();
    if (lastGeomRecord()) return null;
    if (!key || key === LAST_GEOM) return null;
    const legacy = normalizeGeom(bag[key], key);
    if (!legacy) return null;
    OFAI.settings.floatGeom = { [LAST_GEOM]: legacy };
    return legacy;
}

function sameGeomRecord(a, b) {
    return !!a && !!b && a.key === b.key && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.max === b.max;
}

let geomSaveRunning = false, geomSaveAgain = false, tavernSettingsModule;

function writePendingGeom(rec) {
    try { localStorage.setItem(GEOM_PENDING_KEY, JSON.stringify({ ...rec, pending: true })); } catch { /* 不可用仍有内存 */ }
}

function clearPendingGeom(at) {
    try {
        const cur = pendingGeomRecord();
        if (!cur || cur.at === at) localStorage.removeItem(GEOM_PENDING_KEY);
    } catch { /* ignore */ }
}

/**
 * saveSettingsDebounced 在这版酒馆是1s；直接调用 script.js 导出的 saveSettings()（已有扩展
 * 这样用），并合并连续拖动中的多份快照，保证旧请求不会最后到达把新位置写回去。
 * 若页面在请求完成前离开，localStorage 的待确认日志仍在，下轮读取时先恢复再补写。
 */
async function flushGeomToTavern() {
    geomSaveAgain = true;
    if (geomSaveRunning) return;
    geomSaveRunning = true;
    try {
        while (geomSaveAgain) {
            geomSaveAgain = false;
            const flushingAt = lastGeomRecord()?.at || 0;
            let saved = false;
            try {
                if (tavernSettingsModule === undefined) {
                    tavernSettingsModule = import('/script.js').catch(() => null);
                }
                const mod = await tavernSettingsModule;
                if (mod && typeof mod.saveSettings === 'function') {
                    await mod.saveSettings();
                    saved = true;
                }
            } catch { /* 下面试上下文的保存口 */ }
            if (!saved) {
                try {
                    const ctx = getCtx();
                    if (ctx && typeof ctx.saveSettings === 'function') { await ctx.saveSettings(); saved = true; }
                } catch { /* 保留本地待确认日志，下次打开再补 */ }
            }
            // 只确认本次真正写出的时间戳；等待期间又存了更新的 at，就不能清掉新日志。
            if (saved && flushingAt) {
                const now = lastGeomRecord();
                if (!now || now.at === flushingAt) clearPendingGeom(flushingAt);
            }
        }
    } finally { geomSaveRunning = false; }
}

/** 写入唯一最近记录：内存、同步本地日志、后台设置保存三路同一份快照。 */
function saveGeom(key, geom) {
    if (!key) return false;
    const k = String(key);
    const prev = lastGeomRecord();
    const stamp = Math.max(Date.now(), (prev?.at || 0) + 1);
    const next = geom ? normalizeGeom({ ...geom, key: k, at: stamp }, k) : null;
    if (geom && !next) return false;
    // 清某一个窗口的记忆：只有它正是最后那一个才清，不能因复位 A 把 B 的记忆删掉。
    if (!next) {
        if (!prev || prev.key !== k) return false;
        OFAI.settings.floatGeom = {};
        clearPendingGeom(prev.at);
    } else {
        if (sameGeomRecord(prev, next)) return false;
        OFAI.settings.floatGeom = { [LAST_GEOM]: next };
        writePendingGeom(next);
    }
    saving += 1;
    try { persistChromePrefs(); } catch { /* 本地日志已同步写好 */ }
    void flushGeomToTavern();
    return true;
}

/** overlay 的内边距圈出来的那块"工作区"（= 最大化时铺满的范围）。 */
/**
 * 带缓存的工作区查询。
 *
 * 为什么缓存：workArea 要读 overlay 的矩形 + 计算样式，而拖动手势里 pointerdown 刚给元素
 * 加过类（布局已被弄脏），这时去读就是一次**全页强制布局**（实测 46ms，页面 11 万节点）。
 * 工作区只跟"视口尺寸 + overlay 的 padding"有关，这两样在手势期间不会变，按视口尺寸缓存即可。
 */
function areaCached(overlay) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const c = overlay.__ofaiArea;
    if (c && c.vw === vw && c.vh === vh) return c;
    const a = { ...workArea(overlay), vw, vh };
    overlay.__ofaiArea = a;
    return a;
}

function workArea(overlay) {
    const cs = getComputedStyle(overlay);
    const px = (v) => parseFloat(v) || 0;
    const r = overlay.getBoundingClientRect();
    const x = r.left + px(cs.paddingLeft);
    const y = r.top + px(cs.paddingTop);
    const w = Math.max(MIN_W, r.width - px(cs.paddingLeft) - px(cs.paddingRight));
    const h = Math.max(MIN_H, r.height - px(cs.paddingTop) - px(cs.paddingBottom));
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/**
 * 把几何夹进可视区：宽高先按视口和工作区夹，再保证左上角不会把整块窗口推到屏幕外
 * （横向至少留 KEEP 那么宽、纵向至少留一格组头的高度，否则抓手就找不回来了）。
 */
function clampGeom(g, overlay, 预算工作区) {
    // 预算工作区是给"每帧调用"的路子（拖动手势）留的：workArea 要读 overlay 的矩形，
    // 而拖动时上一拍刚写过 transform —— 每步都读一次 = 强制同步布局（实测 1.16ms → 7.83ms/步）。
    const area = 预算工作区 || workArea(overlay);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 最大化是真正的窗口铺满：贴住视口四边、零外边距，不再夹进 16px 的窗口化留白。
    // 还原/拖动（g.max=false）仍按原来的可视范围夹取。
    const maxed = !!g.max;
    const maxW = Math.max(MIN_W, vw - (maxed ? 0 : 16));
    const maxH = Math.max(MIN_H, vh - (maxed ? 0 : 16));
    const w = maxed ? vw : Math.round(Math.min(Math.max(g.w, MIN_W), maxW));
    const h = maxed ? vh : Math.round(Math.min(Math.max(g.h, MIN_H), maxH));
    const headH = 40;
    const x = maxed ? 0 : Math.round(Math.min(Math.max(g.x, KEEP - w), vw - KEEP));
    const y = maxed ? 0 : Math.round(Math.min(Math.max(g.y, 0), vh - headH));
    return { x, y, w, h, max: !!g.max, area };
}

/** 把几何写到面板上（inline，压过 CSS 里那几条 min() 默认值）。 */
function applyGeom(overlay, g) {
    const panel = panelOf(overlay);
    if (!panel) return;
    if (!g) {
        // 回到"CSS 说了算"的默认态：居中、min(1120,94vw) × min(84vh,980)
        for (const k of ['position', 'left', 'top', 'width', 'height', 'margin', 'max-width', 'max-height']) {
            panel.style.removeProperty(k);
        }
        return;
    }
    panel.style.position = 'absolute';
    panel.style.margin = '0';
    panel.style.maxWidth = 'none';
    panel.style.maxHeight = 'none';
    panel.style.left = g.x + 'px';
    panel.style.top = g.y + 'px';
    panel.style.width = g.w + 'px';
    panel.style.height = g.h + 'px';
}

function panelOf(overlay) {
    return overlay ? overlay.querySelector(':scope > .ofai-agent-overlay-panel') : null;
}

/** 从面板的当前实际矩形读几何（拖动/缩放都以它为准，不信内存里的旧值）。 */
function liveGeom(overlay) {
    const panel = panelOf(overlay);
    if (!panel) return null;
    const r = panel.getBoundingClientRect();
    // 打开动画 ofai-panel-in 会临时 translateY(8px)，拖动期间也会写 translate3d。
    // getBoundingClientRect 含 transform；记位置必须取去掉平移后的落位，否则会把入场帧存成记忆。
    let dx = 0, dy = 0;
    const tr = getComputedStyle(panel).transform;
    if (tr && tr !== 'none') {
        try { const m = new DOMMatrixReadOnly(tr); dx = m.m41 || 0; dy = m.m42 || 0; } catch { /* 非矩阵变换按没有平移 */ }
    }
    return {
        x: Math.round(r.left - dx), y: Math.round(r.top - dy),
        w: Math.round(r.width), h: Math.round(r.height),
    };
}

// ── 聚焦 / z 序 ───────────────────────────────────────────────────────────

function raise(overlay) {
    const st = REG.get(overlay);
    if (!st || !st.enabled) return;
    if (st.mode === 'modeless') {
        overlay.style.zIndex = String(MODELESS_Z);
    } else {
        zTop += 1;
        overlay.style.zIndex = String(zTop);
    }
    if (focused && focused !== overlay) focused.classList.remove('ofai-fw-focus');
    focused = overlay;
    overlay.classList.add('ofai-fw-focus');
}

/** 最近一次真实交互（点入、键盘焦点、滚轮、拖/缩收尾、最大/还原）把这一扇写进唯一槽。 */
function rememberCurrent(overlay) {
    const st = REG.get(overlay);
    if (!st || !st.enabled || !overlay.isConnected) return false;
    if (!st.geom) {
        const cur = liveGeom(overlay);
        if (!cur) return false;
        st.geom = { ...cur, max: false };
    }
    // 最大化时运行时 st.geom 是整视口；记忆槽存的是它还原后应回去的窗口化边界。
    let bounds = st.geom;
    if (st.geom.max) {
        bounds = (st.prev && !st.prev.max) ? st.prev : lastGeomRecord();
        if (!bounds || bounds.key && bounds.key !== st.key) return false;
    }
    return saveGeom(st.key, {
        x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h,
        max: !!st.geom.max,
    });
}

let restoreFocusQueued = false;
/** 若一次布局同时恢复了多扇窗，等这一轮同步布局结束后，把焦点样式还给记录里的最后一扇。 */
function queueFocusRestore() {
    if (restoreFocusQueued) return;
    restoreFocusQueued = true;
    queueMicrotask(() => {
        restoreFocusQueued = false;
        const rec = lastGeomRecord();
        if (!rec) return;
        for (const [ov, st] of REG) {
            if (st.enabled && st.key === rec.key && ov.isConnected) { raise(ov); break; }
        }
    });
}

// ── 拖动 / 缩放 ───────────────────────────────────────────────────────────

/**
 * 一条通用的指针手势：down 起、window 上跟 move / up。
 *
 * 为什么监听挂 window 而不是把手自己 + setPointerCapture：
 *   探针里 dispatch 的是**合成** PointerEvent，背后没有真指针，`setPointerCapture` 会抛；
 *   挂 window 对真指针和合成事件一样有效（真指针在拖动中本来就一直在窗口里）。
 *   capture 仍然试一下 —— 真机上它能防止"指针滑出窗口就丢事件"。
 */
function startGesture(overlay, e, kind, side) {
    const st = REG.get(overlay);
    if (!st || !st.enabled) return;
    if (e.button != null && e.button !== 0) return;
    raise(overlay);
    const sx = e.clientX;
    const sy = e.clientY;
    // ⚠️ 这里**一个几何都不读**（liveGeom / workArea 都是同步布局）：
    //    绝大多数 pointerdown 只是"点一下窗、把它抬上来"，白送一次布局不值。
    //    悬浮球那边也是这条口径（见 float-btn.js 里 dragTo 的注释）。
    //    真拖起来之后由 ensureBase() 在第一次移动时补算，并缓存进手势对象。
    st.gesture = { kind, side, sx, sy, base: null, geom: null, moved: false, overlay, area: null, panel: null };
    overlay.classList.add(kind === 'move' ? 'ofai-fw-dragging' : 'ofai-fw-resizing');
    document.body.classList.add('ofai-fw-busy');

    /** 懒算：第一次真正移动时才读几何（工作区矩形、面板节点一起缓存，后面每步都不再读）。 */
    const ensureBase = (g) => {
        if (!g || g.base) return g;
        // 优先用已经落盘/已知的几何（applyFloatLayout 时写进 st.geom 的那份）：
        // 这样pointerdown 之后第一次移动**一个矩形都不读**，也就没有那次 46ms 的强制布局。
        // 只有"从没量过"（CSS 默认居中态）才走 liveGeom 读一次。
        const cur = st.geom ? { ...st.geom } : liveGeom(overlay);
        if (!cur) return null;
        g.base = { ...cur };
        g.geom = { ...cur };
        g.area = areaCached(overlay);
        g.panel = panelOf(overlay);
        // 改尺寸的手势：从第一次真正移动开始钉住正文宽度（pointerdown 时不量，省一次布局）
        if (g.kind !== 'move') 冻结正文(overlay);
        return g;
    };

    const onMove = (ev) => {
        const g = ensureBase(st.gesture);
        if (!g) return;
        const dx = ev.clientX - g.sx;
        const dy = ev.clientY - g.sy;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) g.moved = true;
        const next = computeGesture(g, dx, dy);
        g.geom = next;
        if (g.kind === 'move') {
            // 拖动期间只写 transform：一个带 300 条消息（1.2 万节点）的面板，每帧改 left/top 会逼着
            // 浏览器重排 + 重绘整块内容（实测 17.6ms/帧）；transform 走合成层，内容只栅格化一次。
            // 夹取仍然照做 —— 位移取 computeGesture 夹过之后的 x/y，所以拖到边上不会跑出屏幕，
            // 松手也不会"啪"地弹回来。
            writeTransformNextFrame(g.panel, next.x - g.base.x, next.y - g.base.y);
        } else {
            writeFrame(overlay, next);
        }
        ev.preventDefault?.();
    };
    const onUp = () => {
        const g = st.gesture;
        st.gesture = null;
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        overlay.classList.remove('ofai-fw-dragging', 'ofai-fw-resizing');
        document.body.classList.remove('ofai-fw-busy');
        // 收尾这一下**同步**写：探针读完手势马上量矩形，不能还等着一帧
        if (frameRaf) { cancelAnimationFrame(frameRaf); frameRaf = 0; }
        // 落位：先量好 transform 的位移，再在同一拍里写成 left/top 并把 transform 清掉。
        // 顺序不能反 —— 先清 transform 再写 left/top 会闪一帧回到起点。
        if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; dragPending = null; }
        const pnl = panelOf(overlay);
        if (pnl) pnl.style.removeProperty('transform');
        // 松手：先把新宽度写回去（applyGeom 就在下一行），再解冻，只重排这一次
        解冻正文(overlay);
        // 只"点了一下"的话 geom 还是 null（几何是懒算的）—— 这时绝不能调 applyGeom，
        // 那等于把窗口按"默认几何"重置一次（点一下窗就跳回屏幕中间）。
        if (g && g.moved && g.geom) applyGeom(overlay, g.geom);
        framePending = null;
        if (g && g.moved) {
            st.geom = { ...g.geom, max: false };
            saveGeom(st.key, st.geom);
        }
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    try { e.target.setPointerCapture?.(e.pointerId); } catch { /* 合成事件没有真指针 */ }
    e.preventDefault?.();
}

function computeGesture(g, dx, dy) {
    const base = g.base;
    let x = base.x;
    let y = base.y;
    let w = base.w;
    let h = base.h;
    if (g.kind === 'move') {
        x = base.x + dx;
        y = base.y + dy;
    } else {
        const s = g.side;
        if (s.includes('e')) w = base.w + dx;
        if (s.includes('s')) h = base.h + dy;
        if (s.includes('w')) { w = base.w - dx; x = base.x + dx; }
        if (s.includes('n')) { h = base.h - dy; y = base.y + dy; }
        // 缩到最小尺寸时，西/北边要"顶住"：否则往左拖过头会让右边界跟着跑
        if (w < MIN_W) { if (s.includes('w')) x = base.x + base.w - MIN_W; w = MIN_W; }
        if (h < MIN_H) { if (s.includes('n')) y = base.y + base.h - MIN_H; h = MIN_H; }
    }
    return clampGeom({ x, y, w, h, max: false }, g.overlay, g.area);
}

/**
 * 拖动期间的位移：一帧只写一次 transform（悬浮球那条路也是这么干的）。
 *
 * 为什么必须批处理：真实鼠标 125~1000Hz，pointermove 比帧密得多。每来一个事件就写一次
 * style.transform 看着"只是赋值"，实际每次都让样式表失效、进一次 invalidation 队列。
 * float-btn.js 的注释里有实测数字（旧写法 571 次/秒样式重算，占全部掉帧的 56%），
 * 窗口比球大得多，同一个病只会更明显。所以：手势里只记 pending 值，rAF 里统一写一次。
 */
let dragRaf = 0;
let dragPending = null;
function writeTransformNextFrame(panel, dx, dy) {
    dragPending = { panel, dx: Math.round(dx), dy: Math.round(dy) };
    if (dragRaf) return;
    dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        const q = dragPending;
        dragPending = null;
        if (!q) return;
        writeTransform(q.panel, q.dx, q.dy);
    });
}

/**
 * 缩放期间"钉住正文宽度"。
 *
 * 为什么需要：改窗口（拖我们自己的边框，或者拖浏览器窗口）会让面板宽度每帧变一次，
 * 而面板里挂着整篇文档 —— 于是每一帧都要把文档重排一遍再提交一遍。真机 trace 里这段
 * 每秒有 800ms 以上压在渲染主线程上，提交（Commit）单次最长 595ms，JS 却只有 737ms：
 * 代价全在"重新排 + 重新提交"，而且随文档变长而上涨（用户的原话是"这两件事本该无关"）。
 *
 * 做法：外框照常跟手，正文容器的宽度钉在缩放前的像素值，临时裁掉溢出；松手/停手那一刻
 * 解冻，按新宽度重排一次。这样每一帧只动外框，成本与内容量无关。
 *
 * 钉哪几个节点：滚动容器（正文的直接视口）和正文盒。少了不生效；宽了会把标签栏、
 * 手柄一起钉住，缩放手势里就会出现"框在动、标签栏不动"的裂缝 —— 所以只认这三个。
 */
const 冻结选择器 = [
    '.ofai-file-preview-body',
    '#ofai-file-overlay-conv',
    '#ofai-agent-overlay-conv',
].join(',');

/** 诊断开关：`<html data-ofai-no-resize-freeze="1">` 时不冻结（给 A/B 量尺用）。 */
function 冻结开() {
    return document.documentElement.dataset.ofaiNoResizeFreeze !== '1';
}

function 冻结正文(overlay) {
    if (!overlay || !冻结开()) return null;
    const 已 = overlay.__ofaiFrozen;
    if (已) return 已;                                  // 已经在冻结态，别重复量
    if (!overlay.querySelector(冻结选择器)) return null; // 面板里没有正文，不用管
    const 项 = [];
    for (const el of overlay.querySelectorAll(冻结选择器)) {
        const q = el.getBoundingClientRect();
        if (q.width < 1) continue;
        // 宽度写死成当前像素值：面板再怎么变宽变窄，正文都不重排
        项.push({
            el,
            w: Math.round(q.width),
            旧宽: el.style.width,
            旧溢出: el.style.overflow,
            旧裁边: el.style.contain,
        });
        el.style.width = Math.round(q.width) + 'px';
        el.style.overflow = 'hidden';
        // contain:paint 让"裁掉的部分"连绘制都不用管（钉宽之后本来也不该再画到外面）
        el.style.contain = 'paint';
    }
    if (!项.length) return null;
    overlay.__ofaiFrozen = 项;
    return 项;
}

function 解冻正文(overlay) {
    const 项 = overlay && overlay.__ofaiFrozen;
    if (!项) return;
    overlay.__ofaiFrozen = null;
    for (const it of 项) {
        it.el.style.width = it.旧宽 || '';
        it.el.style.overflow = it.旧溢出 || '';
        it.el.style.contain = it.旧裁边 || '';
    }
}

/**
 * 拖动期间的位移：只写 transform，不碰 left/top。
 *
 * 为什么不是"每帧写一次 left/top"：窗口里挂着整块内容（子 agent 的消息列表实测 1.2 万节点），
 * 改 left/top 会让浏览器把这块内容重排 + 重绘；transform 只挪合成层，内容不用重画。
 * 松手那一刻才落成 left/top（见 startGesture 的 onUp），所以落盘、还原、探针量矩形全都照旧。
 */
function writeTransform(panel, dx, dy) {
    if (!panel) return;
    panel.style.transform = dx || dy ? `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0)` : '';
}

/** 通知共用标题栏：浮窗/最大化的类刚变了（双击标题栏、拖动解除最大化也走同一条）。 */
function announceFloatMode(overlay) {
    if (!overlay || typeof CustomEvent !== 'function') return;
    try {
        overlay.dispatchEvent(new CustomEvent('ofai-float-mode-changed', { bubbles: true }));
    } catch { /* 通知是刷新图标用的，不参与几何本身 */ }
}

/** 每帧只写一次几何（拖动时 pointermove 可能比帧还密）。 */
let frameRaf = 0;
let framePending = null;
function writeFrame(overlay, g) {
    framePending = { overlay, g };
    if (frameRaf) return;
    frameRaf = requestAnimationFrame(() => {
        frameRaf = 0;
        const p = framePending;
        framePending = null;
        if (p) applyGeom(p.overlay, p.g);
    });
}

// ── 最大化 / 还原 ─────────────────────────────────────────────────────────

/** 双击组头 / 点组操作里的「⤢」都走这里。 */
export function toggleFloatMax(overlay) {
    const st = REG.get(overlay);
    if (!st || !st.enabled) return false;
    raise(overlay);
    if (st.geom && st.geom.max) {
        // 还原：回到最大化之前那份几何（没有就交回 CSS 的居中默认态）
        const back = st.prev || null;
        st.geom = back;
        applyGeom(overlay, back ? clampGeom(back, overlay) : null);
        if (st.geom) st.geom = { ...st.geom, max: false };
    } else {
        st.prev = st.geom ? { ...st.geom } : liveGeom(overlay);
        // 浏览器式最大化：窗口本体铺满整个视口，标签栏顶住最上沿，四角变直角；
        // 窗口化时由 CSS 留出的外边距与标签栏顶部拖动带，只在非 max 状态存在。
        st.geom = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, max: true };
        applyGeom(overlay, st.geom);
    }
    overlay.classList.toggle('ofai-fw-max', !!(st.geom && st.geom.max));
    rememberCurrent(overlay);
    announceFloatMode(overlay);
    return true;
}

/**
 * 从**别处**（目前是"把标签拖出标签栏"）起一次窗口拖动：先把窗挪到指针下，再交给同一套手势。
 *
 * 为什么不让调用方自己算几何：夹取（clampGeom）、落盘（saveGeom）、
 * "最大化态自动解除"这几件事都只在这里有一份实现，绕过去就等于造第二套。
 *
 * grab 是指针要落在窗内哪个位置（默认落在标签栏上：x 80 / y 18），
 * 这样"从标签上抓起来"的手感是连贯的 —— 窗不是在别处凭空出现。
 */
export function beginFloatDrag(overlay, e, grab = { x: 80, y: 18 }) {
    const st = REG.get(overlay);
    if (!st || !st.enabled) return false;
    // 尺寸用**默认窗**那份，不是"停靠面板的宽"：停靠态那块面板只有侧栏那么宽（560），
    // 直接把它的宽搬过来，摘出来的窗会窄窄一条贴在指针上，看着像没摘成功。
    // 位置按指针算，尺寸回到居中默认态（min(1120,94vw) × min(84vh,980)）。
    const cur = liveGeom(overlay);
    const defW = Math.min(1120, Math.round(window.innerWidth * 0.94));
    const defH = Math.min(Math.round(window.innerHeight * 0.84), 980);
    const g = clampGeom({
        // 拖出来是"新开一扇窗"，不该有一半在屏幕外：x 至少贴住左边界（clampGeom 本身允许
        // 负 x，那是给"用户自己把窗拖到边上去"留的余地）
        x: Math.max(8, e.clientX - grab.x),
        y: Math.max(8, e.clientY - grab.y),
        w: cur ? Math.max(cur.w, defW) : defW,
        h: cur ? Math.max(cur.h, defH) : defH,
        max: false,
    }, overlay);
    st.geom = g;
    st.prev = null;
    applyGeom(overlay, g);
    overlay.classList.remove('ofai-fw-max');
    announceFloatMode(overlay);
    saveGeom(st.key, g);
    startGesture(overlay, e, 'move', '');
    return true;
}

// ── Float / Dock（dockview 的组操作那一对）──────────────────────────────────

/**
 * 把某一类面板在"浮动窗"和"停靠回侧栏"之间切一下。
 *
 * 为什么是"一次切一类"而不是"切这一块面板"：我们的模型里同类面板共用一个壳
 * （子 agent 一个、文件预览一个），所以浮/停是**这一类**的状态，存在 OFAI.floatGroups 里。
 * 切完调一次 syncOverlayLayouts()：overlay-shell 每次算布局都会现问 modalWhen，
 * 于是这类面板的模态类、内联几何、缩放把手全部自动跟着走。
 */
export function toggleGroupFloat(kind) {
    const k = String(kind || 'agent');
    if (!OFAI.floatGroups || typeof OFAI.floatGroups !== 'object') OFAI.floatGroups = { agent: true, file: false };
    const 浮着 = k === 'agent' ? OFAI.floatGroups.agent !== false : OFAI.floatGroups.file === true;
    OFAI.floatGroups[k] = !浮着;
    syncOverlayLayouts();
    return !浮着;
}

/** 复位到"刚打开时的居中默认态"（探针 / 排障用；界面上双击最大化再还原也能回到这里）。 */
export function resetFloatGeom(overlay) {    const st = REG.get(overlay);
    if (!st) return false;
    st.geom = null;
    st.prev = null;
    applyGeom(overlay, null);
    saveGeom(st.key, null);
    overlay.classList.remove('ofai-fw-max');
    return true;
}

// ── 布局联动 ──────────────────────────────────────────────────────────────

/**
 * overlay-shell 每次算完布局会调这里（见 ui/overlay-shell.js 的 notifyOverlayLayout）。
 * 只在模态态启用；别的布局一律摘干净 —— 尤其是内联几何，不然 popout 那套
 * （overlay 自己 absolute + 算出来的宽）会被面板上的 left/top 顶掉。
 */
export function applyFloatLayout(overlay, layout) {
    const st = REG.get(overlay);
    if (!st) return;
    const mode = (layout === 'modal' || layout === 'modeless') ? layout : '';
    const on = !!mode;
    if (!on) {
        if (st.enabled) {
            st.enabled = false;
            st.mode = '';
            overlay.classList.remove('ofai-fw', 'ofai-fw-focus', 'ofai-fw-max', 'ofai-fw-dragging', 'ofai-fw-resizing');
            overlay.style.removeProperty('z-index');
            applyGeom(overlay, null);
            if (focused === overlay) focused = null;
        }
        return;
    }
    if (!st.enabled) {
        st.enabled = true;
        st.mode = mode;
        overlay.classList.add('ofai-fw');
        // 只有最近交互的那一扇能读回记录；升级首开可认领自己的旧 key。
        const saved = floatGeomOf(st.key) || claimLegacyGeom(st.key);
        if (saved && saved.max) {
            // 持久化的 x/y/w/h 仍是窗口化边界；max 只是“重新打开时先最大化”，
            // 还原时还能回到这份窗口化几何，而不是被满屏尺寸顶掉。
            st.prev = { x: saved.x, y: saved.y, w: saved.w, h: saved.h, max: false };
            st.geom = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, max: true };
        } else {
            st.prev = null;
            st.geom = saved ? clampGeom(saved, overlay) : null;
        }
        applyGeom(overlay, st.geom);
        overlay.classList.toggle('ofai-fw-max', !!(st.geom && st.geom.max));
        if (saved) {
            queueFocusRestore();
            if (pendingGeomRecord()) void flushGeomToTavern(); // 上轮刷新打断的保存，现在续上
        } else rememberCurrent(overlay); // 新开的窗成为最后交互者，默认几何写进同一槽并清掉旧者
    } else if (st.geom) {
        st.mode = mode;
        // 视口变了（拖窗口 / 换屏幕）⇒ 重新夹一次，别让窗口留在屏幕外
        st.geom = clampGeom(st.geom, overlay);
        applyGeom(overlay, st.geom);
    } else st.mode = mode;
    raise(overlay);
}

// ── 挂载 ──────────────────────────────────────────────────────────────────

/** 建八个缩放把手（一次性，之后只靠 CSS 显示/隐藏）。 */
function makeHandles(overlay) {
    const panel = panelOf(overlay);
    if (!panel) return;
    if (panel.querySelector(':scope > .ofai-fw-handle')) return;
    for (const side of SIDES) {
        const h = document.createElement('div');
        h.className = 'ofai-fw-handle ofai-fw-' + side;
        h.dataset.ofaiFwSide = side;
        h.setAttribute('aria-hidden', 'true');
        h.addEventListener('pointerdown', (e) => startGesture(overlay, e, 'size', side));
        panel.appendChild(h);
    }
}

const DRAG_IGNORE = 'button, a, input, textarea, select, .ofai-tab, .ofai-tabbar-btn, .ofai-agent-overlay-close, .ofai-header-btn';

/**
 * 视口变了：把所有活着的浮动窗重新夹一次，顺手把已经脱离文档的记录清掉。
 * 全局一个监听（见 attachFloatWindow ③ 那段注释）。
 */
let winResizeHooked = false;
/** 窗口缩放这一串事件期间冻结正文，停手 140ms 再解冻（一次重排）。 */
let 窗缩放定时 = 0;
function 窗缩放开始(overlay) {
    冻结正文(overlay);
    if (窗缩放定时) clearTimeout(窗缩放定时);
    窗缩放定时 = setTimeout(() => {
        窗缩放定时 = 0;
        for (const ov of REG.keys()) 解冻正文(ov);
    }, 140);
}

function ensureWinResizeHook() {
    if (winResizeHooked) return;
    winResizeHooked = true;
    window.addEventListener('resize', () => {
        // 浏览器窗口也在变宽窄：先把正文钉住，停手再重排
        for (const ov of REG.keys()) 窗缩放开始(ov);
        for (const st of [...REG.values()]) {
            if (!st.overlay || !st.overlay.isConnected) { REG.delete(st.overlay); continue; }
            if (st.enabled && st.geom) applyFloatLayout(st.overlay, st.mode || 'modal');
        }
    });
}

// 只登记一次布局旁听：壳每算完一次布局就喊一声，这里按模态态启用 / 收摊。
let hooked = false;
function ensureHook() {
    if (hooked) return;
    hooked = true;
    onOverlayLayout((overlay, layout) => applyFloatLayout(overlay, layout));
}

/**
 * 把一块 overlay 变成"能拖能缩的浮动窗"。重复调用无副作用（按 overlay 去重）。
 * key 是几何落盘的键（'agent' / 'file'），换 key 会让旧几何留在设置里但不再被读。
 */
export function attachFloatWindow(overlay, key, opts = {}) {
    if (!overlay) return null;
    ensureHook();
    if (REG.has(overlay)) return REG.get(overlay);
    const st = { overlay, key: String(key || ''), enabled: false, mode: '', geom: null, prev: null, gesture: null };
    REG.set(overlay, st);
    makeHandles(overlay);

    const panel = panelOf(overlay);
    const head = panel ? panel.querySelector(':scope > .ofai-agent-overlay-head') : null;

    // ① 组头拖动：只认 head 自己那一行（标签栏的空白处也算 —— dockview 里整条组头都能拖）
    const onHeadDown = (e) => {
        if (!st.enabled) return;
        rememberCurrent(overlay);
        const t = e.target;
        if (t && t.closest && t.closest(DRAG_IGNORE)) return;
        startGesture(overlay, e, 'move', '');
    };
    head?.addEventListener('pointerdown', onHeadDown);
    overlay.addEventListener('pointerdown', (e) => {
        const t = e.target;
        if (!st.enabled) return;
        rememberCurrent(overlay);
        if (t && t.closest && t.closest('.ofai-tabbar')) {
            // 标签栏只有"空白处"能拖；标签本体留给标签层（点/拖标签是它的事）
            if (!t.closest('.ofai-tab, button')) onHeadDown(e);
            else raise(overlay);
            return;
        }
        raise(overlay);
    }, true);
    // 键盘进入、在窗内滚轮/按键也算与这一扇交互；同 key 同 bounds 的重复事件不写盘。
    overlay.addEventListener('focusin', () => { rememberCurrent(overlay); });
    overlay.addEventListener('wheel', () => { rememberCurrent(overlay); }, { capture: true, passive: true });
    overlay.addEventListener('keydown', () => { rememberCurrent(overlay); }, true);

    // ② 双击组头 = 最大化 / 还原
    head?.addEventListener('dblclick', (e) => {
        const t = e.target;
        if (t && t.closest && t.closest(DRAG_IGNORE)) return;
        toggleFloatMax(overlay);
    });
    // 子 agent 那块壳的 head 是**收掉的**（见 panel.css：多实例之后头在实例里），
    // 它最上面那一条就是标签栏 —— 所以标签栏的空白处也当组头用（单击能拖、双击能最大化）。
    overlay.addEventListener('dblclick', (e) => {
        const t = e.target;
        if (!st.enabled || !t || !t.closest) return;
        if (!t.closest('.ofai-tabbar')) return;
        if (t.closest('.ofai-tab, button')) return;
        toggleFloatMax(overlay);
    });

    // ③ 视口变了要重新夹一次（overlay-shell 的 resize 监听会带着布局通知进来，
    //    但那条只在"有注册布局"的壳上跑，这里再兜一层，免得拖窗口后窗口留在屏幕外）
    //
    // ⚠️ 这条监听**全局只挂一个**：早先是每装一块面板就 window.addEventListener 一次，
    //    而面板关掉再打开会重建壳（attachFloatWindow 拿到的是新元素），旧面板被这张监听
    //    连同 REG 里的记录一起吊着 —— 实测 30 次开合多出 10 个 window resize 监听。
    ensureWinResizeHook();

    return st;
}

/** 给探针 / 排障用的一份只读快照。 */
export function floatWindowState(overlay) {
    const st = REG.get(overlay);
    if (!st) return null;
    const panel = panelOf(overlay);
    const r = panel ? panel.getBoundingClientRect() : null;
    return {
        key: st.key,
        enabled: st.enabled,
        mode: st.mode || '',
        saved: floatGeomOf(st.key),
        geom: r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
        max: !!(st.geom && st.geom.max),
        focused: overlay.classList.contains('ofai-fw-focus'),
        z: Number(overlay.style.zIndex || 0) || 0,
        handles: panel ? panel.querySelectorAll(':scope > .ofai-fw-handle').length : 0,
        saving,
    };
}

/** 仅供探针：清掉全部记录（模拟"重开页面"）。 */
export function resetFloatStateForTest() {
    REG.clear();
    focused = null;
    zTop = BASE_Z;
}

/**
 * 仅供探针：把某块面板装回"刚重开页面"的样子再走一遍布局通知 ——
 * 用来验"几何落盘 → 重开还原"这条，不真的去刷新页面。
 */
export function reopenFloatForTest(overlay) {
    const st = REG.get(overlay);
    if (!st) return false;
    st.enabled = false;
    st.geom = null;
    st.prev = null;
    overlay.classList.remove('ofai-fw', 'ofai-fw-focus', 'ofai-fw-max');
    overlay.style.removeProperty('z-index');
    applyGeom(overlay, null);
    applyFloatLayout(overlay, 'modal');
    return true;
}
