/*
 * 酒保地址栏路由（#/ofai/…）。
 *
 * 只负责浏览器标准 History API：
 *   · pushState / replaceState 更新地址；浏览器的 popstate 是唯一的前进/后退来源。
 *   · 会话是底座：/ofai/cv_xxx/；模态内容按可见层级接在后面：/settings/general/、/about/license/、/sessions/。
 *   · history.state 只合并本扩展自己的 __ofaiRouteV1 字段，不碰别家字段；遇到非 #/ofai/ 的 hash 不纠正、不覆盖。
 *   · 同文档内 refresh 后浏览器会恢复 history.state；若是新标签直接打开，则没有状态，关闭按钮替换为父路由而不是退出来源站。
 *   · 导航状态（层 ID、层内步数）只用于关闭本层；页面内容、滚动位置、焦点、草稿一律不进 URL。
 */
const PREFIX = '#/ofai/';
const STATE_KEY = '__ofaiRouteV1';
const RESERVED = new Set(['settings', 'sessions', 'about', 'files', 'preview']);
export const SETTINGS_CATS = Object.freeze(['general', 'context', 'model', 'net', 'perm', 'ws', 'store', 'about']);
export const ABOUT_TABS = Object.freeze(['net', 'data', 'vendor', 'license']);

let started = false;
let applying = false;
let chain = Promise.resolve();
let layerSeq = 0;
let baseHandler = null;
const handlers = new Map();
let baseVisibleProvider = () => false;
let baseVisibleFlag = false;
let baseConversation = () => null;
let shellOpenHandler = null;
let shellCloseHandler = null;
/** 本端实际已经呈现出来的路由目标。popstate 时 location 已是目标，必须靠它知道“从哪儿退”。 */
let visibleRoute = null;
/** 会话选择后把“旧会话根 → 管理器”两层收成新会话的一个根；正在等待那一次 history.go。 */
let collapseTarget = null;
let scheduled = false;
let pendingReason = '';
let lastPopAt = 0;

/** 由 hash-boot 注入真实侧栏状态与当前会话；隐藏侧栏时地址里不再保留会话底座。 */
export function registerOfaiContext({ visible, currentId } = {}) {
    if (typeof visible === 'function') baseVisibleProvider = visible;
    if (typeof currentId === 'function') baseConversation = currentId;
}

function newLayerId(kind) { return kind + ':' + Date.now().toString(36) + ':' + (++layerSeq); }
function plainObject(v) { return !!(v && typeof v === 'object' && !Array.isArray(v)); }
function stateMarker() {
    try { return plainObject(history.state) && plainObject(history.state[STATE_KEY]) ? history.state[STATE_KEY] : null; }
    catch { return null; }
}
function decoded(s) { try { return decodeURIComponent(s); } catch { return null; } }
function knownValue(kind, value) {
    if (kind === 'settings') return value == null ? null : (SETTINGS_CATS.includes(value) ? value : false);
    if (kind === 'about') return value == null ? null : (ABOUT_TABS.includes(value) ? value : false);
    return null;
}

/** 纯解析：不读写 history。非本扩展的 hash 返回 owned:false。 */
export function parseOfaiHash(raw = '') {
    const h = String(raw || '');
    if (!(h === '#/ofai' || h.startsWith(PREFIX))) return { owned: false, convId: null, stack: [], invalidConv: false, canonical: '' };
    const rest = h.startsWith(PREFIX) ? h.slice(PREFIX.length) : '';
    const parts = rest.split('/').filter(Boolean).map(decoded);
    let bad = parts.some((x) => x == null) || /\/\//.test(rest);
    const segs = parts.filter((x) => x != null);
    let convId = null;
    let invalidConv = false;
    let i = 0;
    if (segs.length && !RESERVED.has(segs[0])) {
        if (/^cv_[A-Za-z0-9_-]+$/.test(segs[0])) { convId = segs[0]; i = 1; }
        else { invalidConv = true; i = segs.length; bad = true; }
    }
    const stack = [];
    while (i < segs.length) {
        const kind = segs[i++];
        if (kind === 'settings') {
            let v = null;
            if (i < segs.length && !RESERVED.has(segs[i])) v = knownValue(kind, segs[i++]);
            if (v === false) { bad = true; continue; }
            stack.push({ kind, value: v });
        } else if (kind === 'about') {
            let v = null;
            if (i < segs.length && !RESERVED.has(segs[i])) v = knownValue(kind, segs[i++]);
            if (v === false) { bad = true; continue; }
            stack.push({ kind, value: v });
        } else if (kind === 'sessions' || kind === 'files' || kind === 'preview') {
            stack.push({ kind, value: null });
        } else { bad = true; break; }
    }
    const out = { owned: true, convId, stack, invalidConv, canonical: '' };
    out.canonical = formatOfaiHash(out);
    return out;
}

/** 纯格式化：输出恒有 #/ofai/ 前缀与末尾斜杠；不含标题、正文、密钥或查询参数。 */
export function formatOfaiHash(route = {}) {
    const out = [];
    if (route.convId) out.push(String(route.convId));
    for (const e of (Array.isArray(route.stack) ? route.stack : [])) {
        if (!RESERVED.has(e && e.kind)) continue;
        out.push(e.kind);
        if (e.value != null && e.value !== '') out.push(String(e.value));
    }
    if (!out.length) return '';
    return PREFIX + out.map((x) => encodeURIComponent(x) + '/').join('');
}

function setUrl(hash, mode, marker, stateBase) {
    try {
        const url = location.pathname + location.search + hash;
        const old = plainObject(stateBase) ? stateBase : (plainObject(history.state) ? history.state : {});
        const state = Object.assign({}, old);
        if (marker && hash) state[STATE_KEY] = marker;
        else delete state[STATE_KEY];
        history[mode === 'push' ? 'pushState' : 'replaceState'](state, '', url);
        return true;
    } catch { return false; }
}

export function isOfaiRouteApplying() { return applying; }
export function isOfaiRouterStarted() { return started; }
export function whenOfaiRouterIdle() { return chain; }
export function registerOfaiBase(handler) { baseHandler = handler; }
export function registerOfaiRoute(kind, handler) { handlers.set(kind, handler); }
/** 根壳（酒保主内容区）的视觉开合。由 hash-boot 接到 sidebar，路由层不反向 import UI。 */
export function registerOfaiShell({ open, close } = {}) {
    if (typeof open === 'function') shellOpenHandler = open;
    if (typeof close === 'function') shellCloseHandler = close;
}

function normalized(route, { viewport = true } = {}) {
    const r = { convId: route.convId || null, stack: (route.stack || []).map((e) => Object.assign({}, e)) };
    if (viewport) {
        const mobile = typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;
        const s = r.stack.find((e) => e.kind === 'settings');
        if (s && !mobile && s.value == null) s.value = 'general';
        const a = r.stack.find((e) => e.kind === 'about');
        if (a && a.value == null) a.value = 'net';
    }
    r.canonical = formatOfaiHash(r);
    return r;
}

function cloneStack(stack) {
    return (Array.isArray(stack) ? stack : []).map((e) => ({ kind: e.kind, value: e.value == null ? null : e.value }));
}
function rootMarker() {
    return { owned: true, canBack: false, layerKind: null, layerId: null, layerStep: 0, appDepth: 1 };
}
function sentinelMarker() {
    return { owned: false, closedSentinel: true, canBack: false, layerKind: null, layerId: null, layerStep: 0 };
}
function writeCurrentState(marker, url = null) {
    try {
        const old = plainObject(history.state) ? history.state : {};
        const st = Object.assign({}, old, { [STATE_KEY]: marker });
        if (url == null) history.replaceState(st, ''); else history.replaceState(st, '', url);
        return true;
    } catch { return false; }
}
function markerForRoute(route, depth = 1) {
    const stack = route.stack || [];
    const top = stack[stack.length - 1] || null;
    const kind = top ? top.kind : null;
    return {
        owned: true, canBack: !!top, layerKind: kind,
        layerId: kind ? newLayerId(kind) : null, layerStep: 0,
        appDepth: Math.max(1, Number(depth) || 1),
    };
}

/**
 * 路由启动时把当前 History 条目整理成两段：下面是“酒保关闭”的 Tavern 原条目（哨兵），
 * 上面是本扩展的一次根打开。直接书签/刷新没有哨兵时，把原条目改成哨兵再压入同一可见地址；
 * 这样更早的历史（其他网站/酒馆自己的页面）不被覆盖，最底下的返回仍留在本页并只关闭酒保。
 */
function prepareStartupHistory() {
    const raw = location.hash || '';
    const route = parseOfaiHash(raw);
    const oldMarker = stateMarker();
    if (route.owned && !route.invalidConv) {
        if (!(oldMarker && oldMarker.owned && oldMarker.appDepth)) {
            const norm = normalized(route);
            const inherited = plainObject(history.state) ? Object.assign({}, history.state) : {};
            const base = location.pathname + location.search;
            try {
                delete inherited[STATE_KEY];
                const closed = Object.assign({}, inherited, { [STATE_KEY]: sentinelMarker() });
                history.replaceState(closed, '', base);
                const marker = markerForRoute(norm, 1 + norm.stack.length);
                history.pushState(Object.assign({}, inherited, { [STATE_KEY]: marker }), '', base + norm.canonical);
            } catch { return; }
            visibleRoute = { open: true, convId: norm.convId, stack: cloneStack(norm.stack) };
        } else {
            const marker = Object.assign({}, oldMarker, { appDepth: Number(oldMarker.appDepth) || 1 });
            if (marker.appDepth !== oldMarker.appDepth) writeCurrentState(marker);
            const norm = normalized(route);
            visibleRoute = { open: true, convId: norm.convId, stack: cloneStack(norm.stack) };
        }
        return;
    }
    if (!raw || raw === '#') {
        writeCurrentState(sentinelMarker());
        visibleRoute = { open: false, convId: null, stack: [] };
        if (baseVisibleProvider()) {
            const id = baseConversation();
            if (id && /^cv_[A-Za-z0-9_-]+$/.test(String(id))) {
                const norm = normalized({ convId: String(id), stack: [] });
                try {
                    history.pushState(Object.assign({}, plainObject(history.state) ? history.state : {}, { [STATE_KEY]: rootMarker() }), '', location.pathname + location.search + norm.canonical);
                    visibleRoute = { open: true, convId: String(id), stack: [] };
                } catch { /* 保留哨兵，路由初始化照常 */ }
            }
        }
    }
}

async function closeVisibleSurface(old, meta = {}) {
    if (old && old.open) {
        const stack = Array.isArray(old.stack) ? old.stack : [];
        for (let i = stack.length - 1; i >= 0; i--) {
            const kind = stack[i].kind;
            const handler = handlers.get(kind);
            if (handler) { try { await handler(null, { kind, applying: true, reason: meta.reason || 'popstate', route: null }); } catch { /* 单层失败仍继续收下一层 */ } }
        }
    }
    if (old && old.open && typeof shellCloseHandler === 'function') {
        try { await shellCloseHandler({ applying: true, reason: meta.reason || 'popstate' }); } catch { /* 壳失败不回滚路由 */ }
    }
    visibleRoute = { open: false, convId: null, stack: [] };
}

async function applyLocation(reason) {
    applying = true;
    try {
        // 会话列表选择完后，history.go 回到旧会话的父根；这里把那一格直接改写成新会话根。
        // UI 已经由选择动作切好，不能再按旧地址把旧会话加载回来。
        if (collapseTarget) {
            const c = collapseTarget;
            const norm = normalized({ convId: c.id, stack: [] });
            if (c.phase === 1) {
                // 已回到旧会话根：改写成新会话根，再退到它下面的哨兵；随后从哨兵 push 新根。
                // 这会让仍指向上一个会话管理器的 forward 项被新 push 截掉，不留下“前进又复活旧会话”的暗门。
                setUrl(norm.canonical, 'replace', rootMarker(), history.state);
                visibleRoute = { open: true, convId: c.id, stack: [] };
                c.phase = 2;
                collapseTarget = c;
                history.back();
                return;
            }
            collapseTarget = null;
            const ok = setUrl(norm.canonical, 'push', rootMarker(), history.state);
            visibleRoute = { open: true, convId: c.id, stack: [] };
            if (!ok) await closeVisibleSurface(visibleRoute, { reason });
            return;
        }
        const route = parseOfaiHash(location.hash);
        const old = visibleRoute || { open: false, convId: null, stack: [] };
        if (!route.owned) {
            if (reason === 'startup') {
                // 外来的非酒保 hash 在启动时保持原样；若酒馆自己恢复了界面，不能因路由启动把用户偏好打开的酒保关掉。
                visibleRoute = { open: !!baseVisibleProvider(), foreign: true, convId: baseConversation() || null, stack: [] };
                return;
            }
            // 手工改地址到别家 hash、或返回到没有酒保标记的历史条目：让出视觉层，留在当前页。
            await closeVisibleSurface(old, { reason });
            if (reason === 'popstate' || reason === 'hashchange') {
                const m = stateMarker();
                if (!(m && m.closedSentinel)) writeCurrentState(sentinelMarker());
            }
            return;
        }
        if (route.invalidConv) {
            await closeVisibleSurface(old, { reason });
            writeCurrentState(sentinelMarker(), location.pathname + location.search);
            return;
        }
        let norm = normalized(route);
        if ((norm.canonical === '' && location.hash !== '') || norm.canonical !== route.canonical) {
            const prev = stateMarker() || {};
            const marker = Object.assign({ owned: false, canBack: false, layerKind: null, layerId: null, layerStep: 0 }, prev);
            if (marker.layerKind === 'settings' && route.stack.some((e) => e.kind === 'settings' && e.value == null) && norm.stack.some((e) => e.kind === 'settings' && e.value === 'general')) marker.layerKind = 'settings';
            setUrl(norm.canonical, 'replace', marker, history.state);
        }
        const target = { open: true, convId: norm.convId || null, stack: cloneStack(norm.stack) };
        const wasOpen = !!(old && old.open);
        const desired = new Set(target.stack.map((e) => e.kind));
        // 返回时先收掉目标里不再存在的上层（从最顶往下）：设置/管理器/预览的退出动画立即开始，
        // 不再被下面那层重新打开时的 DOM/索引工作阻塞。
        if (wasOpen) {
            const oldStack = Array.isArray(old.stack) ? old.stack : [];
            for (let i = oldStack.length - 1; i >= 0; i--) {
                const kind = oldStack[i].kind;
                if (desired.has(kind)) continue;
                const handler = handlers.get(kind);
                if (handler) { try { await handler(null, { kind, applying: true, reason, route: norm }); } catch { /* 继续处理其它层 */ } }
            }
        }
        const needBase = !wasOpen || old.convId !== target.convId;
        if (needBase && target.convId && baseHandler) {
            try { await baseHandler(target.convId, { applying: true, reason, route: norm }); } catch { /* 底座失败仍允许 root 级弹窗打开 */ }
        }
        // 从下往上确保目标层存在/同层参数更新；已在目标里的普通层自身幂等。
        for (const e of target.stack) {
            const handler = handlers.get(e.kind);
            if (handler) { try { await handler(e, { kind: e.kind, applying: true, reason, route: norm }); } catch { /* 单层失败不阻断其它层 */ } }
        }
        visibleRoute = target;
    } finally {
        applying = false;
    }
}

/** 串行应用但只保留最新意图；popstate 紧跟的重复 hashchange 不再做第二遍。 */
function schedule(reason) {
    pendingReason = reason;
    if (scheduled) return chain;
    scheduled = true;
    chain = (async () => {
        try {
            while (pendingReason) {
                const r = pendingReason; pendingReason = '';
                await applyLocation(r);
            }
        } catch { applying = false; } finally {
            scheduled = false;
            if (pendingReason) schedule(pendingReason);
        }
    })();
    return chain;
}

function rerender() { return schedule('manual'); }

export function startOfaiRouter() {
    if (started) return;
    started = true;
    prepareStartupHistory();
    window.addEventListener('popstate', () => {
        lastPopAt = performance.now();
        schedule('popstate');
    });
    // hashchange 紧跟 popstate 时是同一导航的第二声通知；手改地址栏/书签只有 hashchange。
    window.addEventListener('hashchange', () => {
        if (performance.now() - lastPopAt < 160) return;
        schedule('hashchange');
    });
    schedule('startup');
}

/**
 * 侧栏（酒保根壳）可见性 → History。
 * 从关到开：当前 Tavern 条目做“酒保关闭”哨兵，压入一个根打开条目；从开到关：退回哨兵。
 * applying=true 的路由回放只更新意图，不再写历史；正常打开/关闭按钮由这里消费/新增栈项。
 */
export function setOfaiSidebarVisible(visible, currentId = null) {
    baseVisibleFlag = !!visible;
    if (!started || applying) return false;
    const r = parseOfaiHash(location.hash);
    const marker = stateMarker() || {};
    if (r.owned && !r.invalidConv && marker.owned) {
        if (!visible) {
            // 视觉已经由 toggleSidebar 收起；这里把这一串酒保条目退回底下哨兵。
            // depth 是当前条目到哨兵相隔的步数（根=1），返回一步就取消一层访问，不退回旧会话。
            const depth = Math.max(1, Number(marker.appDepth) || 1);
            if (depth > 1) history.go(-depth); else history.back();
            return true;
        }
        const id = currentId || baseConversation();
        if (!id || !/^cv_[A-Za-z0-9_-]+$/.test(String(id))) return false;
        if (r.convId === String(id) && visibleRoute && visibleRoute.open) return false;
        // 侧栏藏起来时仍可能有独立模态（无会话底座）。重新露出时只在同一条历史项补回会话，不另增一步。
        const route = { convId: String(id), stack: r.stack.slice() };
        const ok = setUrl(normalized(route).canonical, 'replace', Object.assign({}, marker, { owned: true }), history.state);
        if (ok && visibleRoute && visibleRoute.open) visibleRoute = { open: true, convId: String(id), stack: cloneStack(route.stack) };
        return ok;
    }
    if (!visible) return false;
    const id = currentId || baseConversation();
    if (!id || !/^cv_[A-Za-z0-9_-]+$/.test(String(id))) return false;
    if (!(marker.closedSentinel && !marker.owned)) writeCurrentState(sentinelMarker());
    const norm = normalized({ convId: String(id), stack: [] });
    const ok = setUrl(norm.canonical, 'push', rootMarker(), history.state);
    if (ok) visibleRoute = { open: true, convId: String(id), stack: [] };
    return ok;
}

function currentOwned() {
    ensureCanonicalState();
    const r = parseOfaiHash(location.hash);
    return r.owned && !r.invalidConv ? r : null;
}

function ensureCanonicalState() {
    const r = parseOfaiHash(location.hash);
    if (!r.owned || r.invalidConv) return null;
    const norm = normalized(r);
    let marker = stateMarker();
    if (norm.canonical !== location.hash) {
        // 只规范化自己的前缀。保留已有导航层信息。
        marker = marker || { owned: false, canBack: false, layerKind: null, layerId: null, layerStep: 0 };
        setUrl(norm.canonical, 'replace', marker, history.state);
        return norm;
    }
    if (!marker || !marker.owned) {
        // 兼容热更新/极早调用：有效自有地址但尚未带 v2 标记时，把它当作根打开项而不是可替换丢弃的临时模态。
        const upgraded = { owned: true, canBack: false, layerKind: null, layerId: null, layerStep: 0, appDepth: 1 };
        setUrl(norm.canonical, 'replace', upgraded, history.state);
    }
    return norm;
}

/** 打开/切换一个模态层。replace:true 用于同层切标签/分类；sameLayer:true 用于手机从目录进入一级详情。 */
export function pushOfaiOverlay(kind, value = null, opts = {}) {
    if (!started || applying || !RESERVED.has(kind)) return false;
    const cur = currentOwned();
    if (!cur && !opts.claim) {
        // 当前是别家 hash：用户没有在酒保里主动导航时，不抢地址。调用方显式 claim 才接管。
        return false;
    }
    if (!cur) writeCurrentState(sentinelMarker());
    const baseState = history.state;
    const marker = stateMarker() || {};
    const route = cur ? { convId: cur.convId, stack: cur.stack.slice() } : { convId: null, stack: [] };
    if (!baseVisibleProvider()) route.convId = null;
    else if (!route.convId) route.convId = baseConversation() || null;
    const v = kind === 'settings' ? (value == null ? null : knownValue(kind, String(value))) : kind === 'about' ? (value == null ? null : knownValue(kind, String(value))) : null;
    if (v === false) return false;
    const entry = { kind, value: v == null ? null : v };
    const idx = route.stack.findIndex((e) => e.kind === kind);
    if (idx >= 0) route.stack.splice(idx, 1, entry); else route.stack.push(entry);
    const norm = normalized(route);
    const hash = norm.canonical;
    if (hash === location.hash && !opts.force) return false;
    if (opts.replace) {
        const keep = marker.layerKind === kind ? marker : { owned: true, canBack: !!(cur && marker.owned), layerKind: kind, layerId: newLayerId(kind), layerStep: 0 };
        const nextMarker = Object.assign({}, keep, { owned: true, layerKind: kind });
        const ok = setUrl(hash, 'replace', nextMarker, baseState);
        if (ok) visibleRoute = { open: true, convId: norm.convId || null, stack: cloneStack(norm.stack) };
        return ok;
    }
    const sameLayer = opts.sameLayer === true && marker.layerKind === kind && marker.layerId;
    const nextMarker = {
        owned: true,
        // 上一项是有效的本扩展地址就说明返回会回到自家父层；否则只能替换父路由，不能把用户退出网站。
        canBack: !!(cur && marker.owned),
        layerKind: kind,
        layerId: sameLayer ? marker.layerId : newLayerId(kind),
        layerStep: sameLayer ? (Number(marker.layerStep) || 0) + 1 : 0,
        appDepth: (marker.owned ? Math.max(1, Number(marker.appDepth) || 1) : 0) + 1,
    };
    const ok = setUrl(hash, 'push', nextMarker, baseState);
    if (ok) visibleRoute = { open: true, convId: norm.convId || null, stack: cloneStack(norm.stack) };
    if (ok && opts.reconcile === true) rerender();
    return ok;
}

/** 同层状态更新（标签、桌面设置分类、规范化）不新增历史。 */
export function replaceOfaiOverlay(kind, value = null) {
    if (!started || applying || !RESERVED.has(kind)) return false;
    const cur = currentOwned();
    if (!cur) return false;
    const idx = cur.stack.findIndex((e) => e.kind === kind);
    if (idx < 0) return false;
    return pushOfaiOverlay(kind, value, { replace: true, force: true });
}

/** 手机设置详情页的“返回目录”：同层步数 > 0 时退一步；直接链接进来的则替换成父值。 */
export function backOfaiOverlay(kind, parentValue = null) {
    if (!started || applying) return false;
    const cur = currentOwned();
    if (!cur || cur.stack[cur.stack.length - 1]?.kind !== kind) return false;
    const marker = stateMarker() || {};
    if (marker.layerKind === kind && (Number(marker.layerStep) || 0) > 0 && marker.owned) {
        history.back();
        return true;
    }
    return pushOfaiOverlay(kind, parentValue, { replace: true, force: true, reconcile: false }) && (rerender(), true);
}

/** 用户点 X / Esc / 遮罩关闭整层。由我们 push 的层用 history 回到父层；直接打开的就地替换父路由。 */
export function dismissOfaiOverlay(kind) {
    if (!started || applying || !RESERVED.has(kind)) return false;
    const cur = currentOwned();
    if (!cur) return false;
    const idx = cur.stack.findIndex((e) => e.kind === kind);
    if (idx < 0) return false;
    const marker = stateMarker() || {};
    const top = cur.stack[cur.stack.length - 1]?.kind === kind;
    if (top && marker.owned && marker.layerKind === kind && marker.canBack) {
        const n = Math.max(1, (Number(marker.layerStep) || 0) + 1);
        history.go(-n);
        return true;
    }
    const route = { convId: cur.convId, stack: cur.stack.slice(0, idx) };
    if (!baseVisibleProvider()) route.convId = null;
    const hash = normalized(route).canonical;
    // 非顶层/旧直接链接的兼容退路：在同一条里去掉该层，仍保留酒保打开状态和深度语义。
    const nextTop = route.stack[route.stack.length - 1] || null;
    const nextMarker = {
        owned: true, canBack: !!nextTop, layerKind: nextTop ? nextTop.kind : null,
        layerId: nextTop ? newLayerId(nextTop.kind) : null, layerStep: 0,
        appDepth: 1 + route.stack.length,
    };
    setUrl(hash, 'replace', nextMarker, history.state);
    rerender();
    return true;
}

/** 修复失败的模态选择：深处时把整串收成一个当前有效会话根；浅处直接归一化底座。不会退回旧会话或外站。 */
export function resetOfaiToBase(convId) {
    if (!started || applying) return false;
    const cur = currentOwned();
    if (!cur) return false;
    const id = convId && /^cv_[A-Za-z0-9_-]+$/.test(convId) ? convId : cur.convId;
    const marker = stateMarker() || {};
    const visibleId = baseVisibleProvider() ? id : null;
    const depth = Math.max(1, Number(marker.appDepth) || 1);
    if (marker.owned && depth > 1 && visibleId) {
        collapseTarget = { id: String(visibleId), phase: 1 };
        history.go(-(depth - 1));
        return true;
    }
    const hash = formatOfaiHash({ convId: visibleId });
    setUrl(hash, 'replace', hash ? { owned: true, canBack: false, layerKind: null, layerId: null, layerStep: 0, appDepth: 1 } : null, history.state);
    rerender();
    return true;
}

/**
 * 会话底座随真实当前会话更新。默认只改我们自己的 hash 或空 hash（replace），绝不覆盖别家扩展路由。
 * claim:true 是用户刚从酒保会话列表点了某条：切换会话不是一次新的导航目标。
 * 处在管理器等深层时回收到父根并改写成新会话根，再重压以截掉旧的前进项；历史里只留下新会话一个根。
 */
export function syncOfaiConversation(id, opts = {}) {
    if (!started || applying) return false;
    if (!id || !/^cv_[A-Za-z0-9_-]+$/.test(String(id))) return false;
    const visibleId = baseVisibleProvider() ? String(id) : null;
    const h = location.hash || '';
    const ours = h === '#/ofai' || h.startsWith(PREFIX);
    const marker = stateMarker() || {};
    // 从会话管理器选中/新建：切换会话不产生新的返回目标。若此刻在旧会话的“根→管理器(→设置)”
    // 深层，先 history.go 回到旧根，再把旧根原地改写为新会话根；最终只剩 哨兵→新根。
    if (opts.claim && ours && visibleId && marker.owned && (Number(marker.appDepth) || 1) > 1) {
        collapseTarget = { id: visibleId, phase: 1 };
        history.go(-((Number(marker.appDepth) || 1) - 1));
        return true;
    }
    if (!ours && !opts.claim) {
        // 空 hash 可用 replace 写入底座；别家非空 hash 不碰。
        if (h && h !== '#') return false;
    }
    if (ours) {
        const cur = parseOfaiHash(h);
        if (!cur.owned || cur.invalidConv) return false;
        const route = opts.claim ? { convId: visibleId, stack: [] } : { convId: visibleId, stack: cur.stack };
        const norm = normalized(route);
        if (norm.canonical === h && !opts.claim) return false;
        const nextMarker = opts.claim
            ? Object.assign({}, marker, rootMarker())
            : Object.assign({ owned: false, canBack: false, layerKind: null, layerId: null, layerStep: 0 }, marker, { appDepth: Math.max(1, Number(marker.appDepth) || 1) });
        // 窗口路径同步/后台自动切换只换底座；保留当前层的导航步数与已有状态。
        setUrl(norm.canonical, 'replace', nextMarker, history.state);
        if (visibleRoute && visibleRoute.open) visibleRoute = { open: true, convId: visibleId, stack: cloneStack(norm.stack) };
        return true;
    }
    if (!visibleId) return false;
    const hash = formatOfaiHash({ convId: visibleId });
    if (opts.claim) {
        if (!(marker.closedSentinel && !marker.owned)) writeCurrentState(sentinelMarker());
        const ok = setUrl(hash, 'push', rootMarker(), history.state);
        if (ok) visibleRoute = { open: true, convId: visibleId, stack: [] };
        return ok;
    }
    setUrl(hash, 'replace', { owned: false, canBack: false, layerKind: null, layerId: null, layerStep: 0 }, history.state);
    return true;
}

/** 读取当前 hash；给模块/测试用的小探针，不写任何东西。 */
export function inspectOfaiRoute() {
    const r = parseOfaiHash(location.hash);
    const marker = stateMarker();
    const mobile = typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;
    return {
        hrefHash: location.hash, hash: r, marker, applying, started, mobile,
        canonical: r.owned && !r.invalidConv ? normalized(r).canonical : '',
        visible: visibleRoute ? { open: visibleRoute.open, convId: visibleRoute.convId || null, stack: cloneStack(visibleRoute.stack), foreign: !!visibleRoute.foreign } : null,
        pendingCollapse: collapseTarget,
    };
}
