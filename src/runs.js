/* ── 运行上下文（路线 A：一个前台 + 若干后台）──────────────────────────────────
 *
 * 为什么要有这个文件
 * ------------------
 * 以前"正在跑的那一轮"不是对象，而是散在全局里的十几个字段：`OFAI.convHistory`、
 * `OFAI.currentAbort`、`OFAI.genSeq`、`OFAI.streamText`、`OFAI.todos`、`OFAI.watchRules`、
 * `OFAI.truncationIndex`…… 于是"同一时刻只能有一条会话在跑"是被结构决定的：
 * 第二条一开，两轮就抢同一份字段，互相覆盖。
 *
 * 这里把"正在跑的一轮"变成一条**有身份的记录**：每条会话一个 Run，自己带
 * 号码、自己的中止句柄、自己的正文数组、自己的待办/看门规则/子 Agent 列表。
 * `generate.js` 那一轮从此刻起只读写自己那个 Run，不再读写全局。
 *
 * 前台的写穿规则（关键）
 * ----------------------
 * Run 是个 Proxy。当它**就是界面正在看的那条会话**时（`present`），任何写在落到自己的
 * 同时也会写回 `OFAI` 上的同名字段 —— 这样渲染、存盘、状态栏、撤销这些老代码一行不用改，
 * 看到的东西和以前一模一样。当它退到后台（用户切走了），写就只落在自己身上，
 * 界面那条会话一个字都不会被带歪。
 *
 * 后台那轮能干什么、不能干什么
 * ----------------------------
 * 能干：模型请求、工具调用、写文件、待确认写入、撤销栈、todo、看门规则、自动命名、
 * **派子 Agent**（worker 记着派它的那条会话，卡片与收尾通知都回到那条会话里），
 * 以及**换工作区**（它把自己那个工作区钉在 run.workspaceId 上，工具经 execOpts 带着走）。
 * 不能干：任何"只有一份"的界面状态（状态栏、发送键、对话流）—— 那些仍然只在它是 present 时碰。
 *
 * 待确认写入在后台是怎么等的
 * ------------------------
 * 原地等，不结束这一轮、不往模型那边发任何东西（连"正在等你"都不发）。用户切回那条会话、
 * 点「应用」或「丢弃」，这一轮就从原地接着跑：模型看到的只有工具结果（同意=已应用，
 * 拒绝=用户已拒绝这次写入）。等待登记按**会话**存，一条点了不影响另一条。
 *
 * 参考实现：DeepSeek harness 的 web 界面 —— 会话是持久实体，运行状态是它身上的一个投影；
 * 列表行自己带"在跑"标记；看哪条只是"接上/断开"，不决定那头跑不跑。
 */

import { OFAI, applySession, snapshotSession } from './state.js';

/** 一轮里"按会话各有一份"的字段（其余字段仍然全局共享）。 */
const 会话字段 = [
    'convHistory',
    'undoStack',
    'redoStack',
    'undoGroups',
    'truncationIndex',
    'truncatedRounds',
    'retractState',
    'compactions',
    'todos',
    'watchRules',
    'workers',
];

/** 一轮自己的运行字段：全局同名那几个只是"前台那轮的投影"。 */
const 运行字段 = [
    'streamText',
    'dispatchCountThisTurn',
    'roundStartedAt',
    'pendingAsk',
    'stopping',
    'interruptCause',
    'stopTrace',
];

/** convId → Run。 **只装还在跑的**；跑完就摘掉（界面上"在跑"标记也就跟着没了）。 */
const RUNS = new Map();

/** 全局轮号：跨会话单调递增，用来给"停止后的看门狗"认身份。 */
let 轮号 = 0;

/** 界面此刻在显示哪条会话的效果 id（预览别的会话时返回空 —— 预览看到的不算"在看的活会话"）。 */
export function 显示中的会话() {
    if (OFAI.viewConversation) return '';
    return String(OFAI.currentConversationId || '');
}

/** 这条会话有没有一轮在跑。 */
export function runForConv(id) {
    const key = String(id || '');
    if (!key) return null;
    return RUNS.get(key) || null;
}

/** 所有还在跑的轮（前台 + 后台，按开始先后）。 */
export function activeRuns() {
    return [...RUNS.values()].filter((r) => r.status === 'running');
}

/** 已创建过的轮次总数（单调递增）。内部续跑用它区分“真的开跑了一轮”与“在守卫处提前返回”。 */
export function runSerial() {
    return 轮号;
}

/** 还有没有活干（含子 Agent）。给"忙/闲"这类全局判断用，语义与旧的 `runActive()` 对齐。 */
export function anyRunActive() {
    return activeRuns().length > 0;
}

/** 后台在跑的轮（用户此刻看不见的那几条）。 */
export function backgroundRuns() {
    const 显示 = 显示中的会话();
    return activeRuns().filter((r) => r.conversationId !== 显示);
}

/** 这条轮是不是"界面正在看的那条" —— 决定了它能不能碰 DOM。 */
export function isPresent(run) {
    if (!run) return false;
    if (OFAI.viewConversation) return false;
    return String(OFAI.currentConversationId || '') === run.conversationId;
}

/**
 * 开一轮。
 *
 * @param {object} o
 * @param {string} o.conversationId 这条会话的 id（必填）
 * @param {string} [o.workspaceId]
 * @param {object} [o.session] 这条会话的会话态。不传 = 用全局那份（也就是前台这条路）
 * @param {boolean} [o.background] 后台轮（界面不是它）
 * @param {string} [o.kind] 'user' | 'queue' | 'resume' | 'tool'
 * @returns {Proxy} Run
 */
export function createRun(o) {
    const 选项 = o && typeof o === 'object' ? o : {};
    const id = String(选项.conversationId || '');
    if (!id) throw new Error('createRun 需要 conversationId');
    const 已有 = RUNS.get(id);
    if (已有 && 已有.status === 'running') return 已有;

    const 源 = 选项.session && typeof 选项.session === 'object' ? 选项.session : snapshotSession();
    const 本 = {
        conversationId: id,
        workspaceId: String(选项.workspaceId || OFAI.currentWorkspaceId || ''),
        kind: String(选项.kind || 'user'),
        background: !!选项.background,
        seq: ++轮号,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: 0,
        error: '',
        abort: new AbortController(),
        /** 这一轮自己攒的流式正文（后台轮就是靠它，不碰全局 OFAI.streamText）。 */
        streamText: '',
        dispatchCountThisTurn: 0,
        roundStartedAt: 0,
        pendingAsk: null,
        stopping: false,
        interruptCause: '',
        /** 最近一次真正发出停止请求的来源（仅内存，供日志与收尾落一条可诊断的 stopInfo）。 */
        stopTrace: null,
        /** 后台轮的界面提示：跑了多久、第几轮工具、最近一条工具的标题。 */
        lastToolName: '',
        toolRounds: 0,
        seen: false,
        /** 底部状态行的活轮投影（仅内存、不落盘）：由 ui/log.js 的 setRunStatus 系列维护。 */
        uiStatus: {
            initialized: false,
            text: '',
            color: '#999',
            phase: 'idle',
            metrics: { cacheHit: null, tokPerSec: null, contextUsed: null, contextMax: null },
            waitStartedAt: 0,
            updatedAt: 0,
        },
    };
    for (const k of 会话字段) {
        const v = 源[k];
        本[k] = v === undefined || v === null ? (Array.isArray(OFAI[k]) ? OFAI[k] : []) : v;
    }

    const run = new Proxy(本, {
        get(t, k) {
            if (k === 'present') return isPresent(t);
            if (k in t) return t[k];
            // 运行字段/其它字段：落到全局（前台那轮的投影就是全局本身）
            return OFAI[k];
        },
        set(t, k, v) {
            const 原本 = t[k];
            t[k] = v;
            /* `isGenerating` 是"全局忙闲"的投影，**不许**某一轮直接写穿：
             * 前台那轮收尾时会把 false 写下来，而此刻后台那条可能还在跑 —— 直接写就会
             * 把全局说成空闲。交给 同步全局忙闲() 按"还有没有轮在跑"重算。 */
            if (k === 'isGenerating') {
                同步全局忙闲();
                return true;
            }
            const 是会话字段 = 会话字段.indexOf(k) >= 0;
            if (是会话字段) t.脏 = true;
            // 写穿：前台那轮必须让全局跟着变（渲染/存盘/状态栏都读全局）。
            if (isPresent(t) && OFAI[k] !== v) OFAI[k] = v;
            // 换掉整个数组（截断/撤销）时，若界面正看着这条会话，历史也得跟着换掉那一份
            if (是会话字段 && 原本 !== v && k === 'convHistory' && isPresent(t)) OFAI.convHistory = v;
            return true;
        },
    });

    RUNS.set(id, run);
    同步全局忙闲();
    return run;
}

/**
 * 这一轮跑完了，但**还在往库里写**。
 *
 * 为什么要有这个中间态：收尾要 await 一次存盘，而存盘可能比预想慢（IndexedDB 事务排队、
 * 手机上一次大 write）。如果就这么攥着"running"不放，界面会一直显示"生成中/停止"，用户
 * 以为卡死了；反过来，立刻摘牌又会让同一条会话能马上开新一轮 —— 两个写者写同一条记录。
 *
 * 所以：忙闲旗子立刻放（界面恢复），登记表里留着（这条会话仍然不许开新的一轮），
 * 写完再 releaseRun。
 */
export function markRunSaving(run) {
    if (!run) return;
    if (run.status === 'running') run.status = 'saving';
    同步全局忙闲();
}

/** 收掉一条轮。 */
export function releaseRun(runOrId) {
    const run = typeof runOrId === 'string' ? RUNS.get(runOrId) : runOrId;
    if (!run) return;
    if (run.status === 'running') {
        run.status = run.error ? 'error' : 'done';
        run.finishedAt = Date.now();
    }
    RUNS.delete(run.conversationId);
    同步全局忙闲();
}

/**
 * 这一轮正在等用户点「应用 / 丢弃」。
 *
 * 它**仍然活着**（状态还是 running，登记表里还占着位置），只是不会往下走。
 * 为什么单独标一个旗子：用户切到别的会话时，他要能看出来"那条在等我"，而不是以为它卡死了。
 */
export function 标记等待确认(run, on) {
    if (!run) return;
    const was = !!run.awaitingConfirm;
    run.awaitingConfirm = !!on;
    同步全局忙闲();
    // 模型这轮没结束(isGenerating 仍为真)，但已经停在原地等用户点「应用 / 丢弃」。
    // 只在真正挂起的那一下发一次用户注意事件；重复置真、放行、收尾都不再发。
    if (!was && run.awaitingConfirm && typeof document !== 'undefined') {
        try { document.dispatchEvent(new CustomEvent('ofai-ai-waiting', { detail: { kind: 'confirm', conversationId: String(run.conversationId || '') } })); } catch { /* 只影响提示音 */ }
    }
}

/** 这条会话是不是正等着用户确认写入。 */
export function 在等确认(runOrId) {
    const run = typeof runOrId === 'string' ? RUNS.get(runOrId) : runOrId;
    return !!(run && run.awaitingConfirm);
}

/**
 * 一次工具调用该往**哪个工作区**写。
 *
 * 以前所有工具都读全局 `OFAI.currentWorkspaceId`。路线 A 之后这不够了：用户点开另一条
 * 会话（甚至切到别的工作区）时，后台那一轮还在跑，它再去读全局那一格就会把文件写进
 * **用户正在看的**那个工作区。所以工作区跟"派这次调用的那一轮"走：
 * execOpts 里带着那条轮的 workspaceId，一路递给工具。没带就退回全局（= 前台那条，行为不变）。
 */
export function 工具工作区(execOpts) {
    const 指定 = String((execOpts && execOpts.workspaceId) || '');
    return 指定 || String(OFAI.currentWorkspaceId || '');
}

/** 把全局那几个"忙"的旗子重算一遍。它们现在只是"有没有任何一条在跑"的投影。 */
export function 同步全局忙闲() {
    const 有 = anyRunActive();
    OFAI.isGenerating = 有;
    const 显示 = 显示中的会话();
    const 前台 = 显示 ? runForConv(显示) : null;
    OFAI.currentAbort = 前台 ? 前台.abort : null;
    if (!前台) OFAI.stopping = false;
    try {
        // 让发送键/状态栏按"界面这条会话"重画（不是在跑的那条不该显示"停止"）
        import('../ui/dom.js').then((m) => m.updateSendBtn?.()).catch(() => {});
        import('../ui/log.js').then((m) => m.syncVisibleStatus?.()).catch(() => {});
    } catch { /* 界面还没起来时忽略 */ }
}

/** 一条会话的"会话态"（存盘/切回来时用）。前台那份与全局是同一批对象，不是副本。 */
export function 会话态(run) {
    if (!run) return snapshotSession();
    const 视图 = {};
    for (const k of 会话字段) 视图[k] = run[k];
    for (const k of 运行字段) 视图[k] = run[k];
    return snapshotSession(视图);
}

/**
 * 把某条轮接回界面（用户切回这条会话，或它一开始就是前台）。
 * 这里用 `keepRunning` —— 存着"running"的那份不是存档，是活的一轮，不许降级成 interrupted。
 */
export function 接上界面(run) {
    if (!run) return false;
    if (!isPresent(run)) return false;
    applySession(会话态(run), { keepRunning: true });
    run.seen = true;
    OFAI.currentAbort = run.abort;
    return true;
}

/** 停止某条轮。source 只用于留痕：user/sidebar-send-button、preview-stop-button、remote-stop、server-wins。 */
export function 停止(run, cause, source = '') {
    if (!run) return false;
    run.stopping = true;
    run.interruptCause = String(cause || 'user');
    let stack = '';
    try { stack = String(new Error('stop-origin').stack || '').split('\n').slice(1, 7).join('\n'); } catch { /* ignore */ }
    run.stopTrace = { at: Date.now(), cause: run.interruptCause, source: String(source || 'unspecified'), stack };
    try { run.abort.abort(); } catch { /* ignore */ }
    return true;
}

/** 测试台用：把登记表整个交出来。 */
export function debugRuns() {
    return activeRuns().map((r) => ({
        conversationId: r.conversationId,
        workspaceId: r.workspaceId,
        seq: r.seq,
        status: r.status,
        kind: r.kind,
        background: r.background,
        ms: Date.now() - r.startedAt,
    }));
}

/** 测试台用：连"跑完了但还在写盘"的那些一起交出来（状态机全貌）。 */
export function debugRegistry() {
    return [...RUNS.values()].map((r) => ({
        conversationId: r.conversationId,
        seq: r.seq,
        status: r.status,
        kind: r.kind,
        background: r.background,
        present: !!r.present,
        awaitingConfirm: !!r.awaitingConfirm,
        workspaceId: r.workspaceId,
        ms: Date.now() - r.startedAt,
        历史条数: (r.convHistory || []).length,
        流式字数: String(r.streamText || '').length,
    }));
}
