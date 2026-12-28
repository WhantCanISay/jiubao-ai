import { accountPromptCache, attachToolContinuation, cacheHitPercent, contextUsageCooperative, effectiveContextWindow, lastContextUsage, noteProviderContextUsage, resolveMainApiSnapshot, usageFromResult } from './api.js';
import {
    applyImagePathFallback,
    collectHistoryImageData,
    flushTextAttachmentFiles,
    historyHasSendableImages,
    isImageUnsupportedError,
    snapshotPendingAttachments,
} from './attach.js';
import { getLastMessageId } from './chat-ops.js';
import { refreshBusy } from './bg-keepalive.js';
import { isLocalDraft, materializeLocalDraft, runActive, saveSettings, scheduleSessionSave } from './persist.js';
import {
    buildCoordinatorMessages,
    buildWorkerFollowupMessages,
    historyHasWorkerFollowup,
    looksLikeFakeToolClaim,
    parseLegacyWorkerFollowupText,
    stripFakeToolClaimText,
    assistantPromptText,
} from './prompt.js';
import { assistantTextOf, isTruncatedResult, normalizeToolCalls, reasoningOf, runGenerateRound } from './stream.js';
import { compactMainHistory, isContextOverflowError, maybeCompactBeforeTurn } from './context-compact.js';
import { currentConversationTitle, getCtx, OFAI, toast } from './state.js';
import { operatorIdentity } from './operator-right.js';
import { migrateStoredPresetSettings, normalizeMainApiPreset } from './env.js';
import { refreshCollabPreference } from './collab-preference.js';
import { executeCodexActions, handleFunctionCalls, handleNativeToolCalls, toolsForRole } from './tools.js';
import { cancelPendingAsk } from '../ui/ask.js';
import { isMobileLayout, parseCodexActions, stripFuncTags, stripThinkingTags, updateSendBtn, $ } from '../ui/dom.js';
import { connectivitySnapshot, showOfflineDialog } from './connectivity.js';
import { settleToolsFromResults } from '../ui/conversation.js';
import {
    addLog,
    beginRunWait,
    failToast,
    pauseStatusTickerForBackground,
    resumeStatusTickerForBackground,
    setRunStatus,
    setRunStatusMetrics,
    setStatus,
    setStatusMetrics,
} from '../ui/log.js';
import { isDomHierarchyError, stripUnparsedToolProtocol, uid, unparsedToolProtocolName, withTimeout } from './util.js';
import {
    addRunningTools,
    applyStreamDelta,
    beginStreamRound,
    ensureDraftAssistant,
    finalizeAssistantMessage,
    flushStreamPaint,
    ingestRoundOutput,
    keepOrDropDraft,
    markTurnStart,
    refreshAssistantMessage,
    renderConversation,
    seedContinueStream,
    settleToolPart,
} from '../ui/conversation.js';
import { renderUserBubble } from '../ui/conversation/pending.js';
import { pinConversation } from '../ui/conversation/scroll.js';
import { streamNativeToolArgs } from '../ui/conversation/scroll.js';
import { actionsFromToolResults, pathFromAttrs, syncAssistantChanges } from '../ui/changes.js';
import { hasUnresolvedPendingWrites, resolveWriteConfirm, shouldAutoApplyTarget, waitForWriteConfirm, 有人在等确认, 记确认账 } from './apply-policy.js';
import { flushQuoteFiles, snapshotPendingQuotes } from './select-insert.js';
import { beginUndoGroup, endUndoGroup } from './undo.js';
import { abortWaitsAndWatches } from './wait.js';
import { unlockSink } from './sink.js';
import { beginToolEditPreviewRound, feedToolEditPreviewDelta, flushToolEditPreview, rollbackToolEditPreview, settleToolEditPreviewResults } from './stream-edit-preview.js';
import { abortBlockingWorkers, markSubagentDelivery } from './agents.js';
import { classifyRequestError, normalizeUnexpectedAbort } from './request-errors.js';
import { perfMark, perfStart } from './perf.js';
import { createRun, anyRunActive, isPresent, markRunSaving, releaseRun, runForConv, runSerial, 显示中的会话, 会话态, 同步全局忙闲, 停止, 标记等待确认 } from './runs.js';
import { persistSessionFor } from './persist.js';

// 「等待首字」的 500ms 计时已经收进 ui/log.js，由当前可见 run 的 uiStatus.phase 驱动。
// 这里只转交页面可见性控制：后台不跑这个频繁定时器，回来按真实起始时间接着显示。
export function pauseWaitTickerForBackground() { pauseStatusTickerForBackground(); }
export function resumeWaitTickerForBackground() { resumeStatusTickerForBackground(); }

/** 重试标签只描述“失败后正在退避等下一次尝试”，不描述整轮。 */
function retryStatusText(info, seconds) {
    const sec = Math.max(1, Number(seconds) || 1);
    return '重试中…（第 ' + info.retry + '/' + info.max + ' 次，' + sec + 's 后重试）';
}

/**
 * 「这一轮被叫停了」这个错误对象。
 *
 * 统一成 `AbortError` 的 name，是为了让已经在用的两处判断（`e?.name === 'AbortError'`
 * 与 `/abort|停止/` 文案判断）都认得；`ofaiStopped` 是给自己的标记，避免靠中文文案匹配。
 * 语义上和 DeepSeek harness 一致：**中断不是失败** —— 不弹"生成中断了"的红条、不当异常上报，
 * 但已经生成出来的那段要留下（DSH 在 abort 时把 `interruptedBlocks()` 落成 `interrupted: true` 的消息）。
 */
function stopError(cause) {
    const e = new Error('已停止');
    e.name = 'AbortError';
    e.ofaiStopped = true;
    if (cause) e.cause = cause;
    return e;
}

/**
 * 停止的看门狗。
 *
 * 正常路径里，按停止 → 撤请求 → 异步链在各检查点抛出 → finally 复位。
 * 但链上可能卡在一个不认 signal 的 await（最典型：某个工具自己的 fetch）。
 * 那种情况下 finally 永远跑不到，发送键会一直画成"停止"。
 * 这个定时器就是那条保底的出路：2.5 秒还没收尾就强行复位，并在日志里说清是哪一步没回来。
 */
let stopWatchdog = 0;

/**
 * 每轮开头读协作偏好最多等多久。
 *
 * 它只是"锦上添花"的一段系统提示（工作区里一个小文本文件），读不到就该照常生成 ——
 * 所以这里给的是**短超时**：3 秒足够本地/局域网把那个小文件读回来，而它一旦拖长，
 * 用户就是在干等一轮本来能跑完的生成。超时按"这轮没有偏好"处理（见下面的调用点）。
 */
const COLLAB_PREF_TIMEOUT_MS = 3000;
/** 超时哨兵：读到它就说明是"等超了"，而不是文件真的空/真的不存在。 */
const COLLAB_PREF_TIMED_OUT = { collabPreferenceTimedOut: true };

/**
 * 取"这一轮要用的协作偏好"。
 *
 * 单独包一层只为一件事：测试台需要一个**永不 settle** 的桩来证明下面那个超时真的在兜底
 * （`?break=nohangtimeout` 再把超时关掉 ⇒ 那条断言必须红）。ESM 的导出是只读的，
 * 测试台没法替换 generate.js 里 import 进来的那个函数，所以留这个开关。
 * **生产里永不设置它**（与 `__ofaiNoCollabFilter`、`__ofaiLazyGateOff` 同一套做法）。
 */
function readCollabPreferenceForTurn() {
    if (globalThis.__ofaiHangCollabPreference === true) return new Promise(() => { /* 永不 settle */ });
    return refreshCollabPreference();
}

function toolResultForModel(fr) {
    if (fr.rejected) return '用户已拒绝这次写入： ' + fr.name + ' 未写入：' + (fr.result || '没有改动。');
    if (fr.error) return '工具 ' + fr.name + ' 失败：' + fr.error;
    if (fr.incomplete) return '未应用（参数被截断或不完整）： ' + fr.name + ' 未应用（截断/残缺）：' + (fr.error || fr.result || '');
    if (fr.pending) return '待用户确认： ' + fr.name + ' 待用户确认：' + (fr.result || '');
    // 非阻塞委派：只给 DSH 同形的启动事实。收到后该先告知用户、别轮询、别说成已完成，
    // 这些行为规则已在 task 定义与协调提示里；结果本身不夹带行为小作文。
    if (fr.name === 'task' && fr.blocking === false) {
        try {
            const p = JSON.parse(fr.result || '{}');
            if (p && p.handle && p.status === 'running') return 'started subagent ' + p.handle;
        } catch { /* 不是预期 JSON 就回退到原始回执 */ }
    }
    const body = fr.name + ' 返回：\n' + (fr.result || '');
    return body;
}

/**
 * 工具返回的图片/音频/文件块：不作为普通文本塞进 role:'tool'（多数接口那里只收字符串），
 * 而是紧跟本批工具结果，作为一条临时 user content 数组发给模型看/听/读。只在本次工具循环
 * 的后续请求里存在，不进会话历史；旧内容仍由工具本身按工作区路径重读。
 */
function appendToolMedia(target, funcResults) {
    const parts = [];
    for (const fr of funcResults || []) {
        if (!fr || fr.error || fr.incomplete || fr.rejected || fr.pending) continue;
        if (Array.isArray(fr.mediaParts)) parts.push(...fr.mediaParts);
    }
    if (parts.length) target.push({ role: 'user', content: parts });
}
function hasImageMediaParts(list) {
    return (list || []).some((m) => Array.isArray(m?.content) && m.content.some((p) => p && (p.type === 'image_url' || p.type === 'image')));
}

/**
 * 有写入要用户点头时，**原地停住等**。
 *
 * 这里只做三件事：把卡片挂上去、把这一轮标记成"等你确认"、然后 await 到用户按下按钮。
 * 等的时候**不往模型那边发任何东西** —— 不发"正在等你"、不发"我刚暂停了"、
 * 也不在放行之后补一条"用户已应用改动"。模型看到的只有**工具结果本身**：
 *   · 点了应用 → 那几条工具结果变成"已应用：路径"（写入确实已经落盘）
 *   · 点了拒绝 → 那几条工具结果变成"用户已拒绝这次写入"
 * 除此之外这一轮什么都感觉不到，就像工具自己慢了半拍。
 *
 * 前台后台**同一条路**：后台那条也在这儿等着，用户切回那条会话按了按钮它才接着跑。
 * 停止键照旧管用（会把等待按 'abort' 放行，然后这一轮按"被停止"收尾）。
 */
async function pauseIfPendingWrites(draft, funcResults, undoFromIndex, R) {
    const newActions = actionsFromToolResults(funcResults);
    if (newActions.length) draft.actions = (draft.actions || []).concat(newActions);
    syncAssistantChanges(draft, {
        actions: draft.actions,
        results: funcResults,
        undoFromIndex,
    });
    // 后台轮的草稿不在界面上：重画没有意义，而且会把字打进你正看的那条会话（见 draft.__bg）
    if (!draft || !draft.__bg) refreshAssistantMessage(draft);
    if (!(funcResults || []).some((fr) => fr && fr.pending)) return 'none';
    记确认账('pauseIf-挂起', {
        会话: String((R && R.conversationId) || ''),
        待确认: (funcResults || []).filter((fr) => fr && fr.pending).map((fr) => String(fr.name || '') + ':' + String((fr.attrs && (fr.attrs.path || fr.attrs.target)) || '')),
    });

    const 会话id = String((R && R.conversationId) || OFAI.currentConversationId || '');
    const 在界面上 = !!(draft && !draft.__bg);
    setRunStatus(R, '等你确认写入…', '#ffeb3b', 'confirm');
    if (!在界面上) addLog('这条会话在等你确认写入（切回去按「应用」或「丢弃」，它就从原地接着跑）');
    标记等待确认(R, true);
    let decision = 'apply';
    try {
        decision = await waitForWriteConfirm(会话id);
    } finally {
        标记等待确认(R, false);
    }
    if (decision === 'abort') throw stopError('write-confirm');
    /* 用**工具结果**说话，不插用户消息 —— 模型不该看到"用户点了个按钮"，只该看到结果。 */
    (funcResults || []).forEach((fr) => {
        if (!fr || !fr.pending) return;
        fr.pending = false;
        if (decision === 'discard') {
            fr.rejected = true;
            fr.result = '用户拒绝了这次写入，文件没有改动。';
        } else {
            const 目标 = (fr.attrs && (fr.attrs.path || fr.attrs.target || fr.attrs.file)) || '';
            fr.result = '已应用' + (目标 ? '：' + String(目标) : '') + '。改动已经写进去。';
        }
    });
    return decision;
}

/**
 * 本轮「AI 自己吐出来的字」计数器。
 *
 * 只数 text 和 reasoning 两个通道：**工具结果不进这里**（它们是 kind:'tool' 的部分，
 * 本来就没走过 onDelta），工具参数（tool_args）只留一份快照给排障看，不进速率。
 * 每轮一个实例、发请求那一帧清一次，所以永远不会把上一轮的内容算进来 ——
 * 这正是旧的 streamCharCount(draft) 的毛病：它数的是整条消息里累积的思考片段。
 */
/**
 * 流式途中 provider 还没给真实 usage，只能按已收到字符估 token。
 * 旧算法一律 chars/4 是按英文单词切片的经验值，中文每字常接近一个 token，会把 DeepSeek 这类中文输出
 * 的实时 tok/s 少报一半以上。这里只做保守加权估算：CJK 0.6 token/字、ASCII 常见字符约 0.25、
 * 其它标点/符号约 0.5、emoji 约 1。最终仍优先用 provider 的真实 completion_tokens，不把估算冒充账单精度。
 */
export function estimateStreamTokens(text) {
    let t = 0;
    for (const ch of String(text || '')) {
        const c = ch.codePointAt(0);
        if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x20000 && c <= 0x2ffff)) t += 0.6;
        else if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) t += 0.6;
        else if (c > 0xffff || (c >= 0x1f000 && c <= 0x1faff)) t += 1;
        else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) t += 0.25;
        else if (c <= 32) t += 0.1;
        else t += 0.5;
    }
    return t;
}

export function createRoundOutputMeter() {
    let text = 0;
    let reasoning = 0;
    let toolArgs = 0;
    let textTokens = 0;
    let reasoningTokens = 0;
    return {
        reset() { text = 0; reasoning = 0; toolArgs = 0; textTokens = 0; reasoningTokens = 0; },
        add(channel, delta) {
            const n = String(delta == null ? '' : delta).length;
            if (!n) return;
            if (channel === 'text') { text += n; textTokens += estimateStreamTokens(delta); }
            else if (channel === 'reasoning') { reasoning += n; reasoningTokens += estimateStreamTokens(delta); }
            else toolArgs += n;
        },
        chars() { return text + reasoning; },
        tokens() { return textTokens + reasoningTokens; },
        snapshot() { return { text, reasoning, toolArgs, estTokens: +(textTokens + reasoningTokens).toFixed(2) }; },
    };
}

/**
 * tok/s。算不出来就给 null —— 状态栏缺项就不显示（见 ui/log.js 的 formatStatusLine），
 * 不要用一个"看起来有数"的假值糊上去：取消/秒回/只有工具调用那几种情况都会算出无穷大。
 */
export function tokenRate(compTokens, seconds) {
    const c = Number(compTokens);
    const t = Number(seconds);
    if (!Number.isFinite(c) || c <= 0) return null;
    if (!Number.isFinite(t) || t <= 0.2) return null;
    return c / t;
}

export function applyRoundMetrics(result, startedAt, meter, contextUsage, decodeStartedAt, snapshot, run = null) {
    const usage = usageFromResult(result);
    const finishedAt = Date.now();
    // 流式请求用“首个增量到达 → 末个增量/终态”衡量解码速度，不把首 token 前的排队、prefill 算进分母。
    // 非流式没有首帧时间，只能退回整轮耗时（会含 TTFT，因此只是平均端到端速度）。
    const elapsed = Math.max(0.001, (finishedAt - (decodeStartedAt || startedAt)) / 1000);
    // provider 报了 completion_tokens 就直接用：那就是"模型这一轮返回了多少 token"，
    // 里面只有模型的输出（正文 + 思考 + 工具调用参数），不含我们喂回去的工具结果。
    // 没报才用字符估算 —— 而且只估这一轮 meter 记到的字。
    const comp = (usage && usage.completion_tokens != null)
        ? usage.completion_tokens
        : Math.ceil(meter.tokens());
    const patch = {
        tokPerSec: tokenRate(comp, elapsed),
        // 有真实 completion_tokens 且在流式首增量打点过，才是真实 token 的解码速率。
        // 非流式只有整轮（含 prefill/排队）的平均速度，仍标 ≈，不冒充纯解码速率。
        tokExact: !!(usage && usage.completion_tokens != null && decodeStartedAt),
        cacheHit: cacheHitPercent(usage),
    };
    let cu = contextUsage;
    // 上下文占用优先用 provider 本次真实 prompt_tokens：它还包括工具定义、chat template 与缓存命中的输入。
    // 旧版只写本地 messages 估算，既漏 tools 又可能与模型真实 tokenizer 不同。
    if (usage && usage.prompt_tokens != null) {
        const actual = noteProviderContextUsage(usage.prompt_tokens, snapshot);
        if (actual) {
            cu = actual;
            usageJobSeq += 1; // 作废尚未完成的本地估算，不能让迟到的估算盖住真实 usage
        }
    }
    if (cu) {
        patch.contextUsed = cu.used;
        patch.contextMax = cu.max;
        patch.contextExact = cu.exact === true;
    }
    if (run) setRunStatusMetrics(run, patch); else setStatusMetrics(patch);
}

// 这里曾经有一个 userFacingToolLine(fr)：把工具结果原文直接当"给用户看的一句话"返回。
// 它只被"正文为空就把工具结果拼成正文"那两处兜底用过，而那两处正是对话流里冒出原始 JSON 的源头。
// 兜底已经删掉，这个函数一并删掉 —— 留着迟早有人再拿来拼正文。
// 要给用户看的一句话在 ui/conversation.js 的折叠行标题里（toolGlance），那里才会把结果压成人话。

const FAKE_TOOL_CLAIM_NUDGE = '你没有真正调用工具。不要用文字假装。请立刻用原生 tool calling 调用 task / library_*。';

/** Silent backstop against runaway tool loops. Never shown to the user or injected into the model. User Stop/abort is the real exit. */
const TOOL_ROUND_SAFETY = 128;
const DEFAULT_CONTINUE_NUDGE = '[Continue your last message without repeating its original content.]';

function continueNudgeText() {
    try {
        const ctx = getCtx();
        const oai = ctx.chatCompletionSettings || {};
        const t = oai.continue_nudge_prompt;
        if (t && String(t).trim()) return String(t).trim();
    } catch { /* ignore */ }
    return DEFAULT_CONTINUE_NUDGE;
}

function mainGenerateSnapshot() {
    migrateStoredPresetSettings(OFAI.settings);
    return resolveMainApiSnapshot(normalizeMainApiPreset(OFAI.settings.mainApiPreset));
}

/**
 * 给「会话自动命名」那一次小调用用的接口快照。
 *
 * 用**主线同一个**快照（同一个主 API 预设）：这样会话名和对话内容出自同一个模型，
 * 不会出现"这段对话走 A 模型、名字却由 B 模型起"的错位。取不到就返回 null，
 * runGenerateRound 会自己退回"跟随酒馆当前 api"。
 */
export function titleSnapshot() {
    try { return mainGenerateSnapshot(); } catch { return null; }
}

function applyFakeToolClaimStrip(draft, text) {
    const cleaned = stripFakeToolClaimText(stripFuncTags(stripThinkingTags(text || '')));
    if (draft && Array.isArray(draft.parts)) {
        draft.parts.forEach((p) => {
            if (p.kind === 'text' && p.text) p.text = stripFakeToolClaimText(p.text);
        });
        for (let i = draft.parts.length - 1; i >= 0; i--) {
            const p = draft.parts[i];
            if (p.kind === 'text' && !String(p.text || '').trim()) draft.parts.splice(i, 1);
        }
        draft.content = draft.parts.filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n');
        if (!draft.__bg) refreshAssistantMessage(draft);
    }
    return cleaned;
}

function stripLegacyUserFollowup(handle, 历史) {
    const 列 = Array.isArray(历史) ? 历史 : OFAI.convHistory;
    const h = String(handle || '');
    for (let i = 列.length - 1; i >= 0; i--) {
        const m = 列[i];
        if (!m || m.role !== 'user') continue;
        const legacy = m.kind === 'worker_followup' || /^\[系统\] 子agent[「"]/.test(String(m.content || ''));
        if (!legacy) continue;
        if (!h || m.handle === h || String(m.content || '').includes(h)) {
            列.splice(i, 1);
        }
    }
}

/** 子 Agent 收尾那对消息落进哪份历史：默认是全局那一份，后台轮传它自己那份。 */
export function appendWorkerFollowupPair(payload, 历史) {
    const 列 = Array.isArray(历史) ? 历史 : OFAI.convHistory;
    const p = payload || {};
    const handle = String(p.handle || p.id || '');
    const round = Math.max(1, Math.floor(Number(p.round) || 1));
    if (handle && historyHasWorkerFollowup(handle, 列, round)) return false;
    if (handle) stripLegacyUserFollowup(handle, 列);
    const pair = buildWorkerFollowupMessages(p);
    // 这对消息在 build（prompt.js）里构造，但真正落到会话里是在这里，所以 mid 在这里发。
    // 保留已存在的 mid（同一对消息被重复构造时不会换 id）。
    pair.forEach((msg) => {
        if (msg && typeof msg.mid !== 'string') msg.mid = uid('m');
        列.push(msg);
    });
    return true;
}

/**
 * 发消息的前提：有工作区、且这条工作区下有会话。缺哪一样就说哪一样，并指出该点哪儿。
 *
 * 这不是"出错"，是**故意的限制**：没选工作区 / 空工作区属于受限状态，不是预设使用情景。
 * 让它发出去只会得到一条"哪儿都落不下"的消息（只进内存历史、存盘无处可写），
 * 看起来就是按了发送没反应 —— 明确挡住并把入口点亮，比静默丢弃诚实。
 */
function sendBlocker() {
    /* 手机端顶上没有「管理」那颗按钮了 —— 入口是左上角那三条横线。
     * 提示语指错地方等于没提示，所以按平台各说各的。 */
    const 手机 = isMobileLayout();
    if (!OFAI.currentWorkspaceId) {
        return {
            text: 手机 ? '点左上角的列表按钮，选择或新建工作区。' : '点击上方「管理」，选择或新建工作区。',
            target: 'ws',
        };
    }
    if (!OFAI.currentConversationId) {
        return {
            text: 手机
                ? '此工作区暂无会话。点左上角的列表按钮，在工作区右侧点 ＋ 新建会话。'
                : '此工作区暂无会话。打开「管理」，点击工作区右侧的 ＋ 新建会话。',
            target: 'conv',
        };
    }
    return null;
}

/** 把"该点哪儿"亮一下（侧栏顶部那一行 / 手机顶栏那颗列表按钮 / 会话管理器里的 ＋）。 */
function nudgeWorkspaceEntry(target) {
    const tabs = target === 'conv'
        ? ['#ofai-mob-menu', '.ofai-ws-entry', '#ofai-ws-chrome', '.ofai-ws-chrome']
        : ['#ofai-mob-menu', '.ofai-ws-entry', '.ofai-ws-chrome'];
    try {
        for (const sel of tabs) {
            const el = document.querySelector(sel);
            if (!el) continue;
            el.classList.remove('ofai-nudge');
            void el.offsetWidth;
            el.classList.add('ofai-nudge');
            setTimeout(() => el.classList.remove('ofai-nudge'), 1600);
            return;
        }
    } catch { /* 找不到就算了：提示里已经说了往哪儿点 */ }
}

/* ── 发送链路打点 ─────────────────────────────────────────────────────────
 * 用户报的是"点了发送、AI 回话之前整页卡死半分钟"。卡死说明主线程上有长任务，
 * 但症状看不到是在哪一段，所以这条链上每个阶段都记一笔（只进内存环，不写盘）。
 * 控制台敲 __ofaiSendTrace() 就能看到整串，带每段的毫秒差。 */
const sendTrace = [];
function dsend(stage, extra) {
    try {
        const now = Date.now();
        const prev = sendTrace.length ? sendTrace[sendTrace.length - 1] : null;
        sendTrace.push({ stage, at: now, dt: prev ? now - prev.at : 0, ...(extra || {}) });
        if (sendTrace.length > 300) sendTrace.shift();
    } catch { /* 打点自己不能出事 */ }
}
try { window.__ofaiSendTrace = () => sendTrace.slice(); } catch { /* ignore */ }

/**
 * 后台刷新上下文占用（分片跑，不制造长任务）。
 *
 * 为什么不在发送路径上直接算：一次要把整份提示词按字符过一遍 tokenizer，
 * 实测 124 条 / 17 万 token 要 7.4 秒 —— 用户在点发送那一帧就被卡住，直到 AI 开口都没恢复。
 * 这个数字只是状态栏显示的参考值，晚几百毫秒没有任何影响，卡在那一帧却会让整页假死。
 *
 * 只有"最后一次请求"的结果才写界面：用户可能已经按了停止、切了对话、又发了新一轮。
 */
let usageJobSeq = 0;
function refreshContextUsageInBackground(prompts, snapshot, tools, run = null) {
    const seq = ++usageJobSeq;
    const t = perfStart('contextUsageOf');
    const signal = OFAI.currentAbort ? OFAI.currentAbort.signal : null;
    // ⚠️ 必须传**这一轮真正要用的那份快照**（mainSnap），不能传 null 让它去读"酒馆此刻选中的接口"。
    // 两者可能不是同一份：发送用的是 `mainApiPreset` 选中的连接配置，而"酒馆此刻选中的"是另一个。
    // 早先这里传 null，于是状态栏那个 used/max 与压缩阈值各按一份接口算 —— 注释里警告的
    // "占用 12 万 / 8 千"就是这么来的。现在两侧都走 `effectiveContextWindow(snapshot)`。
    Promise.resolve()
        .then(() => contextUsageCooperative(prompts, snapshot || null, { signal, tools }))
        .then((u) => {
            t.end(u ? 'used=' + u.used : 'aborted');
            if (!u || seq !== usageJobSeq) return;
            const patch = { contextUsed: u.used, contextMax: u.max, contextExact: false };
            // 估算可能比这一轮活得久：只写发起它的那一轮；若它已不是当前可见轮，只留作该会话快照。
            if (run) setRunStatusMetrics(run, patch); else setStatusMetrics(patch);
        })
        .catch(() => { t.end('failed'); });
}

/**
 * 这条会话到现在为止只有这一条「真的人类消息」吗（供会话自动命名判断）。
 *
 * 只数用户自己说的话：隐藏的消息（hidden）、子 agent 交活（worker_followup）、
 * 子 agent 卡片（subagent_card）、空内容且无附件的占位都不算 —— 否则任何一条会话
 * 都会被判成"已经不是第一条"，自动命名就永远不触发。
 */
function 是本轮第一条用户消息() {
    let 数 = 0;
    for (const m of OFAI.convHistory) {
        if (!m || m.role !== 'user') continue;
        if (m.hidden || m.kind === 'worker_followup' || m.kind === 'subagent_card') continue;
        if (!String(m.content || '').trim() && !(m.attachments || []).length) continue;
        数 += 1;
        if (数 > 1) return false;
    }
    return 数 === 1;
}

/**
 * 本页面正在受理/执行普通用户发送的会话。键是目标会话 id，值只是诊断序号。
 *
 * 连续按 Enter、连点发送键或别的 UI 同时调进来时，**第一条还在任何 await 里**，
 * Run 尚未登记、输入框也还没清；后面的调用若继续往下走，会拿同一份输入快照重复提交。
 * 更糟的是后到者可能把第一条刚设置的租约当成“本页已有发送”直接复用，绕过先到先得，
 * 于是出现多个用户消息、甚至第一轮 AI 回复夹在两条重复用户消息之间。
 *
 * 所以普通用户发送从**进入函数的同步第一拍**起按会话单飞，直到这一轮真正结束才释放。
 * 不是账本、不排队、不碰输入：重复触发只是忽略，第一轮完成后原样可以再发新内容。
 * 工具续跑/恢复/队列放行/内部注入不属于普通用户发送，不占这把闸门。
 */
const 普通用户发送中的会话 = new Map();
let 普通发送序号 = 0;
export function plainUserSendInFlight(conversationId) {
    const k = String(conversationId || '');
    return k ? 普通用户发送中的会话.has(k) : false;
}
export function plainUserSendStats() {
    return [...普通用户发送中的会话.entries()].map(([conversationId, seq]) => ({ conversationId, seq }));
}

/**
 * 同步回声：先把这条用户消息真实画进对话流，再去等网络租约/角色权/拉最新版本。
 * 它只是待确认的 UI 节点（没有 data-ofai-idx，不在 convHistory 里，不落库、不进同步）：
 *   · 真正的用户消息仍由原来的提交点写入历史；提交时沿用同一个时刻，移除这个占位由随后同步渲染接上。
 *   · 让位/异常时不假装发送成功：撤掉占位，把输入框恢复成原文。
 * 这就是把“看起来有没有反应”与“网络多端协调有多慢”拆开；租约与先到先得规则本身一条不改。
 */
function 画待确认发送回声(admission, inputBox, rawText) {
    if (!admission || admission.echo) return null;
    const conv = $('ofai-conv');
    const text = String(rawText || '').trim();
    if (!conv || !text) return null;
    const at = performance.now();
    const node = document.createElement('div');
    node.className = 'ofai-msg ofai-msg-user ofai-msg-echo';
    node.dataset.ofaiSendPending = '1';
    node.setAttribute('aria-busy', 'true');
    try {
        renderUserBubble(node, { role: 'user', content: text }, { readOnly: true });
        const 旧 = conv.querySelector(':scope > .ofai-msg-echo');
        if (旧) 旧.remove();
        conv.appendChild(node);
        try { pinConversation(); } catch { /* 已经贴上，滚动失败不影响立刻看见 */ }
    } catch (e) {
        try { node.remove(); } catch { /* ignore */ }
        addLog('发送回声没画出来，继续走正常发送', (e && e.message) || String(e));
        return null;
    }
    const echo = { node, inputBox, previousValue: String(rawText), text, at, paintedAt: performance.now(), committed: false };
    admission.echo = echo;
    dsend('ui:echo', { conv: admission.target, ms: Math.round((echo.paintedAt - at) * 100) / 100 });
    return echo;
}

function 撤下待确认发送回声(echo) {
    if (!echo || echo.committed) return;
    try { echo.node?.remove(); } catch { /* ignore */ }
    const inputBox = echo.inputBox;
    if (inputBox) {
        try {
            const now = String(inputBox.value || '');
            if (!now) inputBox.value = echo.previousValue;
            else if (now !== echo.previousValue && !now.startsWith(echo.previousValue)) inputBox.value = echo.previousValue + now;
            inputBox.style.height = 'auto';
        } catch { /* 输入框已换掉就只撤回声节点 */ }
    }
    dsend('ui:echo-rollback', { chars: echo.previousValue.length });
}

export async function sendMessage(resume, forceSend, injected) {
    const queued = !!(injected && typeof injected === 'object' && injected.kind === 'queued_user_message');
    const toolFollowup = !!(injected && typeof injected === 'object' && injected.kind === 'tool_followup');
    const plainUser = !resume && !queued && !toolFollowup && !(typeof injected === 'string' && injected);
    if (!plainUser) return sendMessageCore(resume, forceSend, injected);
    // 目标取法与核心一致；必须在任何 await 之前占位，不能等切换会话/抢租约/拉最新内容之后才判。
    const target = String((injected && typeof injected === 'object' && injected.targetConversationId)
        || (OFAI.viewConversation && OFAI.viewConversation.id)
        || OFAI.currentConversationId || '');
    if (target && 普通用户发送中的会话.has(target)) {
        dsend('guard:in-flight-duplicate', { conv: target });
        return false;
    }
    const seq = ++普通发送序号;
    if (target) 普通用户发送中的会话.set(target, seq);
    const admission = { target, seq, echo: null };
    dsend('guard:admission', { conv: target, seq });
    try {
        return await sendMessageCore(resume, forceSend, injected, admission);
    } finally {
        // 还没走到真正提交就让位/返回/抛错：撤下占位并恢复原文；已提交的回声不在这里动。
        if (admission.echo && !admission.echo.committed) 撤下待确认发送回声(admission.echo);
        // 只删自己那一张门票：极端情况下别的路径改过表，也不能误删后来者。
        if (target && 普通用户发送中的会话.get(target) === seq) 普通用户发送中的会话.delete(target);
        dsend('guard:released', { conv: target, seq });
    }
}

async function sendMessageCore(resume, forceSend, injected, admission) {
    dsend('enter', { resume: !!resume, queued: !!(injected && injected.kind === 'queued_user_message') });    dsend('guard:input');
    const inputBox = $('ofai-input');
    const sendBtn = $('ofai-send-btn');
    if (!inputBox || !sendBtn) return;
    const queued = !!(injected && typeof injected === 'object' && injected.kind === 'queued_user_message');
    const toolFollowupProbe = !!(injected && typeof injected === 'object' && injected.kind === 'tool_followup');
    // 用户发送前先看心跳结论：连不上服务器就只弹说明，不把消息塞进本地“已发送”假象。
    // 恢复续写、排队消息、工具回传是内部续流程，不受此闸影响；草稿/附件/引用此时一个都没动。
    const plainUserSendProbe = !resume && !queued && !toolFollowupProbe && !(typeof injected === 'string' && injected);
    if (plainUserSendProbe && connectivitySnapshot().phase === 'offline') {
        showOfflineDialog();
        return;
    }
    /* 用户真的按发送：在**任何 await 之前**把这一句和待发附件/引用定住。
     * 后面可能有切换预览会话、等租约、拿锁后拉服务器重画等异步；实测（33）live-poll 在
     * 这些窗口里 applySession 会把输入框重画为空，等到落历史时再读 inputBox.value 就已经
     * 丢了用户点发送的那句话（赢家无回复或后到一轮 unchanged）。租约协调的是谁写，
     * 不能吃掉已经提交的文案。 */
    const toolFollowupEarly = !!(injected && typeof injected === 'object' && injected.kind === 'tool_followup');
    const plainUserSendEarly = !resume && !queued && !toolFollowupEarly && !(typeof injected === 'string' && injected);
    let preClaimInputText = '';
    let preClaimAttachments = [];
    let preClaimQuotes = [];
    if (plainUserSendEarly) {
        try { preClaimInputText = String(inputBox.value || ''); } catch { preClaimInputText = ''; }
        try { preClaimAttachments = snapshotPendingAttachments(); } catch { preClaimAttachments = []; }
        try { preClaimQuotes = snapshotPendingQuotes(); } catch { preClaimQuotes = []; }
        try { window.__ofaiLastSendSnapshot = { at: Date.now(), len: preClaimInputText.length, head: preClaimInputText.slice(0, 40), att: preClaimAttachments.length, quotes: preClaimQuotes.length }; } catch { /* diag only */ }
    }
    /* 同步回声只走最稳的常见路：当前真正打开的非草稿会话、纯文字、没有待选附件/引用、目标此刻空闲。
     * 别的形态继续走原路径（仍有单飞闸门防重发）；不能为了抢 16ms 在预览/后台/离线/待确认写入上伪造气泡。 */
    if (admission && plainUserSendEarly && !OFAI.viewConversation
        && String(OFAI.currentConversationId || '') === String(admission.target || '')
        && OFAI.currentWorkspaceId && !isLocalDraft(OFAI.currentConversationId)
        && String(preClaimInputText || '').trim()
        && !(preClaimAttachments && preClaimAttachments.length) && !(preClaimQuotes && preClaimQuotes.length)
        && !runForConv(admission.target) && !hasUnresolvedPendingWrites() && !sendBlocker()
        && connectivitySnapshot().phase !== 'offline') {
        const echo = 画待确认发送回声(admission, inputBox, preClaimInputText);
        if (echo) {
            inputBox.value = '';
            inputBox.style.height = 'auto';
        }
    }
    // 还停在预览上、但一条活都没有（例如只有后台代理在跑，跑完没有走到切回那一步）：
    // 先真正切到你看的那条再发，否则这条消息会写进后台那条对话里。
    if (!queued && OFAI.viewConversation && !anyRunActive()) {
        try {
            const { switchConversation } = await import('./persist.js');
            await switchConversation(OFAI.viewConversation.id);
        } catch (e) {
            addLog('切换到当前查看的会话失败', e && e.message ? e.message : String(e));
        }
    }
    /* ── 这条消息发给谁，以及"能不能发"────────────────────────────────────────
     *
     * 判据从"**全局**有没有活在跑"换成了"**这条会话**有没有活在跑"。
     * 这一处就是"两条会话能不能同时跑"的闸门：别的会话在跑，不再是拦下这一条的理由。
     *
     * 目标按优先级：
     *   ① 排队项自带的目标会话（排队消息是"给那条会话发的"，不跟着当前界面走）；
     *   ② 预览态下你**正在看的那条**（在它的输入框里打字，发的当然是它）；
     *   ③ 否则就是当前这条。
     * 目标不是"界面正在看的那条"时，这一轮就是**后台轮**：不抢界面、不切会话、
     * 结果等它跑完再落盘并提示。
     */
    const 注入目标 = String((injected && typeof injected === 'object' && injected.targetConversationId) || '');
    const 预览会话 = OFAI.viewConversation ? String(OFAI.viewConversation.id || '') : '';
    const 目标会话 = 注入目标 || 预览会话 || String(OFAI.currentConversationId || '');
    const 后台轮 = !!目标会话 && 目标会话 !== 显示中的会话();
    dsend('guard:busy', { gen: !!OFAI.isGenerating, conv: 目标会话, run: !!runForConv(目标会话), bg: 后台轮 });
    if (runForConv(目标会话)) {
        // 这条会话自己还在跑：在"预览别的对话"里按发送 = 排队（用户明确要的行为）。
        // 在正在跑的那条对话里仍按老样子提示，避免把一条消息莫名其妙排到自己后面。
        if (!queued && 预览会话) {
            queueSendFromInput();
            return;
        }
        toast('info', '这条会话正在生成，请稍候…');
        return;
    }
    dsend('guard:pendingWrites');
    if (hasUnresolvedPendingWrites()) {
        toast('warning', '先点击「应用」或「丢弃」，处理待确认的写入。');
        return;
    }

    // 未选中工作区 / 工作区里还没有会话：**按规矩不发**。
    //
    // 理由（用户口径）：这不是预设使用情景，空工作区本来就该是受限状态。
    // 硬发出去的话这条消息哪儿都落不下 —— 只进内存历史，存盘时没有会话可写，
    // 表现就是"按了发送没反应"，比明确挡住更糟。
    // 挡住的同时要说清往哪儿点，并让那个位置自己亮一下（nudgeWorkspaceEntry）。
    dsend('guard:blocker');
    const blocker = sendBlocker();
    if (blocker) {
        toast('warning', blocker.text);
        nudgeWorkspaceEntry(blocker.target);
        return;
    }

    const toolFollowup = !!(injected && typeof injected === 'object' && injected.kind === 'tool_followup');

    // ── 「先到者赢」的裁决（计划 §6）─────────────────────────────────────────
    // **插在这里**：所有守卫都过了，但**用户消息还没写进对话**。
    // 插在提交之前的原因：输的那台要"当没发生过"——不写消息、不发请求、输入框里的字原样留着。
    // 插在提交之后就变成"回滚一条已经进对话的消息"，那是删用户的东西，风险高得多。
    //
    // 只在"用户真的按了发送"这一档做：排队放行（queued）、续写（resume）、工具续跑
    // （toolFollowup）与注入（injected）都不是"用户此刻按发送"，不参与抢答。
    //
    // ⚠️ 只有**明确读到"赢家不是我"**时才让位。读不到 / 超时 / 异常一律照常发送
    // （把"不知道"当成"我输了"，用户会在没人的时候也发不出去 —— 那比重复生成严重得多）。
    let sendLeaseToken = null;
    if (OFAI.settings.claimLeaseV2 !== false) {
        try {
            const RC = await import('./realtime-claim-send.js');
            const claimConv = String(目标会话 || OFAI.currentConversationId || '');
            // 新一轮发送/继续/重新生成/队列放行/工具续跑统一拿操作权；
            // 唯一例外：本页正在替同一条会话生成，工具续跑等内部递归直接复用已有租约。
            if (!(typeof RC.hasHeldSendLease === 'function' && RC.hasHeldSendLease(claimConv))) {
                const verdict = await RC.claimBeforeSend({ conversationId: claimConv, sentAt: Date.now(), enabled: true });
                if (verdict && verdict.ok === true && verdict.me === false) {
                    const { setStatus } = await import('../ui/log.js');
                    RC.noteYielded(verdict, { setStatus });
                    return;
                }
                if (verdict && verdict.granted === false) {
                    addLog('另一台设备正在操作，这次没有继续执行', verdict.outcome || '');
                    return;
                }
                if (verdict && verdict.ok === true && verdict.me === true && verdict._lease) sendLeaseToken = verdict._lease;
                else if (!(verdict && (verdict.outcome === 'sync-off' || verdict.outcome === 'disabled'))) {
                    addLog('没能确认本轮操作权，这次没有继续执行', (verdict && verdict.outcome) || 'no-lease');
                    return;
                }
                /* 拿到锁之后、把这条用户消息写进历史之前，先对一次服务器上的当前会话。
                 * 场景：对面刚好先发并快速生成完、放锁；本机在它放锁后才拿到锁（takeover-released），
                 * 但界面内存还停在对方回复之前。此时直接拿旧历史追加，服务器按后写者优先会保留
                 * 对方的新版本，本机这一句就被当成分歧版本丢掉（33：后发的一端输入被清空却没进会话）。
                 * 拿到锁说明现在没有别的设备在写；用服务器版本刷新一次库和界面，再创建本轮 Run，
                 * 这样本机消息接在对方回复之后，两条都留下。没拿到新锁（工具续跑复用本轮锁）不走这里。 */
                if (sendLeaseToken) {
                    try {
                        const PULL = await import('../sync/pull-entity.js');
                        const fresh = await PULL.pullEntityIfStale('conv', claimConv, { force: true });
                        if (fresh && fresh.pulled) {
                            const P = await import('./persist.js');
                            if (P && typeof P.runEntityPulledHook === 'function') {
                                await P.runEntityPulledHook({ kind: 'conv', id: claimConv, digest: fresh.digest || '' });
                            }
                            dsend('claim:refreshed', { pulled: true, digest: String(fresh.digest || '').slice(0, 12) });
                        } else {
                            dsend('claim:refreshed', { pulled: false, skipped: (fresh && (fresh.skipped || fresh.error)) || '' });
                        }
                    } catch (e) {
                        addLog('拿到操作权后刷新最新会话失败，按本机当前内容继续', (e && e.message) || String(e));
                    }
                }
            }
        } catch (e) {
            addLog('操作权检查异常，这次没有继续执行以免两端互相覆盖', (e && e.message) || String(e));
            return;
        }
    }

    dsend('prep:start');
    /* ── 开一轮（路线 A 的核心）──────────────────────────────────────────────
     *
     * 从这一行往下，这一轮只读写**自己那个 Run**（R），不再读写全局那几个字段。
     * Run 是个 Proxy：当它就是界面正在看的那条会话时，写会同步写回全局（渲染/存盘/状态栏
     * 一个字节都不用改）；当它在后台跑时，写只落在它自己身上，界面那条会话不会被带歪。
     *
     * 后台轮的工作区：**钉在它自己那条会话所属的工作区**（不是"界面此刻的工作区"）。
     * 用户跑到一半换了工作区，这一轮的工具照样往它自己那个工作区写 —— 拿它自己的
     * `R.workspaceId`，一路经 execOpts 递给工具，不读全局那一格。
     */
    let 目标工作区id = String(OFAI.currentWorkspaceId || '');
    /* 后台轮的"会话态"从哪儿来：
     *   · 预览里开 → 预览那份快照（用户看得见的那条）；
     *   · 排队项指定的会话 → 从库里读它自己那一份。
     * 读不到就如实挡住：拿着空历史开跑，等于把这条会话的上下文全丢了发给模型。 */
    let 会话源 = null;
    if (后台轮) {
        if (OFAI.viewConversation && 预览会话 === 目标会话 && OFAI.viewConversation.session) {
            会话源 = OFAI.viewConversation.session;
            目标工作区id = String(OFAI.viewConversation.workspaceId || 目标工作区id);
        } else {
            try {
                const { getConversation } = await import('./persist.js');
                const c = await getConversation(目标会话);
                会话源 = (c && c.session) || null;
                目标工作区id = String((c && c.workspaceId) || 目标工作区id);
            } catch (e) {
                会话源 = null;
                addLog('后台会话的历史没取回来', (e && e.message) || String(e));
            }
        }
        if (!会话源) {
            toast('warning', '这条会话的内容还没从服务器取回来。先打开它一次，再发送。');
            return;
        }
    }
    const R = createRun({
        conversationId: 目标会话,
        workspaceId: 目标工作区id,
        session: 会话源,
        background: 后台轮,
        kind: queued ? 'queue' : (resume ? 'resume' : (toolFollowup ? 'tool' : 'user')),
    });
    /* 界面这一层：后台轮不碰发送键、对话流、滚动、撤销组收尾；状态行只记在
     * 该轮自己的 uiStatus 上，由 ui/log.js 只投影当前可见会话，后台不会写到前台。 */
    const 前台 = () => R.present;
    const 状态 = (text, color, phase) => setRunStatus(R, text, color, phase || 'run');
    const 状态量 = (patch) => setRunStatusMetrics(R, patch);
    const 画 = (msg) => { if (前台()) refreshAssistantMessage(msg); };
    const 画会话 = (...a) => { if (前台()) renderConversation(...a); };
    const 刷按钮 = () => { if (前台()) updateSendBtn(); };
    let userInput = '';
    let wantAutoTitle = false;
    if (resume) {
        const lastAssistant = [...R.convHistory].reverse().find((m) => m.role === 'assistant' && m.kind !== 'worker_followup' && m.kind !== 'subagent_card' && !m.hidden);
        if (!lastAssistant) {
            toast('warning', '没有可继续的 AI 消息');
            return;
        }
    } else if (queued) {
        // 排队放行：这条消息在排队时就已经定好了内容（文字/附件/引用），
        // 这里只把它当成一条普通用户消息塞进去，不碰输入框。
        const p = injected.payload || {};
        if (Array.isArray(p.quotes) && p.quotes.length) {
            try { await flushQuoteFiles(p.quotes); } catch { /* 引用文件那时已经落过盘 */ }
        // 排队时文本附件也还没落盘（排队可能排很久，中途用户还会改），到真发出去才写文件。
        if (Array.isArray(p.attachments) && p.attachments.length) {
            try { await flushTextAttachmentFiles(p.attachments, R.workspaceId); } catch { /* 落盘失败会在消息里内联兜底 */ }
        }
        }
        if (R.truncationIndex >= 0) {
            R.convHistory = R.convHistory.slice(0, R.truncationIndex);
            R.truncationIndex = -1;
            R.truncatedRounds = [];
        }
        const userMsg = { mid: uid('m'), role: 'user', content: String(p.text || '') };
        try { const _o = operatorIdentity(); userMsg.origin = { deviceId: _o.deviceId, clientId: _o.clientId, label: _o.label }; } catch { /* 老环境不标来源 */ }
        if (Array.isArray(p.attachments) && p.attachments.length) userMsg.attachments = p.attachments;
        if (Array.isArray(p.quotes) && p.quotes.length) userMsg.quotes = p.quotes;
        R.convHistory.push(userMsg);
    } else if (toolFollowup) {
        if (injected.payload) appendWorkerFollowupPair(injected.payload);
    } else if (typeof injected === 'string' && injected) {
        const parsed = parseLegacyWorkerFollowupText(injected);
        appendWorkerFollowupPair(parsed
            ? { handle: parsed.handle, title: parsed.title, type: parsed.type, status: parsed.status, result: parsed.result }
            : { title: '任务', status: 'completed', result: injected });
    } else {
        if (R.truncationIndex >= 0) {
            R.convHistory = R.convHistory.slice(0, R.truncationIndex);
            R.truncationIndex = -1;
            R.truncatedRounds = [];
        }
        userInput = String(preClaimInputText || inputBox.value || '').trim();
        const attachments = Array.isArray(preClaimAttachments) && preClaimAttachments.length ? preClaimAttachments : snapshotPendingAttachments();
        // 文本附件：**到这一刻才写进工作区**（粘进来时只在内存里），
        // 跟引用文件一个规矩 —— 用户删掉不发就不会在工作区留垃圾。
        await flushTextAttachmentFiles(attachments, R.workspaceId);
        // 引用清单跟附件一样"发出去就清空"：正文里只剩 ［引用N］ 这些短指代，
        // 原文块由 userMessageContent() 拼在消息末尾（正文逐字不动）。
        const quotes = Array.isArray(preClaimQuotes) && preClaimQuotes.length ? preClaimQuotes : snapshotPendingQuotes();
    // 引用内容**在这一刻才落工作区**（插入时不落盘）：用户删掉不发就不会留垃圾文件
    await flushQuoteFiles(quotes);
        if (userInput || attachments.length || quotes.length) {
            // 已经画过待确认回声时输入框早已让出；等待租约期间用户新打的草稿不能被提交动作误清。
            if (!(admission && admission.echo)) {
                inputBox.value = '';
                inputBox.style.height = 'auto';
            }
            const userMsg = {
                mid: uid('m'),
                role: 'user',
                content: userInput,
            };
            try { const _o = operatorIdentity(); userMsg.origin = { deviceId: _o.deviceId, clientId: _o.clientId, label: _o.label }; } catch { /* 老环境不标来源 */ }
            if (attachments.length) userMsg.attachments = attachments;
            if (quotes.length) userMsg.quotes = quotes;
            R.convHistory.push(userMsg);
            // 真正写入历史成功：回声完成使命。紧接着的同步渲染会在同一绘制帧里画成正式用户消息，
            // 浏览器没有机会在两者之间刷出空白。之后即使生成失败，这条用户消息也已真实提交，不撤回。
            if (admission && admission.echo) {
                admission.echo.committed = true;
                try { admission.echo.node?.remove(); } catch { /* ignore */ }
                dsend('ui:echo-committed', { ms: Math.round((performance.now() - admission.echo.paintedAt) * 10) / 10 });
            }
            // 先只记下“这一轮该自动命名”；真正启动放到草稿物化之后。
            // 过去在这里 import().then 启动，和紧接着的 materializeLocalDraft 争谁先写标题：
            // 物化若先落库，会把占位名换成第一楼长名，自动命名随即判“已经有名字了”而跳过；
            // 回退名也可能被物化用旧草稿覆盖。现在由下方串起确定顺序。
            wantAutoTitle = OFAI.settings.autoConvTitle === true && 是本轮第一条用户消息();
        }
    }

    // 本地草稿到此才成为真正的会话：上面已经确认拿到操作权并提交了用户消息。
    // 沿用草稿 id；先落库（含用户消息）再启动模型，列表/另一台设备才有东西可见。
    if (isLocalDraft(R.conversationId)) {
        try {
            const made = await materializeLocalDraft(R.conversationId, R);
            if (!made || made.ok !== true) addLog('草稿落库失败，本轮先保留在本机内存', (made && made.error) || '未知原因');
        } catch (e) { addLog('草稿落库异常，本轮先保留在本机内存', (e && e.message) || String(e)); }
    }
    // 会话自动命名（默认关）：只认第一条可见人类消息。等这次发送的草稿已成正式记录
    // （或确实物化失败仍留在草稿表，写回 API 会直接改草稿本体）再启动，绝不与落库抢标题。
    if (wantAutoTitle) {
        import('./conv-title.js').then((m) => {
            m.noteFirstUserMessageOnSend({
                conversationId: R.conversationId,
                text: userInput,
            });
        }).catch((e) => addLog('会话自动命名没加载起来', (e && e.message) || String(e)));
    }
    dsend('prep:renderConv');
    画会话({ pin: true });

    // 准备阶段（会抛错的部分）必须在置起"生成中"之前完成。
    // 否则一旦这里失败，isGenerating 会永远停在 true，
    // 发送按钮卡在生成中、后续点击全部被吞掉。
    let undoCountBefore = R.undoStack.length;
    let undoGroupId = '';
    let draft = null;
    try {
        dsend('prep:draft');
        draft = ensureDraftAssistant(resume, R.convHistory);
        /* 后台轮的草稿不在界面那份历史里 —— 任何"按最后一条草稿去重画"的旁路都必须跳过它，
         * 否则字会打进你正在看的那条会话的最后一个气泡（见 scroll.js:1188/1199 的兜底）。 */
        draft.__bg = !前台();
        draft.__convId = R.conversationId;
        draft.undoFromIndex = undoCountBefore;
        markTurnStart(draft);
        if (resume) seedContinueStream(draft);
        /* 草稿是新压入数组的最后一条；长会话由虚拟窗口只画末尾一段。必须走一次正常的
         * 会话渲染，让窗口的 items/行数把新草稿收进去，后续 画(draft) 才能复用它的气泡。
         * 只调 refreshAssistantMessage 会因 idx 超出旧窗口而直接 return：生成、工具和
         * 最终正文都在跑／落库，界面却一个实时节点都没有（手机实测重复生成两轮）。 */
        画会话({ pin: true });
    } catch (e) {
        addLog('发送前准备失败', e && e.message ? e.message : String(e));
        failToast('发送失败。重新发送。', e);
        if (sendLeaseToken) {
            try { const m = await import('./realtime-claim-send.js'); await m.releaseSendClaim(sendLeaseToken); } catch { /* 放锁失败最坏等租约过期 */ }
            sendLeaseToken = null;
        }
        if (draft && draft.draft) {
            try { keepOrDropDraft(draft, ''); } catch { /* ignore */ }
        }
        try { 画会话(); } catch { /* ignore */ }
        状态('就绪', '#999', 'idle');
        return;
    }

    // 准备完毕，正式进入生成状态
    R.isGenerating = true;
    refreshBusy();      // 有活干了：去要一把 Web Lock，换「后台不被冻结」
    R.dispatchCountThisTurn = 0;
    /* 中止句柄与轮号**在这一轮身上**，不再在全局那一个槽里。
     * 这就是"停 A 不会连带把 B 抹平"的根据：每一轮握着自己的 abort 与 seq。 */
    const abort = R.abort;
    const seq = R.seq;
    R.stopping = false;
    const signal = abort.signal;
    /**
     * 中断检查点：在每个 await 边界问一次"还要不要继续"。
     *
     * 为什么到处都要问：只撤请求是停不住这一轮的 —— 请求已经回来、正在跑工具的那几秒里，
     * 后面的工具照样会把文件写下去。抽查点铺在"请求前后、每个工具调用前后、应用编辑前、
     * 等确认前"，任何一处发现被叫停就整轮结束。
     */
    const stopCheck = () => { if (signal.aborted) throw stopError(R.interruptCause); };
    刷按钮();
    // 先进入准备阶段；真正 dispatch 时再切 waiting，由状态控制器按当前可见轮走秒。
    状态('生成中…', '#4CAF50', 'preparing');


    // 打点：用于测量"点发送 -> 第一个 token"的耗时
    try { perfMark('sendToFirstToken'); } catch { /* ignore */ }
    let undoGroupOpen = false;
    try {
        undoGroupId = beginUndoGroup({ source: 'sendMessage' });
        try { R.__ofaiUndoGroupId = undoGroupId; } catch { /* 记不上就只是冲突时少撤一次工具改动 */ }
        undoGroupOpen = true;
    } catch (e) {
        addLog('撤销组开启失败', e && e.message ? e.message : String(e));
    }

    const continuePack = [];
    if (resume) {
        const prefix = draft._continuePrefix || assistantPromptText(draft) || '';
        if (prefix) continuePack.push({ role: 'assistant', content: prefix });
        continuePack.push({ role: 'user', content: continueNudgeText() });
    }
    let mainSnap = null;
    try {
        dsend('prep:snapshot');
    mainSnap = mainGenerateSnapshot();
    } catch (e) {
        addLog('生成快照失败', e && e.message ? e.message : String(e));
    }

    try {
        const mainChatCountBefore = getLastMessageId();
        const extraRound = [];
        if (continuePack.length) extraRound.push(...continuePack);
        const allFuncResults = [];
        let lastContent = '';
        let hadToolCalls = false;
        let intentRetryCount = 0;
        let fakeClaimRetryCount = 0;
        addLog('开始生成');

        let imageFallbackUsed = false;
        let imageDataByPath = new Map();
        // 用户可以在设置里直接选"图片只发路径"（纯文本 API 的人就不用先失败一次了）；
        // 插件自动探测到模型不支持图片时也会把这个开关打开，之后不再白试。
        const pathOnly = OFAI.settings.imageSendPathOnly === true;
        if (!pathOnly && historyHasSendableImages()) {
            try { imageDataByPath = await collectHistoryImageData(); } catch (e) { addLog('读取附件图片失败', e.message); }
        }
        for (let round = 0; round < TOOL_ROUND_SAFETY; round++) {
            stopCheck();
            beginStreamRound(draft, { continue: !!(resume && round === 0) });
            // 每轮模型响应是独立事务：上一轮已结算的预览不带到下一轮，未结算的残留先回退。
            try { beginToolEditPreviewRound({ conversationId: R.conversationId }); } catch { /* 预览不得拦住正式生成 */ }
            const roundStartedAt = Date.now();
            R.roundStartedAt = roundStartedAt;
            R.streamText = '';
            let lastMetricAt = 0;
            // 本轮 AI 输出的字数（text + reasoning）与"真正开始等模型"的时刻。
            // llmStartedAt 由 stream.js 的 onPhase('dispatch') 打点：建提示词、打包、
            // 快照这些都不算进生成耗时，否则速率会被提示词预处理稀释。
            const meter = createRoundOutputMeter();
            let llmStartedAt = 0;
            let firstTokenAt = 0;
            const tools = OFAI.settings.usePlainTextFuncCall ? null : toolsForRole('main');
            let firstTokenMarked = false;
            const onDelta = OFAI.settings.streaming ? (delta, channel) => {
                try {
                    if (!firstTokenMarked) {
                        firstTokenMarked = true;
                        firstTokenAt = Date.now();
                        // 首字延迟：反映"发送后到看见第一个 token"的等待
                        perfMark('sendToFirstToken');
                        dsend('stream:firstToken');
                        状态('生成中…', '#4CAF50', 'streaming');
                    }
                    const ch = channel || 'text';
                    if (ch === 'text') R.streamText += delta;
                    if (ch === 'tool_args') {
                        // 第一个参数增量就把本次调用挂进对话流（活的正在编辑/读取中），
                        // 同时按已到参数试算目标区域；正式工具仍等整轮结果校验后才执行。
                        try { streamNativeToolArgs(draft, delta); } catch { /* 记账失败不能打断正式流 */ }
                        try { feedToolEditPreviewDelta(delta); } catch { /* 预览失败不能打断正式流 */ }
                    }
                    applyStreamDelta(draft, delta, ch);
                    meter.add(ch, delta);
                    画(draft);
                    const now = Date.now();
                    if (now - lastMetricAt < 250) return;
                    lastMetricAt = now;
                    // 同上：从首个增量起算解码吞吐，不把首字前的等待算成“吐字慢”。
                    const elapsed = (now - (firstTokenAt || llmStartedAt || roundStartedAt)) / 1000;
                    // 串流期间按语言保守估 token（provider 的 usage 要到轮末才给），但估的
                    // 只是**本轮**已经收到的输出；还没开吐（只有工具参数在流）就不出数。
                    // 中文若仍按英文 chars/4 会把实际 200+ tok/s 的模型显示成 100 左右。
                    const est = tokenRate(Math.ceil(meter.tokens()), elapsed);
                    if (est != null) 状态量({ tokPerSec: est, tokExact: false });
                } catch (e) {
                    addLog('流式刷新失败', e.message);
                }
            } : null;

            // 工具刚返回的图片也是真实图片输入：用户附件为空不代表这一轮没有图。
            // 只有开关开启或已判定接口不支持图片时，才连工具附图一起省略。
            const imageAsPath = pathOnly || imageFallbackUsed || (!historyHasSendableImages() && !hasImageMediaParts(extraRound));
            // 协作偏好每轮重读一次：这一轮的正文就是当下的文件内容。
            // 必须在这一轮开始、真正构建提示词之前读 —— AI 上一轮里可能刚改过那个文件，
            // 缓存不刷新的话用户会看到"改了这一轮不生效、下一轮才生效"这种说不清的行为。
            // 读的是工作区文件记录（一个小文本），失败不抛：偏好缺了不该挡住生成。
            //
            // ⚠️ 必须**带超时**，光有 try/catch 不够：`try/catch` 只挡得住"抛错"，挡不住"永不 settle"。
            // 这里读文件走的是 persist.js 的 ensureEntityBody → 一次没有 signal 的 fetch
            // （那一路现在已经加了 8 秒超时，见 persist.js 的 ENTITY_BODY_FETCH_TIMEOUT_MS），
            // 但生成路径不该把"能不能发出去"押在另一层的超时上：一旦这一句停在半路，
            // 下面整轮生成、以及 finally 里的 `R.isGenerating = false` 一行都跑不到 ——
            // 发送按钮就被画成"停止"，用户点什么都没反应。所以这里自己再兜一层。
            try {
                const prefPromise = readCollabPreferenceForTurn();
                // 反向对照（**只有测试台会设置**）：__ofaiNoHangTimeout 关掉这层超时，
                // 装回"永久挂住"的旧行为 —— 用来证明上面这层兜底真的在起作用（?break=nohangtimeout）。
                const pref = globalThis.__ofaiNoHangTimeout === true
                    ? await prefPromise
                    : await withTimeout(prefPromise, COLLAB_PREF_TIMEOUT_MS, COLLAB_PREF_TIMED_OUT);
                if (pref === COLLAB_PREF_TIMED_OUT) {
                    addLog('读取协作偏好超时，本轮将不使用协作偏好继续生成',
                        '超过 ' + COLLAB_PREF_TIMEOUT_MS + 'ms');
                }
            } catch { /* 忽略：读不到偏好不该挡住这一轮 */ }
            const buildPrompts = (asPath) => buildCoordinatorMessages(extraRound, {
                imageDataByPath: asPath ? new Map() : imageDataByPath,
                imageAsPath: asPath,
                // 这一轮读的是**自己那条会话**的历史与压缩记录：后台轮跑着时，
                // 全局那两个字段装的是界面正在看的那条，直接读会把别人的上下文发出去。
                history: R.convHistory,
                compactions: R.compactions,
            });
            // 提示词构建/统计在发送路径上同步跑在整个历史上，单独打点以便区分
            // "客户端慢" 还是 "等模型"。
            // 上下文压缩：在**建提示词之前**判断压力（超阈值就把最旧的一段换成检查点）。
            // 顺序不能反：建完再压，这一轮发出去的还是压缩前那一份。
            // 它自己是尽力而为的 —— 摘要失败只记一条日志，绝不挡住这一轮。
            try {
                // 摘要输入 = 这一轮真正要发的那份 messages（buildPrompts 的产出），不再拍平重拼：
                // 拍平的转写自己也会超窗，见 context-compact.js 文件头。
                const compactedInfo = await maybeCompactBeforeTurn({
                    snapshot: mainSnap,
                    abortSignal: abort.signal,
                    buildMessages: () => buildPrompts(imageAsPath),
                });
                if (compactedInfo) {
                    addLog('上下文压缩完成（本轮按压缩后的历史发送）', compactedInfo);
                }
            } catch { /* 压缩不该挡住发送 */ }
            dsend('round:buildPrompts');
            let conversationPrompts;
            const __tp = perfStart('buildCoordinatorMessages');
            try {
                conversationPrompts = buildPrompts(imageAsPath);
            } finally {
                __tp.end('msgs=' + (conversationPrompts ? conversationPrompts.length : 0));
            }
            if (!conversationPrompts) conversationPrompts = [];
            // 上下文占用只是状态栏那个数字，**不能拦在发送路径上**。
            // 它要按字符把整份提示词过一遍 tokenizer，实测 124 条 / 17 万 token 一次 7.4 秒，
            // 会话越大越久 —— 那就是"点了发送、AI 还没开口、整页先卡死"的来源。
            // 现在：先顶上一次的旧值（首轮就是空），真值分片跑在后台，算完只刷新状态栏。
            const contextUsage = lastContextUsage() || { used: null, max: null, exact: false };
            refreshContextUsageInBackground(conversationPrompts, mainSnap, tools, R);
            const __ta = perfStart('accountPromptCache');
            try { accountPromptCache(conversationPrompts); } catch { /* ignore */ }
            finally { __ta.end(); }
            状态量({
                contextUsed: contextUsage.used,
                contextMax: contextUsage.max,
                contextExact: contextUsage.exact === true,
                cacheHit: null,
                tokPerSec: null,
            });
            addLog('生成请求', { messages: conversationPrompts.length, tools: tools ? tools.length : 0, images: !imageAsPath });

            const runRound = (msgs) => runGenerateRound({
                taskMessages: msgs,
                tools,
                abortSignal: abort.signal,
                onDelta,
                // 重试标签只在失败后的退避等待期显示（带第几次与剩余秒数）。
                // 真正再次发出请求时由 onAttemptStart 立即收掉，回到正常的等待/生成状态；
                // 后续工具轮也绝不能继承上一次重试的标签。
                onRetry: (info) => {
                    draft.retry = {
                        retry: info.retry,
                        max: info.max,
                        delayMs: info.delayMs,
                        seconds: Math.max(1, Math.ceil(info.delayMs / 1000)),
                        failure: info.failure || null,
                        active: true,
                    };
                    状态(retryStatusText(info, draft.retry.seconds), '#ff9800', 'retry-wait');
                    画(draft);
                },
                onRetryTick: ({ seconds }) => {
                    if (!draft.retry || !draft.retry.active) return;
                    if (draft.retry.seconds === seconds) return;
                    draft.retry.seconds = seconds;
                    if (R.uiStatus && R.uiStatus.phase === 'retry-wait') 状态(retryStatusText(draft.retry, seconds), '#ff9800', 'retry-wait');
                    画(draft);
                },
                onAttemptStart: () => {
                    if (draft.retry) { draft.retry = null; 画(draft); }
                    beginRunWait(R);
                },
                snapshot: mainSnap,
                continue: !!(resume && round === 0),
                // 真正把请求发出去的那一帧：从这里开始算生成耗时。
                // 之前用 roundStartedAt（建提示词之前）会把分词/打包的几秒算进分母。
                onPhase: (phase) => {
                    if (phase !== 'dispatch') return;
                    llmStartedAt = Date.now();
                    firstTokenAt = 0;
                    lastMetricAt = 0;
                    meter.reset();
                    // 每一轮（工具续跑后的下一轮也算）都重新等首字并显示等待秒数。
                    beginRunWait(R);
                },
            });
            dsend('round:dispatch');
            let result;
            let overflowRetryUsed = false;
            for (;;) {
            try {
                result = await runRound(conversationPrompts);
                break;
            } catch (e) {
                // 只有本轮的停止登记/控制器确实被叫停才算“已停止”；偶发同名 AbortError 是断流，往下按失败归一。
                if (R.stopping || R.stopTrace) throw e;
                // 上下文超窗：强制压一次再发。和"图片不支持"是两条独立的救援路径，
                // 所以先判断它（超窗跟图片没关系，不该被图片那条分支吃掉）。
                if (!overflowRetryUsed && isContextOverflowError(e)) {
                    overflowRetryUsed = true;
                    addLog('提供方说上下文超长，压缩后重试一次', String(e && e.message || e).slice(0, 200));
                    // 摘要输入就是刚才那一份把窗口撑爆的请求本身（conversationPrompts），
                    // 由 compactMainHistory 按阈值裁到装得下 —— 不再另拼一份可能更大的转写。
                    const forced = await compactMainHistory({
                        snapshot: mainSnap,
                        abortSignal: abort.signal,
                        force: true,
                        buildMessages: () => conversationPrompts,
                    }).catch(() => null);
                    if (forced) {
                        conversationPrompts = buildPrompts(imageAsPath);
                        try { accountPromptCache(conversationPrompts); } catch { /* ignore */ }
                        R.streamText = '';
                        beginStreamRound(draft, { continue: !!(resume && round === 0) });
                        画(draft);
                        continue;
                    }
                    addLog('上下文压缩没能腾出空间，原样报错', String(e && e.message || e).slice(0, 200));
                    throw e;
                }
                if (imageFallbackUsed || imageAsPath || !isImageUnsupportedError(e) || (!historyHasSendableImages() && !hasImageMediaParts(extraRound))) throw e;
                imageFallbackUsed = true;
                applyImagePathFallback();
                // 记住这个结论：这个模型吃不了图片。下次直接走"只给路径"，不再白试一轮
                // （用户换了支持图片的模型，在设置里把「图片只发路径」关掉即可）。
                if (OFAI.settings.imageSendPathOnly !== true) {
                    OFAI.settings.imageSendPathOnly = true;
                    try { saveSettings(); } catch { /* ignore */ }
                }
                addLog('模型不支持图片，已开启「图片只发路径」并重试。切回支持图片的模型后，可关闭此设置。', e.message);
                conversationPrompts = buildPrompts(true);
                // 同上：这里是重试前的再算一次，同样不能同步占主线程（用户正等着第二轮开口）。
                const usageAfterFallback = lastContextUsage() || { used: null, max: null, exact: false };
                refreshContextUsageInBackground(conversationPrompts, mainSnap, tools, R);
                try { accountPromptCache(conversationPrompts); } catch { /* ignore */ }
                状态量({
                    contextUsed: usageAfterFallback.used,
                    contextMax: usageAfterFallback.max,
                    contextExact: usageAfterFallback.exact === true,
                    cacheHit: 0,
                    tokPerSec: null,
                });
                R.streamText = '';
                beginStreamRound(draft, { continue: !!(resume && round === 0) });
                画(draft);
                result = await runRound(conversationPrompts);
                break;
            }
            }

            // 模型回来之后立刻问一次：这几秒里用户可能已经按了停止，
            // 那就不该再往下跑工具（尤其写盘类的）。
            stopCheck();
            // 重试成功了：那一行"正在重试…"要收掉，否则它会一直挂在那儿像没跑完。
            if (draft.retry) {
                draft.retry = null;
                画(draft);
            }
            const truncated = isTruncatedResult(result);
            const calls = normalizeToolCalls(result);
            // 正常终态：把最后已到达的一段立刻补画上，不额外等下一帧；若根本不是合法工具调用则撤掉。
            try { calls.length ? flushToolEditPreview() : rollbackToolEditPreview(); } catch { /* ignore */ }
            let newText = assistantTextOf(result);
            if (!newText) newText = R.streamText || '';
            if (newText.trim()) lastContent = newText;
            else if (!lastContent) lastContent = R.streamText || '';
            ingestRoundOutput(draft, { text: newText, reasoning: reasoningOf(result) });
            // 终态已经是完整内容：一次同步画完（含完整 Markdown），不把收尾排在下一拍/下一帧。
            // 后台轮不碰界面；只有前台正在看的草稿才立即落地。
            try {
                if (前台()) refreshAssistantMessage(draft, { immediate: true });
            } catch { 画(draft); }
            applyRoundMetrics(result, llmStartedAt || roundStartedAt, meter, contextUsage, firstTokenAt, mainSnap, R);

            const isNativeToolCall = calls.length > 0;
            if (isNativeToolCall) {
                stopCheck();
                const toolParts = addRunningTools(draft, calls);
                画(draft);
                let funcResults;
                if (truncated || calls.some((c) => c.broken)) {
                    funcResults = calls.map((c) => ({
                        name: c.name,
                        attrs: c.args,
                        incomplete: true,
            error: '参数截断或 JSON 未闭合，未写入。',
                    }));
                } else {
                    funcResults = await handleNativeToolCalls(calls, { role: 'main', truncated, abortSignal: signal, conversationId: R.conversationId, workspaceId: R.workspaceId });
                }
                toolParts.forEach((part, i) => settleToolPart(part, funcResults[i]));
                画(draft);

                hadToolCalls = true;
                /* 先挂结果、**等确认**，再把这一批发给模型。
                 * 顺序很要紧：用户按键之前，模型那儿看不到任何东西 —— 既没有"等你确认"，
                 * 也没有半截的工具结果。放行之后它看到的就只是"工具回来了"。 */
                const 写入暂停 = await pauseIfPendingWrites(draft, funcResults, undoCountBefore, R);
                void 写入暂停;
                // 只按本批各调用自己的终态收尾：成功者的正式落盘已接管；失败/被拒绝的那一项
                // 才把它的临时 DOM 放回原节点。之前轮已成功的修改与撤销记录完全不回滚。
                try { settleToolEditPreviewResults(funcResults); } catch { /* ignore */ }
                extraRound.push(attachToolContinuation({
                    role: 'assistant',
                    content: newText || null,
                    tool_calls: calls.map((c) => ({
                        id: c.id,
                        type: 'function',
                        function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
                    })),
                }, result));
                funcResults.forEach((fr, fti) => {
                    extraRound.push({
                        role: 'tool',
                        tool_call_id: calls[fti]?.id || ('call_' + fti),
                        content: toolResultForModel(fr),
                    });
                });
                appendToolMedia(extraRound, funcResults);
                allFuncResults.push(funcResults);
                intentRetryCount = 0;
                if (funcResults.some((fr) => fr.name === 'task' && !fr.error && !fr.blocking)) {
                    addLog('已启动后台子 Agent，主对话继续本轮');
                }
                if (round + 1 >= TOOL_ROUND_SAFETY) {
                    addLog('工具循环已达内部安全上限，本轮将使用已有结果结束');
                    break;
                }
                continue;
            }

            const peeked = [];
            {
                const re = /<ofai_func\s+name="(\w+)"/g;
                let m;
                const src = String(newText || '');
                while ((m = re.exec(src)) !== null) peeked.push({ id: 'call_' + Date.now().toString(36) + '_' + peeked.length, name: m[1], args: {} });
            }
            if (peeked.length) {
                addRunningTools(draft, peeked);
                画(draft);
            }
            stopCheck();
            const funcResults = await handleFunctionCalls(newText, { role: 'main', abortSignal: signal, conversationId: R.conversationId, workspaceId: R.workspaceId });
            if (funcResults.length) {
                settleToolsFromResults(draft, funcResults);
                画(draft);

                hadToolCalls = true;
                const assistantContent = OFAI.settings.usePlainTextFuncCall ? stripFuncTags(stripThinkingTags(newText)) : newText;
                // 同上：等确认在前，发给模型在后（等待期间模型那边一个字都不该多出来）
                await pauseIfPendingWrites(draft, funcResults, undoCountBefore, R);
                extraRound.push({ role: 'assistant', content: assistantContent });
                extraRound.push({
                    role: 'user',
                    content: funcResults.map(toolResultForModel).join('\n\n'),
                });
                appendToolMedia(extraRound, funcResults);
                allFuncResults.push(funcResults);
                intentRetryCount = 0;
                if (funcResults.some((fr) => fr.name === 'task' && !fr.error && !fr.blocking)) {
                    addLog('已启动后台子 Agent，主对话继续本轮');
                }
                if (round + 1 >= TOOL_ROUND_SAFETY) {
                    addLog('工具循环已达内部安全上限，按已有结果收口');
                    break;
                }
                continue;
            }

            const leftover = (draft.parts || []).filter((p) => p.kind === 'tool' && p.status === 'running' && !p.result);
            if (leftover.length) {
                leftover.forEach((p) => {
                    const idx = draft.parts.indexOf(p);
                    if (idx >= 0) draft.parts.splice(idx, 1);
                });
                画(draft);
            }

            const fakeClaim = looksLikeFakeToolClaim(newText);
            if (fakeClaim) {
                const stripped = applyFakeToolClaimStrip(draft, newText);
                lastContent = stripped;
                if (!hadToolCalls && fakeClaimRetryCount < 1) {
                    fakeClaimRetryCount++;
                    addLog('模型未实际调用工具；已移除调用声明，并要求实际调用');
                    if (stripped) extraRound.push({ role: 'assistant', content: stripped });
                    extraRound.push({ role: 'user', content: FAKE_TOOL_CLAIM_NUDGE });
                    continue;
                }
                addLog(hadToolCalls ? '已移除正文中未实际执行的工具调用声明' : '模型仍未实际调用工具；已移除调用声明并结束本轮');
                break;
            }

            const intentPattern = /调用(函数|工具)|call.*(function|tool)|使用(函数|工具)|先(获取|查看|读取|调用)|我(先|将|会|要)(调用|使用|获取)/i;
            if (intentPattern.test(newText) && intentRetryCount < 2) {
                intentRetryCount++;
                addLog('模型仅描述了调用意图，未实际调用工具');
                const cleaned = OFAI.settings.usePlainTextFuncCall ? stripFuncTags(stripThinkingTags(newText)) : newText;
                extraRound.push({ role: 'assistant', content: cleaned });
                extraRound.push({ role: 'user', content: '你没有实际调用工具。请立即调用工具或使用 <ofai_func> 标签，不要只描述意图。' });
            } else {
                break;
            }
        }

        const mainChatCountAfter = getLastMessageId();
        if (mainChatCountAfter > mainChatCountBefore) {
            addLog('检测到主聊天被意外写入', '新增楼层： ' + (mainChatCountBefore + 1) + '-' + mainChatCountAfter);
        }

        if (looksLikeFakeToolClaim(lastContent) || (draft.parts || []).some((p) => p.kind === 'text' && looksLikeFakeToolClaim(p.text))) {
            lastContent = applyFakeToolClaimStrip(draft, lastContent);
        }
        // 主对话也会撞上同一件事：中转把工具调用当正文吐出来。那段东西对人没有意义，
        // 也不该被存成"助手说过的话"进上下文，所以在落地前摘掉。
        const protoRaw = stripFakeToolClaimText(stripFuncTags(stripThinkingTags(lastContent)));
        const protoName = unparsedToolProtocolName(protoRaw);
        if (protoName) {
            addLog('模型返回了没被识别的工具协议文本，已丢弃', {
                协议: protoName,
                长度: protoRaw.length,
                处理: '这个接口没走原生工具调用；换一个支持原生工具调用的接口就能真正执行',
            });
        }
        let displayResponse = stripUnparsedToolProtocol(protoRaw).trim();
        // ⚠️ 这里以前有两处兜底：正文为空时，把**工具返回原文**拼成正文塞进气泡
        // （`allFuncResults.map(userFacingToolLine).join('\n')`，成功的就是 fr.result 原文，
        //   失败的就是「名字 失败：错误」）。后果有两个，都很糟：
        //   1) 界面上凭空出现一大坨原始 JSON —— 它不是模型写的，是这一行拼出来的，
        //      所以"一次性、瞬间"就铺满屏幕（模型一个字都没输出过）；
        //   2) 这段拼出来的文本会变成 msg.content / text part，下一轮当作"助手说过的话"
        //      回灌进上下文。模型于是看到自己"说过"一屏 JSON，很容易照着这个风格继续。
        // 工具结果本来就有两条正当出口：气泡里各自的折叠行（结果 / 错误，点开才看），
        // 以及发给模型的 role:"tool" 消息（prompt.js 的 toolPartResultText）。
        // 所以正文为空就让它空着，不再伪造。
        if (!displayResponse && !(draft.parts || []).some((p) => (p.kind === 'tool') || (p.text && String(p.text).trim()))) {
            displayResponse = '未生成文本。重试或检查 API 连接。';
        }

        const xmlActions = parseCodexActions(lastContent || displayResponse);
        xmlActions.forEach((a) => {
            const path = pathFromAttrs(a.attrs);
            if (path && shouldAutoApplyTarget(path)) return;
            if (!a.applied && !a.failed) a.pending = true;
        });
        const actions = (draft.actions || []).concat(xmlActions);
        const undoAfterTools = R.undoStack.length;
        // 节流的流式刷新可能还挂着一个待处理批次，收尾前先落地（后台轮没画过东西，不必落地）
        if (前台()) { try { flushStreamPaint(); } catch { /* ignore */ } }
        finalizeAssistantMessage(draft, {
            content: displayResponse,
            actions,
            undoCount: undoAfterTools - undoCountBefore,
            resume,
        });
        syncAssistantChanges(draft, {
            actions,
            results: allFuncResults.flat(),
            undoFromIndex: undoCountBefore,
        });
        画会话();

        const leftoverAuto = xmlActions.filter((a) => a && !a.applied && !a.failed && !a.pending && a.type !== 'find');
        if (leftoverAuto.length) {
            stopCheck();
            状态('正在应用编辑…', '#4CAF50', 'applying');
            const results = await executeCodexActions(leftoverAuto);
            leftoverAuto.forEach((action, i) => {
                const hit = results[i];
                if (hit) {
                    action.applied = hit.status === 'applied';
                    action.failed = hit.status === 'failed';
                    action.pending = false;
                }
            });
            draft.undoCount = (draft.undoCount || 0) + (R.undoStack.length - undoAfterTools);
            syncAssistantChanges(draft, { actions, undoFromIndex: undoCountBefore });
            画会话();
        }
        if ((draft.actions || []).some((a) => a.pending && !a.applied && !a.failed)) {
            // 等确认之前先问一次：被叫停的这一轮不该再挂在那儿等用户点"应用"。
            // 后台轮同样原地等（它不碰状态栏，只占着自己那条登记）。
            记确认账('end-of-round-还要等', {
                会话: String(R.conversationId || ''),
                待办: (draft.actions || []).filter((a) => a.pending && !a.applied && !a.failed)
                    .map((a) => String(a.type || '') + ':' + String((a.args && (a.args.path || a.args.target)) || '')),
            });
            stopCheck();
            状态('等你确认写入…', '#ffeb3b', 'confirm');
            标记等待确认(R, true);
            let decision = 'apply';
            try {
                decision = await waitForWriteConfirm(R.conversationId);
            } finally {
                标记等待确认(R, false);
            }
            if (decision === 'abort') throw new Error('已停止');
            状态('就绪', '#999', 'idle');
        } else {
            状态('就绪', '#999', 'idle');
        }
        scheduleSessionSave();
    } catch (e) {
        try { rollbackToolEditPreview(); } catch { /* 临时预览回退失败不得盖住真正的生成错误 */ }
        /* 停止必须是“我们确实发出了停止请求”（停止() 先登记 stopTrace/stopping，再 abort 本轮控制器）。
         * 不再凭错误名/文案把任何 AbortError 都叫作用户按了停止：代理断流、手机切网、浏览器取消请求
         * 也会抛 AbortError，旧判断把它们写成「已停止」，看起来就是没人点停止却莫名停了。 */
        const aborted = !!(R.stopping || R.stopTrace);
        const err = aborted ? e : normalizeUnexpectedAbort(e);
        // 只有本机用户真实停止才写「已停止」。同步让位/另一台设备请求停止也必须如实说明来源，
        // 不能把自动中断伪装成用户按了停止——那会让用户觉得任务被凭空掐断。
        const stopCause = aborted ? String((R.stopTrace && R.stopTrace.cause) || R.interruptCause || 'user') : '';
        const abortedText = stopCause === 'sync-server-wins' ? '已让位：另一台设备保存了更新版本'
            : (stopCause === 'remote-stop' ? '另一台设备请求停止' : '已停止');
        if (aborted && R.stopTrace) {
            const src = R.stopTrace;
            draft.stopInfo = { at: src.at, cause: src.cause, source: src.source };
            addLog('本轮按停止请求收尾', { cause: src.cause, source: src.source });
        }
        // 这一轮到此为止，重试行必须收掉：重试被停止键打断时它要是还挂着，
        // 界面上会一直写着「正在重试模型请求」——那是在骗人（其实已经停了）。
        if (draft.retry) draft.retry = null;
        const waitingAsk = !!R.pendingAsk;
        const domErr = isDomHierarchyError(e) || e?.code === 'st_dom_isolated';
        if (waitingAsk && !aborted) {
            addLog('问卷等待中，已隔离生成异常', e.message);
            状态('等待填写问卷…', '#ffeb3b', 'await-user');
        } else {
            // 请求类失败先说人话，再说技术细节（技术细节进 console 与这条消息的折叠里，
            // 不再弹一个写着 HTTP 500 的 toast —— 那种提示既看不懂也帮不上忙）。
            const failure = aborted || domErr ? null : classifyRequestError(err);
            addLog(domErr ? '已隔离 DOM 插入异常' : '生成失败', err?.message || String(err));
            if (failure) {
                draft.error = failure;
                draft.retry = null;
                状态('失败', '#f44336', 'error');
            } else if (!aborted && !domErr) {
                failToast('本轮生成已中断。重新发送。', err);
            }
            if (!failure) 状态(aborted ? '就绪' : (domErr ? '失败' : '失败'), aborted ? '#f44336' : (domErr ? '#999' : '#f44336'), aborted ? 'idle' : 'error');
            if (aborted && stopCause !== 'user') {
                try { toast('info', abortedText); } catch { /* 界面未就绪时消息本身也会写明 */ }
            }
            keepOrDropDraft(draft, aborted ? abortedText : '', { aborted });
            try { 画会话(); } catch (re) { addLog('侧栏对话刷新失败', re.message); }
            if (R.undoStack.length > undoCountBefore) {
                toast('info', '已执行 ' + (R.undoStack.length - undoCountBefore) + ' 个编辑操作，点击「撤回」可撤销。');
            }
        }
    } finally {
        try { rollbackToolEditPreview(); } catch { /* 正常已结算时为空操作 */ }
        clearTimeout(stopWatchdog);
        const 前台此刻 = 前台();
        // 收尾只认"还是我这轮"：序号在这轮身上，正常永远相等；留着这道闸是为了
        // 以后真出异常时不要把别人的状态一起抹平。
        if (R.seq !== seq) {
            addLog('新一轮已开始，已跳过上一轮的收尾操作');
        } else {
            // 走到这里时 isGenerating 一定已经被置起（准备阶段失败会在上面直接 return），
            // 所以这里必须无条件复位，保证发送按钮不会卡在"生成中"。
            // 状态行的等待 ticker 由 ui/log.js 按该轮 phase 自动启停；正常/异常路径都已把 phase 改成终态。
            if (draft?.draft) {
                keepOrDropDraft(draft, '');
                try { 画会话(); } catch (re) { addLog('侧栏对话刷新失败', re.message); }
            }
            R.isGenerating = false;
            R.stopping = false;
            /* 先摘"忙"的牌，再慢慢写盘。
             * 收尾这一下要 await 一次存盘，而存盘可能比预想慢（IndexedDB 事务排队、
             * 手机上一次大写入）。攥着"running"不放，界面就一直显示"生成中/停止"，
             * 用户以为卡死了；所以这里先进"跑完了但还在写"的中间态：忙闲立刻放、
             * 登记表里留着（同一条会话仍然不许开新一轮，避免两个写者写同一条记录）。 */
            markRunSaving(R);
            同步全局忙闲();
            if (前台此刻) {
                R.abort = null;
                endUndoGroup();
                刷按钮();
                drainFollowupQueue();
            }
            /* ── 落盘：**按这一条会话**写，不是按"界面正在看的那条"写 ──────────────
             * 后台轮跑完时界面看的是别的会话，走老的 scheduleSessionSave() 会把结果
             * 写进别人的记录里（或者干脆只写了个空壳）。所以这里显式指定目标会话，
             * 载荷从这一轮自己身上取。 */
            if (R.__ofaiServerWinsAbort === true) {
                /* 同步冲突（2026-12-18，服务端优先）：另一台设备已经在这条会话上保存了更新的版本。
                 * 本轮的生成已中止：**不保存本地草稿、不回写、不占发送租约**。工具改过的部分由
                 * server-wins 协调器等这一轮真正退出后整组撤回，再从服务器拉正文覆盖。 */
                try { endUndoGroup(); } catch { /* ignore */ }
                try {
                    const ws = globalThis.__ofaiServerWins || (globalThis.__ofaiServerWins = {});
                    (ws.abandoned || (ws.abandoned = [])).push({
                        at: Date.now(), conversationId: String(R.conversationId || ''),
                        seq: R.seq, undoGroupId: undoGroupId || '', persisted: false, pushed: false,
                    });
                } catch { /* ignore */ }
                addLog('另一台设备已保存了更新的版本：本轮生成已停止，本地草稿不保存，接着以服务器为准恢复');
            } else {
                if (sendLeaseToken) {
                    try {
                        const RC = await import('./realtime-claim-send.js');
                        if (typeof RC.markSendClaimSaving === 'function') await RC.markSendClaimSaving(sendLeaseToken);
                    } catch { /* 标不上也不影响本地落盘；心跳仍会续租 */ }
                }
                try {
                    const r = await persistSessionFor(R.conversationId, R);
                    if (!r || r.ok !== true) addLog('这一轮没能存进会话', (r && (r.error || '未知原因')) || '');
                } catch (e) {
                    addLog('这一轮存盘失败', (e && e.message) || String(e));
                }
            }
            // 增量回写（服务端权威那条链）：开着漫游时**每条会话**干完都要回写一次，
            // 后台那条不能因为"界面不在它身上"就漏掉。
            // ⚠️ 必须在放锁**之前**确认这一轮已经写到服务器索引：以前这里只是把回写排进
            // 700ms 防抖就立刻 releaseSendClaim。另一台设备随即拿到锁、从服务器读到的却还是
            // 上一轮（例如 n=6），它接着写 n=8；本机 n=8 的推送晚到，两端从同一旧基线各写各的，
            // 按后写者优先只有一边留下——33 实测两端抢锁都成功、最后服务器只多出一轮。
            // 现在等这一条推完（有 12s 上限，失败仍排队重试），再放锁给下一台设备。
            if (R.__ofaiServerWinsAbort !== true) {
                let pushed = false;
                try {
                    const PE = await import('../sync/push-entity.js');
                    const pr = await Promise.race([
                        PE.pushEntityNow('conv', String(R.conversationId || '')),
                        new Promise((res) => setTimeout(() => res({ ok: false, timeout: true }), 12000)),
                    ]);
                    pushed = !!(pr && pr.ok);
                    dsend('finish:pushed', { ok: pushed, action: pr && pr.action, skipped: pr && pr.skipped, timeout: !!(pr && pr.timeout) });
                } catch (e) {
                    addLog('收尾回写失败，已排队重试', (e && e.message) || String(e));
                }
                if (!pushed) {
                    try {
                        const SY = await import('../sync/sync.js');
                        if (typeof SY.pushAfterGeneration === 'function') SY.pushAfterGeneration(String(R.conversationId || ''));
                    } catch { /* 回写失败不影响这一轮的结果 */ }
                }
            }
            // 本轮已经落盘并回写到服务器索引：这一轮真正结束了，放掉发送租约，另一台设备可以接着发。
            // 放在这里而不是 finally 开头：存盘失败/还在写的时候锁要仍然拿着，否则对端可能
            // 抢在结果落库前拿到锁，两轮就会交错。
            if (sendLeaseToken) {
                try { const m = await import('./realtime-claim-send.js'); await m.releaseSendClaim(sendLeaseToken); } catch { /* 放锁失败最坏等租约过期 */ }
                sendLeaseToken = null;
            }
            refreshBusy();      // 活干完了：立刻放锁，别拦着系统省电
            if (前台此刻 && R.__ofaiServerWinsAbort !== true) {
                scheduleSessionSave();
            }
            // 登记表里摘掉这一轮 —— 界面上的「运行中」标记、发送键的停止态都靠它
            releaseRun(R);
            同步全局忙闲();
            // 收尾窗口里到达的完成通知：本函数开头 markRunSaving 后 RUNS 仍占着位，
            // notifyMainAgent 那次 drain 会以为“这条还忙”。现在登记表真摘掉了，必须再抽一次；
            // 否则队列里的结论会一直躺着，直到用户碰巧再发一条消息才被顺带带出来。
            drainFollowupQueue();
            if (前台此刻) {
                // 这一轮跑完了：如果刚才一直在"预览别的对话"，现在活状态空出来了，
                // 可以真正切过去（否则用户在新界面上打字会写进旧对话）。切完再放行排队发送。
                //
                // maybeReloadAfterTurn() 必须放在"这条链无论成败都会跑到"的位置：
                // 它以前挂在 .then 链尾，链上任何一步 reject（典型：切对话抛错）都会跳过它，
                // 于是 refresh_after_turn 明明回了"已挂上这轮结束后刷新"，却既不刷新也不报错。
                finishPreviewAfterRun()
                    .then(() => flushQueuedSends())
                    .catch((e) => addLog('返回预览会话失败', e && e.message ? e.message : String(e)))
                    .then(() => maybeReloadAfterTurn())
                    .catch((e) => addLog('页面刷新未完成', e && e.message ? e.message : String(e)));
            } else {
                void 后台轮收尾提示(R);
            }
        }
    }
}

/**
 * 后台那条会话跑完了：告诉用户，并让看得见它的那些地方（预览、会话管理器）跟上。
 *
 * 为什么不只是弹个 toast：后台轮的存在感全靠"它跑完之后你去哪儿看得见结果"。
 * 如果用户此刻正预览着那条会话，屏幕上的内容必须换成跑完的版本 —— 否则他会以为
 * 自己在看实时结果，其实看的是开跑之前的快照。
 */
async function 后台轮收尾提示(R) {
    try {
        let 名 = '';
        try {
            const { getConversation, recentConversationName } = await import('./persist.js');
            const rec = await getConversation(R.conversationId);
            // 正式标题优先（人工/自动/模型起的短名）；读不到才退回本机最近记录和第一楼默认名。
            名 = String((rec && rec.title) || recentConversationName(R.conversationId) || '').trim();
        } catch { /* 记录读不到时仍给后台轮一个可读称呼 */ }
        if (!名) { try { 名 = currentConversationTitle(R); } catch { 名 = ''; } }
        名 = 名 || '后台会话';
        const 秒 = Math.max(1, Math.round((Date.now() - R.startedAt) / 1000));
        const 坏 = R.status === 'error' || !!R.error;
        toast(坏 ? 'warning' : 'info', '「' + 名 + '」' + (坏 ? '后台那一轮失败了' : '已在后台跑完') + '（' + 秒 + 's）'
            + (坏 ? '' : '，点开这条会话就能看结果。'));
    } catch { /* 提示失败不影响结果 */ }
    const 正在看它 = !!(OFAI.viewConversation && String(OFAI.viewConversation.id) === R.conversationId);
    if (正在看它) {
        // 把预览贴成最新的那一份（从库里读回来，顺带把"还没跑完"的旧快照换掉）
        import('./persist.js')
            .then((m) => m.previewConversation(R.conversationId))
            .then(() => import('../ui/conversation.js'))
            .then((u) => u.renderConversation?.())
            .catch((e) => addLog('后台会话跑完了，但预览没刷上', (e && e.message) || String(e)));
    }
    // 会话管理器里那一行的「运行中」标记要收掉
    import('../ui/session-manager.js')
        .then((m) => (typeof m.refreshConvListIfOpen === 'function' ? m.refreshConvListIfOpen() : null))
        .catch(() => { });
    // 这条会话空出来了：它自己队列里的下一条可以发了（别的会话在跑不压着它）
    try { flushQueuedSends(); } catch { /* 队列放行失败不影响这一轮结果 */ }
}

/**
 *
 * 为什么必须等到这里：刷新会**掐断正在跑的流** —— 排在生成中途刷新，等于把这一轮的输出丢掉。
 * 所以那个工具只是**挂一个标记**，真正的刷新发生在整轮结束、会话已经落盘之后。
 *
 * 还有两件事不做：
 *   · 有后台代理在跑 → 推后（刷新会把它们标成"中断"，白跑一趟）；
 *   · 还有排队要发的消息 → 推后（刷新会把队列丢掉）。
 * 两种情况都把标记留着，等条件满足的那一轮再刷，并在日志里说清楚为什么还没刷。
 */
export async function maybeReloadAfterTurn() {
    const want = OFAI.pendingReload;
    if (!want) return false;
    if (runActive()) {
        addLog('延后刷新', '有子 Agent 正在后台运行，完成后将刷新。立即刷新会将它们标记为已中断。');
        return false;
    }
    if (Array.isArray(OFAI.queuedSends) && OFAI.queuedSends.length) {
        addLog('还有', '条消息待发送，发送完毕后将刷新。立即刷新会丢弃这些消息。 ' + OFAI.queuedSends.length + ' 条排队要发的消息；发完再刷新（现在刷会把它们丢掉）。');
        return false;
    }
    OFAI.pendingReload = null;
    try {
        const { prepareReload } = await import('./persist.js');
        await prepareReload({ keepUi: want.keepUi !== false, continueWith: want.continueWith || '' });
    } catch (e) {
        addLog('刷新前未能完成保存，已取消刷新', (e && e.message) || String(e));
        return false;
    }
    addLog('本轮已结束，正在刷新页面', want.reason || '');
    try { location.reload(); } catch { /* 允许被浏览器拦下 */ }
    return true;
}

/**
 * 一轮结束后收尾"只读预览"：把预览的那条真正切成当前对话。
 * 必须在 isGenerating 已经置回 false 之后调用，否则 switchConversation 还会走预览分支。
 */
export async function finishPreviewAfterRun() {
    if (!OFAI.viewConversation) return false;
    const target = OFAI.viewConversation.id;
    // 还有后台代理在跑就再等等：这时候真切过去同样会把它们的回写搞乱
    if (runActive()) return false;
    const { persistSession, switchConversation } = await import('./persist.js');
    // 关键顺序：先把正在跑的那条**落盘**，再真切过去。
    // 切过去之后 OFAI.convHistory 就换成另一条对话的了，只靠防抖保存会把这一轮的成果丢在内存里
    // （而且防抖定时器醒来时快照的是切换后的那条对话）。
    try { await persistSession(); } catch (e) { addLog('切换会话前保存失败', e && e.message ? e.message : String(e)); }
    try {
        await switchConversation(target);
    } catch (e) {
        OFAI.viewConversation = null;
        throw e;
    }
    const { refreshSidebarSession } = await import('../ui/sidebar.js');
    try { refreshSidebarSession(); } catch { /* 侧栏没开 */ }
    addLog('已返回当前查看的会话', '');
    try { renderConversation({ pin: false }); } catch { /* ignore */ }
    return true;
}

/** 把输入框里现在的东西记成一条"排队发送"，等活干完自动发。 */
export function queueSendFromInput() {
    const inputBox = $('ofai-input');
    if (!inputBox) return false;
    const text = String(inputBox.value || '').trim();
    const attachments = snapshotPendingAttachments();
    const quotes = snapshotPendingQuotes();
    if (!text && !attachments.length && !quotes.length) return false;
    const target = OFAI.viewConversation
        ? { id: OFAI.viewConversation.id, workspaceId: OFAI.viewConversation.workspaceId }
        : { id: OFAI.currentConversationId, workspaceId: OFAI.currentWorkspaceId };
    if (!target.id) return false;
    if (!Array.isArray(OFAI.queuedSends)) OFAI.queuedSends = [];
    OFAI.queuedSends.push({
        conversationId: target.id,
        workspaceId: target.workspaceId,
        text,
        attachments,
        quotes,
        at: Date.now(),
    });
    inputBox.value = '';
    inputBox.style.height = 'auto';
    // 附件/引用是"取走即清空"的（snapshot* 内部已经清并重画），这里不用再清一遍
    const n = OFAI.queuedSends.length;
    const label = OFAI.viewConversation?.title || '当前查看的会话';
    toast('info', '已排队' + (n > 1 ? '（第 ' + n + ' 条）' : '') + '：后台任务结束后将发送至「' + label + '」');
    addLog('消息已加入发送队列', '「' + label + '」：' + (text.length > 40 ? text.slice(0, 40) + '…' : text));
    try { renderConversation(); } catch { /* ignore */ }
    return true;
}

/**
 * 放行排队发送：一次只发**一条**。
 * 发出去就又开始新一轮，等那一轮结束时会再次调到这里 —— 天然就是个一条一条来的队列。
 *
 * "能不能放行"按**目标会话**判：那条会话自己空下来了就发，别的会话在跑不压着它
 * （路线 A：一个前台 + 若干后台同时跑）。发的时候带上目标会话 id，界面不用切过去。
 */
export async function flushQueuedSends() {
    const queue = Array.isArray(OFAI.queuedSends) ? OFAI.queuedSends : [];
    if (!queue.length) return false;
    const 可发 = queue.find((it) => it && it.conversationId && !runForConv(it.conversationId));
    if (!可发) return false;
    const item = 可发;
    OFAI.queuedSends = queue.filter((it) => it !== item);
    try {
        const { getConversation } = await import('./persist.js');
        const conv = await getConversation(item.conversationId);
        if (!conv) {
            addLog('已丢弃排队消息', '目标会话已不存在');
            return flushQueuedSends();
        }
        // 直接把这条消息塞进它自己的对话，再走正常的生成流程。
        // 目标不是界面正在看的那条时，这一轮就是后台轮 —— 不切会话、不动你正在看的那格。
        sendMessage(false, false, {
            kind: 'queued_user_message',
            payload: item,
            targetConversationId: item.conversationId,
        });
        toast('info', '排队消息已发送至「' + (conv.title || item.conversationId) + '」');
        return true;
    } catch (e) {
        addLog('发送排队消息失败', e && e.message ? e.message : String(e));
        failToast('排队消息发送失败。重新发送。', e);
        return false;
    }
}

/**
 * 叫停这一轮。
 *
 * 和 DeepSeek harness 的分工一致：`stopGeneration` 只负责**发出中断信号**并把等在外面的
 * 人（问卷、写入确认、等待/监听、sink 锁）一并放掉；真正把状态复位的是那条异步链自己的
 * finally —— 它走到那里时，请求已经撤了、已经生成的部分也已经落盘。
 *
 * 为什么不在这一行里直接把 isGenerating 抹掉（老写法）：那样会留下一个谎——界面显示"空闲"，
 * 但这一轮其实还在跑工具（典型：正在写文件）。用户看到空闲就会立刻打字发送，于是两轮并行，
 * 谁也说不清哪条消息是谁写的。现在的做法是：立刻把状态栏画成"正在停止…"，真的停完再变"已停止"。
 *
 * 但**不能**押着界面等：链上万一卡在一个不认 signal 的 await，finally 永远不来。
 * 所以再加一道看门狗（2.5 秒），到点强制复位，并在日志里点名它没回来。
 *
 * 只停酒保自己的轮：酒馆主聊天的 Generate 是另一条独立请求，它的发送键、停止键
 * 和 GENERATION_STOPPED 都不联动这里；酒保的停止也不调用酒馆的 stopGeneration。
 * @param {'user'|'dispose'} [cause] 谁按的停止；只用于日志/收尾文案。
 */
export function stopGeneration(cause, source) {
    const why = typeof cause === 'string' && cause ? cause : 'user';
    const from = String(source || (why === 'dispose' ? 'dispose' : 'unspecified'));
    // 本页没有在跑，不代表别的端没在跑：用户按下停止时向当前操作者发停止请求。
    // 只有用户主动停止才转发；页面关闭/酒馆自身中断不会误发跨端停止。
    if (why === 'user' && !(runForConv(显示中的会话()) || (OFAI.viewConversation ? runForConv(OFAI.viewConversation.id) : null))) {
        import('./operator-right.js').then(async (OP) => {
            const r = await OP.requestRemoteStop({ conversationId: String(OFAI.currentConversationId || '') }).catch(() => null);
            try { globalThis.__ofaiLastRemoteStopRequest = r; } catch { /* ignore */ }
            if (r && r.ok && r.active) {
                addLog('已请求另一台设备停止当前操作', '操作端=' + (r.holderLabel || r.targetOwner || '') + '，请求=' + (r.requestId || ''));
                try { toast('info', '已请求正在操作的另一台设备停止，等它确认。'); } catch { /* ignore */ }
            }
        }).catch(() => { });
    }
    /* ── 停哪一轮 ─────────────────────────────────────────────────────────
     * 判据从"全局那唯一一轮"换成了"**眼下这一格**的那一轮"：
     *   ① 界面正看着的会话有轮在跑 → 停它（这是绝大多数情况）；
     *   ② 否则界面在预览某条会话、而那条在跑 → 停它（预览横幅上的停止键走这条）；
     *   ③ 都没有 → 老路径：没人跑也点得到，把界面摆回空闲。
     * 后台那条**不在**这两条里的时候不会被误停 —— 这就是"停 A 不影响 B"。
     */
    const 目标轮 = runForConv(显示中的会话()) || (OFAI.viewConversation ? runForConv(OFAI.viewConversation.id) : null);
    const 目标在前台 = !!目标轮 && 目标轮.present;
    const wasRunning = !!目标轮 || OFAI.isGenerating;
    if (目标轮) 停止(目标轮, why, from);
    OFAI.interruptCause = why;
    if (目标在前台) OFAI.stopping = true;
    if (!目标轮) { try { OFAI.currentAbort?.abort(); } catch { /* ignore */ } }
    /* 被停的那一轮要是在等确认，就按 'abort' 把它放行（否则它会在那儿一直等到天荒地老）。
     * 只放行**它自己**：另一条会话还在等用户的，跟这次停止没关系。 */
    if (目标轮) resolveWriteConfirm('abort', 目标轮.conversationId);
    if (目标轮 && 目标在前台) {
        try { abortBlockingWorkers(); } catch { /* ignore */ }
        cancelPendingAsk('已停止');
        abortWaitsAndWatches({ reason: 'stop', includeWatches: false });
        try { unlockSink(); } catch { /* ignore */ }
        // 排在那儿的"自动续跑"也要一起清掉 —— 这是 DeepSeek harness 的 cancel 默认行为
        // （`keepInbox: false` 时它把 inbox 整个 clear 掉）。
        // 理由是体感：用户按了停止，两秒后界面自己又开了一轮，那叫没停干净。
        // 后台代理稍后真的跑完，仍然会照常推一条通知进来 —— 那是新的一轮，不是这一轮漏跑的。
        const dropped = (OFAI.followupQueue || []).length;
        if (dropped) {
            OFAI.followupQueue = [];
            OFAI.followupBusy = false;
            addLog('停止时已清除 ' + dropped + ' 条待执行的自动续跑任务（子 Agent 完成后会重新发送通知）');
        }
    }
    if (!wasRunning) {
        // 没在跑也点得到（状态旗子可能正处在收尾间隙）：直接把界面摆回空闲，别留"停止"的死键。
        OFAI.stopping = false;
        OFAI.isGenerating = false;
        refreshBusy();
        OFAI.currentAbort = null;
        updateSendBtn();
        return;
    }
    // 谁让停的都留一条：不只写“停止了”，还写请求来自哪儿（按钮/预览/同步/未指定），以后可追。
    addLog(why === 'dispose' ? '面板已关闭，本轮已停止' : '已点击酒保「停止」，正在结束酒保本轮');
    addLog('本轮收到停止请求', { cause: why, source: from });
    if (目标轮 && !目标在前台) {
        // 停的是后台那条：状态栏属于界面这一格，不动它；只刷新按钮与列表标记。
        try { updateSendBtn(); } catch { /* ignore */ }
        try { toast('info', '已请求停止后台那一轮，它会在当前这一步结束后收尾。'); } catch { /* ignore */ }
        return;
    }
    if (目标轮) setRunStatus(目标轮, '正在停止…', '#f44336', 'stopping');
    else setStatus('正在停止…', '#f44336');
    updateSendBtn();
    // 看门狗：只认"按下的那一刻"的那一轮。用户按完立刻重发时序号已经变了，老看门狗不许乱动。
    const seqAtStop = 目标轮 ? 目标轮.seq : OFAI.genSeq;
    clearTimeout(stopWatchdog);
    stopWatchdog = setTimeout(() => {
        const 现轮 = 目标轮 ? runForConv(目标轮.conversationId) : null;
        if (目标轮 ? (!现轮 || 现轮.seq !== seqAtStop) : (OFAI.genSeq !== seqAtStop || !OFAI.isGenerating)) return;
        addLog('停止操作未在 2.5 秒内完成，已强制重置（可能有步骤未响应 signal）');
        // 先把终态写进该轮快照并投影到界面，再从登记表摘；反过来会在摘掉后无从画起。
        if (目标轮) setRunStatus(目标轮, '已停止', '#f44336', 'idle');
        else setStatus('已停止', '#f44336');
        if (目标轮) releaseRun(目标轮);
        OFAI.isGenerating = false;
        OFAI.stopping = false;
        OFAI.currentAbort = null;
        try { endUndoGroup(); } catch { /* ignore */ }
        refreshBusy();
        updateSendBtn();
    }, 2500);
}

/**
 * 同步冲突专用：另一台设备已把这条会话写成更新的版本，本机这一轮必须让位。
 * 不管这条轮在前台还是后台都只停它自己；工具、待确认写入、等待/监听一并放掉。
 * 真正的收尾仍由这一轮自己的 finally 完成：识别 __ofaiServerWinsAbort 后不落库、不回写、
 * 不续租，退出后由 sync/server-wins.js 撤回本轮工具改动并拉服务器正文覆盖。
 */
export function stopGenerationForSync(conversationId, source = 'server-wins') {
    const id = String(conversationId || '');
    const run = id ? runForConv(id) : null;
    if (!run) return { ok: false, reason: 'no-run' };
    try { run.__ofaiServerWinsAbort = true; } catch { /* Proxy 写不进去也继续发中断 */ }
    const 在前台 = !!run.present;
    if (run.status === 'running') {
        const cause = source === 'remote-stop' ? 'remote-stop' : 'sync-server-wins';
        const from = String(source || 'server-wins');
        停止(run, cause, from);
        OFAI.interruptCause = 'sync-server-wins';
        addLog('本轮收到停止请求', { cause, source: from });
        if (在前台) OFAI.stopping = true;
        try { resolveWriteConfirm('abort', run.conversationId); } catch { /* ignore */ }
        try { abortBlockingWorkers(); } catch { /* ignore */ }
        try { cancelPendingAsk('另一台设备已有更新的版本'); } catch { /* ignore */ }
        try { abortWaitsAndWatches({ reason: 'stop', includeWatches: false }); } catch { /* ignore */ }
        try { unlockSink(); } catch { /* ignore */ }
        if (在前台) {
            const dropped = (OFAI.followupQueue || []).length;
            if (dropped) {
                OFAI.followupQueue = [];
                OFAI.followupBusy = false;
                addLog('同步让位时已清除 ' + dropped + ' 条待执行的自动续跑任务');
            }
        }
        setRunStatus(run, '另一台设备已有更新，正在停止本轮…', '#ff9800', 'stopping');
        updateSendBtn();
    }
    try {
        const ws = globalThis.__ofaiServerWins || (globalThis.__ofaiServerWins = {});
        (ws.stopped || (ws.stopped = [])).push({ at: Date.now(), conversationId: id, seq: run.seq, status: run.status, foreground: 在前台 });
    } catch { /* ignore */ }
    return { ok: true, seq: run.seq, status: run.status };
}

export function notifyMainAgent(worker) {
    if (!worker || worker.block) return;
    if (!Array.isArray(OFAI.followupQueue)) OFAI.followupQueue = [];
    // 同一个 handle 可以被 send_message 继续很多轮；去重键必须是“编号 + 第几次收口”，
    // 不能只看编号（旧逻辑会让第一轮之后的所有继续结果都永远发不出去）。
    const round = Math.max(1, Math.floor(Number(worker.completionSeq) || 1));
    if (OFAI.followupQueue.some((item) => item && item.handle === worker.handle && Math.max(1, Number(item.round) || 1) === round)) return;
    /* 收尾回到**派它的那条会话**：后台轮的代理不该把结论塞进用户正看着的那条。 */
    const 会话id = String(worker.convId || OFAI.currentConversationId || '');
    const 活轮 = 会话id ? runForConv(会话id) : null;
    const 历史 = 活轮 ? 活轮.convHistory : (会话id === 显示中的会话() ? OFAI.convHistory : null);
    if (历史 && historyHasWorkerFollowup(worker.handle, 历史, round)) return;
    const payload = {
        handle: worker.handle,
        round,
        title: worker.title,
        type: worker.type,
        status: worker.status,
        result: worker.result || '',
        error: worker.error || '',
    };
    // 与 DeepSeek harness 一致：完成通知必然带回结论，父级必然继续，没有开关。
    // （DSH：委派立即返回 `started subagent <id>`；运行时发完成通知并附最终回答；
    //   工具结果本身不含输出。见 @deepseek-ai/dsh-tool-subagent。）
    OFAI.followupQueue.push({ handle: worker.handle, round, payload, conversationId: 会话id });
    drainFollowupQueue();
}

/* 内部续跑（completion → 主对话下一轮）的退避。不是模型重试：只重试“这一轮压根没开起来”，
 * 已开跑后模型/网络自己的报错由正常失败界面负责，不重复扣费。800+1800+3200 足以跨过
 * 本机上一次停止残留的 2.2–2.4s 租约窗口，又不会让短暂冲突永久吞掉结论。 */
const FOLLOWUP_RETRY_MS = [800, 1800, 3200];
let followupWakeTimer = null;
let followupWakeAt = 0;
function armFollowupWake(delay) {
    const at = Date.now() + Math.max(60, delay);
    if (followupWakeTimer && followupWakeAt <= at) return;
    if (followupWakeTimer) clearTimeout(followupWakeTimer);
    followupWakeAt = at;
    followupWakeTimer = setTimeout(() => {
        followupWakeTimer = null; followupWakeAt = 0;
        drainFollowupQueue();
    }, Math.max(60, delay));
}

export function drainFollowupQueue() {
    /* 闸门从"全局有没有在跑"换成"**这条**有没有在跑"：
     * 路线 A 之后别的会话在跑不再是拦下子 Agent 收尾的理由。 */
    if (OFAI.followupBusy) return;
    if (有人在等确认() || hasUnresolvedPendingWrites()) return;
    if (!Array.isArray(OFAI.followupQueue) || !OFAI.followupQueue.length) {
        // 队列空了、也没有代理在跑：把之前因为"还有活没干完"而推后的整页刷新兑现掉。
        // 没有这一步的话，refresh_after_turn 一旦"推后"就永远等不到下一次机会
        // （maybeReloadAfterTurn 全仓只有一处调用点）。
        if (!runActive()) maybeReloadAfterTurn().catch((e) => addLog('整页刷新这一步没走完', e && e.message ? e.message : String(e)));
        return;
    }
    // 取第一条"它那条会话此刻空闲、且不在退避"的收尾通知；都忙就等下次触发。
    const now = Date.now();
    const 空闲序号 = OFAI.followupQueue.findIndex((it) => it && it.payload && !runForConv(it.conversationId || '') && (!it.retryAt || it.retryAt <= now));
    if (空闲序号 < 0) {
        const nextWake = OFAI.followupQueue
            .filter((it) => it && it.payload && it.retryAt && it.retryAt > now && !runForConv(it.conversationId || ''))
            .map((it) => it.retryAt).sort((a, b) => a - b)[0];
        if (nextWake) armFollowupWake(nextWake - now);
        return;
    }
    const next = OFAI.followupQueue.splice(空闲序号, 1)[0];
    if (!next || !next.payload) {
        drainFollowupQueue();
        return;
    }
    const 目标会话 = String(next.conversationId || '');
    OFAI.followupBusy = true;
    addLog('子 Agent 收尾', { handle: next.payload.handle, via: 'tool', 会话: 目标会话 || undefined });
    let serialBefore = 0;
    let retryHandled = false;
    // sendMessage 在守卫/抢答处提前返回、或在真正开跑前抛异常：队列已被取走，但根本没开跑。
    // 旧实现到这一步就永久丢了通知：痕迹留在历史里，主对话却再也不会动。
    const retryLaterOrFail = async () => {
        if (retryHandled) return;
        retryHandled = true;
        next.attempts = (Number(next.attempts) || 0) + 1;
        const wait = FOLLOWUP_RETRY_MS[next.attempts - 1];
        if (wait) {
            next.retryAt = Date.now() + wait;
            OFAI.followupQueue.push(next);
            addLog('子代理结论暂未送回，稍后自动重试', { handle: next.payload.handle, 第几次: next.attempts, 等待毫秒: wait });
            if (!目标会话 || 目标会话 === String(OFAI.currentConversationId || '')) {
                setStatus('子代理已完成，正在重试把结果送回主对话…', '#ff9800');
            }
            armFollowupWake(wait);
            return;
        }
        await markSubagentDelivery(next.payload.handle, 目标会话, 'failed', '自动回送连续未启动');
        addLog('子代理结论自动回送失败，结果仍保留在子代理会话', { handle: next.payload.handle, 尝试次数: next.attempts });
        if (!目标会话 || 目标会话 === String(OFAI.currentConversationId || '')) {
            // 退避耗尽必须把常驻的“正在重试”状态收掉；否则队列已空、页面又没人再写状态行，会永远留着。
            setStatus('子代理已完成，但自动回送未能启动', '#ff9800');
            toast('warning', '后台子代理已完成，但结果没能自动送回主对话。点对话里的子代理状态卡查看结论。');
        }
    };
    Promise.resolve()
        .then(async () => {
            if (目标会话 && 目标会话 !== 显示中的会话()) {
                // 后台代理的收尾要落进**它自己那条会话**的记录里（界面上那条一个字都不该多）。
                // 过去这里没 await：发消息那边可能先读到旧存档，收尾通知根本没进请求。
                await 写进会话记录(next.payload, 目标会话);
            } else {
                appendWorkerFollowupPair(next.payload);
            }
            serialBefore = runSerial();
            await sendMessage(false, true, { kind: 'tool_followup', targetConversationId: 目标会话 || undefined });
            return runSerial() > serialBefore;
        })
        .then(async (started) => {
            if (started) {
                // 真正开出了主对话新一轮：结论已交付（这一轮本身成功/报错由正常界面呈现）。
                await markSubagentDelivery(next.payload.handle, 目标会话, 'sent');
                return;
            }
            await retryLaterOrFail();
        })
        .catch(async (e) => {
            addLog('子 Agent 收尾失败', e && e.message ? e.message : String(e));
            if (serialBefore && runSerial() > serialBefore) {
                // 这一轮确实开跑了，只是主对话生成/收尾抛错：按已交付记，正常错误界面已经接住。
                await markSubagentDelivery(next.payload.handle, 目标会话, 'sent').catch(() => {});
            } else {
                await retryLaterOrFail().catch((err) => addLog('子 Agent 收尾重试安排失败', (err && err.message) || String(err)));
            }
        })
        .finally(() => {
            OFAI.followupBusy = false;
            drainFollowupQueue();
        });
}

/** 把子 Agent 的收尾那对消息写进**指定会话的存档**（那条会话不在跑的时候走这条）。 */
async function 写进会话记录(payload, convId) {
    const { getConversation, persistSessionFor } = await import('./persist.js');
    const c = await getConversation(convId);
    if (!c || !c.session) return false;
    const 历史 = Array.isArray(c.session.convHistory) ? c.session.convHistory : null;
    if (!历史) return false;
    const 写了吗 = appendWorkerFollowupPair(payload, 历史);
    if (!写了吗) return false;
    await persistSessionFor(convId, { ...c.session, conversationId: convId, workspaceId: c.workspaceId });
    return true;
}
