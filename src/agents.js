import { attachToolContinuation, findConnectionProfileById, resolveWorkerApiSnapshot, resolveWorkerCompletionSnapshot } from './api.js';
import { buildWorkerDiscipline, buildWorkerPrompt, buildWorkerRole, stripFakeToolClaimText } from './prompt.js';
import { scheduleSessionSave } from './persist.js';
import { assistantTextOf, isTruncatedResult, normalizeToolCalls, reasoningOf, runGenerateRound } from './stream.js';
import { OFAI, persistWorkerConv, toast } from './state.js';
import { normalizeMainApiPreset, normalizeWorkerLlmPreset } from './env.js';
import { compactRoundMessages } from './context-compact.js';
import { renderEjs } from './ejs-support.js';
import { agentCallOverrides, applyAgentUrl, resolveAgentCall } from './recommended-agents.js';
import { handleFunctionCalls, handleNativeToolCalls, toolsForRole } from './tools.js';
import {
    addRunningTools,
    applyStreamDelta,
    beginStreamRound,
    finalizeAssistantMessage,
    ingestRoundOutput,
    markTurnStart,
    renderConversation,
    settleToolPart,
} from '../ui/conversation.js';
import { actionsFromToolResults, syncAssistantChanges } from '../ui/changes.js';
import { abortWriteConfirmIfIdle, waitForWriteConfirm } from './apply-policy.js';

/** 工具媒体结果只进子代理本轮后续请求，不写进任务书或结论正文。 */
function appendWorkerToolMedia(roundMessages, funcResults) {
    const parts = [];
    for (const fr of funcResults || []) {
        if (!fr || fr.error || fr.incomplete || fr.rejected || fr.pending) continue;
        if (Array.isArray(fr.mediaParts)) parts.push(...fr.mediaParts);
    }
    if (parts.length) roundMessages.push({ role: 'user', content: parts });
}
import { refreshAgentStream, renderAgentPanel } from '../ui/agent-panel.js';
import { addLog } from '../ui/log.js';
import { beginUndoGroup, endUndoGroup } from './undo.js';
import { stripUnparsedToolProtocol, uid, unparsedToolProtocolName } from './util.js';
import { runForConv } from './runs.js';
import { SUBAGENT_NOTICE_KIND, subagentNoticeVersion } from './subagent-notice.js';

/** Silent backstop against runaway worker tool loops. Never shown to the user or injected into the model. */
const TOOL_ROUND_SAFETY = 128;

const TYPES = {
    generalPurpose: { id: 'generalPurpose', description: '默认：查楼、改楼、读卡，读写预设/世界书/作者注释' },
    explore: { id: 'explore', description: '只读侦察：聊天 / 世界书 / 作者注释 / 预设 / 角色卡' },
    floorEdit: { id: 'floorEdit', description: '按 brief 改楼层，可读预设/世界书/作者注释' },
};

export function listSubagentTypes() {
    return Object.values(TYPES);
}

function nextHandle() {
    return 'ofai_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

/**
 * 调度上限：**0 = 不限制**。
 *
 * 为什么把 0 单列一档而不是"填 0 就当 1"：用户要的是"我不设限，你自己看着办"。
 * 以前夹在 1–8，填 0 会变成 1 —— 那是最严的限制，正好和用户的意思相反。
 * 非法值（空 / NaN / 负数）退回默认，免得一个手滑把闸门关死。
 */
export function subagentLimit(raw, fallback) {
    // 空值 = 没设置，退回默认。**故意不复用 Number('') === 0 那条路**：那会让"框被清空"
    // 悄悄变成"不限制"，而用户清空时想的是"恢复默认" —— 两件事的方向正好相反。
    if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return fallback;
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) return fallback;
    if (n <= 0) return 0;             // 不限制
    return Math.min(64, n);           // 上限防手滑，不是产品限制
}

/**
 * 收口补救那一轮的指令：明确禁止再调工具，只要结论。
 *
 * 为什么措辞这么硬：这一轮本来就是"模型把预算全花在调工具上、一个字结论都没写"才补的。
 * 软一句"请总结"它很可能再调一次工具，白花一次请求还是没结论。
 */
const WORKER_WRAP_UP = '不要再调用任何工具。直接用几句话给结论：你查到了什么、结论是什么、哪些地方不确定。'
    + '需要引用的名称、数字、链接写清楚。不要贴工具的原始返回（JSON、字段名、行号）。';

/**
 * 工具跑完但没有正文时的"结论占位"：只说事实，绝不贴原文。
 *
 * 为什么不能像以前那样 `'[' + name + '] ' + result` 拼起来：那份文本会被当成 task 的工具结果
 * 回灌给主对话（prompt.js 的 buildWorkerFollowupMessages 直接用它当 content），
 * 于是主模型读到一整屏 JSON，用户看到卡片正文也是 JSON。原文的正当出口是
 * 代理过程里那些逐条折叠的工具行，以及工具自己写进工作区的缓存文件。
 */
export function toolRunDigest(allResults) {
    const list = Array.isArray(allResults) ? allResults.filter(Boolean) : [];
    if (!list.length) return '（代理没有任何产出）';
    const counts = new Map();
    for (const fr of list) {
        const name = String(fr.name || '工具');
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    const called = [...counts.entries()].map(([n, c]) => n + ' ×' + c).join('、');
    const failed = list.filter((fr) => fr.error);
    const okCount = list.length - failed.length;
    const lines = [];
    if (!okCount) lines.push('（代理调用的工具全部失败了，共 ' + list.length + ' 个。）');
    else lines.push('（代理没有写出结论：工具跑完了，正文是空的。）');
    lines.push('调用过：' + called + (failed.length ? '（其中 ' + failed.length + ' 个失败）' : ''));
    if (failed.length) {
        lines.push('失败摘要：' + failed.slice(0, 4)
            .map((fr) => String(fr.name || '工具') + '：' + String(fr.error || '').replace(/\s+/g, ' ').slice(0, 160))
            .join('；'));
    }
    // 还能再读的缓存：工具结果里带 path 的那些（fetch/search 会把全文落到工作区）。
    const paths = [];
    for (const fr of list) {
        const text = String(fr.result || '');
        const re = /"path"\s*:\s*"(ws\/[^"]+)"/g;
        let m;
        while ((m = re.exec(text)) !== null) {
            if (!paths.includes(m[1])) paths.push(m[1]);
            if (paths.length >= 5) break;
        }
        if (paths.length >= 5) break;
    }
    if (paths.length) lines.push('可以再读的缓存：' + paths.join('、') + '（library_read / ws_op 打开）');
    const chars = list.reduce((n, fr) => n + String(fr.result || '').length, 0);
    if (chars) lines.push('工具原文共 ' + (chars / 1024).toFixed(1) + ' KB，没有贴在这里；在代理的过程里可以逐条展开看。');
    return lines.join('\n');
}

/**
 * 要不要补那一轮"只要结论"。
 *
 * 三个条件缺一不可：
 *   ① 这一轮是挂了工具的（tools:false 时正文就是唯一产出，不该被我们改写）；
 *   ② 正文是空的（含"整段都是没被识别的工具协议文本，已经摘掉"的情况）；
 *   ③ 至少有一个工具是成功的（全是失败就没东西可总结，直接给失败摘要）。
 */
export function shouldWrapUpWorker({ noTools, fullResponse, allResults } = {}) {
    if (noTools) return false;
    if (String(fullResponse || '').trim()) return false;
    const list = Array.isArray(allResults) ? allResults : [];
    return list.some((fr) => fr && !fr.error);
}
function runningCount() {
    return OFAI.workers.filter((w) => w.status === 'running').length;
}

function flagTrue(v) {
    return v === true || v === 1 || v === 'true' || v === '1' || v === 'yes';
}

function flagFalse(v) {
    return v === false || v === 0 || v === 'false' || v === '0' || v === 'no';
}

/** 代理可用的工具名（worker 全量集；不含 task —— 代理不能再派代理）。 */
function workerToolNames(type) {
    return toolsForRole('worker', type).map((t) => t.function.name);
}

/**
 * system_prompt_mode：'role'（默认）/ 'replace' / 'append'。
 * 只认这三个值；认不出来（没给 / 拼错）一律按默认 'role' 走。
 */
export function normalizeWorkerSystemPromptMode(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (s === 'replace' || s === 'append' || s === 'role') return s;
    return 'role';
}

/**
 * tools：true（默认，全挂）/ false（不挂工具、只跑一轮、直接返回文本）/ 字符串数组（白名单）。
 * 白名单里认不出来的名字被丢掉；一个都不剩就等价于 false。
 * 返回的 whitelist 只在 whitelist 模式下非空；mode 为 'all' / 'none'。
 */
export function normalizeWorkerTools(value, type) {
    if (flagFalse(value)) return { mode: 'none', whitelist: null };
    if (value == null || value === '') return { mode: 'all', whitelist: null };
    if (flagTrue(value)) return { mode: 'all', whitelist: null };
    if (Array.isArray(value)) {
        const names = workerToolNames(type);
        const picked = [];
        value.forEach((v) => {
            const n = String(v == null ? '' : v).trim();
            if (n && names.includes(n) && !picked.includes(n)) picked.push(n);
        });
        if (!picked.length) return { mode: 'none', whitelist: null };
        return { mode: 'whitelist', whitelist: picked };
    }
    return { mode: 'all', whitelist: null };
}

/** json_schema：给对象就用，给 JSON 串就解析，解析不了当没给（不抛错、不猜结构）。 */
export function normalizeJsonSchema(v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    if (typeof v === 'string' && v.trim()) {
        try {
            const parsed = JSON.parse(v);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* 解析不了就当没给 */ }
    }
    return null;
}

/** response_length：正整数；0 / 负数 / 非数字 = 没给（用酒馆自己的设置）。 */
export function normalizeResponseLength(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n);
}

/**
 * 按 system_prompt / system_prompt_mode 拼出这个代理的系统提示。
 * 默认模式（role）**一定保留 buildWorkerDiscipline() 那段操作纪律**，只替换角色那一段。
 */
export function composeWorkerSystemPrompt({ type, systemPrompt, mode }) {
    const custom = String(systemPrompt == null ? '' : systemPrompt).trim();
    const m = normalizeWorkerSystemPromptMode(mode);
    if (m === 'replace') return custom || buildWorkerPrompt(type);
    if (m === 'append') return custom ? (buildWorkerPrompt(type) + '\n\n' + custom) : buildWorkerPrompt(type);
    // role（默认）
    if (!custom) return buildWorkerPrompt(type);
    return buildWorkerDiscipline() + '\n' + custom;
}

export function parseTaskBlock(args = {}) {
    if (flagTrue(args.block) || flagTrue(args.wait)) return true;
    if (flagFalse(args.block) || flagFalse(args.wait)) return false;
    if (flagFalse(args.run_in_background)) return true;
    if (flagTrue(args.run_in_background)) return false;
    return false;
}

export function cancelWorker(handle) {
    const worker = OFAI.workers.find((w) => w.handle === handle);
    if (!worker || worker.status !== 'running') return false;
    try { worker.abort?.abort(); } catch { /* ignore */ }
    worker.status = 'cancelled';
    worker.finishedAt = Date.now();
    finishCard(worker, false, '已取消');
    abortWriteConfirmIfIdle();
    scheduleSessionSave();
    renderConversation();
    renderAgentPanel();
    return true;
}

export function abortWorkersForConversation() {
    OFAI.followupQueue = [];
    OFAI.followupBusy = false;
    OFAI.agentOverlayOpen = false;
    OFAI.agentOverlayHandle = '';
    for (const worker of OFAI.workers) {
        if (worker.status === 'running') {
            try { worker.abort?.abort(); } catch { /* ignore */ }
            worker.status = 'cancelled';
            worker.finishedAt = Date.now();
        }
    }
    abortWriteConfirmIfIdle();
}

export function abortBlockingWorkers() {
    for (const worker of OFAI.workers) {
        if (worker.status === 'running' && worker.block) {
            try { worker.abort?.abort(); } catch { /* ignore */ }
        }
    }
}

export function abortWorkersForChat() {
    /* 切酒馆聊天不断代理。保留空函数以免旧入口报错。 */
}

function finishCard(worker, ok, text) {
    /* 卡片落进**派它的那条会话**：后台轮的代理卡不该出现在用户正看着的那条会话里。
     * 那条会话还在跑 → 写它的活历史；已经跑完 → 写那份存档。 */
    const 活轮 = worker.convId ? runForConv(worker.convId) : null;
    const 界面会话 = String(OFAI.currentConversationId || '');
    const existing = (() => {
        const 找 = (列) => (Array.isArray(列) ? 列.find((m) => m.kind === 'subagent_card' && m.handle === worker.handle) : null);
        return 找(活轮 && 活轮.convHistory) || (worker.convId && worker.convId !== 界面会话 ? null : 找(OFAI.convHistory));
    })();
    const 历史 = 活轮 && Array.isArray(活轮.convHistory) ? 活轮.convHistory : OFAI.convHistory;
    const card = existing || {
        mid: uid('m'),
        role: 'system',
        kind: 'subagent_card',
        handle: worker.handle,
        title: worker.title,
        subagent_type: worker.type,
    };
    card.status = ok ? 'success' : (worker.status === 'cancelled' ? 'cancelled' : 'failed');
    card.payload = text || '';
    card.content = (ok ? '✓ ' : '✗ ') + worker.title + ' · 编号 ' + worker.handle;
    // 卡片是**持久化**的那一份（worker 只在内存里）：提示词和完整过程一起存进去，
    // 刷新或换设备之后从卡片点「打开」还能看到全过程，而不是只剩一句返回原文。
    card.prompt = worker.prompt || card.prompt || '';
    card.createdAt = worker.createdAt || card.createdAt || Date.now();
    card.finishedAt = worker.finishedAt || Date.now();
    try {
        card.convHistory = persistWorkerConv(worker.convHistory || []);
    } catch { /* 存不下不影响卡片本身 */ }
    const noticePatch = {
        status: card.status,
        error: worker.status === 'success' ? '' : String(worker.error || ''),
        delivery: worker.block ? 'sent' : ((card.status === 'success' || card.status === 'failed') ? 'pending' : 'none'),
        finishedAt: worker.finishedAt || Date.now(),
    };
    if (!existing) {
        if (!活轮 && worker.convId && worker.convId !== 界面会话) {
            // 那条会话的轮子已经收了：卡片得写进**它的存档**，不能塞给界面这一条。
            把卡片写进会话存档(card, worker.convId, noticePatch)
                .catch((e) => addLog('代理卡片没写进会话', (e && e.message) || String(e)));
            return;
        }
        历史.push(card);
    }
    const notice = findSubagentNotice(历史, worker.handle);
    if (notice) patchSubagentNoticeObject(notice, noticePatch);
}

/** 把一张代理卡片写进指定会话的存档（那条会话不在跑的时候走这条）。 */
async function 把卡片写进会话存档(card, convId, noticePatch) {
    const { getConversation, persistSessionFor } = await import('./persist.js');
    const c = await getConversation(convId);
    if (!c || !c.session) return false;
    const 列 = Array.isArray(c.session.convHistory) ? c.session.convHistory : null;
    if (!列) return false;
    const 有 = 列.findIndex((m) => m.kind === 'subagent_card' && m.handle === card.handle);
    if (有 >= 0) 列[有] = { ...列[有], ...card };
    else 列.push(card);
    const notice = findSubagentNotice(列, card.handle);
    if (notice && noticePatch) patchSubagentNoticeObject(notice, noticePatch);
    await persistSessionFor(convId, { ...c.session, conversationId: convId, workspaceId: c.workspaceId });
    return true;
}

/* ── 主对话里的可见回执（仅 UI；不进入模型上下文）────────────────────────────
 * 一张回执跟着 worker.handle 走：派发成功 → running；worker 收口 → success/failed；
 * 非阻塞的完成通知被主对话真正接起 → delivery=sent；多次重试仍没接起 → failed。
 * 以前这些信息只存在于右上角的小徽标和一张被 renderer 整类隐藏的 subagent_card 里，
 * 所以主轮一结束，对话看起来像什么都没发生。*/
function findSubagentNotice(history, handle) {
    const h = String(handle || '');
    if (!h || !Array.isArray(history)) return null;
    for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i];
        if (m && m.kind === SUBAGENT_NOTICE_KIND && m.handle === h) return m;
    }
    return null;
}

function patchSubagentNoticeObject(notice, patch) {
    if (!notice || !patch) return notice;
    Object.assign(notice, patch);
    notice.content = subagentNoticeVersion(notice);
    return notice;
}

/** 这张回执应该落在哪份历史：优先派它的那条活轮；已空闲则只有当前显示的对话能直接写。 */
function noticeHistoryFor(convId) {
    const id = String(convId || OFAI.currentConversationId || '');
    const live = id ? runForConv(id) : null;
    if (live && Array.isArray(live.convHistory)) return live.convHistory;
    if (!id || id === String(OFAI.currentConversationId || '')) return Array.isArray(OFAI.convHistory) ? OFAI.convHistory : null;
    return null;
}

function pushSubagentNotice(convId, fields) {
    const history = noticeHistoryFor(convId);
    if (!history) return null;
    const notice = {
        mid: uid('m'),
        role: 'system',
        kind: SUBAGENT_NOTICE_KIND,
        createdAt: Date.now(),
        ...fields,
    };
    notice.content = subagentNoticeVersion(notice);
    history.push(notice);
    return notice;
}

/**
 * 完成通知送进主对话之后更新回执。成功/失败都调用；找不到时再去存档里补，
 * 保证“已完成但自动回送没接上”不会静默伪装成已交付。
 */
export async function markSubagentDelivery(handle, convId, delivery, error) {
    const h = String(handle || '');
    if (!h) return false;
    const id = String(convId || OFAI.currentConversationId || '');
    const patch = { delivery };
    if (error) patch.error = String(error);
    let live = noticeHistoryFor(id);
    let notice = findSubagentNotice(live, h);
    if (notice) {
        patchSubagentNoticeObject(notice, patch);
        if (id === String(OFAI.currentConversationId || '') && !runForConv(id)) {
            try { renderConversation(); } catch { /* 下一拍重画也无妨 */ }
            try { scheduleSessionSave(); } catch { /* 存盘失败有外层日志 */ }
        }
        return true;
    }
    try {
        const { getConversation, persistSessionFor } = await import('./persist.js');
        const c = await getConversation(id);
        const history = c && c.session && Array.isArray(c.session.convHistory) ? c.session.convHistory : null;
        notice = findSubagentNotice(history, h);
        if (!notice) return false;
        patchSubagentNoticeObject(notice, patch);
        await persistSessionFor(id, { ...c.session, conversationId: id, workspaceId: c.workspaceId });
        return true;
    } catch (e) {
        addLog('子代理回执状态没能写回', (e && e.message) || String(e));
        return false;
    }
}

function ensureWorkerDraft(worker) {
    if (!Array.isArray(worker.convHistory) || !worker.convHistory.length) {
        worker.convHistory = [
            { role: 'user', content: worker.prompt || '', kind: 'parent_prompt' },
        ];
    }
    const last = worker.convHistory[worker.convHistory.length - 1];
    if (last && last.role === 'assistant' && last.draft) return last;
    const msg = { role: 'assistant', content: '', parts: [], draft: true, actions: [] };
    worker.convHistory.push(msg);
    return msg;
}

function workerResultPayload(worker) {
    return {
        handle: worker.handle,
        title: worker.title,
        type: worker.type,
        status: worker.status,
        result: worker.result || '',
        error: worker.error || '',
        block: !!worker.block,
    };
}

export function dispatchTask(args) {
    args = (args && typeof args === 'object') ? { ...args } : {};
    const wantEjs = flagTrue(args.ejs);
    delete args.autoApply;
    delete args.auto_apply;
    delete args.forceApply;
    delete args.force_apply;
    delete args.force;
    delete args.autoApplyRegions;
    const description = String(args.description || '任务').trim();
    const prompt = String(args.prompt || '').trim();
    /* 派它的那条会话：卡片、收尾通知、派遣次数都按这条会话算。不传就当界面这一条。 */
    const 派它的会话 = String(args.conversationId || OFAI.currentConversationId || '');
    /* 工作区同理：跟着**派它的那条轮**走。用户中途换工作区，代理写文件也不会跑偏。 */
    const 派它的工作区 = String(
        args.workspaceId
        || (派它的会话 ? (runForConv(派它的会话) || {}).workspaceId : '')
        || OFAI.currentWorkspaceId
        || '',
    );
    const type = TYPES[args.subagent_type] ? args.subagent_type : 'generalPurpose';
    const block = parseTaskBlock(args);
    const rejectTask = (error) => {
        pushSubagentNotice(派它的会话, {
            title: description, subagent_type: type, block, handle: '', status: 'failed', stage: 'dispatch',
            delivery: 'none', error: String(error || '派发被拒绝'), finishedAt: Date.now(),
        });
        return { name: 'task', attrs: args, error };
    };
    // ── 推荐子agent（见 recommended-agents.js）───────────────────────────────
    // 用户口径：**这是推荐，不是限制**。所以这里不设任何门 —— 认不出推荐配置也照常派遣，
    // 只是不套用它，并把"没认出这条"当 note 回给模型（静默忽略会让它以为自己套上了）。
    const agentCall = resolveAgentCall(args.recommended_agent || args.recommendedAgent);
    const over = agentCallOverrides(agentCall.agent, args);
    // 名单与规则已经在系统提示里，不在结果里再附“首次提醒”。只有传了认不出的 id 时，
    // 才在结果里留一条“未套用推荐配置”的事实。
    const agentNote = agentCall.note;
    const model = String(over.model || args.model || '').trim();
    const llmPresetName = normalizeWorkerLlmPreset(over.llmPresetName || args.llmPresetName || args.llm_preset_name || '');
    let apiSnapshot = args.apiSnapshot || args.api_snapshot || null;
    if (typeof apiSnapshot === 'string') {
        try { apiSnapshot = JSON.parse(apiSnapshot); } catch { apiSnapshot = null; }
    }
    if (apiSnapshot && typeof apiSnapshot !== 'object') apiSnapshot = null;
    // 这次派遣带的推荐配置快照：主对话显式给的优先（它有这次任务的具体信息）。
    if (!apiSnapshot && over.apiSnapshot) apiSnapshot = over.apiSnapshot;

    if (!prompt) {
        return rejectTask('缺少 prompt');
    }

    // ── ejs 参数（布尔，默认 false）：派遣时求值 ──────────────────────────────
    // 开了就对这次派遣的两段文本求值：**任务说明**（prompt）和**角色提示**
    // （system_prompt —— 含推荐配置带进来的那一份）。口径是"开了就等于在页面上下文执行
    // 这段文本里的 JS"，所以两段都算"这段文本"；只求其中一段会让人猜不透边界。
    //
    // 为什么在这一层而不是 runWorker 里：求值是异步的，而这里的返回值要按原形状给出去
    // （block=false 时是"立刻返回代理编号"那个对象）。所以 ejs=true 这一次返回 **Promise**
    // —— 调用方（tools.js 的 executeFunctionCall、测试台）本来就是 await 的；
    // ejs=false 的分支一个字节没动，仍同步返回，默认路径不受影响。
    //
    // 求值失败不抛（ejs-support 会返回原文 + 记日志）：缺一个可选扩展不该把整次派遣弄挂。
    if (wantEjs) {
        return (async () => {
            const renderedPrompt = await renderEjs(
                String(args.prompt || '').trim(), { label: 'task 任务说明：' + description },
            );
            const rawSystem = String(args.system_prompt || args.systemPrompt || over.systemPrompt || '');
            const renderedSystem = rawSystem
                ? await renderEjs(rawSystem, { label: 'task 角色提示（' + (over.agentName || over.agentId || '自己传的') + '）' })
                : '';
            const next = { ...args, prompt: renderedPrompt, ejs: false };
            if (renderedSystem) next.system_prompt = renderedSystem;
            else delete next.system_prompt;
            return dispatchTask(next);
        })();
    }

    const workerCap = subagentLimit(OFAI.settings.maxConcurrentWorkers, 4);
    if (workerCap > 0 && runningCount() >= workerCap) {
        return rejectTask('并发代理已达上限');
    }
    const dispatchCap = subagentLimit(OFAI.settings.maxDispatchPerTurn, 8);
    if (dispatchCap > 0 && OFAI.dispatchCountThisTurn >= dispatchCap) {
        return rejectTask('本轮派遣次数已达上限');
    }

    const handle = nextHandle();
    const abort = new AbortController();
    // ── 七个轴：默认值刻意与改动前完全一致（tools 全挂、系统提示保留纪律、不带酒馆上下文）──
    const toolsSpec = normalizeWorkerTools(args.tools, type);
    // 推荐配置填进来的默认值 vs 主对话显式给的值：显式优先（见 agentCallOverrides 的说明）。
    const systemPrompt = String(args.system_prompt || args.systemPrompt || over.systemPrompt || '');
    const systemPromptMode = normalizeWorkerSystemPromptMode(
        args.system_prompt_mode || args.systemPromptMode || over.systemPromptMode,
    );
    const connectionProfile = String(
        args.connection_profile || args.connectionProfile || over.connectionProfile || '',
    ).trim();
    // 推荐配置那一行自己填的**地址覆盖**（见 recommended-agents.js 的 agentCallOverrides）。
    // 设置里不再存快照，所以这份覆盖由这里套到"按 profileId 现解析出来的那一份"上 —— 逻辑还是
    // applyAgentUrl 那一处，没有第二份实现（见 runWorker 里那一行）。
    // ⚠️ 但**来源已经不在了**的时候绝不能套：resolveWorkerApiSnapshot() 对找不到的配置是静默
    // 退回"主对话当前连接"的（api.js 的 `if (!profile) return live`），把这个地址写上去等于
    // 把这一行的反代地址安到**别人**的配置上，请求就发去别处了 —— 那种"看起来生效了"的错最难查。
    // 这时候不套、按原样派遣（推荐是推荐，不是限制），日志里那条 connectionProfile 仍然是实情。
    const profileGone = !!connectionProfile && !findConnectionProfileById(connectionProfile);
    const agentUrlOverride = profileGone ? '' : String(over.agentUrl || '');
    if (profileGone) {
        // 明说一句：不然用户看到的是"这行的地址没生效"（或者更糟：请求发去了当前那份配置），
        // 而日志里什么都没有 —— 派遣照常进行（推荐不是限制），但这件事必须留痕。
        addLog('推荐子agent 的来源已经不在了，这一行的地址覆盖没有套用（按当前连接派遣）', {
            agent: over.agentId || undefined, profile: connectionProfile,
        });
    }
    const forceNonStream = flagTrue(args.force_non_stream) || flagTrue(args.forceNonStream) || over.forceNonStream;
    const responseLength = normalizeResponseLength(args.response_length || args.responseLength);
    const tavernContext = flagTrue(args.tavern_context) || flagTrue(args.tavernContext);
    const jsonSchema = normalizeJsonSchema(args.json_schema || args.jsonSchema);
    const roundsArg = Number(args.rounds);
    const rounds = Number.isFinite(roundsArg) && roundsArg > 0
        ? Math.max(1, Math.floor(roundsArg))
        : (toolsSpec.mode === 'none' ? 1 : TOOL_ROUND_SAFETY);
    const worker = {
        handle,
        title: description,
        type,
        status: 'running',
        prompt,
        abort,
        streamText: '',
        result: '',
        error: '',
        createdAt: Date.now(),
        chatId: 派它的会话,
        /** 派它的那条会话（路线 A：后台轮的卡片与结论要回到它自己那条）。 */
        convId: 派它的会话,
        workspaceId: 派它的工作区,
        block,
        model,
        llmPresetName,
        systemPrompt,
        systemPromptMode,
        toolsMode: toolsSpec.mode,
        toolsWhitelist: toolsSpec.whitelist,
        connectionProfile,
        /** 这张卡片声明的上下文窗口（token）。0 = 跟随「这份接口的 → 全局的」。 */
        contextTokens: Number(args.context_tokens || args.contextTokens || over.contextTokens) || 0,
        agentUrl: agentUrlOverride,
        forceNonStream,
        agentId: over.agentId,
        agentName: over.agentName,
        responseLength,
        tavernContext,
        jsonSchema,
        rounds,
        // ── 收件箱与后续消息（对齐 DSH 的 send_message）────────────────────────
        // inbox：运行中收到的中途引导，在**下一轮开始前**并进对话（DSH：最近的步骤边界接收）。
        // followups：代理已经结束后又发来的消息，重新开一轮时作为追加任务（DSH：继续执行生命周期）。
        inbox: [],
        followups: [],
        interrupted: false,
        apiSnapshot: apiSnapshot && typeof apiSnapshot === 'object' && Object.keys(apiSnapshot).length
            ? apiSnapshot
            : null,
        convHistory: [
            { role: 'user', content: prompt, kind: 'parent_prompt' },
        ],
    };
    OFAI.workers.push(worker);
    // 开启成功先给主对话留一张看得见的回执；后面的成功/失败/送达都更新同一张。
    pushSubagentNotice(派它的会话, {
        handle, title: description, subagent_type: type, block, status: 'running',
        delivery: block ? 'returning' : 'pending', error: '',
    });
    // 主轮正在输出时是增量刷新（只重画草稿）；新插入的 system 回执不会自己出现，
    // 必须主动整表同步一次，用户才会在工具返回的当下就看到“已开启后台子代理”。
    try {
        const liveRun = 派它的会话 ? runForConv(派它的会话) : null;
        if (liveRun && liveRun.present) renderConversation();
    } catch { /* 下一帧还会再画；这里失败不影响派遣 */ }
    /* 派遣次数是"这一轮"的账：后台轮记在它自己那份上，别去动界面那条的计数器。 */
    const 派它的轮 = 派它的会话 ? runForConv(派它的会话) : null;
    if (派它的轮) 派它的轮.dispatchCountThisTurn += 1;
    else OFAI.dispatchCountThisTurn += 1;
    addLog('派出代理', {
        handle, type, description, block, model: model || undefined, llmPresetName: llmPresetName || undefined,
        tools: toolsSpec.mode, connectionProfile: connectionProfile || undefined,
        agent: over.agentId ? (over.agentName ? (over.agentName + '(' + over.agentId + ')') : over.agentId) : undefined,
        forceNonStream: forceNonStream || undefined,
        systemPromptMode: systemPrompt ? systemPromptMode : undefined, tavernContext: tavernContext || undefined,
        responseLength: responseLength || undefined, jsonSchema: jsonSchema ? true : undefined,
    });
    renderAgentPanel();
    scheduleSessionSave();

    const run = runWorker(worker);
    if (block) {
        return run.then(() => {
            const payload = workerResultPayload(worker);
            // 提醒挂在**结果**上：模型一定看得见（它就是那条工具结果）。
            if (agentNote) payload.note = agentNote;
            return { name: 'task', attrs: args, blocking: true, result: JSON.stringify(payload) };
        });
    }
    run.catch((e) => addLog('代理异常', e.message));
    return {
        name: 'task',
        attrs: args,
        blocking: false,
        result: JSON.stringify({
            handle, status: 'running', title: description, type, block: false,
            ...(agentNote ? { note: agentNote } : {}),
        }),
    };
}

async function runWorker(worker) {
    const groupId = beginUndoGroup({ source: 'worker:' + worker.handle });
    const undoFromIndex = OFAI.undoStack.length;
    const draft = ensureWorkerDraft(worker);
    draft.undoFromIndex = undoFromIndex;
    markTurnStart(draft);
    try {
        // 这个代理挂哪些工具：all（默认）/ none（tools:false：一轮、直接返回文本）/ 白名单。
        // 白名单是在"这个角色本来就允许的集合"里做交集 —— 白名单只能**收窄**，不能越权。
        const roleTools = toolsForRole('worker', worker.type);
        let activeTools = roleTools;
        if (worker.toolsMode === 'none') activeTools = [];
        else if (worker.toolsMode === 'whitelist') {
            const allow = new Set(worker.toolsWhitelist || []);
            activeTools = roleTools.filter((t) => allow.has(t.function.name));
        }
        const noTools = !activeTools.length;
        // 平台硬校验：**tools 与 jsonSchema 互斥**（这个 fork 的 generateTaskStream 里
        // `tools and jsonSchema are mutually exclusive`，同时给会抛 invalid_input）。
        // 与其让整次生成炸掉，不如按"要结构化输出"的意图走：这一轮不挂工具，明确记一条日志。
        // 两层都要收：一是"这个配置本来就有工具"，二是"平台层面 usePlainTextFuncCall 也会挂上标签协议提示"。
        const plainCall = !!OFAI.settings.usePlainTextFuncCall;
        const toolAttrOn = !noTools;
        const schemaForcesNoTools = !!worker.jsonSchema && (toolAttrOn || plainCall);
        if (schemaForcesNoTools) {
            addLog('代理：json_schema 与工具互斥，这一轮按"不挂工具"跑', {
                handle: worker.handle,
                tools: toolAttrOn ? (worker.toolsMode || 'all') : 'none',
                plainTextFuncCall: plainCall,
            });
        }
        const taskTools = (noTools || plainCall || worker.jsonSchema) ? null : activeTools;
        const rounds = Math.max(1, Math.min(Number(worker.rounds) || (noTools ? 1 : TOOL_ROUND_SAFETY), TOOL_ROUND_SAFETY));
        const systemContent = composeWorkerSystemPrompt({
            type: worker.type,
            systemPrompt: worker.systemPrompt,
            mode: worker.systemPromptMode,
        });
        const taskMessages = [
            { role: 'system', content: systemContent },
            { role: 'user', content: worker.prompt },
        ];
        // 代理被"继续"过（结束后又收到 send_message）：追加的消息按到达顺序跟在原任务后面。
        // 为什么要带上前缀：模型要能区分"这是原始任务"和"这是后来追加的"，否则它会以为任务一开始就这么长。
        for (const msg of (worker.followups || [])) {
            taskMessages.push({ role: 'user', content: '主对话追加的消息：\n' + String(msg.text || '') });
        }
        const roundMessages = [];
        let fullResponse = '';
        // 这一轮的结论是**代理自己生成到输出上限停的**（finish_reason=length），
        // 和"酒保截断结论"是两件完全不同的事 —— 见收口处的说明。
        let endedByTruncation = false;
        const allResults = [];

        for (let round = 0; round < rounds; round++) {
            if (worker.abort.signal.aborted) throw new Error('aborted');
            // 收件箱：每轮开始前把主对话中途发来的消息并进对话，然后才发请求 ——
            // 这样"改变方向"不会等到它把这一轮跑完（DSH 的 steer 就是这个时机）。
            if (Array.isArray(worker.inbox)) {
                while (worker.inbox.length) {
                    const msg = worker.inbox.shift();
                    roundMessages.push({ role: 'user', content: '主对话中途发来的消息：\n' + String(msg.text || '') });
                    addLog('代理收到中途消息', { handle: worker.handle, messageId: msg.messageId });
                }
            }
            const messages = [...taskMessages, ...roundMessages];
            worker.streamText = '';
            beginStreamRound(draft);
            const presetPick = normalizeWorkerLlmPreset(worker.llmPresetName || OFAI.settings.workerLlmPreset || '');
            // 子 Agent 的接口来源：推荐子agent 指定了连接配置就用它，否则用**扩展内全局 API 预设**。
            // 以前这里是空的，于是静默落到"酒馆插头页面当前的主对话 API" —— 那件事在设置里
            // 完全没有可见性（用户以为设置里那一项就是子 Agent 的接口，其实不是）。
            const apiSource = worker.connectionProfile || normalizeMainApiPreset(OFAI.settings.mainApiPreset || '');
            const workerSnap = worker.apiSnapshot
                || applyAgentUrl(resolveWorkerApiSnapshot(apiSource, presetPick), worker.agentUrl);
            // 上下文压缩：子 Agent 也有自己的窗口（卡片上填的 → 这份接口的 → 全局）。
            // 压的是 roundMessages（工具往返那一段），taskMessages 里的任务书不动。
            let effectiveMessages = messages;
            try {
                const compactedMsgs = await compactRoundMessages(messages, {
                    snapshot: workerSnap,
                    abortSignal: worker.abort.signal,
                    agentTokens: worker.contextTokens,
                    // 窗口按**这个代理自己的接口**查（卡片 → 这份连接配置 → 全局），别串到主对话那份。
                    presetKey: apiSource,
                });
                if (compactedMsgs) effectiveMessages = compactedMsgs;
            } catch (e) {
                addLog('子 Agent 上下文压缩异常（这一轮照常跑）', String((e && e.message) || e));
            }
            const result = await runGenerateRound({
                taskMessages: effectiveMessages,
                tools: taskTools,
                abortSignal: worker.abort.signal,
                llmPresetName: presetPick,
                // 给了连接配置就以它为准（里面会再叠补全预设的采样参数）。
                // 推荐子agent 现在**不带快照**：连接按 profileId 现解析（就是下面这一行），
                // 这一行自己填的地址覆盖再套上去（applyAgentUrl —— "显示 ≠ 要发"那条口径还在它里面）。
                snapshot: workerSnap,
                model: worker.model || '',
                responseLength: worker.responseLength,
                jsonSchema: worker.jsonSchema,
                tavernContext: !!worker.tavernContext,
                // 强制非流式：`onDelta` 传空就是不流式（api.js 里 wantStream 要求它是个函数）。
                // 为什么需要这个轴：有些渠道/中转流式与不流式返回的东西不一样（流式丢 usage、
                // 或者干脆不支持），用户比我们清楚该用哪种。
                onDelta: worker.forceNonStream ? null : (delta, channel) => {
                    const ch = channel || 'text';
                    if (ch === 'text') worker.streamText += delta;
                    applyStreamDelta(draft, delta, ch);
                    refreshAgentStream(worker);
                },
            });
            const rawText = assistantTextOf(result);
            // 中转把工具调用写成原始协议文本时（<｜｜DSML｜｜ invoke> 那种），它既不会被执行，
            // 也不是"模型写的结论"。整段都是协议就当没有正文，交给下面的收口补救/摘要处理。
            const protoName = unparsedToolProtocolName(rawText);
            if (protoName) {
                addLog('代理返回了没被识别的工具协议文本，已丢弃', {
                    handle: worker.handle,
                    协议: protoName,
                    长度: rawText.length,
                    处理: '这个接口没走原生工具调用；换一个支持原生工具调用的接口就能真正执行',
                });
            }
            const text = stripUnparsedToolProtocol(rawText);
            const calls = normalizeToolCalls(result);
            const truncated = isTruncatedResult(result);
            ingestRoundOutput(draft, { text, reasoning: reasoningOf(result) });
            fullResponse = text || worker.streamText || fullResponse;
            let funcResults;
            if (noTools) {
                // tools:false = 不挂工具、只跑一轮、直接把模型文本当结果返回。
                // 这里**不解析**正文里的 <ofai_func>，也不执行任何工具 —— 说过不挂工具就不挂。
                funcResults = [];
            } else if (truncated && calls.length) {
                funcResults = calls.map((c) => ({
                    name: c.name,
                    incomplete: true,
                    error: '参数被截断，写入未应用。',
                }));
            } else {
                if (calls.length) {
                    addRunningTools(draft, calls);
                    refreshAgentStream(worker);
                }
                funcResults = calls.length
                    ? await handleNativeToolCalls(calls, { role: 'worker', workerType: worker.type, truncated, abortSignal: worker.abort.signal, conversationId: worker.convId, workspaceId: worker.workspaceId || OFAI.currentWorkspaceId })
                    : await handleFunctionCalls(fullResponse, { role: 'worker', workerType: worker.type, conversationId: worker.convId, workspaceId: worker.workspaceId || OFAI.currentWorkspaceId });
            }

            if (funcResults.length) {
                const running = (draft.parts || []).filter((p) => p.kind === 'tool' && (p.status === 'running' || p.streaming));
                if (running.length === funcResults.length) {
                    running.forEach((part, i) => settleToolPart(part, funcResults[i]));
                } else {
                    addRunningTools(draft, funcResults.map((fr, i) => ({
                        id: 'wcall_' + Date.now().toString(36) + '_' + i,
                        name: fr.name,
                        args: fr.attrs || {},
                    }))).forEach((part, i) => settleToolPart(part, funcResults[i]));
                }
                const newActions = actionsFromToolResults(funcResults);
                if (newActions.length) draft.actions = (draft.actions || []).concat(newActions);
                syncAssistantChanges(draft, {
                    actions: draft.actions,
                    results: funcResults,
                    undoFromIndex,
                });
                refreshAgentStream(worker);
            }

            if (!funcResults.length) {
                // 没有工具要跑 ⇒ 这一轮就是收口那一轮：它是不是被"输出上限"砍断的，记下来。
                endedByTruncation = truncated;
                break;
            }
            allResults.push(...funcResults);
            /* 等确认要在"把结果塞进 roundMessages"之前 —— 那样模型看到的就只是
             * 工具回来了（同意：已应用；拒绝：用户已拒绝），而不是一条"用户点了按钮"。 */
            if ((funcResults || []).some((fr) => fr && fr.pending)) {
                const decision = await Promise.race([
                    waitForWriteConfirm(worker.convId || OFAI.currentConversationId),
                    new Promise((_, reject) => {
                        const abort = () => reject(new Error('aborted'));
                        if (worker.abort.signal.aborted) abort();
                        else worker.abort.signal.addEventListener('abort', abort, { once: true });
                    }),
                ]);
                if (decision === 'abort' || worker.abort.signal.aborted) throw new Error('aborted');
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
            }
            if (calls.length) {
                const assistant = attachToolContinuation({
                    role: 'assistant',
                    content: text || null,
                    tool_calls: calls.map((c) => ({
                        id: c.id,
                        type: 'function',
                        function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
                    })),
                }, result);
                roundMessages.push(assistant);
                funcResults.forEach((fr, i) => {
                    roundMessages.push({
                        role: 'tool',
                        tool_call_id: calls[i]?.id || ('call_' + i),
                        content: (fr.error
                            ? '工具 ' + fr.name + ' 失败：' + fr.error
                            : (fr.incomplete
                                ? '工具 ' + fr.name + ' 未应用（截断/残缺）：' + (fr.error || fr.result || '')
                                : '工具 ' + fr.name + ' 返回：\n' + (fr.result || ''))),
                    });
                });
                appendWorkerToolMedia(roundMessages, funcResults);
            } else {
                roundMessages.push({ role: 'assistant', content: text || '' });
                roundMessages.push({
                    role: 'user',
                    content: funcResults.map((fr) => (fr.error ? '工具 ' + fr.name + ' 失败：' + fr.error : '工具 ' + fr.name + ' 返回：\n' + fr.result)).join('\n\n'),
                });
                appendWorkerToolMedia(roundMessages, funcResults);
            }
            if ((funcResults || []).some((fr) => fr && fr.pending)) {
                addLog('代理这边还有待确认的写入没处理（理论上不该走到这儿）', worker.handle);
            }
            if (round + 1 >= rounds && rounds >= TOOL_ROUND_SAFETY) {
                addLog('代理工具循环已达内部安全上限，按已有结果收口', worker.handle);
                break;
            }
        }

        // ── 收口补救 ────────────────────────────────────────────────────
        // 走到这里两种情况：模型自己收了口（有正文），或者工具跑完了正文却是空的。
        // 后者**不能**拿工具原文当结论（那是"JSON 泄露"的老根，见文件顶部长注释）：
        // 先补一轮明令不给工具的请求，让它把结论写出来。
        if (shouldWrapUpWorker({ noTools, fullResponse, allResults })) {
            const wrapPick = normalizeWorkerLlmPreset(worker.llmPresetName || OFAI.settings.workerLlmPreset || '');
            const wrapSource = worker.connectionProfile || normalizeMainApiPreset(OFAI.settings.mainApiPreset || '');
            try {
                addLog('代理没有写出结论，补一轮只要结论', worker.handle);
                worker.streamText = '';
                beginStreamRound(draft);
                const wrapRes = await runGenerateRound({
                    taskMessages: [
                        ...taskMessages,
                        ...roundMessages,
                        { role: 'user', content: WORKER_WRAP_UP },
                    ],
                    // 这一轮不给工具：再调一次工具就又是"没有结论"。
                    tools: null,
                    abortSignal: worker.abort.signal,
                    llmPresetName: wrapPick,
                    snapshot: worker.apiSnapshot
                        || applyAgentUrl(resolveWorkerApiSnapshot(wrapSource, wrapPick), worker.agentUrl),
                    model: worker.model || '',
                    responseLength: worker.responseLength,
                    tavernContext: !!worker.tavernContext,
                    onDelta: worker.forceNonStream ? null : (delta, channel) => {
                        const ch = channel || 'text';
                        if (ch === 'text') worker.streamText += delta;
                        applyStreamDelta(draft, delta, ch);
                        refreshAgentStream(worker);
                    },
                });
                const wrapText = String(assistantTextOf(wrapRes) || worker.streamText || '').trim();
                if (wrapText) {
                    ingestRoundOutput(draft, { text: wrapText, reasoning: reasoningOf(wrapRes) });
                    fullResponse = wrapText;
                    endedByTruncation = isTruncatedResult(wrapRes);
                    refreshAgentStream(worker);
                }
            } catch (e) {
                if (worker.abort.signal.aborted) throw e;
                addLog('补"只要结论"那一轮失败，退回摘要', String((e && e.message) || e));
            }
        }

        // 工具原文只留在 worker 上备查：**不进 result、不回灌主对话**。
        worker.rawToolOutput = allResults
            .map((fr) => (fr.error ? '[' + fr.name + '] 错误: ' + fr.error : '[' + fr.name + '] ' + fr.result))
            .join('\n');
        const digest = toolRunDigest(allResults);
        const finalText = stripUnparsedToolProtocol(fullResponse).trim();
        // tools:false 时正文就是唯一产出：不做"假装调用过工具"的清洗（那本来是为工具循环服务的），
        // 也不拿工具结果拼结果 —— 一个字都不动地返回模型文本。
        // 状态必须由"有没有真产出"派生，不能一口咬定 success：
        // 全部工具都报错、或模型零文本零工具时，报「完成」是不成立的。
        const okResults = allResults.filter((fr) => fr && !fr.error);
        const failedResults = allResults.filter((fr) => fr && fr.error);
        if (noTools) {
            worker.result = finalText || '（模型没有返回文本）';
            worker.status = finalText ? 'success' : 'failed';
            if (!finalText) worker.error = '模型没有返回文本';
        } else {
            const cleanText = stripFakeToolClaimText(finalText);
            if (cleanText) {
                worker.result = cleanText;
                worker.status = 'success';
            } else if (okResults.length) {
                // 工具都成功了，但（补过一轮之后）仍然一个字结论都没写。
                // 这里必须是"没有结论"的状态 + 摘要：把它当"完成"不成立，
                // 用户会以为那堆工具过程就是答案（截图里那张卡就是这样：写着完成，正文是 JSON）。
                worker.result = digest;
                worker.status = 'failed';
                worker.error = '代理没有写出结论（只有工具过程）';
            } else if (failedResults.length) {
                // 一个成功的工具都没有，全部报错：这是失败，不是完成
                worker.result = digest;
                worker.status = 'failed';
                worker.error = '代理调用的工具全部失败（' + failedResults.length + ' 个）';
            } else {
                // 零文本、零工具结果：什么产出都没有
                worker.result = allResults.length ? digest : '（代理没有任何产出）';
                worker.status = 'failed';
                worker.error = '代理没有任何产出（零文本、零工具结果）';
            }
        }
        // ② 代理自己这一轮生成到输出上限（max tokens）就停了 ⇒ **必须说出来**。
        //    和 api.js 里那条"子代理结论不截断"是两件事：那条管的是"结论回给主对话时不被我们砍"，
        //    这条管的是"模型自己就没生成出后半段"。不说的话，用户只会看到一条断在半句的结论，
        //    完全无从判断是内容丢了、还是本来就没有 —— 而这正好是用户最在意的那类损失。
        if (endedByTruncation) {
            let cap = Number(worker.responseLength) || 0;
            if (!cap) {
                try {
                    const pick = normalizeWorkerLlmPreset(worker.llmPresetName || OFAI.settings.workerLlmPreset || '');
                    const apiSource = worker.connectionProfile || normalizeMainApiPreset(OFAI.settings.mainApiPreset || '');
                    cap = Number(resolveWorkerApiSnapshot(apiSource, pick).maxTokens) || 0;
                } catch { cap = 0; }
            }
            const len = String(worker.result || '').length;
            worker.result = String(worker.result || '')
                + '\n\n（注：这条结论断在半句，是**代理自己生成到输出上限停的**（finish_reason=length），'
                + '不是酒保截的 —— 后半段**本来就没生成出来**。'
                + (cap ? '这次的上限是 ' + cap + ' token。' : '这次的上限来自渠道 / 补全预设的 max tokens。')
                + '要更长的结论：给 task 传 response_length、把代理渠道或补全预设的 max tokens 调大，'
                + '或者让代理把长内容写进工作区文件、结论里只给路径与要点。）';
            addLog('子代理结论被输出上限砍断（不是酒保截的）', {
                handle: worker.handle,
                上限token: cap || '未取到',
                结论长度: len,
                说明: '代理这一轮生成到 max tokens 就停了；酒保不截断子代理结论，这是模型侧的上限。',
            });
        }
        worker.finishedAt = Date.now();
        finalizeAssistantMessage(draft, { content: worker.result, actions: draft.actions });
        syncAssistantChanges(draft, { actions: draft.actions, results: allResults, undoFromIndex });
        const okRun = worker.status === 'success';
        finishCard(worker, okRun, okRun ? worker.result : worker.error);
        addLog(okRun ? '代理完成' : '代理未产出', okRun ? worker.handle : { handle: worker.handle, error: worker.error });
        // 成功不弹窗：子代理是 AI 自己派出去的，用户没有主动点"运行"。
        // 完成情况看侧栏那张卡和插件日志（上一行 addLog 已经记了）。
        // 失败仍然弹：那要用户处理，而且不属于"成功窗"。
        if (!okRun) toast('warning', '代理「' + worker.title + '」没有产出：' + worker.error);
        if (!worker.block) {
            worker.completionSeq = (Number(worker.completionSeq) || 0) + 1;
            const { notifyMainAgent } = await import('./generate.js');
            notifyMainAgent(worker);
        }

    } catch (e) {
        if (worker.abort.signal.aborted || /abort/i.test(String(e?.message || ''))) {
            // 三种"停下"要分开记：中断（interrupt）只停当前这一轮、之后还能 send_message 继续；
            // 取消（cancel）是真的不要了。混成一个状态，用户就分不清"能接着问"还是"已经作废"。
            worker.status = worker.interrupted ? 'interrupted' : 'cancelled';
            worker.error = worker.interrupted ? '已中断（可以继续）' : '已取消';
        } else {
            worker.status = 'failed';
            worker.error = e.message || String(e);
        }
        worker.finishedAt = Date.now();
        const hasPart = (draft.parts || []).some((p) => p.kind === 'tool' || String(p.text || '').trim());
        if (hasPart || String(draft.content || '').trim()) {
            finalizeAssistantMessage(draft, { content: worker.error || '' });
        } else {
            const idx = worker.convHistory.indexOf(draft);
            if (idx >= 0) worker.convHistory.splice(idx, 1);
        }
        finishCard(worker, false, worker.error);
        addLog('代理失败', { handle: worker.handle, error: worker.error });
        toast(worker.status === 'cancelled' ? 'info' : 'error', '代理「' + worker.title + '」' + (worker.status === 'cancelled' ? '已取消' : '失败'));
        abortWriteConfirmIfIdle();
        if (!worker.block && worker.status !== 'cancelled' && worker.status !== 'interrupted') {
            worker.completionSeq = (Number(worker.completionSeq) || 0) + 1;
            const { notifyMainAgent } = await import('./generate.js');
            notifyMainAgent(worker);
        }
    }
    endUndoGroup();
    scheduleSessionSave();
    renderConversation();
    renderAgentPanel();
    void groupId;
}

// ═══════════════════════════════════════════════════════════════════════════
// 子 agent 控制层 —— 对齐 DeepSeek harness 的 send_message / list_agents / interrupt_agent
//
// 为什么要有这一层：DSH 的子 agent 是"可继续的". 父级能中途发消息改方向（steer）、
// 能在它结束后再让它接着干（继续执行生命周期）、能列出现有子级与状态、能只中断当前这一轮
// 而不是把它销毁。我们以前只有"派出 → 等结束 → 收口"，中途插不上话，所以用起来手感差很多。
//
// 三个动作的**语义边界**（照抄 DSH 的契约）：
//   · send_message  只返回"已投递"，绝不返回回复；回复是它下一轮自己产出的东西。
//   · interrupt_agent 只停当前这一轮，收件箱与后续消息能力都保留。
//   · list_agents   是快照，不代表任务已完成（running = 正在跑一轮，inactive = 没有在跑的轮次）。
// ═══════════════════════════════════════════════════════════════════════════

function findWorkerByHandle(handle) {
    const h = String(handle || '').trim();
    if (!h) return null;
    return (Array.isArray(OFAI.workers) ? OFAI.workers : []).find((w) => w && w.handle === h) || null;
}

/** list_agents：一行一个 `<编号> [running|inactive] — <标题>`（DSH 的输出形状）。 */
export function listWorkersForModel(scope) {
    const list = Array.isArray(OFAI.workers) ? OFAI.workers : [];
    const rows = list.map((w) => {
        const state = w.status === 'running' ? 'running' : 'inactive';
        const tail = w.status === 'running' ? '' : ('（' + (w.status === 'interrupted' ? '已中断，可继续' : (w.status === 'success' ? '已交活' : (w.status === 'cancelled' ? '已取消' : '没产出'))) + '）');
        return w.handle + ' [' + state + '] — ' + (w.title || '(无标题)') + tail;
    });
    const head = String(scope || 'children').trim() === 'descendants'
        ? '（代理没有上下级，descendants 与 children 是同一份列表）'
        : '';
    if (!rows.length) return '（还没有代理）';
    return (head ? head + '\n' : '') + rows.join('\n');
}

/**
 * send_message：给某个代理投递一条消息。
 * 正在跑 → 排队，下一轮开始前生效（不打断这一轮）；已经结束 → 记成追加任务并重新开一轮。
 */
export function steerWorker(handle, message) {
    const worker = findWorkerByHandle(handle);
    if (!worker) return { error: '没有这个代理：' + (handle || '(空)') + '。' };
    const text = String(message || '').trim();
    if (!text) return { error: 'message 是空的，没东西可投递。' };
    const messageId = 'msg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);

    if (worker.status === 'running') {
        if (!Array.isArray(worker.inbox)) worker.inbox = [];
        worker.inbox.push({ messageId, text });
        addLog('代理中途消息已投递（下一轮生效）', { handle: worker.handle, messageId });
        renderAgentPanel();
        return { handle: worker.handle, delivered: true, messageId, state: 'running' };
    }
    if (worker.status === 'cancelled') {
        return { error: '这个代理已经取消了，不能继续。' };
    }

    // 已结束（success / failed / interrupted）：把消息记成追加任务，然后重新开一轮。
    if (!Array.isArray(worker.followups)) worker.followups = [];
    worker.followups.push({ messageId, text });
    if (Array.isArray(worker.inbox)) worker.inbox.length = 0; // 二选一，免得同一句被执行两次
    worker.status = 'running';
    worker.interrupted = false;
    worker.error = '';
    worker.finishedAt = 0;
    worker.abort = new AbortController();
    // 被“继续”的代理从这一刻起是新的后台一轮：回执不能还挂着上一次的“已完成/已中断”。
    // 原来用 block=true 派出的代理，继续之后也走完成通知（没有人还在等旧的那次工具调用）。
    worker.block = false;
    const resumeNotice = findSubagentNotice(noticeHistoryFor(worker.convId), worker.handle);
    if (resumeNotice) {
        patchSubagentNoticeObject(resumeNotice, { status: 'running', delivery: 'pending', error: '', finishedAt: 0 });
        try { if (String(worker.convId || '') === String(OFAI.currentConversationId || '')) renderConversation(); } catch { /* 下一拍再画 */ }
    }
    addLog('代理继续：追加消息后重新开一轮', { handle: worker.handle, messageId });
    renderAgentPanel();
    scheduleSessionSave();
    runWorker(worker).catch((e) => addLog('代理继续失败', { handle: worker.handle, error: e && e.message ? e.message : String(e) }));
    return { handle: worker.handle, delivered: true, messageId, state: 'resumed' };
}

/** interrupt_agent：只停当前这一轮；会话、收件箱、后续消息能力全保留。 */
export function interruptWorker(handle) {
    const worker = findWorkerByHandle(handle);
    if (!worker) return { error: '没有这个代理：' + (handle || '(空)') + '。' };
    if (worker.status !== 'running') {
        return { handle: worker.handle, ok: true, note: '这个代理当前没在运行（' + worker.status + '）。' };
    }
    worker.interrupted = true;
    try { worker.abort.abort(); } catch { /* 已经中止过就当无事 */ }
    addLog('代理收到中断请求（只停当前这一轮）', { handle: worker.handle });
    return { handle: worker.handle, ok: true, note: '它的会话保留。' };
}
