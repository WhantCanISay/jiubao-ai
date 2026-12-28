import { getCtx } from './env.js';
import { bgSetTimeout, bgClearTimeout, markBusy, clearBusy } from './bg-keepalive.js';
import { OFAI, pushSystemCard, toast } from './state.js';
import { scheduleSessionSave } from './persist.js';
import { getLastMessageId, getChatMessages } from './chat-ops.js';
import { addLog } from '../ui/log.js';
import { uid } from './util.js';

const liveWaits = new Set();
const liveWatches = new Map();

// 阻塞等待是"工具正在运行中"能挂几分钟的唯一正当来源，所以必须封顶：
// 单次 wait 最长 60 秒。要更久就说明该用 watch（非阻塞）或 task（异步代理），
// 而不是把整轮对话按在这里空等。
const WAIT_MAX_SLEEP_MS = 60000;
const WAIT_DEFAULT_EVENT_TIMEOUT_MS = 60000;
const WAIT_NOTICE_MS = 10000;

function eventSource() {
    const ctx = getCtx();
    return ctx.eventSource || null;
}

function resolveEventName(name) {
    if (!name) return '';
    const types = getCtx().eventTypes || {};
    if (types[name] != null) return types[name];
    const upper = String(name).toUpperCase();
    if (types[upper] != null) return types[upper];
    return String(name);
}

function payloadMatches(match, payload) {
    if (!match) return true;
    let re;
    try {
        re = match instanceof RegExp ? match : new RegExp(String(match));
    } catch (e) {
        throw new Error('watch/wait 的 match 不是有效的正则表达式： ' + e.message);
    }
    try {
        if (re.test(JSON.stringify(payload))) return true;
    } catch { /* ignore */ }
    try {
        const last = getLastMessageId();
        if (last >= 0) {
            const msgs = getChatMessages(last);
            if (msgs[0] && re.test(msgs[0].message || '')) return true;
        }
    } catch { /* ignore */ }
    return false;
}

export function abortWaitsAndWatches({ reason, includeWatches } = {}) {
    for (const w of liveWaits) {
        try { w.abort.abort(reason || 'aborted'); } catch { /* ignore */ }
    }
    liveWaits.clear();
    if (includeWatches) {
        for (const [id, rec] of liveWatches) {
            teardownWatch(rec);
            liveWatches.delete(id);
        }
        OFAI.watchRules = (OFAI.watchRules || []).map((r) => ({ ...r, cancelled: true }));
    }
}

function teardownWatch(rec) {
    try { rec.abort?.abort(); } catch { /* ignore */ }
    if (rec.timer) bgClearTimeout(rec.timer);
    if (rec.src && rec.handler && rec.eventName) {
        try { rec.src.off?.(rec.eventName, rec.handler); } catch { /* ignore */ }
        try { rec.src.removeListener?.(rec.eventName, rec.handler); } catch { /* ignore */ }
    }
}

/** 纯函数：wait 的实际等待计划（便于单测，不必真的睡 60 秒）。 */
export function planWait(args = {}) {
    const rawSleep = Number(args.sleep_ms || args.sleepMs || 0) || 0;
    const sleepMs = Math.min(Math.max(0, rawSleep), WAIT_MAX_SLEEP_MS);
    const sleepCapped = rawSleep > WAIT_MAX_SLEEP_MS;
    const event = args.event || '';
    const rawTimeout = Number(args.timeout_ms || args.timeoutMs || 0) || 0;
    const timeoutMs = rawTimeout
        ? Math.min(rawTimeout, WAIT_MAX_SLEEP_MS * 2)
        : (event ? WAIT_DEFAULT_EVENT_TIMEOUT_MS : sleepMs);
    return { rawSleep, sleepMs, sleepCapped, event, rawTimeout, timeoutMs };
}

export async function toolWait(args, { abortSignal } = {}) {
    const { rawSleep, sleepMs, sleepCapped, event, timeoutMs } = planWait(args);
    const match = args.match || '';
    const localAbort = new AbortController();
    const rec = { abort: localAbort };
    liveWaits.add(rec);

    // 先把"这一等要多久"说出来，别让界面只有一句"工具正在运行中"。
    const planned = sleepMs && !event ? sleepMs : timeoutMs;
    if (planned >= WAIT_NOTICE_MS) {
        addLog('wait 最长阻塞等待 ' + Math.round(planned / 1000) + 's'
            + (event ? ('（事件 ' + event + '）') : '')
            + (sleepCapped ? '；sleep_ms 已从 ' + rawSleep + 'ms 缩短至上限 ' + WAIT_MAX_SLEEP_MS + 'ms' : '')
            + '。');
    }

    const onParentAbort = () => localAbort.abort('parent');
    if (abortSignal) {
        if (abortSignal.aborted) localAbort.abort('parent');
        else abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
        if (sleepMs > 0 && !event) {
            await new Promise((resolve, reject) => {
                const t = bgSetTimeout(resolve, sleepMs);
                localAbort.signal.addEventListener('abort', () => {
                    bgClearTimeout(t);
                    reject(new Error('wait 已取消'));
                }, { once: true });
            });
            return {
                waited: 'sleep',
                sleep_ms: sleepMs,
                ...(sleepCapped ? { note: 'sleep_ms 请求 ' + rawSleep + 'ms，超过单次上限 ' + WAIT_MAX_SLEEP_MS + 'ms，实际按上限等待。' } : {}),
            };
        }

        const src = eventSource();
        const eventName = resolveEventName(event);
        if (!event || !src || typeof src.once !== 'function' && typeof src.on !== 'function') {
            if (sleepMs > 0) {
                await new Promise((r) => bgSetTimeout(r, sleepMs));
                return { waited: 'sleep_fallback', note: '当前没有 eventSource，仅按 sleep_ms 等待，未监听事件。' };
            }
            throw new Error('当前环境没有 eventSource，wait 无法监听事件。');
        }

        return await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn) => {
                if (settled) return;
                settled = true;
                try { src.off?.(eventName, handler); } catch { /* ignore */ }
                if (timer) bgClearTimeout(timer);
                fn();
            };
            const handler = (payload) => {
                try {
                    if (!payloadMatches(match, payload)) return;
                } catch (e) {
                    finish(() => reject(e));
                    return;
                }
                finish(() => resolve({ waited: eventName, matched: true, payload: summarizePayload(payload) }));
            };
            if (typeof src.once === 'function' && !match) src.once(eventName, handler);
            else if (typeof src.on === 'function') src.on(eventName, handler);
            else {
                finish(() => reject(new Error('eventSource 未提供 once/on')));
                return;
            }
            const timer = timeoutMs > 0 ? bgSetTimeout(() => {
                finish(() => reject(new Error('wait 超时（' + timeoutMs + 'ms）event=' + eventName)));
            }, timeoutMs) : null;
            localAbort.signal.addEventListener('abort', () => {
                finish(() => reject(new Error('wait 已取消')));
            }, { once: true });
        });
    } finally {
        liveWaits.delete(rec);
        if (abortSignal) abortSignal.removeEventListener?.('abort', onParentAbort);
    }
}

function summarizePayload(payload) {
    try {
        const s = JSON.stringify(payload);
        return s.length > 800 ? s.slice(0, 800) + '…' : s;
    } catch {
        return String(payload);
    }
}

export function toolWatch(args) {
    const event = args.event || '';
    const match = args.match || '';
    const timeoutMs = Number(args.timeout_ms || args.timeoutMs || 0);
    const id = uid('watch');
    const src = eventSource();
    const eventName = resolveEventName(event);
    if (!event || !src) {
        throw new Error('watch 需要 event 和 eventSource。切换酒馆聊天不会取消 watch。');
    }
    const rec = {
        id,
        event,
        eventName,
        match,
        timeout_ms: timeoutMs,
        createdAt: Date.now(),
        conversationId: OFAI.currentConversationId,
        src,
        abort: new AbortController(),
    };
    const fire = (why, payload) => {
        if (rec.fired) return;
        rec.fired = true;
        teardownWatch(rec);
        liveWatches.delete(id);
        const text = 'watch ' + id + ' 触发（' + why + '）event=' + event
            + (payload ? '\n' + summarizePayload(payload) : '');
        pushSystemCard(text, { kind: 'watch_card', watchId: id });
        toast('info', 'watch 已触发');
        clearBusy('watch');
        addLog('watch 触发', { id, why });
        import('../ui/conversation.js').then((m) => m.renderConversation()).catch(() => {});
        scheduleSessionSave();
    };
    rec.handler = (payload) => {
        try {
            if (!payloadMatches(match, payload)) return;
            fire('event', payload);
        } catch (e) {
            addLog('watch 匹配失败', e.message);
        }
    };
    if (typeof src.on === 'function') src.on(eventName, rec.handler);
    else throw new Error('eventSource.on 不可用');
    if (timeoutMs > 0) {
        rec.timer = bgSetTimeout(() => fire('timeout', null), timeoutMs);
    }
    liveWatches.set(id, rec);
    OFAI.watchRules = [...(OFAI.watchRules || []), {
        id, event, match, timeout_ms: timeoutMs, createdAt: rec.createdAt, fired: false,
    }];
    markBusy('watch');      // 挂着事件等：后台被冻结的话连事件回调都收不到
    scheduleSessionSave();
    return { watch_id: id, status: 'armed', event: eventName };
}

export function restoreWatchesAfterLoad() {
    for (const rule of OFAI.watchRules || []) {
        if (rule.fired || rule.cancelled) continue;
        if (liveWatches.has(rule.id)) continue;
        try {
            toolWatch({ event: rule.event, match: rule.match, timeout_ms: rule.timeout_ms });
        } catch (e) {
            addLog('恢复 watch 失败', e.message);
        }
    }
}

export function tavernChatChangedForWait(payload) {
    for (const [, rec] of liveWatches) {
        if (String(rec.event).toUpperCase() === 'CHAT_CHANGED' || rec.eventName === resolveEventName('CHAT_CHANGED')) {
            try { rec.handler(payload); } catch { /* ignore */ }
        }
    }
}
