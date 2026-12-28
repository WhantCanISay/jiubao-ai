/**
 * 本轮任务计时（只在 AI 仍干活的草稿上出现）。
 *
 * 参考 DSH RunningStatus 的节奏：计时器与正文绘制分离，每 1000ms 只改那一个
 * 小 span，不靠流式 token 来刷新整条消息。时间取 msg.startedAt（markTurnStart
 * 记下的墙钟起点），后台切走时自然继续走；显示值永远由 Date.now 重算，不累加
 * 定时器次数，所以标签页被节流、手机切后台再回来也不会少秒。
 *
 * 收口后由 ensureAssistantCopy → syncTurnClock(msg.draft=false) 摘掉计时节点；
 * 已完成任务的时长只留给过程折叠显示，不在复制按钮旁重复。
 */

/** 把毫秒格式化成“x小时x分钟x秒”：数值为0的单位省略，全为0则返回空串（整块隐藏）。 */
export function formatTaskDuration(ms) {
    const raw = Number(ms);
    if (!Number.isFinite(raw) || raw <= 0) return '';
    const total = Math.floor(raw / 1000);
    if (total <= 0) return '';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    let out = '';
    if (hours > 0) out += hours + '小时';
    if (minutes > 0) out += minutes + '分钟';
    if (seconds > 0) out += seconds + '秒';
    return out;
}

const CLOCK_SELECTOR = '.ofai-turn-clock[data-running="1"]';
let clockTimer = 0;
let clockListenersBound = false;

function paintClock(el, now) {
    if (!el) return;
    const startedAt = Number(el.dataset.startedAt);
    const text = formatTaskDuration(now - startedAt);
    if (el.textContent !== text) el.textContent = text;
    const hide = !text;
    if (el.hidden !== hide) el.hidden = hide;
}

function stopClockTicker() {
    if (!clockTimer) return;
    clearInterval(clockTimer);
    clockTimer = 0;
}

function tickClocks() {
    if (typeof document === 'undefined') return;
    const clocks = document.querySelectorAll(CLOCK_SELECTOR);
    if (!clocks.length) { stopClockTicker(); return; }
    const now = Date.now();
    clocks.forEach((el) => paintClock(el, now));
}

function bindClockWakeups() {
    if (clockListenersBound || typeof document === 'undefined' || typeof window === 'undefined') return;
    clockListenersBound = true;
    // 手机从后台回来/电脑切回标签页：不等到下一个整秒，立刻按墙钟校准。
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tickClocks(); });
    window.addEventListener('focus', tickClocks);
}

function ensureClockTicker() {
    bindClockWakeups();
    if (!clockTimer && typeof window !== 'undefined') clockTimer = window.setInterval(tickClocks, 1000);
}

/**
 * 把计时节点同步到消息末尾的动作行（复制按钮旁）。
 * @param {HTMLElement} actions `.ofai-msg-actions`
 * @param {object} msg 当前渲染的 assistant 消息
 * @returns {HTMLElement|null} timer span；非活动草稿时移除并返回 null
 */
export function syncTurnClock(actions, msg) {
    if (!actions) return null;
    let el = actions.querySelector(':scope > .ofai-turn-clock');
    const active = !!(msg && msg.role === 'assistant' && msg.draft === true);
    const startedAt = Number(msg && msg.startedAt);
    if (!active || !Number.isFinite(startedAt) || startedAt <= 0) {
        if (el) el.remove();
        actions.classList.remove('has-turn-clock');
        return null;
    }
    if (!el) {
        el = document.createElement('span');
        el.className = 'ofai-turn-clock';
        el.setAttribute('role', 'timer');
        el.setAttribute('aria-live', 'off');
        el.setAttribute('aria-label', '任务用时');
        actions.appendChild(el);
    }
    el.dataset.startedAt = String(startedAt);
    el.dataset.running = '1';
    actions.classList.add('has-turn-clock');
    paintClock(el, Date.now());
    ensureClockTicker();
    return el;
}

/** 测试与恢复前台时可按需立即重算（生产每秒 ticker 自己调用）。 */
export function refreshTurnClocks() {
    tickClocks();
}

