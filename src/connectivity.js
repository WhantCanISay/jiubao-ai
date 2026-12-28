/**
 * 连接心跳与“连不上服务器”提示。
 *
 * 说明：
 * - 心跳只调用酒馆官方前端自己也在用的标准接口 `POST /api/ping?extend=1`（带酒馆请求头）。
 *   它是浏览器扩展发出的普通同源请求，不需要自建服务端扩展、管理员权限或账号文件上传权限。
 *   响应 2xx 才算这次心跳成功；它同时有会话保活作用，但不参与操作权胜负，也不依赖在线名册。
 * - 一次失败可能只是瞬时丢包，连续两次失败才把状态置为 offline，避免按钮乱闪；
 *   任意一次成功立即恢复并触发界面更新。
 * - “本次关闭服务器漫游”只暂停当前页面生命周期的自动同步（内存标记，不写 localStorage）。
 *   刷新/下次打开页面自动按用户原本的设备开关恢复；已经保存在本机的数据一条都不删。
 * - 手动重连立即发一次真实心跳；成功后关闭提示并补跑一遍 live tick，尽快追平远端。
 */
import { OFAI, toast, getCtx } from './state.js';
import { accountSyncEnabled, setSyncStatus, deviceSyncEnabledRaw, pauseRoamingForThisPage, roamingPausedForThisPage, resumeRoamingForThisPage } from '../sync/base.js';
import { iconSvg } from '../ui/icons.js';

export const HEARTBEAT_INTERVAL_MS = 5000;
export const HEARTBEAT_TIMEOUT_MS = 2500;
export const HEARTBEAT_CONFIRM_MS = 1000;
export const OFFLINE_RETRY_BASE_MS = 5000;
export const OFFLINE_RETRY_MAX_MS = 30000;
export const HEARTBEAT_JITTER_RATIO = 0.15;
export const OFFLINE_AFTER_FAILS = 2;

const C = {
    phase: 'unknown', // unknown | online | offline | checking | paused | disabled
    lastAttemptAt: 0,
    lastOkAt: 0,
    lastFailAt: 0,
    consecutiveFailures: 0,
    lastError: '',
    manualBusy: false,
};
let hbTimer = 0;
let hbStarted = false;
let offlineModal = null;
let probeInFlight = null;
let hbListeners = [];
let hbGeneration = 0;

export function connectivitySnapshot() {
    let phase = C.phase;
    if (roamingPausedForThisPage()) phase = 'paused';
    else if (!deviceSyncEnabledRaw()) phase = 'disabled';
    return {
        ...C,
        phase,
        active: accountSyncEnabled(),
        roamingEnabled: deviceSyncEnabledRaw(),
        pausedThisVisit: roamingPausedForThisPage(),
        heartbeatMs: HEARTBEAT_INTERVAL_MS,
        timeoutMs: HEARTBEAT_TIMEOUT_MS,
        confirmMs: HEARTBEAT_CONFIRM_MS,
        offlineRetryBaseMs: OFFLINE_RETRY_BASE_MS,
        offlineRetryMaxMs: OFFLINE_RETRY_MAX_MS,
        failThreshold: OFFLINE_AFTER_FAILS,
    };
}

export function resetConnectivityForTest() {
    stopHeartbeatWatch();
    Object.assign(C, { phase: 'unknown', lastAttemptAt: 0, lastOkAt: 0, lastFailAt: 0, consecutiveFailures: 0, lastError: '', manualBusy: false });
    try { resumeRoamingForThisPage(); } catch { /* */ }
    closeOfflineModal();
}

function describeError(e) {
    const s = String((e && e.message) || e || '').trim();
    return s.slice(0, 160);
}

/**
 * 轻量、普通登录用户可用的连通性探测：POST /api/ping?extend=1。
 * 官方主分支的该路由只要求“已登录”，不是管理员接口，也不写 user/files。
 * Luker 同源沿用酒馆前端同一套会话保活请求；请求头交给宿主 getRequestHeaders 生成（含 CSRF）。
 */
export async function pingServer(opts = {}) {
    const ctrl = new AbortController();
    const timeoutMs = Math.max(500, Number(opts.timeoutMs) || HEARTBEAT_TIMEOUT_MS);
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* */ } }, timeoutMs);
    try {
        let headers = {};
        try {
            const ctx = getCtx();
            if (ctx && typeof ctx.getRequestHeaders === 'function') {
                headers = ctx.getRequestHeaders({ omitContentType: true }) || {};
            }
        } catch { /* 宿主还没准备好时仍可发无体同源请求；需要认证时会按实际响应判失败 */ }
        const res = await fetch('/api/ping?extend=1', { method: 'POST', headers, cache: 'no-store', credentials: 'same-origin', signal: ctrl.signal });
        if (!res.ok) return { ok: false, status: res.status, error: '酒馆 /api/ping 返回 HTTP ' + res.status, via: 'tavern-ping' };
        return { ok: true, status: res.status, via: 'tavern-ping' };
    } catch (e) {
        const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
        return { ok: false, error: aborted ? '酒馆 /api/ping 超时' : describeError(e), via: 'tavern-ping' };
    } finally {
        clearTimeout(timer);
    }
}

/** 记录一次真实心跳的结果。成功一次即恢复 online；连续失败达到阈值才 offline。 */
export function noteHeartbeatResult(result, at = Date.now()) {
    if (roamingPausedForThisPage()) { C.phase = 'paused'; return connectivitySnapshot(); }
    const ok = !!(result && result.ok === true);
    const prev = C.phase;
    C.lastAttemptAt = at;
    if (ok) {
        C.lastOkAt = at;
        C.consecutiveFailures = 0;
        C.lastError = '';
        if (C.manualBusy) {
            // 手动重连由 manualReconnect 收尾：它要先 toast，再把 checking 清掉。
            C.phase = 'online';
        } else {
            C.phase = 'online';
            if (prev === 'offline') {
                try { toast('success', '已重新连上服务器，服务器漫游恢复正常。'); } catch { /* */ }
                try { setSyncStatus('idle', '已重新连上服务器，正在核对同步…'); } catch { /* */ }
            }
        }
    } else {
        C.lastFailAt = at;
        C.consecutiveFailures += 1;
        C.lastError = describeError(result && result.error) || '心跳失败';
        if (C.consecutiveFailures >= OFFLINE_AFTER_FAILS) C.phase = 'offline';
    }
    if (prev !== C.phase || ok && (prev === 'offline' || prev === 'checking')) notifyChanged(prev);
    return connectivitySnapshot();
}

/** 发一次真实心跳；minIntervalMs 用来避免独立定时器与 live tick 在同一秒重复上报。 */
export async function probeHeartbeat(opts = {}) {
    if (!accountSyncEnabled()) return connectivitySnapshot();
    if (probeInFlight) return probeInFlight;
    const now = Date.now();
    if (!opts.force && opts.minIntervalMs > 0 && now - Number(C.lastAttemptAt || 0) < opts.minIntervalMs) return connectivitySnapshot();
    const gen = hbGeneration;
    probeInFlight = (async () => {
        C.lastAttemptAt = now;
        const r = await pingServer({ timeoutMs: opts.timeoutMs || HEARTBEAT_TIMEOUT_MS });
        if (gen !== hbGeneration) return connectivitySnapshot();
        return noteHeartbeatResult(r, Date.now());
    })();
    try { return await probeInFlight; } finally { probeInFlight = null; }
}

/** 手动重连：立刻探测；成功则关闭弹窗、提示并立即补一次同步。 */
export async function manualReconnect() {
    if (!accountSyncEnabled()) return connectivitySnapshot();
    if (C.manualBusy) return connectivitySnapshot();
    C.manualBusy = true;
    hbGeneration += 1;
    const prev = C.phase;
    C.phase = 'checking';
    notifyChanged(prev);
    let snap;
    try {
        // 不用 probeHeartbeat 的并发去重：用户刚点按钮，要的是这次新的结果。
        const r = await pingServer({ timeoutMs: HEARTBEAT_TIMEOUT_MS });
        snap = noteHeartbeatResult(r, Date.now());
        if (snap.phase === 'online') {
            try { toast('success', '已重新连上服务器，服务器漫游已恢复。'); } catch { /* */ }
            try { setSyncStatus('idle', '已重新连接服务器，正在核对同步…'); } catch { /* */ }
        } else {
            try { toast('warning', '仍然连不上服务器。可以稍后再试，或本次先关闭服务器漫游。'); } catch { /* */ }
        }
    } finally {
        C.manualBusy = false;
        if (C.phase === 'checking') C.phase = prev === 'checking' ? 'offline' : prev;
        notifyChanged('checking');
    }
    if (snap && snap.phase === 'online') {
        // 重连后马上和后端对一次账；不阻塞按钮恢复。若页面隐藏，force 让用户手动的意图生效。
        try {
            const LP = await import('../sync/live-poll.js');
            if (LP && typeof LP.liveSyncTick === 'function') void LP.liveSyncTick({ force: true, noPresence: true }).catch(() => { /* 下一拍定时同步兜底 */ });
        } catch { /* 下一拍定时同步兜底 */ }
    }
    return snap || connectivitySnapshot();
}

/** 仅本次页面生命周期关闭服务器漫游：内存标记，不改 localStorage。 */
export function pauseRoamingThisVisit() {
    pauseRoamingForThisPage();
    const prev = C.phase;
    C.phase = 'paused';
    C.consecutiveFailures = 0;
    C.lastError = '';
    closeOfflineModal(false);
    try { setSyncStatus('idle', '本次已关闭服务器漫游：仅本机保存，不上传也不下载；下次打开页面自动恢复。'); } catch { /* */ }
    try { toast('info', '本次已关闭服务器漫游，内容只保存在本机；下次打开会自动恢复漫游。'); } catch { /* */ }
    notifyChanged(prev);
    return connectivitySnapshot();
}

function updateButton() {
    try { import('../ui/dom.js').then((m) => { try { m.updateSendBtn(); } catch { /* */ } }).catch(() => { /* */ }); } catch { /* */ }
}

function notifyChanged(prev) {
    updateButton();
    if (offlineModal && C.phase === 'online' && !C.manualBusy) closeOfflineModal(true);
    try {
        if (typeof document !== 'undefined' && document && typeof document.dispatchEvent === 'function') {
            document.dispatchEvent(new CustomEvent('ofai-connectivity-change', { detail: connectivitySnapshot() }));
        }
    } catch { /* */ }
}

function isPageVisible() {
    try { return typeof document === 'undefined' || !document ? true : document.visibilityState !== 'hidden'; } catch { return true; }
}

/** 给定时器加 ±15% 抖动，避免云酒馆上很多浏览器恰好同一毫秒发请求。 */
function withJitter(ms) {
    const factor = 1 - HEARTBEAT_JITTER_RATIO + Math.random() * HEARTBEAT_JITTER_RATIO * 2;
    return Math.max(200, Math.round(ms * factor));
}

/**
 * 下一次自动检查的等待：
 * - 正常在线：约 5 秒 ±15%；
 * - 第一次失败：约 1 秒后复核（尽快确认，但不凭一次丢包就拦发送）；
 * - 已判离线：5s → 10s → 20s → 30s 上限指数退避 + 抖动，避免持续黑洞时每 3 秒猛敲。
 */
export function nextHeartbeatDelayMs() {
    if (C.phase === 'offline') {
        const extra = Math.max(0, C.consecutiveFailures - OFFLINE_AFTER_FAILS);
        const base = Math.min(OFFLINE_RETRY_MAX_MS, OFFLINE_RETRY_BASE_MS * Math.pow(2, extra));
        return withJitter(base);
    }
    if (C.consecutiveFailures === 1) return withJitter(HEARTBEAT_CONFIRM_MS);
    return withJitter(HEARTBEAT_INTERVAL_MS);
}

/**
 * 开始独立心跳（幂等）。由 startAccountSyncPoll 调用。
 * 可见时按策略定时检查；隐藏标签不主动打网络（后台浏览器定时器本来也会被节流），
 * 切回可见/窗口聚焦/网络恢复或掉线事件会立刻做一次真实 ping，不让页面回来还挂旧状态。
 */
export function startHeartbeatWatch() {
    if (hbStarted) return false;
    hbStarted = true;
    let lastEventProbeAt = 0;
    const triggerNow = (minGap = 0) => {
        if (!accountSyncEnabled() || C.manualBusy || !isPageVisible()) return;
        const now = Date.now();
        if (minGap > 0 && now - lastEventProbeAt < minGap) return;
        lastEventProbeAt = now;
        Promise.resolve(probeHeartbeat({ force: true })).catch(() => { });
    };
    const bind = (target, type, fn) => {
        try { target.addEventListener(type, fn); hbListeners.push([target, type, fn]); } catch { /* */ }
    };
    bind(window, 'online', () => triggerNow(0));
    bind(window, 'offline', () => triggerNow(0));
    bind(window, 'focus', () => triggerNow(1200));
    bind(document, 'visibilitychange', () => { if (isPageVisible()) triggerNow(600); });
    const tick = async () => {
        if (!hbStarted) return;
        try {
            if (accountSyncEnabled()) {
                // 隐藏时只留轻量定时器，不发请求；可见才发。
                if (isPageVisible()) await probeHeartbeat({ minIntervalMs: 400 });
            } else if (roamingPausedForThisPage()) {
                if (C.phase !== 'paused') { const prev = C.phase; C.phase = 'paused'; notifyChanged(prev); }
            } else if (C.phase !== 'disabled' && C.phase !== 'unknown') {
                const prev = C.phase; C.phase = 'disabled'; notifyChanged(prev);
            }
        } catch { /* 网络错误在 probeHeartbeat 里已经计入状态 */ }
        if (hbStarted) hbTimer = setTimeout(tick, nextHeartbeatDelayMs());
    };
    hbTimer = setTimeout(tick, 300);
    return true;
}

export function stopHeartbeatWatch() {
    hbStarted = false;
    hbGeneration += 1;
    probeInFlight = null;
    if (hbTimer) { clearTimeout(hbTimer); hbTimer = 0; }
    for (const [target, type, fn] of hbListeners) { try { target.removeEventListener(type, fn); } catch { /* */ } }
    hbListeners = [];
}

// ── 发送键点击后的三选一弹窗 ──────────────────────────────────────────────

function setModalBusy(modal, busy) {
    const buttons = modal ? modal.querySelectorAll('.ofai-offline-btns button') : [];
    buttons.forEach((b) => { b.disabled = !!busy; });
    const retry = modal && modal.querySelector('.ofai-offline-retry');
    if (retry) retry.innerHTML = iconSvg('refresh-cw', 15) + '<span>' + (busy ? '正在重连…' : '手动重连') + '</span>';
    if (modal) modal.setAttribute('aria-busy', busy ? 'true' : 'false');
}

export function closeOfflineModal(restoreFocus = true) {
    const modal = offlineModal;
    offlineModal = null;
    try { if (modal) { modal._ofaiKeyHandler && document.removeEventListener('keydown', modal._ofaiKeyHandler, true); modal.remove(); } } catch { /* */ }
    if (restoreFocus) {
        try { import('../ui/shield.js').then((m) => { try { m.restoreTavernFocusIfDesktop(); } catch { /* */ } }).catch(() => { /* */ }); } catch { /* */ }
        try { const input = document && document.getElementById('ofai-input'); if (input && typeof input.focus === 'function') input.focus({ preventScroll: true }); } catch { /* */ }
    }
}

/** 用户点发送（或回车）但当前心跳已判定连不上服务器时弹出。草稿与附件原样保留。 */
export function showOfflineDialog() {
    if (typeof document === 'undefined' || !document || !document.body) return null;
    if (offlineModal) return offlineModal;
    if (connectivitySnapshot().phase !== 'offline') return null;
    const modal = document.createElement('div');
    modal.className = 'ofai-confirm-modal ofai-offline-modal';
    modal.id = 'ofai-offline-modal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'ofai-offline-title');
    modal.setAttribute('aria-describedby', 'ofai-offline-desc');
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box ofai-offline-box';
    const badge = document.createElement('div');
    badge.className = 'ofai-offline-badge';
    badge.innerHTML = iconSvg('wifi-off', 26);
    badge.setAttribute('aria-hidden', 'true');
    const title = document.createElement('div');
    title.className = 'ofai-offline-title'; title.id = 'ofai-offline-title'; title.textContent = '连不上服务器';
    const desc = document.createElement('div');
    desc.className = 'ofai-offline-desc'; desc.id = 'ofai-offline-desc';
    desc.textContent = '客户端现在连不上酒馆服务器，刚才的连通性检查没有通过。\n点发送不会把这一条发出去，你的草稿还在输入框里。';
    const errorLine = document.createElement('div');
    errorLine.className = 'ofai-offline-error'; errorLine.id = 'ofai-offline-error'; errorLine.setAttribute('role', 'status');
    errorLine.textContent = '';
    const btns = document.createElement('div');
    btns.className = 'ofai-confirm-btns ofai-offline-btns';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'ofai-offline-cancel'; cancel.textContent = '取消';
    const pause = document.createElement('button'); pause.type = 'button'; pause.className = 'ofai-offline-pause'; pause.textContent = '本次关闭服务器漫游（下次自动恢复）';
    const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'ofai-offline-retry primary'; retry.innerHTML = iconSvg('refresh-cw', 15) + '<span>手动重连</span>';
    btns.append(cancel, pause, retry);
    box.append(badge, title, desc, errorLine, btns);
    modal.appendChild(box);
    modal.addEventListener('click', (e) => { if (e.target === modal) { closeOfflineModal(true); } });
    cancel.onclick = () => { closeOfflineModal(true); };
    pause.onclick = () => { closeOfflineModal(false); pauseRoamingThisVisit(); };
    retry.onclick = async () => {
        if (C.manualBusy) return;
        setModalBusy(modal, true);
        errorLine.textContent = '正在尝试连接服务器…';
        try {
            const snap = await manualReconnect();
            setModalBusy(modal, false);
            if (snap && snap.phase === 'online') {
                // notifyChanged 在心跳成功时可能已经关闭弹窗；这里兜底。
                if (offlineModal === modal) closeOfflineModal(true);
            } else if (offlineModal === modal) {
                errorLine.textContent = '还是连不上服务器。可以再试一次，或者本次先关闭服务器漫游。';
            }
        } catch (e) {
            setModalBusy(modal, false);
            if (offlineModal === modal) errorLine.textContent = '重连失败：' + describeError(e);
        }
    };
    offlineModal = modal;
    document.body.appendChild(modal);
    const keyHandler = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeOfflineModal(true); } };
    modal._ofaiKeyHandler = keyHandler;
    try { document.addEventListener('keydown', keyHandler, true); } catch { /* */ }
    Promise.all([import('../ui/shield.js'), import('../ui/dom.js')]).then(([shield, dom]) => {
        try { if (typeof shield.mountInputShield === 'function') shield.mountInputShield(modal); } catch { /* */ }
        try { if (typeof dom.pinModalToVisualViewport === 'function') dom.pinModalToVisualViewport(modal); } catch { /* */ }
    }).catch(() => { /* */ });
    try { retry.focus({ preventScroll: true }); } catch { /* */ }
    return modal;
}
