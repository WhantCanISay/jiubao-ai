import {

    createChatMessages,
    formatChatLines,
    getCharacterInfo,
    getChatMessages,
    getLastMessageId,
    isTavernGeneratingNow,
    listCharacterChats,
    parseFloorValue,
    readCharacterChat,
    setChatMessages,
    captureChatBinding,
} from './chat-ops.js';
import { formatLibraryReadForModel, getWorldbookListing, libraryGrep, libraryLs, libraryRead, libraryWrite, libraryWsOp, parseLibraryPath, previewInject } from './library.js';
import { TOOL_SETS, contextTurnWindow } from './prompt.js';
import { OFAI, checkConfirmToken, getCtx, isVisibleUserMsg } from './state.js';
import { getDeepSeekKey } from './deepseek-key.js';
import { requestUserAnswers } from '../ui/ask.js';
import { tryRepairJson } from '../ui/dom.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from './undo.js';
import { inspectEnv } from './env.js';
import { toolWait, toolWatch } from './wait.js';
import { fetchUrl, runScript, runSearch, toolAbortSignal, stoppedToolError } from './net.js';
import { DS_TOOL_DEFS, dsAsr, dsAskFile, dsFetch, dsOcr, dsSearch, dsUploadFile, formatOcrForModel, formatSearchForModel } from './deepseek-app.js';
import { attachWorkspaceExports, isBrowserDownloadAction, wantsLocalDownload, withExportIntercept } from './export-intercept.js';
import { inspectUi, invokeAction } from './ui-ops.js';
import { beginTextEdit, endTextEdit, lockSink, unlockSink, listLocks, getFloorLiveBuffer } from './sink.js';
import { prepareReload } from './persist.js';
import { scheduleSessionSave } from './persist.js';
import { readWorkspaceFile, writeWorkspaceFile } from './persist.js';
import { applyCommittedText, applyPendingEdit, canonicalEditName, executeEditTool, isEditToolName } from './edits.js';
import { pendingWriteHint, shouldAutoApplyTarget } from './apply-policy.js';
import { perfStart } from './perf.js';
import { runRegex } from './regex-io.js';
import { isOwnClientAvailable, postChatCompletion, resolveGenerateSnapshot } from './api.js';


import { truncateForModel, runRecall } from '../tools/recall.js';
import { 工具工作区 } from './runs.js';
import { ASR_SAMPLE_RATES, readImageForModel, readVideoFrameForModel, listenAudioForModel, prepareSpeechAudio } from './media-tools.js';
export { isWriteFunc, isEditFunc, buildToolDefinitions, toolsForRole } from '../tools/definitions.js';
import { WRITE_FUNCS, PARALLEL_READ, toolsForRole } from '../tools/definitions.js';
/**
 * 更新待办（AI 工具 `todo_write` 的唯一实现）。
 *
 * 为什么导出：EJS 模板里的 `ofai.todo_write` 也要用它（用户口径"都给一下吧"）。
 * 两处各写一份的话，"merge 语义 / status 白名单 / 内容字段归一"这三件事迟早分家 ——
 * 而分家的表现是"AI 写进去的待办和模板写进去的长得不一样"，非常难查。
 */
export function applyTodoWrite(raw, merge) {
    let todos = raw;
    if (typeof todos === 'string') {
        try { todos = JSON.parse(todos); } catch { todos = JSON.parse(tryRepairJson(todos)); }
    }
    if (!Array.isArray(todos)) throw new Error('todos 必须是数组');
    const norm = todos.map((t, i) => ({
        id: String(t.id || ('t' + (i + 1))),
        content: String(t.content || t.text || ''),
        status: ['pending', 'in_progress', 'completed', 'cancelled'].includes(t.status) ? t.status : 'pending',
    }));
    if (merge) {
        const map = new Map((OFAI.todos || []).map((t) => [t.id, t]));
        norm.forEach((t) => map.set(t.id, { ...(map.get(t.id) || {}), ...t }));
        OFAI.todos = [...map.values()];
    } else {
        OFAI.todos = norm;
    }
    scheduleSessionSave();
    try { import('../ui/todos.js').then((m) => m.renderTodoBar?.()).catch(() => {}); } catch { /* ignore */ }
    return JSON.stringify({ todos: OFAI.todos }, null, 2);
}

// ── recall：翻自己的历史工具调用 ──────────────────────────────────────────
// 长会话里较早回合的工具结果只会留一行概览（设置项「老回合只留结论和工具概览」），
// 于是"我上次读到的到底是什么"就需要一个通道把原文取回来。
// 原文一直完整地存在 part.result 里，这里只是把它读出来 —— 不做任何加工。

/**
 * batch 的实现。为什么单独一个函数：它要**递归**回 executeFunctionCall，
 * 又不能把自己套进去（那会无限递归），所以禁调名单是硬编码在里面的。
 * 为什么包一层撤销组：几十个文件一次写完，用户点一次撤回要能全撤；
 * 每次写都各自一笔的话，撤回栈会被一堆碎笔占满（上限只有 200 笔）。
 */
const BATCH_MAX_CALLS = 80;
const BATCH_FORBIDDEN = new Set(['batch', 'task', 'refresh_after_turn', 'refresh_and_continue', 'prepare_reload']);
const BATCH_ITEM_RESULT_CHARS = 1200;

function batchClip(text) {
    const t = typeof text === 'string' ? text : JSON.stringify(text);
    if (t == null) return '';
    return t.length > BATCH_ITEM_RESULT_CHARS
        ? t.slice(0, BATCH_ITEM_RESULT_CHARS) + '…（这项结果太长，只留前 ' + BATCH_ITEM_RESULT_CHARS + ' 字）'
        : t;
}

/**
 * copy 的实现：单份或 pairs 批量。批量时整批一个撤销组，和 batch 一个口径。
 * 每一份都走 libraryCopy，正文不进上下文，所以这里不担心大小。
 */
async function runCopyCalls(args = {}, execOpts = {}) {
    const pairList = Array.isArray(args.pairs) ? args.pairs : null;
    const list = pairList && pairList.length
        ? pairList.map((x) => ({ ...(x || {}) }))
        : [{ from: args.from, to: args.to, overwrite: args.overwrite, append: args.append }];
    if (!list.length) throw new Error('copy 需要 from / to，或 pairs。');
    if (list.length > 80) throw new Error('copy 一次最多 80 份。分开几次发。');
    const { libraryCopy } = await import('./library.js');
    const { beginUndoGroup, endUndoGroup } = await import('./undo.js');
    const group = list.length > 1 ? beginUndoGroup({ source: 'copy' }) : null;
    const out = [];
    let failed = 0;
    try {
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            try {
                const r = await libraryCopy(it.from, it.to, {
                    overwrite: it.overwrite === true || args.overwrite === true,
                    append: it.append === true || args.append === true,
                    separator: args.separator,
                    args,
                }, execOpts);
                out.push({ 第几份: i + 1, from: it.from, to: it.to, 结果: String(r == null ? 'ok' : r).slice(0, 300) });
            } catch (e) {
                failed += 1;
                out.push({ 第几份: i + 1, from: it.from, to: it.to, 错误: String((e && e.message) || e).slice(0, 300) });
            }
        }
    } finally {
        if (group) endUndoGroup();
    }
    return JSON.stringify({
        类型: 'copy',
        份数: list.length,
        成功: list.length - failed,
        失败: failed,
        撤销组: group,
        明细: out,
    }, null, 2);
}
async function runBatchCalls(args, execOpts) {
    const list = Array.isArray(args?.calls) ? args.calls : Array.isArray(args?.items) ? args.items : null;
    if (!list || !list.length) throw new Error('batch 需要 calls：[{tool, args}, …]。单件操作直接调那个工具就行，不用套 batch。');
    if (list.length > BATCH_MAX_CALLS) {
        throw new Error('batch 一次最多 ' + BATCH_MAX_CALLS + ' 项，这次给了 ' + list.length + ' 项。拆成多个批次调用。');
    }
    const stopOnError = args?.stop_on_error === true || args?.stopOnError === true;
    const batchSignal = execOpts?.abortSignal || OFAI.currentAbort?.signal || undefined;
    const isStopped = () => !!(batchSignal && batchSignal.aborted);
    if (isStopped()) throw stoppedToolError();
    const { beginUndoGroup, endUndoGroup } = await import('./undo.js');
    const groupId = beginUndoGroup({ source: 'batch' });
    const items = [];
    let ok = 0;
    let failed = 0;
    let skipped = 0;
    let stopped = 0;
    try {
        for (let i = 0; i < list.length; i++) {
            // batch 是一个已经启动的外层调用；里面每一项仍是独立工具调用。
            // 上一项执行期间用户按了停止，剩余项必须在派发前截住，不能继续删/写。
            if (isStopped()) {
                skipped = list.length - i;
                for (let k = i; k < list.length; k++) {
                    const pendingItem = list[k] || {};
                    items.push({
                        第几项: k + 1,
                        tool: String(pendingItem.tool || pendingItem.name || '').trim(),
                        未执行: '已停止，未派发',
                    });
                }
                break;
            }
            const it = list[i] || {};
            const name = String(it.tool || it.name || '').trim();
            const callArgs = (it.args && typeof it.args === 'object') ? it.args : {};
            if (!name) {
                failed += 1;
                items.push({ 第几项: i + 1, 错误: '此项缺少 tool 字段' });
                if (stopOnError) break;
                continue;
            }
            if (BATCH_FORBIDDEN.has(name)) {
                failed += 1;
                items.push({ 第几项: i + 1, tool: name, 错误: 'batch 里不能调 ' + name });
                if (stopOnError) break;
                continue;
            }
            try {
                const r = await executeFunctionCall(name, callArgs, '', execOpts);
                ok += 1;
                // 子调用回的是 { name, attrs, result }；只取 result，
                // 带 attrs 会把整段正文再吐一遍（上下文白烧）。
                const raw = (r && typeof r === 'object' && 'result' in r) ? r.result : r;
                const note = (r && typeof r === 'object' && r.pending) ? '（这一项还在待用户确认，没真正落地）' : '';
                items.push({ 第几项: i + 1, tool: name, 结果: batchClip(raw) + note });
            } catch (e) {
                if (isStopped()) {
                    items.push({ 第几项: i + 1, tool: name, 已停止: true, 错误: '已停止，未完成' });
                    stopped += 1;
                    skipped = list.length - i - 1;
                    for (let k = i + 1; k < list.length; k++) {
                        const pendingItem = list[k] || {};
                        items.push({
                            第几项: k + 1,
                            tool: String(pendingItem.tool || pendingItem.name || '').trim(),
                            未执行: '已停止，未派发',
                        });
                    }
                    break;
                }
                failed += 1;
                items.push({ 第几项: i + 1, tool: name, 错误: String((e && e.message) || e).slice(0, 400) });
                if (stopOnError) break;
            }
        }
    } finally {
        endUndoGroup();
    }
    const out = {
        类型: 'batch',
        总数: list.length,
        成功: ok,
        失败: failed,
        未执行: skipped,
        已停止: stopped,
        撤销组: groupId,
        明细: items,
    };
    return JSON.stringify(out, null, 2);
}
const OP_MUTATING_TOOLS = new Set([
    ...WRITE_FUNCS, 'ws_op', 'library_write', 'tavern_api', 'swipe', 'chat_var', 'run_slash', 'quiet_generate',
    'apply_regex', 'refresh_and_continue', 'task', 'send_message', 'interrupt_agent', 'todo_write',
    'batch', 'run_script', 'invoke', 'prepare_reload', 'multi_device_edit',
]);
/**
 * 所有会改资料的工具先确认“本轮操作权”。模型生成中的工具复用这一轮发送拿到的操作权；
 * 页面外直接调用工具则临时申请，做完释放。拿不到就拒绝执行——宁可报错也不让两端同时写。
 */
export async function executeFunctionCall(funcName, args, funcContent, execOpts = {}) {
    // 统一入口先认停止：不先取操作权，更不进入某个不自行检查 signal 的工具实现。
    const entrySignal = execOpts?.abortSignal || OFAI.currentAbort?.signal || undefined;
    if (entrySignal?.aborted) throw stoppedToolError();
    // ── 统一 device 参数（所有工具都有；不填 = 当前操作端/本机）─────────────────────
    // 不能复用业务参数 target：有些编辑工具的 target 指文件路径/楼层，语义不同。
    // 显式填了别的端（或 all）就在这里改走受权的多端命令通道；目标端执行时带 __skipDeviceRoute，
    // 不会再次路由造成递归。工具实现看到的 args 已摘掉 device，保持老签名不变。
    if (!(execOpts && execOpts.__skipDeviceRoute) && funcName !== 'multi_device_edit'
        && args && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'device')) {
        const dev = String(args.device == null ? '' : args.device).trim();
        const rest = { ...args }; delete rest.device;
        const localAlias = !dev || /^(local|self|operator|auto|本机|操作端)$/i.test(dev);
        if (!localAlias) {
            try { return await (await import('./multi-device.js')).multiDeviceEdit({ target: dev, tool: funcName, args: rest }, execOpts); }
            catch (e) { return JSON.stringify({ ok: false, tool: funcName, device: dev, error: String((e && e.message) || e).slice(0, 400) }); }
        }
        args = rest;
    }
    if (!OP_MUTATING_TOOLS.has(funcName)) return await executeFunctionCallInner(funcName, args, funcContent, execOpts);
    let OP = null, acquired = null;
    try {
        OP = await import('./operator-right.js');
        if (execOpts && execOpts.__operatorAuthorizedBy) {
            // 多端工具下发的本机执行：不是“自己的操作权”，而是验证服务器上仍是发令者持权。
            const holder = await OP.peekOperatorRight();
            const auth = String(execOpts.__operatorAuthorizedBy);
            if (auth !== 'local') {
                if (!holder || holder.released || holder.owner !== auth) throw new Error('签发操作权的设备已不再持权，这条跨端修改没有执行。');
            }
            return await executeFunctionCallInner(funcName, args, funcContent, execOpts);
        }
        if (!OP.hasOperatorRight()) {
            const r = await OP.acquireOperatorRight({ reason: 'tool:' + String(funcName), keepAlive: true, conversationId: String((execOpts && execOpts.conversationId) || '') });
            if (!r || r.granted !== true) {
                try { globalThis.__ofaiLastToolDenied = { at: Date.now(), tool: String(funcName), outcome: (r && r.outcome) || 'denied', holder: (r && (r.holder || r.owner)) || '' }; } catch { /* ignore */ }
            throw new Error('另一台设备正在操作，本次工具「' + String(funcName) + '」没有执行。');
            }
            acquired = r.token || null;
        }
        return await executeFunctionCallInner(funcName, args, funcContent, execOpts);
    } finally {
        if (acquired && OP) { try { await OP.releaseOperatorRight(acquired); } catch { /* 过期自动释放 */ } }
    }
}

async function executeFunctionCallInner(funcName, args, funcContent, execOpts = {}) {
    const { role = 'main', workerType } = execOpts;
    if (funcName === 'list_devices') {
        try { return await (await import('./multi-device.js')).listDevicesTool(); }
        catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
    }
    if (funcName === 'multi_device_edit') return await (await import('./multi-device.js')).multiDeviceEdit(args || {}, execOpts);
    // 这一轮的中断信号：用户点停止时它被 abort。阻塞型工具必须把它接下去 ——
    // 接不上的那几步（网络抓取、搜索）会让整条链卡在一个不认 signal 的 await 上：
    // 界面 2.5 秒后强制回空闲，可工具其实还在等，卡片一直「进行中」。
    const 停止信号 = execOpts.abortSignal || OFAI.currentAbort?.signal || undefined;
    if (停止信号?.aborted) throw stoppedToolError();
    args = (args && typeof args === 'object') ? { ...args } : {};
    delete args.force;
    delete args.forceApply;
    delete args.force_apply;
    delete args.autoApply;
    delete args.auto_apply;
    delete args.autoApplyRegions;
    if (role === 'worker' && funcName === 'task') {
        throw new Error('代理不能再派出代理');
    }
    // 通用参数闸：**不认识的参数要报出来，别让它悄悄消失。**
    // 起因：批量参数 `edits` 只有**部分**工具的实现真的会读它。别的工具收到它时，
    // 老行为是当无关属性**静默忽略** —— 模型以为自己一次改了多处，实际只按老行为处理，
    // 而返回还说"已应用"。这类"参数没生效但没人知道"的坑比直接报错危险得多。
    // 允许名单必须**按实现证据**列，不能凭印象 —— 第一版我只放了 str_replace / ofai_replace，
    // 结果把 edit_lines 也挡住了（它的实现确实读 edits：edits.js 的 batchEditPayloadOf /
    // replayArgsGap、tools.js 里 `name === 'edit_lines'` 时把 body 塞进 attrs.edits），
    // 直接打红了 harness_pending_replay 的 H2。教训：这份名单只认代码里真的读了它的地方。
    const BATCH_EDITS_TOOLS = new Set(['str_replace', 'ofai_replace', 'edit_lines']);
    if (args.edits != null && !BATCH_EDITS_TOOLS.has(funcName)) {
        throw new Error(funcName + ' 不认识 edits（批量）参数：会读它的是 str_replace、ofai_replace 和 edit_lines'
            + '（它们的实现里真的用到了这个参数）。要一次改多处就用这几个；'
            + '要继续用 ' + funcName + '，就按它自己的参数重发一次。');
    }
    let mediaParts = [];
    if (role === 'worker') {
        const allowed = toolsForRole('worker', workerType).map((t) => t.function.name);
        const canon = canonicalEditName(funcName);
        if (!allowed.includes(funcName) && !allowed.includes(canon)) {
            throw new Error('当前代理不能使用工具: ' + funcName);
        }
    }

    if (funcName === 'task') {
        const { dispatchTask } = await import('./agents.js');
        return dispatchTask({
            description: args.description || funcContent || '任务',
            prompt: args.prompt || funcContent || '',
            subagent_type: args.subagent_type || args.subagentType || 'generalPurpose',
            block: args.block,
            /* 派它的那条会话。后台轮（路线 A）也要能派代理：卡片和结论必须回到
             * **它自己那条会话**，不能塞进用户正看着的那条。 */
            conversationId: execOpts.conversationId,
            // ejs 默认关：不传就是"一个字节都不动"（见 agents.js 里那一段的说明）。
            ejs: args.ejs,
            // ⚠️ 这个参数一直是**漏接的**：schema 里有、系统提示里写着"名单非空时必须传"、
            // dispatchTask 也在读 args.recommended_agent —— 但这里从来没把它递下去，
            // 于是推荐配置永远套不上（模型传了也没用，而结果里连"没认出这条"的 note 都不会有）。
            // 顺手补上：它正好是"推荐配置带来的角色提示也要能求值"这条口径的前提。
            recommended_agent: args.recommended_agent ?? args.recommendedAgent,
            wait: args.wait,
            run_in_background: args.run_in_background,
            model: args.model,
            llmPresetName: args.llmPresetName || args.llm_preset_name,
            apiSnapshot: args.apiSnapshot || args.api_snapshot,
            system_prompt: args.system_prompt ?? args.systemPrompt,
            system_prompt_mode: args.system_prompt_mode ?? args.systemPromptMode,
            tools: args.tools,
            connection_profile: args.connection_profile ?? args.connectionProfile,
            response_length: args.response_length ?? args.responseLength,
            tavern_context: args.tavern_context ?? args.tavernContext,
            json_schema: args.json_schema ?? args.jsonSchema,
            rounds: args.rounds,
        });
    }

    // ── 子 agent 控制三件套的门：只在主对话这一侧可用 ─────────────────────────
    // 代理之间不能互相指挥（DSH 里也只有"父 ↔ 直接子级"这一条边，同级/更深都不行），
    // 这里更严：代理完全不挂这三个工具，省得出现"两个代理互发消息"的死循环。
    if (funcName === 'send_message' || funcName === 'list_agents' || funcName === 'interrupt_agent') {
        const { steerWorker, listWorkersForModel, interruptWorker } = await import('./agents.js');
        if (funcName === 'list_agents') {
            return {
                name: 'list_agents', attrs: args,
                result: listWorkersForModel(args.scope || 'children'),
            };
        }
        const target = args.agent_id || args.agentId || args.handle;
        if (funcName === 'interrupt_agent') {
            const out = interruptWorker(target);
            if (out.error) throw new Error(out.error);
            return {
                name: 'interrupt_agent', attrs: args,
                result: '已请求中断子 Agent ' + out.handle + '。' + (out.note || ''),
            };
        }
        const out = steerWorker(target, args.message ?? funcContent);
        if (out.error) throw new Error(out.error);
        return {
            name: 'send_message', attrs: args,
            result: '已投递给子 Agent ' + out.handle + '（消息编号 ' + out.messageId + '）：'
                + (out.state === 'resumed'
                    ? '子 Agent 已结束，本次投递会启动新一轮。'
                    : '子 Agent 正在运行，将在下一轮开始前收到消息。')
                + '结果将在子 Agent 完成后通知主会话。',
        };
    }

    let result = '';
    let editResult = null;

    switch (funcName) {
        case 'tavern_api_list': {
            const { listTavernApis } = await import('./tavern-api.js');
            result = JSON.stringify(listTavernApis(args.filter || '', { limit: args.limit }), null, 2);
            break;
        }
        case 'tavern_api': {
            const { callTavernApi } = await import('./tavern-api.js');
            const out = await callTavernApi(args.name || funcContent, args.args, { confirmToken: args.confirm_token || args.confirmToken });
            addLog('tavern_api', { name: out.name, risk: out.risk });
            result = '【' + out.name + '】' + out.desc + '\n' + out.result;
            break;
        }
        case 'swipe': {
            const ctx = getCtx();
            const sw = ctx.swipe;
            if (!sw) throw new Error('当前酒馆不支持 swipe 接口。');
            const floor = Number.isInteger(args.floor) ? args.floor : getLastMessageId();
            const action = String(args.action || '').toLowerCase();
            const msg = getChatMessages(floor)[0];
            if (action === 'state') { result = JSON.stringify(sw.state ? sw.state() : {}, null, 2); break; }
            if (action === 'show' || action === 'hide' || action === 'refresh') {
                const fn = sw[action];
                if (typeof fn !== 'function') throw new Error('当前酒馆不支持 swipe。' + action);
                await fn.call(sw, floor);
                result = '已' + action + '（第 ' + floor + ' 楼）';
                break;
            }
            if (!msg) throw new Error('楼层不存在: ' + floor);
            const list = Array.isArray(msg.raw?.swipes) ? msg.raw.swipes : [];
            const cur = typeof msg.raw?.swipe_id === 'number' ? msg.raw.swipe_id : 0;
            if (action === 'list' || action === 'read') {
                if (action === 'list') {
                    // 每条正文切到 800 字：必须带 text_truncated，否则 chars（全长）
                    // 和 text（前 800 字）并列出现，模型未必能推出"正文被切了"。
                    result = JSON.stringify({
                        floor, count: list.length, current: cur,
                        items: list.map((t, i) => {
                            const full = String(t || '');
                            return {
                                i, current: i === cur, chars: full.length,
                                text: full.length > 800 ? full.slice(0, 800) + '…（本条已截断，原文 ' + full.length + ' 字）' : full,
                                text_truncated: full.length > 800,
                            };
                        }),
                    }, null, 2);
                } else {
                    const idx = Number.isInteger(args.index) ? args.index : cur;
                    if (idx < 0 || idx >= list.length) throw new Error('版本号超出范围：这一楼共 ' + list.length + ' 个，编号从 0 开始');
                    result = '第 ' + idx + ' 个版本（共 ' + list.length + ' 个，当前显示第 ' + cur + ' 个）：\n' + String(list[idx] || '');
                }
                break;
            }
            if (action === 'switch') {
                const idx = Number(args.index);
                if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) throw new Error('版本号超出范围：这一楼共 ' + list.length + ' 个（从 0 数）');
                if (typeof sw.to !== 'function') throw new Error('当前酒馆不支持 swipe.to');
                // 照酒馆自己"点数字选版本"那条路走：swipe(event, direction, { forceMesId, forceSwipeId, source })。
                // forceSwipeId 指向已存在的分支 = 纯切换；生成只发生在 swipe_right/generate('swipe') 里，
                // 这里绝不会顺带生成一版（direction 只影响动画方向）。
                const dir = idx < cur ? 'left' : 'right';
                await sw.to.call(sw, null, dir, { source: 'swipe_picker', forceMesId: floor, forceSwipeId: idx });
                result = '已把第 ' + floor + ' 楼切到第 ' + idx + ' 个） ' + list.length + ' 个）';
                break;
            }
            if (action === 'add') {
                const text = args.text != null ? String(args.text) : '';
                if (!text) throw new Error('action=add 缺少 text（新版本正文）');
                const { libraryWrite } = await import('./library.js');
                result = await libraryWrite('chats/@current/' + floor, { swipe_add: text });
                break;
            }
            throw new Error('action 只能是 state/list/read/switch/add/show/hide/refresh');
        }
        case 'chat_var': {
            const ctx = getCtx();
            const vars = ctx.variables;
            if (!vars) throw new Error('当前酒馆不支持 variables 接口。');
            const scope = String(args.scope || 'local').toLowerCase() === 'global' ? 'global' : 'local';
            const bag = vars[scope];
            if (!bag) throw new Error('variables 不可用。' + scope);
            const action = String(args.action || 'get').toLowerCase();
            const name = String(args.name || '');
            let value = args.value;
            if (typeof value === 'string') {
                const t = value.trim();
                if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
                    try { value = JSON.parse(t); } catch { /* 当字符串 */ }
                } else if (t === 'true' || t === 'false') value = (t === 'true');
                else if (/^-?\d+(\.\d+)?$/.test(t)) value = Number(t);
            }
            if (action === 'list') {
                const dump = JSON.stringify({ scope, variables: bag.get ? await bag.get() : null }, null, 2);
                result = truncateForModel(dump, 6000).text;
                break;
            }
            if (!name) throw new Error('action=' + action + ' 缺少 name');
            if (action === 'get') { result = JSON.stringify({ scope, name, value: await bag.get(name) }, null, 2); break; }
            if (action === 'set') { await bag.set(name, value); result = '已设置 ' + scope + ' 变量 ' + name; break; }
            if (action === 'del') {
                const chk = checkConfirmToken(args.confirm_token || args.confirmToken);
        if (!chk || chk.ok !== true) throw new Error('删除变量需要用户确认，缺少有效的 confirm_token。');
                await bag.del(name); result = '已删除 ' + scope + ' 变量 ' + name; break;
            }
            if (action === 'inc') { result = '结果是 ' + JSON.stringify(await bag.inc(name, value == null ? 1 : Number(value))); break; }
            if (action === 'dec') { result = '结果是 ' + JSON.stringify(await bag.dec(name, value == null ? 1 : Number(value))); break; }
            if (action === 'add') { await bag.add(name, value); result = '已往 ' + scope + ' 里加了一项 ' + name + ' 里加了一项'; break; }
            throw new Error('action 只能是 get/list/set/del/inc/dec/add');
        }
        case 'count_tokens': {
            const ctx = getCtx();
            const text = args.text != null ? String(args.text) : String(funcContent || '');
            if (typeof ctx.getTokenCountAsync === 'function') {
                result = JSON.stringify({ chars: text.length, tokens: await ctx.getTokenCountAsync(text), tokenizer: typeof ctx.getTokenizerModel === 'function' ? ctx.getTokenizerModel() : null }, null, 2);
            } else if (typeof ctx.getTokenCount === 'function') {
                result = JSON.stringify({ chars: text.length, tokens: ctx.getTokenCount(text) }, null, 2);
            } else {
                throw new Error('当前酒馆不支持 token 计数接口');
            }
            break;
        }
        case 'run_slash': {
            const ctx = getCtx();
            const cmd = args.command != null ? String(args.command) : String(funcContent || '');
            if (!cmd.trim()) throw new Error('缺少 command，例如 /hide 3');
            const quiet = args.quiet === true || args.quiet === 'true';
            /* 酒馆的 executeSlashCommands 不保证回字符串：命令不存在 / 管道有错时它回的是**对象**
             * （`{error:…}` / `{pipe:…}`）。直接 `String(x)` 会得到 "[object Object]" ——
             * 实测（20:36）`/完全没有这个命令` 就是这样，模型拿到一串没有信息量的字，用户也看不出哪错了。
             * 所以这里按类型分：字符串原样，对象给 JSON，其它兜底 String。 */
            const 串结果 = (v) => {
                if (v == null) return '';
                if (typeof v === 'string') return v;
                try { return JSON.stringify(v); } catch { return String(v); }
            };
            if (quiet && typeof ctx.executeSlashCommandsWithOptions === 'function') {
                result = 串结果(await ctx.executeSlashCommandsWithOptions(cmd, { showOutput: false, quiet: true }));
            } else if (typeof ctx.executeSlashCommands === 'function') {
                result = 串结果(await ctx.executeSlashCommands(cmd));
            } else {
                throw new Error('当前酒馆不支持 executeSlashCommands');
            }
            addLog('run_slash', { cmd: cmd.slice(0, 80) });
            if (!result) result = '命令已执行，无输出';
            break;
        }
        case 'quiet_generate': {
            const ctx = getCtx();
            const prompt = args.prompt != null ? String(args.prompt) : String(funcContent || '');
            if (!prompt.trim()) throw new Error('缺少 prompt');
            addLog('quiet_generate（会调一次模型）', { chars: prompt.length });
            /* 2026-12-09：主分支实测"回来了但是空的"，而假模型那边**一次请求都没收到** ——
             * 也就是说酒馆的 generateQuietPrompt 静默中止了，我们却回了一句"生成已结束，无文本输出"，
             * 模型会以为"生成过了、只是没内容"，属于**假成功**。改成两步：
             *   ① 先走酒馆自己的静默生成（有角色卡、有上下文时最准）；
             *   ② 拿不到文本就用扩展自管的 Chat Completions 请求补一枪（主分支上这是唯一能用的路）；
             *   ③ 两条都没字，就**报错说清楚**走了哪两条、各自为什么没成 —— 不再假装"生成结束了"。 */
            let 说明 = '';
            let 文本 = '';
            if (typeof ctx.generateQuietPrompt === 'function') {
                try { 文本 = String(await ctx.generateQuietPrompt({ quietPrompt: prompt, quietName: args.system || '' }) ?? '').trim(); }
                catch (e) { 说明 = '酒馆静默生成报错：' + String((e && e.message) || e).slice(0, 160); }
            } else {
                说明 = '当前酒馆没有 generateQuietPrompt';
            }
            if (!文本) {
                try {
                    const snap = resolveGenerateSnapshot();
                    if (isOwnClientAvailable(snap)) {
                        const r = await postChatCompletion({
                            messages: [{ role: 'user', content: prompt }],
                            snapshot: snap,
                        });
                        const 补 = String((r && r.assistantText) || '').trim();
                        if (补) {
                            文本 = 补;
        说明 = (说明 ? 说明 + '；' : '') + '已用扩展自管请求补上';
                        } else {
                            说明 = (说明 ? 说明 + '；' : '') + '扩展自管请求也没吐字';
                        }
                    } else {
                        说明 = (说明 ? 说明 + '；' : '') + '当前主 API 不是 Chat Completions，扩展自管请求用不了';
                    }
                } catch (e) {
                    说明 = (说明 ? 说明 + '；' : '') + '扩展自管请求报错：' + String((e && e.message) || e).slice(0, 160);
                }
            }
            if (!文本) throw new Error('quiet_generate 没拿到文本（' + (说明 || '未知原因') + '）。');
            result = 文本 + (说明 && /补上/.test(说明) ? '\n（降级说明：' + 说明 + '）' : '');
            break;
        }
        case 'apply_regex': {
            const text = args.text != null ? String(args.text) : String(funcContent || '');
            // 空输入＝没跑正则。以前这里会安静地返回空字符串，模型收到 ""
            // 只能自己猜"大概是没变化吧" —— 又是一种假成功（08 工具矩阵在 Luker 上
            // 记成"返回空"的就是这一条：那次调用没带 text）。宁可明确报错。
            if (!text.trim()) {
                throw new Error('apply_regex 需要 text：要跑正则的那段文本必须显式给出来。'
                    + '当前 text 为空，等于没跑正则，不返回任何结果。');
            }
            // 两个分支各自怎么跑正则，收在 regex-io.js 一处。
            // 这里以前查的是顶层 ctx.applyRegex —— 但 Luker 把正则挂在 ctx.regex 命名空间下面，
            // 所以这个功能在 **Luker 上也是坏的**（一直报"这台酒馆没有 applyRegex"），不只是主分支。
            const out = await runRegex(text, args.placement);
            result = out.exact ? out.text : (out.note + '\n\n' + out.text);
            break;
        }
        case 'refresh_after_turn':
        case 'refresh_and_continue': {
            const isContinue = funcName === 'refresh_and_continue';
            const keepUi = args.keep_ui !== false;
            let note = '';
            if (isContinue) {
                note = String(args.note || args.instruction || '').trim();
                if (!note) throw new Error('refresh_and_continue 缺少 note。');
            }
            // **只挂标记，不在这里刷新**。生成中途 location.reload() 会把这一轮的输出掐断，
            // 真正刷新在整轮结束、会话落盘之后（见 generate.js 的 maybeReloadAfterTurn）。
            OFAI.pendingReload = {
                keepUi,
                continueWith: note,
                reason: args.reason ? String(args.reason) : '',
            };
            result = isContinue
                ? ('已安排在本轮输出结束且会话保存后刷新页面；'
                    + (keepUi ? '刷新后恢复当前界面状态；' : '刷新后使用酒馆默认界面；')
                    + '刷新后自动发送续接消息「' + note + '」。')
                : ('已安排在本轮结束后刷新。'
                    + (keepUi ? '刷新后恢复面板、展开状态和滚动位置。' : '刷新后界面按酒馆默认来。')
                    + '有后台子 Agent 或待发消息时延后刷新，原因写入日志。');
            break;
        }
        case 'get_chat_range': {
            const start = parseInt(args.start, 10) || 0;
            const end = parseInt(args.end, 10) || getLastMessageId();
            if (String(args.pattern || '').trim()) {
                const rangePath = 'chats/@current/' + start + '-' + end;
                const raw = await libraryRead(rangePath, args, execOpts);
                result = formatLibraryReadForModel(raw, rangePath, args);
                break;
            }
            const msgs = getChatMessages(start + '-' + end);
            result = msgs.map((m) => {
                const tag = m.role === 'user' ? '👤' : '🤖';
                const body = String(m.message ?? '');
                // 每条 500 字也要自己说：不然"总长没超 4000、但某一条被切"这一情形
                // 完全没有提示，模型会把半截正文当整条。
                // ⚠️ 以前这句是拼错的：「…正文500」+ '字，完整用 get_chat_floor floor= ' + 总字数 + ' 字，完整用…'，
                // 结果回给模型的是「五百字正文字，完整用 get_chat_floor floor= 1200 字，完整用 get_chat_floor floor=7）」
                // —— 缺左括号、同一句说两遍、还把总字数当成楼层号说了一次。
                const line = body.length > 500
                    ? body.substring(0, 500) + '…（本条已截断：显示前 500 字，共 ' + body.length + ' 字；floor=' + m.message_id + '）'
                    : body;
                return '#' + m.message_id + ' ' + tag + ' ' + m.name + ':\n' + line;
            }).join('\n\n---\n\n');
            result = truncateForModel(result, 4000).text;
            break;
        }
        case 'get_chat_floor': {
            const floor = parseInt(args.floor, 10);
            const msgs = getChatMessages(floor);
            if (msgs.length) {
                const m = msgs[0];
                const live = getFloorLiveBuffer(floor);
                /* 流式期间酒馆每来一个分片就把 `chat[N].mes` 整条重写一次，此刻读到的是半截正文。
                 * 与其在提示词里叮嘱"别中途读"，不如把事实当参数带出去：这一条正在生成。
                 * 平时一个字段都不加，返回体和以前逐字节一样。 */
                const 生成中 = floor === getLastMessageId() && await isTavernGeneratingNow();
                result = formatLibraryReadForModel({
                    type: 'chat_floor',
                    path: 'chats/@current/' + floor,
                    name: m.name,
                    content: String(live.text || ''),
                    ...(生成中 ? { generating: true, generatingChars: String(live.text || '').length } : {}),
                }, 'chats/@current/' + floor, args);
            } else {
                result = '聊天楼层不存在：floor=' + String(args.floor ?? '') + '。';
            }
            break;
        }
        case 'get_worldbook':
            result = await getWorldbookListing();
            break;
        case 'jump_declare': {
            // 先声明后引用：登记一批跳转胶囊，回话里带"每颗能不能落地"，
            // 让模型在写正文之前就知道该不该改路径（细节见 ui/jump/declare.js）。
            const M = await import('../ui/jump/declare.js');
            const r = await M.声明跳转(args.声明 || args.jumps || []);
            result = JSON.stringify(r, null, 1);
            break;
        }
        case 'library_ls':
            result = await libraryLs(args.path || args.dir || '', args, execOpts);
            break;
        case 'library_read': {
            const readPath = args.path || args.file || '';
            const raw = await libraryRead(readPath, args, execOpts);
            result = formatLibraryReadForModel(raw, readPath, args);
            break;
        }
        case 'library_write': {
            const writePath = args.path || args.file || '';
            let extra = {};
            if (args.attrs) {
                extra = typeof args.attrs === 'string' ? JSON.parse(tryRepairJson(args.attrs)) : args.attrs;
            }
            const hasContent = funcContent != null || args.content != null || extra.content != null;
            const payload = { ...args, ...extra };
            if (hasContent) payload.content = funcContent || args.content || extra.content;
            else delete payload.content;
            if (!execOpts.force && writePath && !shouldAutoApplyTarget(writePath)) {
                let oldContent = '';
                let readError = null;
                try {
                    const raw = await libraryRead(writePath, {}, execOpts);
                    oldContent = typeof raw === 'string' ? raw : JSON.stringify(raw);
                } catch (e) {
                    readError = e;
                    oldContent = '';
                }
                if (readError && payload.create !== true) {
                    // 只有"条目必须已存在"的这几类会在应用时硬失败（预设/世界书）。
                    // 别发一张假的「待应用」卡：现在就把原因给模型，让它补 create=true 重发。
                    const kind = parseLibraryPath(writePath)?.kind || '';
                    const needsExisting = kind === 'preset' || kind === 'preset_entry' || kind === 'worldbook' || kind === 'worldbook_entry';
                    if (needsExisting) throw readError;
                }
                result = '';
                editResult = {
                    name: 'library_write',
                    attrs: { ...args, target: writePath, path: writePath, attrsOnly: !hasContent, pack: payload },
                    content: hasContent ? String(payload.content) : '',
                    oldContent,
                    newFullContent: hasContent ? String(payload.content) : undefined,
                    pending: true,
                    result: pendingWriteHint(writePath) + (hasContent ? '' : '\n仅暂存属性变更，不覆盖正文；用户应用后按 pack 写入。'),
                };
                break;
            }
            result = await libraryWrite(writePath, payload, args, execOpts);
            break;
        }
        case 'ws_op': {
            // 只做参数拼装与校验，文件系统语义全在 persist.js / surfaces.js 里
            // （哪些路径算越界、删非空目录要不要 recursive、目录改名连带改子文件路径，
            //   都由存储层回答 —— 这里猜一次就是一次静默的错误操作）。
            const wsArgs = {
                op: args.op,
                path: args.path,
                to: args.to != null ? args.to : args.dest,
                recursive: args.recursive === true,
                overwrite: args.overwrite === true,
                workspace: args.workspace,
            };
            const wsOut = await libraryWsOp(wsArgs, execOpts);
            // ── 「自动应用」那道门（plan §B1）──────────────────────────────────
            // 未勾选自动应用时，wsOp 会**不执行**、改回一段 `pending:true` 的说明。
            // 这里必须把它认出来并转成挂起项（`editResult` + `pending:true`），否则：
            // ① 调用方只看到一个 `result` 字符串，那次操作**被静默丢掉**（既不执行也不挂起）；
            // ② 模型的返回里也没有"待用户确认"这件事实。
            // 结构操作原样挂起的形状与 library_write 一致，所以应用/丢弃走同一套界面，
            // 重放由 edits.js 的 applyPendingEdit 认 `type:'ws_op'` 那条分支处理。
            let wsParsed = null;
            try { wsParsed = JSON.parse(String(wsOut || '')); } catch { wsParsed = null; }
            if (wsParsed && wsParsed.pending === true) {
                editResult = {
                    name: 'ws_op',
                    type: 'ws_op',
                    attrs: wsArgs,
                    pending: true,
                    result: String(wsParsed.reason || '待用户确认。'),
                };
                break;
            }
            result = wsOut;
            break;
        }
        case 'preview_inject': {
            if (role === 'worker' && workerType === 'explore' && String(args.as || 'text').toLowerCase() === 'prompt') {
                throw new Error('explore 代理只能 preview_inject as=text');
            }
            let items = args.items;
            if (typeof items === 'string') {
                try { items = JSON.parse(items); } catch { items = JSON.parse(tryRepairJson(items)); }
            }
            if (!items && funcContent) {
                try { items = JSON.parse(funcContent); } catch { /* path-only */ }
            }
            result = await previewInject({ ...args, items: items || (args.path ? [{ path: args.path, mode: args.mode }] : []) });
            break;
        }
        case 'ask_user': {
            if (role === 'worker' && workerType === 'explore') {
                throw new Error('explore 代理不能使用 ask_user');
            }
            let questions = args.questions;
            if (typeof questions === 'string') {
                try { questions = JSON.parse(questions); } catch { questions = JSON.parse(tryRepairJson(funcContent || questions)); }
            }
            if (!questions && funcContent) {
                try { questions = JSON.parse(funcContent); } catch { questions = JSON.parse(tryRepairJson(funcContent)); }
            }
            const answered = await requestUserAnswers({ title: args.title || '', questions: questions || [] });
            if (answered.cancelled) {
                throw new Error(answered.error || '用户取消了问卷');
            }
            // sheet：每题的「字母 → 选项文字」对照，随结果留在对话历史里。
            // 用户经常不点选项而是在对话里说「我选 C」「选第二个」「那个其他的」，
            // 有了这张对照表，之后才能把用户的话对上号，而不是重新猜一遍。
            // summary：同一件事的可读实录，先说给模型听。
            result = JSON.stringify({
                summary: answered.summary,
                sheet: answered.sheet,
                answers: answered.answers,
                // 只回传「密钥名 + 成功/失败」，值本身在 ask.js 里就被消费掉了
                secrets: answered.secrets,
                confirm_token: answered.confirm_token,
            }, null, 2);
            break;
        }
        case 'secret': {
            const action = String(args.action || args.op || 'list').toLowerCase();
            const name = String(args.name || args.key || '').trim();
            const note = String(args.note || '').trim();
            if (action === 'list') {
                const { listSecretNames } = await import('./secrets.js');
                const names = await listSecretNames();
                result = JSON.stringify({
                    names,
                    count: names.length,
                }, null, 2);
                break;
            }
            if (action === 'delete') {
                if (!name) throw new Error('secret action=delete 需要 name');
                const asked = await requestUserAnswers({
                    title: '删除密钥',
                    questions: [{ id: 'ok', prompt: '确定要删除密钥「' + name + '」吗？', type: 'confirm' }],
                });
                if (asked.cancelled) throw new Error(asked.error || '用户已取消');
                const yes = asked.answers && asked.answers.ok === true;
                if (!yes) { result = JSON.stringify({ ok: false, name, note: '用户没有同意删除' }, null, 2); break; }
                const { deleteSecret } = await import('./secrets.js');
                await deleteSecret(name);
                result = JSON.stringify({ ok: true, name }, null, 2);
                break;
            }
            if (action === 'set') {
                if (!name) throw new Error('secret action=set 需要 name（密钥名）');
                const asked = await requestUserAnswers({
                    title: '填写密钥',
                    questions: [{
                        id: 'value',
                        type: 'secret',
                        name,
                        prompt: (note ? note + '\n' : '') + '请输入「' + name + '」的密钥值。密钥值不会发送给 AI。',
                    }],
                });
                if (asked.cancelled) throw new Error(asked.error || '用户取消了');
                const written = (asked.secrets || []).find((x) => x && x.name === name);
                result = JSON.stringify({
                    ok: !!(written && written.ok),
                    name,
                    error: written && written.error ? written.error : undefined,
                    note: '密钥值已保存到酒馆密钥库。',
                }, null, 2);
                break;
            }
            throw new Error('secret 的 action 只支持 list / set / delete，收到：' + action);
        }
        case 'get_character': {
            const info = await getCharacterInfo();
            result = info ? info.content : '无角色卡';
            break;
        }
        case 'list_chats': {
            const brief = await listCharacterChats();
            if (!brief.length) {
                result = '未找到其他聊天文件';
            } else {
                result = '找到 ' + brief.length + ' 个聊天文件：\n' + brief.map((chat, ci) => {
                    const label = chat.file_name || chat.fileName || ('聊天 ' + (ci + 1));
                    const count = chat.message_count || chat.chat_items;
                    // 数不出来就不写"（?条消息）"—— 那是拿假数据充数，看着像坏了
                    return (ci + 1) + '. ' + label + (count ? ' (' + count + '条消息)' : '');
                }).join('\n');
            }
            break;
        }
        case 'read_chat': {
            const fileName = args.file || args.name || '';
            if (!fileName) {
                result = '缺少 file（聊天文件名）';
                break;
            }
            const brief = await listCharacterChats();
            const target = brief.find((c) => {
                const fn = c.file_name || c.fileName || '';
                return fn === fileName || fn.includes(fileName);
            });
            if (!target) {
        result = '未找到名为 "' + fileName + '" 的聊天文件。';
                break;
            }
            const detail = await readCharacterChat(target.file_name || target.fileName);
            const totalMsgs = Array.isArray(detail) ? detail.length : 0;
            const shownMsgs = Math.min(50, totalMsgs);
            // total 必须传进去：不传就判断不出"条数被切过"，模型会把前 50 条当成全部。
            // 每条超过 300 字时 formatChatLines 会自己在条末标「本条已截断，原文 N 字」。
            const body = formatChatLines(detail, 50, 300, { total: totalMsgs }) || '读取聊天文件失败';
            result = '聊天文件共 ' + totalMsgs + ' 条消息，返回前 ' + shownMsgs + ' 条'
                + (shownMsgs < totalMsgs ? '（还有 ' + (totalMsgs - shownMsgs) + ' 条未返回）' : '')
                + (totalMsgs === 0 ? '（无消息）' : '')
                + '。\n' + body;
            break;
        }
        case 'str_replace':
        case 'insert':
        case 'write':
        case 'delete_floor':
        case 'edit_floor':
        case 'edit_lines':
        case 'ofai_append':
        case 'ofai_delete':
        case 'ofai_replace':
        case 'ofai_replace_regex':
        case 'ofai_edit_line':
        case 'ofai_delete_range':
            editResult = await executeEditTool(funcName, args, funcContent, execOpts);
            break;
        case 'inspect_env':
            result = await inspectEnv();
            break;
        case 'library_grep':
            result = await libraryGrep({
                path: args.path || '',
                pattern: args.pattern != null ? args.pattern : args.q,
                max_hits: args.max_hits || args.maxHits,
                glob: args.glob,
            }, execOpts);
            break;
        case 'wait':
            result = JSON.stringify(await toolWait(args, { abortSignal: execOpts.abortSignal || OFAI.currentAbort?.signal }), null, 2);
            break;
        case 'watch':
            result = JSON.stringify(toolWatch(args), null, 2);
            break;
        case 'todo_write':
            result = applyTodoWrite(args.todos || funcContent, args.merge !== false && args.merge !== 'false');
            break;
        case 'todo_read':
            result = JSON.stringify({ todos: OFAI.todos || [] }, null, 2);
            break;
        case 'fetch_url':
            result = await fetchUrl(args, { signal: 停止信号 });
            break;
        case 'search':
            result = await runSearch(args, { signal: 停止信号 });
            break;
        case 'copy': {
            result = await runCopyCalls(args, execOpts);
            break;
        }
        case 'batch': {
            result = await runBatchCalls(args, execOpts);
            break;
        }
        case 'run_script': {
            const wrapped = await withExportIntercept(
                () => runScript({ ...args, code: args.code || funcContent }, { signal: execOpts.abortSignal || OFAI.currentAbort?.signal }),
                { local: wantsLocalDownload(args) },
            );
            result = attachWorkspaceExports(wrapped.value, wrapped.files);
            break;
        }
        case 'inspect_ui':
            result = inspectUi();
            break;
        case 'invoke': {
            const local = isBrowserDownloadAction(args) || wantsLocalDownload(args);
            const wrapped = await withExportIntercept(
                () => invokeAction(args),
                { local, waitMs: local ? 0 : 600 },
            );
            result = attachWorkspaceExports(wrapped.value, wrapped.files);
            break;
        }
        case 'lock_sink':
            result = JSON.stringify({ ok: true, lock: await lockSink(args.target), locks: listLocks() }, null, 2);
            break;
        case 'unlock_sink':
            unlockSink(args.target);
            result = JSON.stringify({ ok: true, locks: listLocks() }, null, 2);
            break;
        case 'begin_text_edit':
            result = JSON.stringify(await beginTextEdit(args.target), null, 2);
            break;
        case 'end_text_edit': {
            const active = OFAI.activeTextEdit;
            const target = active?.target || '';
            const persist = !!execOpts.force || !target || shouldAutoApplyTarget(target);
            const ended = await endTextEdit({ persist });
            if (ended?.before != null && ended.after != null) {
                if (!persist) {
                    const pendingTarget = String(ended.target || '');
                    const pendingFloor = /^chats\//i.test(pendingTarget) ? parseFloorValue(pendingTarget.split('/').pop()) : NaN;
                    editResult = {
                        name: 'end_text_edit',
                        attrs: { target: ended.target },
                        content: ended.after,
                        oldContent: ended.before,
                        newFullContent: ended.after,
                        pending: true,
                        result: pendingWriteHint(ended.target),
                        ...(!Number.isNaN(pendingFloor) ? { chatBinding: captureChatBinding([pendingFloor]) } : {}),
                    };
                    break;
                }
                const parsedFloor = parseFloorValue(String(ended.target || '').split('/').pop());
                if (!Number.isNaN(parsedFloor)) {
                    pushUndo({
                        floorId: parsedFloor,
                        oldContent: ended.before,
                        newContent: ended.after,
                        action: 'edit',
                        expectedAfter: ended.after,
                        target: ended.target,
                    });
                }
            }
            result = JSON.stringify(ended, null, 2);
            break;
        }
        case 'prepare_reload':
            result = JSON.stringify(await prepareReload(), null, 2);
            break;
        case 'recall':
            result = await runRecall(args, execOpts);
            break;
        // ── DeepSeek 应用 API 一族（搜索/抓取/OCR/语音转文字/文件解析）──────────
        case 'ds_search': {
            const r = await dsSearch(dsKey(), {
                query: args.query || args.q,
                count: args.count != null ? args.count : 8,
                needContent: args.need_content === true || args.needContent === true,
                oriQuestion: args.ori_question || args.oriQuestion || '',
                signal: toolAbortSignal(停止信号, 30000),
            });
            result = formatSearchForModel(r);
            break;
        }
        case 'ds_fetch': {
            const r = await dsFetch(dsKey(), { url: args.url, signal: toolAbortSignal(停止信号, 30000) });
            // 正文动辄几万字，按插件既有做法落盘再给预览，模型要细读就自己读文件
            const path = 'ws/cache/dsfetch-' + Date.now().toString(36) + '.md';
            if (工具工作区(execOpts)) {
                await writeWorkspaceFile(工具工作区(execOpts), path, '# ' + r.title + '\n\n' + r.content, 'text/markdown');
                result = JSON.stringify({
                    path,
                    title: r.title,
                    chars: r.content.length,
                    preview: r.content.slice(0, 1200),
                }, null, 2);
            } else {
                // 没有工作区就别硬落盘：直接把正文给出去，截断处写清楚
                result = '# ' + r.title + '\n\n' + r.content.slice(0, 12000)
                    + (r.content.length > 12000 ? '\n\n…（正文共 ' + r.content.length + ' 字符，显示前 12000 字符；未打开工作区，全文未保存。）' : '');
            }
            break;
        }
        case 'ds_ocr': {
            const f = await workspaceBlobOf(args.path, execOpts);
            const r = await dsOcr(dsKey(), { blob: f.blob, filename: f.name, purpose: args.purpose || 'text_recognition', signal: toolAbortSignal(停止信号, 120000) });
            const full = formatOcrForModel(r);
            // 上游可能返回很长/很多页。不再静默 slice(0,12000)：全文落工作区，回执带真实路径和完整总量，
            // 同时把全文交回（是否超出模型窗口由发送层显式预算处理，不在工具里无提示丢后半本）。
            const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '-' + Date.now().toString(36);
            const sid = String(r.id || 'ocr').replace(/[^\w-]+/g, '_').slice(-48) || 'ocr';
            const rel = '.ofai/derived/ocr/' + stamp + '-' + sid + '.txt';
            const wr = await writeWorkspaceFile(工具工作区(execOpts), rel, full, 'text/plain');
            result = 'OCR 全文已保存：ws/' + String(wr?.path || rel) + '（' + full.length + ' 字符，' + r.pageCount + ' 页）\n\n' + full;
            break;
        }
        case 'ds_upload_file': {
            const f = await workspaceBlobOf(args.path, execOpts);
            const r = await dsUploadFile(dsKey(), { blob: f.blob, filename: f.name, purpose: args.purpose || 'text_recognition', signal: toolAbortSignal(停止信号, 60000) });
            result = JSON.stringify({
                file_id: r.id,
                purpose: r.purpose,
                bytes: r.bytes,
            }, null, 2);
            break;
        }
        case 'ds_ask_file': {
            // DeepSeek官方文档：Flat file_id块只在DeepSeek deepseek-flash的Chat Completions里引用。
            // 此工具直接请求配置密钥对应的官方DS端点，不把该形状注入当前任意聊天接口。
            const r = await dsAskFile(dsKey(), { fileIds: args.file_ids, question: args.question, signal: toolAbortSignal(停止信号, 180000) });
            result = JSON.stringify({ answer: r.text, model: r.model, ...(r.usage ? { usage: r.usage } : {}) }, null, 2);
            break;
        }
        case 'ds_transcribe': {
            const f = await workspaceBlobOf(args.path, execOpts);
            // 官方ASR硬约束：16bit PCM WAV或Ogg Opus，WAV采样率8000/16000/22050/24000/32000/44100/48000，
            // mono或stereo（stereo只识别左声道），≤8MiB、≤120秒。采样率/时长由调用者明确，不偷偷截短或降采样。
            const rate = args.sample_rate == null || args.sample_rate === '' ? 16000 : Number(args.sample_rate);
            if (!ASR_SAMPLE_RATES.includes(rate)) throw new Error('sample_rate=' + args.sample_rate + ' 不受DeepSeek ASR支持；官方WAV采样率：' + ASR_SAMPLE_RATES.join(' / '));
            let audioBlob = f.blob;
            let converted = null;
            try {
                converted = await prepareSpeechAudio(f.blob, { start: args.start, duration: args.duration, maxDuration: 120, maxBytes: 8 * 1024 * 1024, sampleRate: rate, channels: 1 });
                audioBlob = converted.blob;
            } catch (e) {
                const originalOk = /(\.wav|\.ogg|\.opus)$/i.test(f.name) && /^audio\/(wav|wave|x-wav|ogg|opus)/i.test(f.mime) && f.blob.size <= 8 * 1024 * 1024;
                const explicitQuality = args.sample_rate != null && args.sample_rate !== '';
                if (!originalOk || explicitQuality || e?.code === 'OFAI_AUDIO_RANGE' || e?.code === 'OFAI_AUDIO_BYTES' || /^(start|duration|sample_rate)[=\s]/.test(String(e?.message || ''))) throw e;
            }
            const r = await dsAsr(dsKey(), { blob: audioBlob, filename: converted ? 'audio.wav' : f.name, signal: toolAbortSignal(停止信号, 60000) });
            result = JSON.stringify({ text: r.text, duration_ms: converted ? Math.round(converted.duration * 1000) : r.durationMs,
                ...(converted ? { converted: { format: 'wav', sample_rate: converted.sampleRate, channels: converted.channels, start: converted.start, end: converted.end, duration: converted.duration, total_duration: converted.totalDuration } } : {}) }, null, 2);
            break;
        }
        case 'read_image': {
            const got = await readImageForModel(工具工作区(execOpts), args.path, { allowImage: OFAI.settings.imageSendPathOnly !== true, maxEdge: args.max_edge, format: args.format, detail: args.detail, quality: args.quality });
            result = got.result;
            mediaParts = got.mediaParts;
            break;
        }
        case 'read_video_frame': {
            const got = await readVideoFrameForModel(工具工作区(execOpts), args.path, args, { allowImage: OFAI.settings.imageSendPathOnly !== true });
            result = got.result;
            mediaParts = got.mediaParts;
            break;
        }
        case 'listen_audio': {
            const got = await listenAudioForModel(工具工作区(execOpts), args.path, args);
            result = got.result;
            mediaParts = got.mediaParts;
            break;
        }
        default:
            /* 只报告调用名缺失或不认识，不追加操作建议。 */
            result = (funcName == null || String(funcName).trim() === '')
                ? '调用作废：没有提供工具名。'
                : '未知函数: ' + String(funcName).slice(0, 60);
    }

    // 工具结果只报告实际发生的事。回读、自审、如何收尾属于常驻操作纪律（prompt.js），
    // 不追加到成功结果里：这里每多一句，都会随历史在后续每个模型回合重发，还会污染副本/锁等非正文操作。
    if (editResult) return editResult;
    return { name: funcName, attrs: args, result, ...(mediaParts.length ? { mediaParts } : {}) };
}

export async function executeCodexActions(actions) {
    const results = [];
    const forceOpts = { role: 'main', force: true };
    // 挂起的编辑要**重放**，不能拿挂起那一刻的整份快照覆盖现场 ——
    // 同一 target 上多条挂起各自攥着一份"原文 + 自己那一处"，整份覆盖会互相盖掉，
    // 只有最后一条能活下来，而每条都报 applied（静默丢数据）。
    // 重放之后第 2 条在"第 1 条刚写完的现场"上重算，N 条按顺序全部落地；
    // 现场对不上时被调方抛错 → 这里包成 status:'failed'，界面/记账跟着真实结果走。
    const replay = async (a, fallbackType) => {
        const ok = await applyPendingEdit(a);
        if (!ok) {
            throw new Error('待确认的 ' + (a.type || fallbackType) + ' 没有可重放的原始操作'
                + '（attrs 缺少旧串和新串）。本次未覆盖当前内容，需重新发起修改。');
        }
        return true;
    };
    // 有明确 undo 记录的落盘路径（edit / append / insert / delete）也要让账目跟着真实结果：
    // 只有 pushUndo 真的返回了条目，才把它算成 applied。
    const pushAndCheck = (entry, what) => {
        const rec = pushUndo(entry);
        if (!rec) throw new Error(what + '：撤销记录没有建立（incomplete），按未应用处理。');
        return rec;
    };
    // 被调方**自己**说"没真正写成"时，不许算 applied。三种信号都是它返回对象上的字段：
    // pending=还挂着等用户确认、error=它报错了、incomplete=它说写入不完整。
    // 以前这几个 case 把返回值直接丢掉、无条件 push status:'applied'，于是界面上全是"已应用"。
    const assertApplied = (r, what) => {
        if (!r || typeof r !== 'object') return true;
        if (r.pending) throw new Error(what + '：等待用户确认，尚未写入。');
        if (r.error) throw new Error(what + '：' + String(r.error));
        if (r.incomplete) throw new Error(what + '：工具报告写入不完整，记为未应用。');
        return true;
    };
    // 写完**回读**一次再报成功：只凭"调用没抛错"就报 applied，正是那批"无证据的成功"的来源。
    // 楼层正文是同步可读的（getChatMessages），所以这一步不花网络、没有额外代价。
    const verifyFloorContent = (floor, expect, what) => {
        const after = getChatMessages(floor);
        const got = after.length ? after[0].message : null;
        if (got !== expect) {
            throw new Error(what + '：回读校验失败（楼层 ' + floor + '，期望 ' + String(expect == null ? '' : expect).length
                + ' 字，实际 ' + (got == null ? '该楼层读取失败' : String(got).length + ' 字') + '），按未应用处理。');
        }
        return true;
    };
    for (const a of actions) {
        try {
            addLog('执行操作: ' + a.type, a.attrs);
            switch (a.type) {
                case 'write':
                case 'str_replace':
                case 'insert_text':
                    await replay(a, 'write');
                    results.push({ type: a.type, status: 'applied' });
                    break;
                case 'library_write':
                case 'end_text_edit': {
                    // 这两类的挂起负载已经是"要怎么写"本身（library_write 的 pack 里带着 content；
                    // end_text_edit 的 content 就是全文），不是"当时的整份覆盖"，所以原路处理。
                    // 但必须**读它的返回值**：它可能回"仍待确认"或"报错"，那就不算 applied。
                    const r = await applyCommittedText(a);
                    assertApplied(r, a.type);
                    results.push({ type: a.type, status: 'applied' });
                    break;
                }
                case 'delete_floor': {
                    // 和编辑一样走绑定校验后的重放，不能直接 force 删除当前聊天的同号楼层。
                    await replay(a, 'delete_floor');
                    results.push({ type: 'delete_floor', status: 'applied' });
                    break;
                }
                case 'edit_lines':
                    // edit_lines 必须**永远**走重放。它的 "用行号改某几行" 语义和"整份覆盖"完全不同，
                    // 以前它和 edit_floor 挤在同一个 case 里，被下面那条 `a.attrs.floor != null`
                    // 的快照分支吃掉了 —— 于是两条 edit_lines 挂起后，后一条把前一条整份盖掉。
                    await replay(a, 'edit_lines');
                    results.push({ type: a.type, status: 'applied' });
                    break;
                case 'edit':
                case 'edit_floor': {
                    if (a.pending) {
                        await replay(a, a.type);
                        results.push({ type: a.type, status: 'applied' });
                        break;
                    }
                    if (a.attrs?.target && a.attrs.floor == null) {
                        await replay(a, 'edit');
                        results.push({ type: a.type, status: 'applied' });
                        break;
                    }
                    const floor = parseFloorValue(a.attrs.floor);
                    if (Number.isNaN(floor)) throw new Error('无效楼层: ' + a.attrs.floor);
                    const msgs = getChatMessages(floor);
                    if (!msgs.length) throw new Error('楼层' + floor + '不存在');
                    // 这条分支是"整份写"语义（edit_floor / ofai 的整段覆盖）：保留原行为。
                    const full = a.newFullContent != null ? a.newFullContent : a.content;
                    a.oldContent = msgs[0].message;
                    a.newFullContent = full;
                    pushAndCheck({ floorId: floor, oldContent: msgs[0].message, newContent: full, action: 'edit' }, 'edit');
                    await setChatMessages([{ message_id: floor, message: full }], { refresh: 'affected' });
                    verifyFloorContent(floor, full, a.type);
                    results.push({ type: a.type, floor, status: 'applied' });
                    break;
                }
                case 'append': {
                    if (a.pending) {
                        await replay(a, 'append');
                        results.push({ type: 'append', status: 'applied' });
                        break;
                    }
                    const floor = parseFloorValue(a.attrs.floor);
                    if (Number.isNaN(floor)) throw new Error('无效楼层: ' + a.attrs.floor);
                    const msgs = getChatMessages(floor);
                    if (!msgs.length) throw new Error('楼层' + floor + '不存在');
                    const newContent = a.newFullContent != null ? a.newFullContent : (msgs[0].message + '\n' + a.content);
                    a.oldContent = msgs[0].message;
                    a.newFullContent = newContent;
                    pushAndCheck({ floorId: floor, oldContent: msgs[0].message, newContent, action: 'append' }, 'append');
                    await setChatMessages([{ message_id: floor, message: newContent }], { refresh: 'affected' });
                    verifyFloorContent(floor, newContent, 'append');
                    results.push({ type: 'append', floor, status: 'applied' });
                    break;
                }
                case 'insert': {
                    if (a.attrs?.target || (a.attrs?.floor != null && a.attrs?.after == null && a.newFullContent != null)) {
                        await replay(a, 'insert');
                        results.push({ type: 'insert', status: 'applied' });
                        break;
                    }
                    const after = parseFloorValue(a.attrs.after);
                    const role = a.attrs.role || 'assistant';
                    const insertBefore = Number.isNaN(after) ? 'end' : after + 1;
                    const lastIdBefore = getLastMessageId();
                    await createChatMessages([{ role, message: a.content }], { insert_before: insertBefore });
                    const lastIdAfterInsert = getLastMessageId();
                    // 回读：楼层数没增加就说明这次插入没生效（createChatMessages 有几条"没写成但不抛错"的路）。
                    if (lastIdAfterInsert <= lastIdBefore) {
                        throw new Error('insert：回读显示楼层数未增加，记为未应用。');
                    }
                    pushAndCheck({
                        floorId: insertBefore,
                        oldContent: null,
                        newContent: a.content,
                        action: 'insert',
                        insertRole: role,
                        insertName: '',
                        lastIdBefore,
                        actualMessageId: lastIdAfterInsert,
                    }, 'insert');
                    results.push({ type: 'insert', after, status: 'applied' });
                    break;
                }
                case 'delete': {
                    // ofai_delete 的待确认项。与 delete_floor 共用同一套聊天绑定与重放。
                    await replay(a, 'delete');
                    results.push({ type: 'delete', status: 'applied' });
                    break;
                }
                case 'replace':
                    await replay(a, 'replace');
                    results.push({ type: 'replace', status: 'applied' });
                    break;
                case 'replace_regex':
                    await replay(a, 'replace_regex');
                    results.push({ type: 'replace_regex', status: 'applied' });
                    break;
                case 'edit_line':
                    await replay(a, 'edit_line');
                    results.push({ type: 'edit_line', status: 'applied' });
                    break;
                case 'delete_range':
                    await replay(a, 'delete_range');
                    results.push({ type: 'delete_range', status: 'applied' });
                    break;

                case 'find': {
                    const findStr = a.attrs.find || a.content || '';
                    const lastId = getLastMessageId();
                    const found = [];
                    for (let f = 0; f <= lastId; f++) {
                        const msgs = getChatMessages(f);
                        if (msgs.length && msgs[0].message.includes(findStr)) {
                            found.push('#' + f + ' (' + msgs[0].name + ')');
                        }
                    }
                    addLog('查找结果', { find: findStr, count: found.length, floors: found.join(', ') });
                    results.push({ type: 'find', count: found.length, status: 'applied' });
                    break;
                }
                default:
                    addLog('未知操作类型: ' + a.type);
            }
        } catch (e) {
            addLog('操作执行失败: ' + a.type, e.message);
            results.push({ type: a.type, status: 'failed', error: e.message });
        }
    }
    return results;
}

function isParallelRead(call) {
    if (call.name === 'preview_inject') {
        return String(call.args?.as || 'text').toLowerCase() !== 'prompt';
    }
    return PARALLEL_READ.has(call.name);
}

// 单个工具超过这个耗时就在插件日志里点名，并把耗时记进 perf 统计。
// 「工具正在运行中」卡几分钟时，必须能一眼看出是哪个工具、等了多久。
const SLOW_TOOL_MS = 3000;

function briefArgs(args) {
    try {
        const s = JSON.stringify(args || {});
        if (s == null) return '';
        return s.length > 200 ? s.slice(0, 200) + '…' : s;
    } catch { return '(无法序列化)'; }
}

function noteSlowTool(call, ms, startedAt) {
    if (!(ms >= SLOW_TOOL_MS)) return;
    const secs = Math.round(ms / 100) / 10;
    let when = '';
    try { when = new Date(startedAt).toLocaleTimeString(); } catch { when = ''; }
    try {
        addLog('工具耗时 ' + secs + 's: ' + call.name + (when ? '（' + when + ' 开始）' : ''), {
            args: briefArgs(call.args),
        });
    } catch { /* 记日志失败不影响工具本身 */ }
}

async function runOneNativeCall(call, execOpts) {
    // 最后一道闸：真正落地之前再问一句"还继续吗"。
    // 上一层的循环已经查过，但这里离"写文件"只有一步 —— 抽取/编码/读盘这些 await 之后，
    // 用户可能刚好按了停止。检查成本是一次布尔读，代价远小于"停了还在写盘"。
    if (execOpts && execOpts.abortSignal && execOpts.abortSignal.aborted) {
        return { name: call.name, attrs: call.args, error: '已停止，未执行', aborted: true };
    }
    addLog('执行原生函数调用: ' + call.name, call.args);
    let funcContent = '';
    if (call.name === 'str_replace' && call.args.new_string != null) funcContent = String(call.args.new_string);
    else if (call.args.content != null) funcContent = String(call.args.content);
    else if (call.args.edits != null) funcContent = typeof call.args.edits === 'string' ? call.args.edits : JSON.stringify(call.args.edits);
    else if (call.args.prompt != null) funcContent = String(call.args.prompt);
    else if (call.args.questions != null) funcContent = typeof call.args.questions === 'string' ? call.args.questions : JSON.stringify(call.args.questions);
    else if (call.args.items != null) funcContent = typeof call.args.items === 'string' ? call.args.items : JSON.stringify(call.args.items);
    else if (call.args.code != null) funcContent = String(call.args.code);
    else if (call.args.todos != null) funcContent = typeof call.args.todos === 'string' ? call.args.todos : JSON.stringify(call.args.todos);
    const t = perfStart('tool:' + call.name);
    const startedAt = Date.now();
    try {
        const out = await executeFunctionCall(call.name, call.args, funcContent, execOpts);
        noteSlowTool(call, t.end({ ok: true }), startedAt);
        return out;
    } catch (e) {
        noteSlowTool(call, t.end({ ok: false }), startedAt);
        throw e;
    }
}

/**
 * 按顺序执行一批工具调用，**并且认停止**。
 *
 * 原来的写法是"一个 for 循环跑到底"：用户按了停止，正在等的那个请求确实被撤掉了，
 * 但已经解析出来的这批调用照样一条条往下跑 —— 读文件无所谓，写文件就是真写进去了，
 * 用户看到的是"我明明按了停止，工作区文件却变了"。
 *
 * 现在的规矩（和 DeepSeek harness 的 tool-call scheduler 一致）：
 *   · 还没派发的调用**一律不派发**；
 *   · 但要在结果里给它们**补一条"没执行"的记录** —— 历史上 tool 调用与结果必须配对，
 *     缺一条的话，模型下一轮会看到"某个调用没有结果"，然后自己脑补一个结论；
 *   · 已经在跑的（并行只读那组）让它自己跑完，结果照收，不半路丢。
 */
export async function handleNativeToolCalls(calls, execOpts) {
    const results = new Array(calls.length);
    const signal = execOpts && execOpts.abortSignal;
    // 用户按了停止导致的中断，要记成"已停止"而不是"失败"（那张卡是用户自己叫停的）。
    const failureOf = (call, e) => (signal && signal.aborted
        ? { name: call.name, attrs: call.args, error: '已停止', aborted: true }
        : { name: call.name, attrs: call.args, error: (e && e.message) || String(e) });
    const fillSkipped = (from) => {
        for (let k = from; k < calls.length; k++) {
            results[k] = { name: calls[k].name, attrs: calls[k].args, error: '已停止，未执行', aborted: true };
        }
    };
    let i = 0;
    while (i < calls.length) {
        if (signal && signal.aborted) {
            fillSkipped(i);
            addLog('已停止：剩下 ' + (calls.length - i) + ' 个工具调用没有执行');
            break;
        }
        if (isParallelRead(calls[i])) {
            let j = i;
            while (j < calls.length && isParallelRead(calls[j])) j++;
            const slice = calls.slice(i, j);
            const part = await Promise.all(slice.map(async (call) => {
                try {
                    return await runOneNativeCall(call, execOpts);
                } catch (e) {
                    if (!(signal && signal.aborted)) addLog('原生函数调用失败: ' + call.name, e.message);
                    return failureOf(call, e);
                }
            }));
            part.forEach((r, k) => { results[i + k] = r; });
            i = j;
        } else {
            try {
                results[i] = await runOneNativeCall(calls[i], execOpts);
            } catch (e) {
                if (!(signal && signal.aborted)) addLog('原生函数调用失败: ' + calls[i].name, e.message);
                results[i] = failureOf(calls[i], e);
            }
            i++;
        }
    }
    return results;
}

export async function handleFunctionCalls(text, execOpts) {
    const { parseAttrs, stripThinkingTags } = await import('../ui/dom.js');
    const cleanText = stripThinkingTags(text);
    const matchedPositions = [];
    const calls = [];
    const funcContentRe = /<ofai_func\s+name="(\w+)"([^>]*)>([\s\S]*?)<\/ofai_func>/g;
    let m;
    while ((m = funcContentRe.exec(cleanText)) !== null) {
        matchedPositions.push({ start: m.index, end: m.index + m[0].length });
        const attrs = parseAttrs(m[2]);
        const name = m[1];
        const body = m[3].trim();
        if (body && attrs.content == null) attrs.content = body;
        if (body && name === 'str_replace' && attrs.new_string == null) attrs.new_string = body;
        if (body && name === 'edit_lines' && attrs.edits == null) attrs.edits = body;
        if (body && name === 'run_script' && attrs.code == null) attrs.code = body;
        calls.push({ id: 'xml_' + calls.length, name, args: attrs });
    }
    const funcRe = /<ofai_func\s+name="(\w+)"([^>/]*)\/>/g;
    while ((m = funcRe.exec(cleanText)) !== null) {
        if (matchedPositions.some((pos) => m.index >= pos.start && m.index < pos.end)) continue;
        calls.push({ id: 'xml_' + calls.length, name: m[1], args: parseAttrs(m[2]) });
    }
    return handleNativeToolCalls(calls, execOpts);
}


/* ─────────────── DeepSeek 应用 API 的小适配（本文件内部用） ─────────────── */

/**
 * 取 DeepSeek key。
 *
 * 为什么不复用当前连接配置里的 key：酒馆把各渠道的 key 存在服务端密钥库里，
 * 前端拿不到明文（实测 chatCompletionSettings 里只有 proxy_password），
 * 而这几个接口是浏览器直连 api.deepseek.com 的（它回显 Origin、允许 authorization 头）。
 * 所以必须由用户单独填一份。
 */
function dsKey() {
    const k = getDeepSeekKey();
    if (!k) throw new Error('缺少 DeepSeek 密钥。由用户在「联网与工具」的「DeepSeek 搜索与语音」中配置密钥。');
    return k;
}

/** 把工作区里的一个文件取成 Blob，供上传类接口使用。 */
async function workspaceBlobOf(path, execOpts) {
    const p = String(path || '').trim();
    if (!p) throw new Error('缺少 path');
    const rec = await readWorkspaceFile(工具工作区(execOpts), p);
    if (!rec) throw new Error('工作区文件不存在：' + p);
    let blob = rec.blob || null;
    if (!blob && rec.text != null) blob = new Blob([rec.text], { type: rec.mime || 'text/plain' });
    if (!blob) throw new Error('文件正文不可读取：' + p);
    return { blob, name: p.split('/').pop() || 'file', mime: rec.mime || '' };
}
