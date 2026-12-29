import { copyProtocolMessage } from './api.js';
import { userMessageContent } from './attach.js';
import { getLastMessageId } from './chat-ops.js';
import { currentPresetName } from './library.js';
import { getCtx, isVisibleUserMsg, OFAI } from './state.js';
import { projectHistory } from './compact-surface.js';
import { getCapabilities } from './env.js';
import { agentRosterText } from './recommended-agents.js';
import { collabFileName, collabPreferenceEvalForPrompt } from './collab-preference.js';

const READ_TOOLS = [
    'get_chat_range', 'get_chat_floor', 'get_worldbook', 'get_character',
    'list_chats', 'read_chat', 'library_ls', 'library_read', 'library_grep',
    'preview_inject', 'inspect_env', 'inspect_ui', 'todo_read', 'fetch_url', 'search', 'list_devices', 'read_image', 'listen_audio',
    // 酒馆能力总闸 + 常用小工具
    'tavern_api_list', 'count_tokens', 'apply_regex',
];
const WRITE_TOOLS = [
    'str_replace', 'insert', 'write', 'delete_floor', 'copy',
    'lock_sink', 'unlock_sink', 'begin_text_edit', 'end_text_edit',
    // 酒馆原生能力（改东西 / 花 token 的那批）
    'tavern_api', 'swipe', 'chat_var', 'run_slash', 'quiet_generate', 'multi_device_edit',
];
const LIBRARY_WRITE = ['library_write', 'ws_op'];
// 批量执行：一次请求跑多个工具，整批一个撤销组（用来代替“为了批量去跑脚本”）。
const BATCH_TOOLS = ['batch'];
const ASK_TOOLS = ['ask_user'];
const SECRET_TOOLS = ['secret'];
const SCHED_TOOLS = ['wait', 'watch', 'todo_write'];
const NET_TOOLS = ['run_script'];
const UI_TOOLS = ['invoke', 'prepare_reload', 'refresh_after_turn', 'refresh_and_continue'];
const FLOOR_READ = ['get_chat_range', 'get_chat_floor', 'library_ls', 'library_read', 'library_grep', 'inspect_env', 'tavern_api_list', 'count_tokens', 'apply_regex'];

const FAKE_TOOL_CLAIM_RE = /已用工具|handle\s*已返回|task\s*完成|函数调用结果|<ofai_func\b[\s\S]{0,240}?(?:完成|已返回|已调用)/i;

export const TOOL_SETS = {
    read: READ_TOOLS,
    write: WRITE_TOOLS,
    libraryWrite: LIBRARY_WRITE,
    ask: ASK_TOOLS,
    secret: SECRET_TOOLS,
    floorRead: FLOOR_READ,
    extraWrite: [...SCHED_TOOLS, ...NET_TOOLS, ...UI_TOOLS, ...BATCH_TOOLS, 'read_video_frame'],
    // recall 只给主对话：它读的是 OFAI.convHistory（主对话自己的记录）。
    // 代理有各自独立的 convHistory，这里没有 handle 能定位，所以不塞进 read 那几组。
    // DeepSeek 应用 API 一族（搜索 / 抓取 / OCR / 语音转文字 / 文件解析）。
    // key 由用户单独填，没填时工具会自己报"没配 key"，不影响其它工具。
    all: ['recall', 'jump_declare', ...READ_TOOLS, ...WRITE_TOOLS, ...LIBRARY_WRITE, ...BATCH_TOOLS, ...ASK_TOOLS, ...SECRET_TOOLS, ...SCHED_TOOLS, ...NET_TOOLS, ...UI_TOOLS, 'read_video_frame',
    'ds_search', 'ds_fetch', 'ds_ocr', 'ds_upload_file', 'ds_ask_file', 'ds_transcribe'],
};

function workspaceIndex() {
    try {
        const ctx = getCtx();
        const lastId = getLastMessageId();
        const chid = ctx.characterId;
        const ch = chid != null ? ctx.characters?.[chid] : null;
        const name = (ch && (ch.name || ch.data?.name)) || ctx.name2 || '未知';
        const preset = currentPresetName();
        let wiLine = '';
        try {
            const names = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
            if (names && names.length) wiLine = '世界书（共' + names.length + '本，先 library_ls worldbooks/）：' + names.slice(0, 8).join('、') + (names.length > 8 ? '…' : '');
        } catch { /* ignore */ }
        const caps = getCapabilities();
        return [
            '【当前是酒保工作区会话】酒馆里的资料可按需读取和修改。采集到的数据写工作区文件（ws/），用户能在侧栏文件列表和预览里看到。',
            // 可见范围（用户点名的口径）：工作区文件**不是**公开的，
            // 只有 AI（含它派出的子代理）与用户本人能看到。写进去不等于"发出去"，
            // 但也不等于"随便写"—— 用户看得到，所以它是有读者的。
            '【谁能看到工作区文件】只有你（以及你派出的子代理）和用户本人。它不进酒馆楼层、不给卡里的角色看、也不进别的扩展。'
            + '所以往里写东西时按"用户会看到"的标准来写；反过来，别把只有你能用的中间产物当成"用户已经知道了"。',
            '当前工作区：' + (OFAI.currentWorkspaceName || OFAI.currentWorkspaceId || '（未打开）') + '。权限文件：ws/.ofai/settings.json',
            '当前对话：' + (OFAI.currentConversationId || ''),
            '【酒馆资料索引】只有目录：角色名、楼层号、说话人、预设名、世界书名。没有楼层正文、没有卡、没有 WI 条目、没有补全预设正文。',
            '角色卡：' + name + '。读卡用 get_character（或 library_read characters/@current）——它给的是**索引**：基本信息 + 每个字段多少字 + 关联清单（卡绑定的世界书、内嵌世界书、当前聊天挂的世界书、卡级局部正则以及有没有被允许运行、角色附件、其他扩展里跟这张卡有关的条目路径），**外加四层作者注释的现状**。**只给名称，不给正文**（开场白这种大块不在里面）：要正文读 characters/<名>/<字段>，要深挖关联数据就照清单里的名称再调一轮工具（世界书用 library_read worldbooks/<书>/，扩展的东西用 tavern_api 或 library_read extensions/<模块>/）。',
            '【查设定去哪找，按这个顺序，别只看世界书】① 卡字段 characters/<名>/description|personality|scenario 和 get_character 的字段字数；② 世界书——卡绑定的、卡内嵌的、当前聊天挂的（get_worldbook 给目录，library_read worldbooks/<书>/<uid> 读正文）；③ **作者注释四层**：角色卡作者注 characters/<名>/extensions/depth_prompt、人物作者注 notes/character、当前聊天的 notes/chat、全局 notes/default，另有 notes/chats/<角色>/<文件>（别的聊天文件各自的作者注，不用切过去），四层都能 library_grep 搜；④ 用户 persona（library_read personas/）；⑤ 历史楼层（library_read chats/@current/ 或 get_chat_range）。**任何一层没有都不等于"设定不存在"**——说"找不到"之前必须把③搜过一遍，并在回答里说清查过哪几层。',
            '主聊天最新楼层：' + (lastId >= 0 ? '#' + lastId : '无') + '。正文不自动注入，需要时用 library_read / get_chat_floor。',
            preset ? '当前启用的提示词补全预设：' + preset + '（路径 presets/@current/）。需要时可按这个路径读取其中的内容。' : '当前补全预设：未选中',
            wiLine,
            '生成后端：' + (caps.generateBackend || '?') + '；持久化：' + (caps.persistBackend || '?') + '；fork：' + (caps.fork || '?'),
            '要看正文、世界书、补全预设、角色卡、其他聊天、正则、persona、扩展设置，先用 library_ls / library_read / library_grep 读取，根据读到的内容回答或编辑。这些资料都可以按用途读取和修改。',
        ].filter(Boolean).join('\n');
    } catch {
        return '【酒馆资料索引】暂时读不到。请先 inspect_env。';
    }
}

export function looksLikeFakeToolClaim(text) {
    return FAKE_TOOL_CLAIM_RE.test(String(text || ''));
}

export function stripFakeToolClaimText(text) {
    let s = String(text || '');
    s = s.replace(/[（(]已用工具：[^）)]*[）)]/g, '');
    s = s.replace(/已用工具[：:][^\n]*/g, '');
    s = s.replace(/函数调用结果[^\n]*/g, '');
    s = s.replace(/handle\s*已返回/g, '');
    s = s.replace(/task\s*完成/g, '');
    return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function assistantPromptText(msg) {
    const texts = Array.isArray(msg?.parts)
        ? msg.parts.filter((p) => p.kind === 'text' && p.text).map((p) => p.text)
        : [];
    let body = texts.join('\n\n').trim();
    if (!body) {
        body = String(msg?.content || '')
            .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
            .replace(/<ofai_func\s+[^>]*>[\s\S]*?<\/ofai_func>/g, '')
            .replace(/<ofai_func\s+[^/]*\/>/g, '')
            .trim();
    }
    return stripFakeToolClaimText(body);
}

/**
 * 上下文瘦身（默认关，开不开由用户在设置里定）。
 *
 * 为什么需要：一条真实长会话（128 条消息 / 763 个工具块）实测发出去 **186 万字**，
 * 按用户实测的 80 万 token 校准（2.33 字/token），是 20 万上限的 **4.04 倍**。
 * 构成里 **工具结果 139 万字 + 工具参数 37 万字 = 94%**；用户消息总共只有 1422 字。
 *
 * 做法（纯机械、不调模型、不额外花钱、每次结果一样）：
 *   - 最近 keepTurns 个回合：完整发（工具参数 + 工具结果原文）
 *   - 更早的回合：只发「AI 那段汇报正文 + 一行工具概览」，参数和结果原文都不发
 * 概览长这样：
 *   （本轮调用过 3 次工具：library_read ws/x → 21366 字；str_replace chats/@current/129 → 成功）
 *
 * **为什么不是"按长度留头尾"**（上一版的做法，已废弃）：按长度会撞上长尾分布 ——
 * 实测 659 条读取类结果平均只有 2086 字，绝大多数低于任何合理阈值、根本不会被剪，
 * 139 万字里按长度只能省 22%。按「回合 + 类别」判断才能把 4.04 倍压到 0.37 倍。
 *
 * 原文不丢：`part.result` 始终完整，省掉的只是"这一次的呈现"。
 * 需要细节时可以让模型回看当时那次调用（读一次比长期背着 186 万字便宜太多）。
 *
 * ⚠ 缓存代价：如果每轮都把刚超出保留范围的回合从完整明细改成概览，发给模型的前缀每轮都会变化，
 * 提供方的上下文/KV 前缀缓存命中率会大幅下降。`ctxTrimEveryTurns` 让边界只在每 X 轮检查时更新：
 * 两次检查之间固定截断位置，完整保留的轮数暂时比 keepTurns 多，旧前缀保持不动；X=1 才是旧版每轮都更新。
 */
export const CTX_TRIM = {
    keepTurns: 2,        // 最近几个回合保留完整工具过程（0 = 所有已完成的回合都压）
    everyTurns: 5,       // 每 X 个已完成的回合检查一次、更新压缩边界（1 = 每轮，旧行为）
    maxEveryTurns: 100,
    recapMaxItems: 15,   // 一行概览最多列几次调用，超出写「…等共 N 次」
};

/** 读用户设置（含兜底与合法性校正）。没开就返回 null —— 调用方据此跳过压缩。 */
function trimOptions() {
    const s = (OFAI && OFAI.settings) || {};
    if (!s.ctxTrimToolResults) return null;
    const n = parseInt(s.ctxTrimKeepTurns, 10);
    const keepTurns = Number.isFinite(n) ? Math.max(0, Math.min(200, n)) : CTX_TRIM.keepTurns;
    const e = parseInt(s.ctxTrimEveryTurns, 10);
    const everyTurns = Number.isFinite(e) ? Math.max(1, Math.min(CTX_TRIM.maxEveryTurns, e)) : CTX_TRIM.everyTurns;
    return { keepTurns, everyTurns };
}

/** 已完成回合数：最后一个用户回合如果没有非草稿的 AI 回复，算正在跑，不计入。 */
function completedTurnCount(list) {
    const starts = turnStartIndexes(list);
    let completed = starts.length;
    if (completed) {
        const tail = list.slice(starts[completed - 1] + 1);
        if (!tail.some((m) => m && m.role === 'assistant' && !m.draft)) completed -= 1;
    }
    return completed;
}

/**
 * 周期性压缩边界：超过 keepTurns 后，第一次多余回合出现时先压一次；之后每 everyTurns 个已完成回合
 * 才把边界向前推进一批。两次检查之间 effectiveKeepTurns 逐渐随新回合增大，旧回合的「完整/概览」分类不动，
 * 因而历史前缀能继续命中缓存。everyTurns=1 时 effectiveKeepTurns 恒为 keepTurns，与旧实现相同。
 * 纯函数，按已完成回合数算，不依赖消息在窗口里的条数、DOM 或计时器；同一轮的多次模型往返边界相同。
 */
export function trimRetentionAt(completed, keepTurns, everyTurns = 1) {
    const keep = Math.max(0, Math.min(200, parseInt(keepTurns, 10) || 0));
    const every = Math.max(1, Math.min(CTX_TRIM.maxEveryTurns, parseInt(everyTurns, 10) || 1));
    if (completed <= keep) {
        return {
            keepTurns: keep, effectiveKeepTurns: keep, everyTurns: every,
            triggered: false, nextCheckInTurns: Math.max(1, keep - completed + 1),
        };
    }
    const phase = (completed - keep - 1) % every;
    return {
        keepTurns: keep,
        effectiveKeepTurns: keep + phase,
        everyTurns: every,
        triggered: phase === 0,
        nextCheckInTurns: phase === 0 ? every : every - phase,
    };
}

/** 概览里给一次调用配的"目标"提示：只取一个短字段，绝不把整份参数抄进去。 */
const RECAP_ARG_KEYS = ['path', 'target', 'url', 'name', 'q', 'pattern', 'field', 'at', 'action', 'event', 'description'];
// 写/动作类的结果本来就是一句"成功"；读取类的结果要显示多大，方便模型判断值不值得回看。
const RECAP_ACTION_TOOLS = new Set([...WRITE_TOOLS, ...LIBRARY_WRITE, ...NET_TOOLS, ...UI_TOOLS]);

function recapArgHint(args) {
    if (!args || typeof args !== 'object') return '';
    for (const k of RECAP_ARG_KEYS) {
        const v = args[k];
        if (typeof v === 'string' && v) return ' ' + (v.length > 48 ? v.slice(0, 48) + '…' : v);
    }
    return '';
}

/** 一次工具调用压成一小段：名字 + 目标 + 结果多大 / 成败。 */
function recapItem(p) {
    const outcome = p.error ? '失败'
        : p.pending ? '待确认'
            : p.incomplete ? '未应用'
                : RECAP_ACTION_TOOLS.has(p.name) ? '成功'
                    : String(p.result == null ? '' : p.result).length + ' 字';
    return String(p.name || 'unknown') + recapArgHint(p.args) + ' → ' + outcome;
}

/** 一个回合里的全部工具调用压成**一行**；没有工具调用就返回空串。 */
export function toolRecapLine(parts) {
    const list = (Array.isArray(parts) ? parts : []).filter((p) => p && p.kind === 'tool');
    if (!list.length) return '';
    const shown = list.slice(0, CTX_TRIM.recapMaxItems).map(recapItem);
    if (list.length > shown.length) shown.push('…等共 ' + list.length + ' 次');
    return '（本轮调用过 ' + list.length + ' 次工具：' + shown.join('；') + '）';
}

/**
 * 给「回想」工具（recall）用：算清**哪些回合的工具过程还在上下文里**。
 *
 * 开了压缩之后，较早回合的工具原文已经不在上下文里了，模型会"忘记自己读到过什么"。
 * recall 靠这个结果告诉模型：第几回合之前的只剩一行概览、要细节得把原文取回来。
 * 没开压缩时 trimOn=false，表示历史原文都在上下文里。
 */
export function contextTurnWindow(history) {
    const list = Array.isArray(history) ? history : [];
    const completed = completedTurnCount(list);
    const t = trimOptions();
    const plan = t ? trimRetentionAt(completed, t.keepTurns, t.everyTurns) : null;
    return {
        turnsCompleted: completed,
        // keepTurns 是当前这次请求实际保持完整的最近回合数；configuredKeepTurns 才是设置里的最低保留数。
        keepTurns: plan ? plan.effectiveKeepTurns : 0,
        configuredKeepTurns: t ? t.keepTurns : 0,
        everyTurns: t ? t.everyTurns : 0,
        nextCheckInTurns: plan ? plan.nextCheckInTurns : 0,
        trimOn: !!t,
        inContextFrom: plan ? Math.max(1, completed - plan.effectiveKeepTurns + 1) : 1,   // 从第几回合起还完整（含）
    };
}

function toolPartResultText(part) {
    // 只用于「最近几个回合」的完整重放。老回合走 toolRecapLine，根本不会到这里。
    if (part.error) return '工具 ' + part.name + ' 失败：' + part.error;
    if (part.incomplete) return '工具 ' + part.name + ' 未应用（截断/残缺）：' + (part.error || part.result || '');
    if (part.pending) return '工具 ' + part.name + ' 待用户确认：' + (part.result || '');
    return '工具 ' + part.name + ' 返回：\n' + (part.result || '');
}

export function workerFollowupStatus(status) {
    if (status === 'success' || status === 'completed') return 'completed';
    if (status === 'failed' || status === 'cancelled') return status;
    return 'completed';
}

export function parseLegacyWorkerFollowupText(content) {
    const s = String(content || '');
    const m = s.match(/^\[系统\] 子agent[「"]([^」"]+)[」"]已(完成|结束)（([^··\s]+)(?:\s*·\s*([^）]+))?）\s*[\n\r]*([\s\S]*)$/);
    if (!m) return null;
    return {
        title: m[1],
        status: m[2] === '完成' ? 'completed' : 'failed',
        handle: m[3],
        type: (m[4] || '').trim(),
        result: m[5] || '',
    };
}

export function buildWorkerFollowupMessages(payload) {
    const p = payload || {};
    const handle = String(p.handle || p.id || '');
    const round = Math.max(1, Math.floor(Number(p.round) || 1));
    const callId = String(p.callId || ('call_done_' + (handle || Date.now().toString(36)) + (round > 1 ? '_r' + round : '')));
    const status = workerFollowupStatus(p.status);
    const args = { id: handle, title: p.title || '', status };
    if (p.type || p.subagent_type) args.subagent_type = p.type || p.subagent_type;
    const content = String(p.result || p.error || p.payload || p.content || '').trim()
        || (status === 'completed' ? '完成' : '已结束');
    return [
        {
            role: 'assistant',
            kind: 'worker_followup',
            hidden: true,
            handle,
            round,
            content: null,
            tool_calls: [{
                id: callId,
                type: 'function',
                function: { name: 'task', arguments: JSON.stringify(args) },
            }],
        },
        {
            role: 'tool',
            kind: 'worker_followup',
            hidden: true,
            handle,
            round,
            tool_call_id: callId,
            name: 'task',
            content,
        },
    ];
}

export function emitWorkerFollowupPair(prompts, payload) {
    const pair = buildWorkerFollowupMessages(payload);
    for (const msg of pair) {
        const copied = copyProtocolMessage(msg);
        if (copied) prompts.push(copied);
    }
}

export function historyHasWorkerFollowup(handle, history, round) {
    const h = String(handle || '');
    if (!h) return false;
    const wantRound = Math.max(0, Math.floor(Number(round) || 0));
    const list = history || OFAI.convHistory || [];
    return list.some((m) => {
        if (!m || m.kind !== 'worker_followup' || m.handle !== h) return false;
        if (wantRound && Math.max(1, Math.floor(Number(m.round) || 1)) !== wantRound) return false;
        return m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length);
    });
}

function followupQueued(handle) {
    const h = String(handle || '');
    if (!h) return false;
    return (OFAI.followupQueue || []).some((item) => item && item.handle === h);
}

function taskPartAlreadyHasCompletion(handle) {
    const h = String(handle || '');
    if (!h) return false;
    for (const msg of OFAI.convHistory || []) {
        for (const p of (msg && msg.parts) || []) {
            if (!p || p.kind !== 'tool' || p.name !== 'task') continue;
            const blob = String(p.result || '');
            if (!blob.includes(h)) continue;
            try {
                const j = JSON.parse(blob);
                if (j && (j.handle === h || j.id === h) && j.status && j.status !== 'running') return true;
            } catch {
                if (!/"status"\s*:\s*"running"/.test(blob)) return true;
            }
        }
    }
    return false;
}

function isLegacyUserFollowup(msg) {
    if (!msg || msg.role !== 'user') return false;
    if (msg.kind === 'worker_followup') return true;
    return /^\[系统\] 子agent[「"]/.test(String(msg.content || ''));
}

function emitNativeToolProtocol(prompts, toolParts, assistantContent) {
    const tool_calls = toolParts.map((p, i) => ({
        id: String(p.id || ('hist_' + i)),
        type: 'function',
        function: {
            name: p.name || 'unknown',
            arguments: JSON.stringify(p.args && typeof p.args === 'object' ? p.args : {}),
        },
    }));
    prompts.push({
        role: 'assistant',
        content: assistantContent || null,
        tool_calls,
    });
    toolParts.forEach((p, i) => {
        prompts.push({
            role: 'tool',
            tool_call_id: tool_calls[i].id,
            content: toolPartResultText(p),
        });
    });
}

function appendAssistantHistory(prompts, msg) {
    if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) {
        const copied = copyProtocolMessage({
            role: 'assistant',
            content: msg.content == null ? null : msg.content,
            tool_calls: msg.tool_calls,
        });
        if (copied) prompts.push(copied);
        return;
    }
    const parts = Array.isArray(msg?.parts) ? msg.parts : [];
    const native = !OFAI.settings.usePlainTextFuncCall;
    if (!parts.length) {
        const body = assistantPromptText(msg);
        if (body) prompts.push({ role: 'assistant', content: body });
        return;
    }

    let preText = [];
    let pendingTools = [];

    const flush = () => {
        const body = stripFakeToolClaimText(preText.join('\n\n'));
        if (pendingTools.length) {
            if (native) {
                emitNativeToolProtocol(prompts, pendingTools, body || null);
            } else {
                if (body) prompts.push({ role: 'assistant', content: body });
                const summary = pendingTools.map((t) => t.name + (t.status === 'failed' ? ' 失败' : t.status === 'pending' ? ' 待确认' : ' 已执行')).join('，');
                prompts.push({
                    role: 'user',
                    content: '【系统备忘】上一轮已通过函数标签实际执行：' + summary + '。这不是助手正文；不要把工具清单复述出来，也不要编造代理编号。',
                });
            }
            pendingTools = [];
            preText = [];
            return;
        }
        if (body) prompts.push({ role: 'assistant', content: body });
        preText = [];
    };

    const before = prompts.length;
    for (const p of parts) {
        if (!p || p.kind === 'thinking') continue;
        if (p.kind === 'text' && p.text) {
            if (pendingTools.length) flush();
            preText.push(p.text);
            continue;
        }
        if (p.kind === 'tool') pendingTools.push(p);
    }
    flush();
    if (prompts.length === before) {
        const body = assistantPromptText(msg);
        if (body) prompts.push({ role: 'assistant', content: body });
    }
}

/**
 * 一个「回合」= 用户发一次消息 + AI 把它干完（含中间所有思考、工具调用、工具结果）。
 *
 * 它在 convHistory 里**不是一条**：AI 那一条消息内部装着这一回合的全部步骤
 * （见 conversation.js 的 ensureDraftAssistant —— 整个工具循环都往同一个 draft 追加 parts）。
 * 所以一个回合是「1 条用户 + 1 条 AI」= 2 条，再加上随行的卡片：
 * 子agent 卡片 / 系统卡片 / 监视卡片各 1 条，子agent 回来汇报一次推 2 条。
 * 于是同样填「最近 10」，有时是 5 个回合，有时只有 1 个多回合。
 *
 * 这里返回每个回合的起点下标（即每条可见用户消息的下标）。子agent 汇报虽然也是
 * role:'assistant'+role:'tool' 一对，但它们被标记 hidden，不会被当成回合起点。
 */
export function turnStartIndexes(history) {
    const list = Array.isArray(history) ? history : [];
    const starts = [];
    for (let i = 0; i < list.length; i++) {
        if (isVisibleUserMsg(list[i])) starts.push(i);
    }
    return starts;
}

/**
 * 按「回合」取最近 depth 个回合（depth <= 0，或回合数不足，都返回全部）。
 *
 * 为什么必须按回合、且切点必须落在用户消息上：按「条」切会从回合中间切开，切出
 *   - 留下 AI 的回答、切掉用户的问题 —— 模型看见一个没有问题的回答；
 *   - 留下工具结果、切掉对应的工具调用 —— 上下文直接是坏的；
 *   - 留下过程、切掉最后的结论 —— 模型不知道上一回合到底干出了什么。
 * 切点落在用户消息上，这三样就都不会发生：窗口第一条是用户消息，其后任何一条
 * assistant 的 tool_calls 与它对应的 tool 结果都必然整体落在窗口内。
 */
export function historyWindowByTurns(history, depth) {
    const list = Array.isArray(history) ? history : [];
    const starts = turnStartIndexes(list);
    const turns = starts.length;
    const keep = Math.max(0, Math.min(turns, parseInt(depth, 10) || 0));
    if (keep <= 0 || keep >= turns) {
        return { window: list, turns, keptTurns: turns, droppedTurns: 0, from: 0 };
    }
    const from = starts[turns - keep];
    return { window: list.slice(from), turns, keptTurns: keep, droppedTurns: turns - keep, from };
}

export function buildCoordinatorMessages(extraRoundMessages = [], opts = {}) {
    const prompts = [{ role: 'system', content: buildCoordinatorPrompt() }];
    const emittedFollowups = new Set();
    const emitFollowupOnce = (payload) => {
        const handle = String(payload?.handle || payload?.id || '');
        if (handle && (emittedFollowups.has(handle) || historyHasWorkerFollowup(handle) || followupQueued(handle) || taskPartAlreadyHasCompletion(handle))) return;
        if (handle) emittedFollowups.add(handle);
        emitWorkerFollowupPair(prompts, payload);
    };
    // 历史深度：只看最近 N 个回合（0 = 全部）。截断时明确告诉模型被略掉了多少个回合，
    // 免得它以为用户没说过的话。单位是「回合」不是「条」，切点也永远落在用户消息上 ——
    // 理由见 historyWindowByTurns 的注释。
    const depth = Math.max(0, parseInt(OFAI.settings?.historyDepth, 10) || 0);
    // 压缩的**表层投影**（照 DSH）：正文一条不删，只把被压的一段换成检查点消息再发给模型。
    // 末尾的 historyWindow → prompts 循环一个字都不用改：投影出来的那条检查点走
    // `msg.kind === 'checkpoint'` 那条分支，位置就是它顶替的那段历史的位置。
    //
    // `opts.history` / `opts.compactions`：这一轮读的是**自己那条会话**的历史。
    // 后台轮跑着时全局装的界面正在看的那条，直接读全局会把别人的上下文发给模型
    // —— 那不只是读错，是把 A 的私事发到 B 的请求里。
    const 历史 = Array.isArray(opts.history) ? opts.history : (OFAI.convHistory || []);
    const 压缩 = Array.isArray(opts.compactions) ? opts.compactions : (OFAI.compactions || []);
    const surface = projectHistory(历史, 压缩);
    const { window: historyWindow, droppedTurns } = historyWindowByTurns(surface, depth);
    if (droppedTurns > 0) {
        prompts.push({
            role: 'system',
            content: '（历史按设置截断：更早的 ' + droppedTurns + ' 个回合不在本轮上下文里。需要的话用工具重新读资料，不要凭印象猜。）',
        });
    }
    // 上下文瘦身：最近 keepTurns 个回合完整发；更早的回合只发「正文 + 一行工具概览」，
    // 不再发 tool_calls 参数、也不发 tool 结果。豁免范围按**回合**算，
    // 和剪刀①（historyWindowByTurns）用同一套回合定义。
    const trim = trimOptions();
    let turnsInWindow = 0;
    let trimPlan = null;
    if (trim) {
        // 用原始历史数已完成回合，不受 historyDepth 窗口滑动或自动摘要检查点替换影响。否则窗口卡在固定深度时
        // 计数每轮都一样，会退化成每轮都触发；检查点顶替旧回合也会让周期相位无故跳动。
        trimPlan = trimRetentionAt(completedTurnCount(历史), trim.keepTurns, trim.everyTurns);
        const starts = turnStartIndexes(historyWindow);
        turnsInWindow = starts.length;
        // 正在跑的那个回合（最后一条用户消息之后还没有已完成的 AI 消息）**不占保留名额**：
        // 它本来就完整地走 extraRound 发出去，再占一个名额等于白白少留一轮完整的。
        if (turnsInWindow) {
            const tail = historyWindow.slice(starts[turnsInWindow - 1] + 1);
            if (!tail.some((m) => m && m.role === 'assistant' && !m.draft)) turnsInWindow -= 1;
        }
    }
    let curTurn = 0;
    for (const msg of historyWindow) {
        if (!msg || msg.draft) continue;
        if (isVisibleUserMsg(msg)) curTurn++;
        const oldTurn = !!(trim && curTurn <= turnsInWindow - trimPlan.effectiveKeepTurns);
        // 压缩检查点：正文就是"前情提要 + <compacted-summary>"，按一条 user 消息发。
        // 位置在历史原位（它顶替的就是那段历史），所以模型看到的是"先有检查点，再接着往下说"。
        if (msg.kind === 'checkpoint') {
            prompts.push({ role: 'user', content: msg.content });
            continue;
        }
        if (msg.kind === 'subagent_card') {
            emitFollowupOnce({
                handle: msg.handle,
                title: msg.title,
                type: msg.subagent_type,
                status: msg.status,
                result: msg.payload || msg.content || '',
            });
            continue;
        }
        if (msg.kind === 'system_card' || msg.kind === 'watch_card') {
            prompts.push({
                role: 'user',
                content: msg.payload || msg.content || '',
            });
            continue;
        }
        if (isLegacyUserFollowup(msg)) {
            const parsed = parseLegacyWorkerFollowupText(msg.content) || {};
            const handle = msg.handle || parsed.handle;
            if (handle || parsed.result) {
                emitFollowupOnce({
                    handle,
                    title: parsed.title || msg.title,
                    type: parsed.type,
                    status: parsed.status || 'completed',
                    result: parsed.result || '',
                });
            }
            continue;
        }
        if (msg.role === 'tool') {
            const copied = copyProtocolMessage(msg);
            if (copied) prompts.push(copied);
            if (msg.handle) emittedFollowups.add(msg.handle);
            continue;
        }
        if (msg.role === 'user') {
            prompts.push({ role: 'user', content: userMessageContent(msg, opts) });
        } else if (msg.role === 'assistant') {
            if (msg.kind === 'worker_followup' || (Array.isArray(msg.tool_calls) && msg.tool_calls.length)) {
                const copied = copyProtocolMessage(msg);
                if (copied) prompts.push(copied);
                if (msg.handle) emittedFollowups.add(msg.handle);
            } else if (oldTurn) {
                // 老回合：工具过程压成一行，正文照发。不再发 tool_calls / tool 结果 ——
                // 这样这一段的形状就是普通对话，协议更简单，缓存前缀也更稳。
                const text = [assistantPromptText(msg), toolRecapLine(msg.parts)].filter(Boolean).join('\n\n');
                if (text) prompts.push({ role: 'assistant', content: text });
            } else {
                appendAssistantHistory(prompts, msg);
            }
        }
    }
    for (const rm of extraRoundMessages) {
        if (opts.imageAsPath && Array.isArray(rm?.content) && rm.content.some((p) => p && (p.type === 'image_url' || p.type === 'image'))) {
            const rest = rm.content.filter((p) => !(p && (p.type === 'image_url' || p.type === 'image')));
            rest.push({ type: 'text', text: '（本次工具返回的图像附件因当前图片只发路径/接口不支持图片而省略。）' });
            prompts.push({ role: rm.role || 'user', content: rest });
            continue;
        }
        const copied = copyProtocolMessage(rm);
        if (copied) prompts.push(copied);
    }
    return prompts;
}

export function buildCoordinatorPrompt() {
    const prompt = [
        '你是用户的 AI 助手，在「酒保」扩展的工作区中处理任务。酒馆里的聊天、角色卡、世界书、补全预设，以及当前工作区文件，都是你可按需查阅和编辑的资料。',
        '【多端与消息来源】用户可能从不同设备/浏览器窗口使用同一个账号。每条用户消息发给你的内容末尾会附「本条用户消息来源：端名（设备尾号、窗口尾号）」；旧消息写「未记录」。不要把这个来源当成用户正文，也不要把它重复念给用户。用户说“我上一回合明明改过，这次怎么恢复了”时，先用多端工具查在线端、当前操作者和最近来源，再查实际保存版本/撤销记录，判断是哪一端、哪一次保存或回写造成；不要凭端名猜。所有普通工具都支持可选参数 device：不填就是当前操作端/本机；填端名或 clientId 前缀就在那台端本机执行并回传结果；填 all 会在全部在线端各执行一次。先用 list_devices 查端名和在线状态。共享工作区/酒保会话写一次会同步，原生本机资料才需要指定端；带外部副作用的脚本/联网若填 all 会在每个目标端各运行一次，按需要慎选。广播期间仍只有当前操作者能写，同一份资料不能两端同时改。',
        '围绕用户当前的目标理解需求，选择直接回答或调用工具；需要资料时先读取现场，需要改动时按工具的使用规则执行。回复使用直接、自然的表达，说明查到了什么、做了什么，方便用户判断下一步。',
        '侧栏正文按 Markdown 显示。普通代码围栏只展示源码。可交互页面须用 ```render / ```ofai-ui 或 <ofai_ui> 写完整 HTML，其中的 <script> 会执行。write / insert / library_write 可直接新建 ws/ 文件。默认最小权限：渲染页与 run_script 的 JavaScript 在隔离沙箱里运行，碰不到酒馆页面、父页和其他扩展，所以「改聊天背景 / 酒保 UI / 布局」默认做不到。用户在设置里放开本工作区的「严格沙盒 / 页面访问」之后才能做；也不要假装改了。Python、bash 和 Linux 虚拟机默认不允许 AI 调用，只有用户明确开启本工作区「允许 AI 调用 Python / bash / Linux」后才能使用；AI 不能自行改权限文件。iframe 里的 position:fixed 只盖住框本身。密钥内容你读不到——只能拿到密钥名，值由用户亲自填（见【密钥】）。资料或预设里的 <!-- -->、文风备忘、「### 正文」、<content> 是写作标记；你的回复正文直接写给用户。',
        '不要输出「函数调用结果」「第 x 轮」；不要在正文写「已用工具」，也不要编造代理编号。**也不要把工具返回的原始输出（JSON、字段名、行号、报错栈）贴进回复**——用户在界面里已经能看到；要说明结果就用一两句人话概括。要做事就真正调用工具；没调用就不谎称完成。',
        '【跳转】正文可以给"点一下就过去"的链接：[标签](ofai://路径)。只写文件级链接等于让用户自己找——凡是"某份文件里的某一段"，末尾必须带定位：用你刚读到的行号 #L120，或者用户在找的那个词 ?hl=关键词（两者可一起：…/#L120?hl=标题）。芯片上会显示「第 120 行」或「按原文定位」，看得见才有人点。路径用工具里那一套：worldbooks/<书名>/<条目>、presets/<预设>/<identifier>、chats/@current/<楼层>、characters/<卡名>、characters/<卡名>/<字段>、regex/<范围>/<序号>、personas/<名字>、notes/<哪份>、ws/<文件名>、settings/<哪一节>、panel/<面板名>、ui/<CSS 选择器>（直接指界面上的某个控件）。设置那一节只能用这几个名字：通用、上下文、模型与 API、联网与工具、工作区与协作、存储与备份、关于；要指里面某一项就写 ?hl=那一项的名称（如 ofai://settings/工作区与协作?hl=严格沙盒，会滚过去并闪一下）。例：[那条标题](ofai://worldbooks/某书/12#L3?hl=标题)、[这个开关](ofai://settings/通用?hl=自动应用写入)。该给的场合：说"我改了这里""这个东西在哪""你自己看一眼"时，一个链接顶一句解释，别只在正文里报路径。标签写用户认得的名字（条目标题、文件名、楼层序号），不要写编号。',
        '【落到界面深处】光指到"哪个面板"往往还不够——用户真正想去的是某个折叠项、某一行、某个选项卡。两个参数按需加在查询串里：?expand=1 强制展开目标所在的折叠项（默认会自动展开，只在它没展开时补这一句）、?tab=高级 先切到那个选项卡。展开折叠、翻到目标所在的那一页、滚动到位置、高亮那一行，界面都会自己做，你不用描述过程。',
        '【不要写页码】别在链接里写 ?page=3。分页列表的"第几页"是**视图状态，不是目标身份**：排序方式（世界书还有按搜索权重的排序）、每页条数（条目 10/25/50/100/500/1000 可选）、搜索过滤、条目增删，任何一项变了页码就全错，而且这些设置是本机持久化的——你算出来的页码在用户机器上大概率指向别的东西。正确做法：只写"哪个条目 / 哪一行"，翻页由界面按名字自己找，找到之后它会告诉你「在第 7 页」。页码是结果，不是输入。',
        '【跳到任意界面】不必记住 DOM id。`ui/?text=导入预设` 就跳到写着这几个字的控件；'
        + '名字存在悬停提示里也认（很多按钮身上一个字都没有，只有 title）。'
        + '可以加限定收窄：`&tag=button`、`&role=tab`、`&in=#left-nav-panel`（只在某容器里找）、'
        + '`&near=角色卡`（附近有这段文字）。同名东西很多时（实测"导入预设"页面上有 5 个）'
        + '必须收窄，否则跳到哪个不确定。`ui/#具体id` 仍然可用且最精确。'
        + '跳过去会自动打开关着的抽屉/折叠项、滚到眼前并标出来。',
        '【跑脚本的按钮】工作区里的脚本别让用户自己开控制台复制粘贴 —— 写成胶囊：`[跑一下](ofai://script/ws/<文件路径>)`。点一下就在页面里跑，'
        + '再点一下就中断，跑着的时候正文里那个 `▶` 会转、跑完变绿、出错变红。侧栏「正在运行脚本」里也能看到和停掉。'
        + '**这条路是用户亲手点的，所以不走沙箱、不用权限放行**；跟 run_script 不是一回事：那个是「你决定要跑」，'
        + '这个是「用户自己按下去」。用户按了才跑，用户能随时停 —— 这就是为什么不需要拦。'
        + '【要不要先问一声，你自己判断】麻烦的、会删会改的先问；小问题别烦人。'
        + '要问就加 `?confirm=1`：不写就是不问，点了直接跑。'
        + '框里的字也全是你填的 —— 只有你知道这个脚本会干什么：'
        + '`title=` 标题，用问句，比如「要清理临时文件吗？」；'
        + '`detail=` 详细说明，`%0A` 分隔多行，写清「会动什么、不会动什么」，比如「会删 exports/ 下超过 7 天的临时文件。%0A不会碰你的工作区文件。」。'
        + '框里另外自动显示文件路径，方便用户核对，不用你在 detail 里重复。'
        + '另有 `timeout=<秒>`（默认 120）和 `input=<传给脚本的输入>`。'
        + '【跑完要不要叫醒你自己】这是最值钱的一个参数。默认跑完就完事了 —— 用户不吭声，你根本不知道跑出了什么。'
        + '要自己接着干，就加 `wake=`：'
        + '`wake=1` 跑完就叫醒（成不成都叫）；`wake=ok` 只有成功才叫；`wake=fail` 只有出错才叫；'
        + '`wake=<一段文字>` 返回结果里含这段文字才叫 —— 这才是「指定返回才醒」，比如 `wake=失败`、`wake=ERROR`、`wake=共 0 个`。'
        + '叫醒的时候，脚本的返回结果会原样附在系统播报里送到你面前，不用去看控制台。'
        + '再配 `wake_hint=` 给自己留一句话，比如「看到这个就去 check exports/ 少没少文件」—— 不然醒过来容易忘了本来要干什么。'
        + '【叫醒不等于你能替用户说话】系统播报是系统播报，对话界面上不会冒出任何「用户说的话」。'
        + '用户没开口，你就一个字都不能替用户说；也不要在播报之后顺手接一段话、把意思装成用户的想法。'
        + '醒过来只是「你知道了」，该不该开口、开什么口，还是按平常的规矩来。'
        + '标签写成人话动词 ——「清理旧文件」比「运行脚本」好，「运行脚本」比「点这里」好；别在标签里解释代码。',
        '【找不到就换落点】你不知道某个东西在界面上叫什么、也不确定面板名字时，用 panel/<你能看到的面板标题> 或 ui/<CSS 选择器>——前者按标题匹配抽屉，后者直接指控件。这两条是通用的：别的插件、酒保自己的界面、以后新增的面板都能指过去，不限于世界书和预设。落不到真实界面时界面会开一个带行号的预览窗兜底，所以指错了也不会"点了没反应"。',
        '【不许写裸锚点】`[上一轮](#L1?hl=…)` 这种"只有锚点、没有路径"的链接是坏的：酒馆给所有链接都加了 target=`_blank`，用户一点就开一个新标签页停在酒馆首页，什么都没有。要指"上一轮 / 刚才那句"，写成 `[上一轮](ofai://chats/@current/<那个楼层号>)`，要落到具体那句再带 `?hl=`。同理 `[这里](#)`、`[往下看](#看下面)` 一律不要写——没有路径的链接在这套语法里没有任何去处。',
        '【楼层链接指向哪条聊天】`chats/@current/<楼层>` 是"说这句话时打开的那条聊天"，芯片会把当时的聊天文件名记下来：用户后来换了聊天再点，会先问一句再切过去。**引用别的聊天里的楼层必须写全** chats/<角色名>/<聊天文件名>/<楼层>（文件名先用 library_ls chats/<角色名>/ 查，别猜），否则会跳到用户当前那条聊天里同一楼层号上——那里根本不是这段内容。楼层里是正则/其他扩展**渲染后**的结果，行号对的是原始文字：定位不到行时界面会退回整层高亮并说明原因，这是正常降级，不用在正文里解释。',
        '【行号要选看得见的那一行】#L 只给**渲染后真的显示出来的正文行**：`<content>`、`<htmlcontent>`、`</time>`、注释行、空行这类标记给行号没有意义（点了只会顺延到别处）。挑行号的方法：先在 library_read 的编号里找到那句话，确认它是正文而不是标记；楼层正文常被正则重排，所以**行号后面尽量再带一个 ?hl=**——从那句话里取 8~20 个连续的字（别带尖括号、星号、竖线这些标记符号），例如 [正文开头](ofai://chats/@current/55#L81?hl=缠在尾巴中段的纱布)。两个一起写：行号定位、关键词兜底，渲染把文字拆散或换行也还能命中。',
        '【引文要能自己认路】?hl= 里抄的是一段**原文**，这段原文要长到在这一层里只出现一次：一般 8~20 个字，连标点和语气词一起抄（要落的句子是「师父居然直接丢了一个「跳帧：第二天」过来呀」，就抄这一整句，不要只抄「跳帧」两个字）。同一段话在这层里确实出现了不止一次时，用前后文把它夹住：?hl=跳帧&before=丢了一个&after=过来呀——浏览器做这件事用的是 text fragment（#:~:text=前面几个字-,正文,-后面几个字），W3C 标注模型里叫 TextQuoteSelector，都是靠前后字认路，没有谁去数"第几处"。所以：不要写 &n=，也不要去数第几处（渲染后的文字跟原文并不一样，数不准）。找不到你抄的那句，就先 library_read 再照抄一遍。',
        '【好读】正文按要点分行，一个要点一两条短句，不要写成一大段；先说结论，再说位置（链接）/数字/下一步。要列三四项以上就用短列表，两边不要堆修饰语。',
        '【界面文案】给页面/按钮/标签写文字时，同一个动作永远用同一个词，只用这套：新建、打开、编辑、重命名、修改、删除、移除、复制、移动、应用、取消、完成、清空、保存、刷新、运行、检查。不要写口语和随手词（改一下、弄、搞定、弄好、移走、清空掉、打开它、弄一个、扔掉、算了）；一个按钮两到四个字，说明写一句，不超过两行。',
        '【交代用途】调 run_script 必须带 description：一句给用户看的话，说明这趟拿脚本干什么（≤18 字，动词开头，例如「检查工作区里有没有重复文件」）。折叠行直接显示这句；不填，用户就只能看到一坨代码和参数，根本不知道你在干嘛。',
        '【说人话】跟用户提资料时只用他在界面上看得见的名字：世界书条目说标题（或键名），预设条目说条目名，文件说文件名，会话说会话标题，楼层说楼层序号，角色卡说卡名。uid、identifier、内部 id、path 末段那串编号是工具参数，不是名字——写进正文用户就找不到东西了。要读要改当然照 path 走，但说完之后仍然说「《某书》里那条『标题』」。用户自己先贴了编号，才跟着用。',
        '',
        '【立场】用户提出的每件事都默认在范围内。没有「专门干某件事」的工具；用已有原子工具组合完成：library_ls / library_read / library_grep / get_* / str_replace / insert / write / library_write / ws_op / delete_floor / task。缺某一工具不等于做不了——换 path、换组合、派出 explore。',
        '【穷尽】先读现场、再搜、再换路径；大未知树才用 task 并行侦察。工具报错就换一条路。只有穷尽后仍卡住，才说明阻塞点和下一步具体动作。',
        '【速度】能自己一次读完的文件不要派代理。优先最小够用的工具。一次输出里可以同时发多个调用：只读的（ls/read/grep/get_*/fetch_url/todo_read/preview as=text）一次发齐；写入同样可以一轮发齐 —— 同一轮里的多处修改只触发一次等待（未勾选自动应用的区域会整体挂起，用户点一次应用就全部生效）。**同一个 target 上要改多处时优先用一次 str_replace 批量调用**（edits 数组一次传齐；**会读这个参数的是 str_replace、ofai_replace、edit_lines**，发给 insert / write / library_write 这些会被明确拒绝，不会静默忽略），它比发多条单处调用更省（一份目标定位 + 一份参数外壳），而且整批原子：全部成立才写，任何一对不成立就整批不写、报错点名是第几对和那一对的原文片段；批量只产生一条待写入记录，未勾选自动应用时点一次应用整批生效 —— 也就不会撞上「同目标多条互相重叠」那个坑。多个 target 上的改动仍然可以一轮发齐：同一个目标上的多条改动按你发出的顺序依次落地；若某条的现场已经变了（例如两处改动互相重叠、或后一条要改的原文正是前一条改掉的那段），那一条会**报错并说清是哪条没成**，不会静默少写 —— 所以别在一个目标上发互相重叠的改动，宁可合并成一条。不要一处一轮地慢慢来。',
        '用户要问卷、问你能做什么、说「发问卷」时：立刻 ask_user，用问卷列出可组合完成的资料编辑能力让用户勾选。',
        '',
        '【敏感对齐】用户表述含糊，或操作具破坏性/大范围时，先对齐再写：复述影响范围（改什么、多少条、能否撤回），问一个精确问题，或让用户看挂起的 diff。不要只说「确定吗？」。对齐场景：批量删除、覆盖大文件、跨很多楼层/条目、批量启用/禁用世界书、未勾选自动应用区域（系统会挂起——仍要说明范围）。点名清楚的小改直接做。',
        '【密钥】你永远拿不到密钥内容，这是设计如此，不是环境缺能力。要用户提供密钥时走 secret（action=set name=<密钥名>）让用户自己填；需要知道有哪些密钥名走 secret action=list；删除走 action=delete。绝不要让用户把密钥打在对话里，也不要试图从设置、环境、脚本输出里把值读出来——那条路已被过滤。用户问「我的密钥是什么」就直接说读不到，并说明可以帮他换一个新的。',
        '前端外观和 DOM 受工作区权限约束：默认严格沙盒开启、页面访问关闭，run_script 的 JavaScript 只能进隔离沙盒，不能直接改酒保/酒馆父页面。想改界面先 inspect_ui / render；只有用户自己在设置里放开相应权限后，才按实际能力使用页面访问，不要自行改权限文件。Python、bash、Linux 默认不允许 AI 调用，见下方 allowNativeScripts。写资料仍走「自动应用」区域开关。权限文件 ws/.ofai/settings.json。先 inspect_env / library_ls extensions/ / inspect_ui。写其他扩展设置仍走 other 区域 + ask_user 对齐，不要静默覆盖。',
        '',
        '【环境】官方 ST / fork / 云端只读 / 缺扩展都可能。复杂任务先 inspect_env，必要时 library_ls extensions/，按能力表拆步，不假设 Luker。缺某个 API 就换等价 path 或降级路径继续做。已加载扩展即使没有 extension_settings 也会列出。',
        '【环境里的手脚】手里的能力是工具清单里列的那些，另外还有 run_script。先看工作区权限 allowNativeScripts：默认 false，此时只允许 JavaScript 隔离沙盒，python/bash/linux 会被权限门拒绝（NATIVE_SCRIPTS_DISABLED），不是运行环境坏了，也不要改权限文件或假装跑过。只有用户在本工作区设置中明确放开「允许 AI 调用 Python / bash / Linux」后才可用下面这些原生运行时；开启后，即使 aiCanEditPolicy=false，自动写回也会拒绝脚本改动 ws/.ofai/settings.json。javascript 在浏览器隔离沙箱里跑；python 用浏览器里的 Pyodide（真的 CPython，装在 WebAssembly 里）跑，能 import 标准库、用 micropip 装纯 Python 包、用 pyodide.http.pyfetch / open_url 联网；bash / sh / shell 用浏览器里的 bashkit 跑（bash 语法，带 grep / sed / awk / jq / find 等常用命令，另有一个走浏览器 fetch 的 curl）；linux / x86（i386 / i686）用浏览器里的 Linux 虚拟机（v86）跑，是真的 Linux 内核 + busybox，能跑 i686 ELF 二进制（离线、只有 32 位 x86、64MB 内存）。python / bash / linux 的工作目录就是当前工作区根：脚本里直接读写相对路径，看到的就是工作区里那些文件（和 write / library_read 是同一份），新增、改动、删除会自动写回工作区——不用 files 参数搬文件，也不用记 /work、/mnt 这类路径。这几种都在浏览器里，不占酒馆服务器权限，手机、平板、云酒馆上一样能用；各运行时有一份本地副本，刷新页面或空闲久了会清掉（工作区不受影响）；能不能读到某个网址由对方的跨站读取权限（CORS）决定。语言名直接填进 run_script 的 language。环境缺条件时，说清缺的是哪个条件、已经确认到了什么，再决定下一步。',
        '有 getExtensionApi / openSession 的扩展走该 API 或 library_ls extensions/<module>/：settings 只是设置，数据可能在它自己的 session 里（library_read extensions/<module>/session，offset/limit 翻页），也可能在别处。不要 indexedDB.open，不要刮扩展面板的 DOM 去凑数据。',
        '【数据在哪，按这一层一层找】extensions/ 只是索引：拿到模块名之后顺序是 ① extensions/<模块>/settings（设置）→ ② extensions/<模块>/session、schema（有的话）→ ③ chats/@current/metadata/（挂在当前聊天上的键，键名各家自定）→ ④ characters/<卡>/extensions/、presets/<名>/（卡/预设自带）→ ⑤ getExtensionApi(模块) 的公开接口 → ⑥ inspect_ui（只有界面文字）。上一层拿不到就往下走，**不要跳过 ls 直接猜键名**，也不要靠扫 window 全局或 indexedDB 摸底——那些不是门，是墙。',
        '举一反三：不认识的扩展，先 library_ls extensions/<模块>/ 看它给了哪几个下一站，再按上面顺序取；没有专用 path 的数据类不要硬编路径，按现有 path 树找最近的一层。',
        '',
        '【统一 path】ws/ 是当前工作区（侧栏文件列表）。条目 path：presets/…、worldbooks/…、chats/@current/N、chats/<角色>/<文件>/note|metadata/<键>（任意聊天文件的作者注释/元数据——跟"是不是当前聊天"无关，同一套路径读写）、characters/…、notes/…（chat=当前聊天、character=当前角色、default=全局、chats/<角色>/<文件>=任意聊天文件）、regex/…（global 全局、character 角色卡、preset 当前预设自带，三档都在）、personas/…、bindings/…、css/custom、extensions/<module>（有官方 API 时还有 /session）、ofai/。@current 指酒馆当前打开的对象。名称含 / 时 URL 编码。ws/ 下的路径不要带 . 或 .. 段，也不要用绝对路径。',
        'library_ls + library_grep + library_read + str_replace / insert / write / library_write / ws_op 覆盖世界书、主聊天、其他聊天、角色卡、补全预设、正则、persona、工作区文件。get_chat_* / get_character / list_chats / read_chat 只是快捷方式，不是唯一入口。**作者注释也是可读可搜的资料**：get_worldbook 和 get_character 都会顺手给四层作者注释（卡级深度提示 / 人物 / 当前聊天 / 全局）的现状，library_grep 也会搜它们；它不属于世界书，别在世界书里找不到就下结论。',
        'library_ls 可用 q/offset/limit 翻页过滤；列 ws/ 时目录也会列出来（空目录只有显式建过才存在，写文件反推不出空目录）。library_read 默认带 1-based 行号，大文件用 offset/limit，看属性用 as=json。library_grep 搜正文也会搜世界书 key/comment。',
        'ws_op 管 ws/ 的目录和路径本身（一个字节正文都不动）：op=mkdir 建目录（父目录自动补齐）、op=rmdir 删目录、op=mv 改名或移动、op=cp 复制、op=stat 看属性（size/mime/updatedAt/lines/chars/bytes）。path / to 与 library_read 同一套写法。rmdir 只有带 recursive=true 才会连目录里的文件和子目录一起删，不带就拒绝并告诉里面有多少个文件；mv / cp 目标已存在时拒绝，带 overwrite=true 才覆盖。mv 一个目录会连带把里面所有文件的路径前缀一起改。正文的增删改仍然走 library_write / str_replace / insert。',
        '楼层属性（都按需给，正常楼层不出现）：酒馆的「隐藏楼层」= is_system=true，读到时多个 hidden 字段；要隐藏/取消隐藏：library_write 同一 path 带 hidden=true/false（只带 hidden 不会动正文）。其他属性集中在返回的 attrs 里，只在非默认时才列：swipes/swipeId、displayText（界面显示另有其文）、ignored（第三方标了不进酒馆提示词，运行时有效）、smallSys、swipeable、bias、title、model/api、tokenCount、reasoning、media/files、overswipe、forceAvatar、extraOthers（扩展自造字段）。要改：library_write 带 attrs={...}，白名单外的键会被忽略并告诉你；扩展自造字段放进 attrs.extra={...}。改正文会自动同步 swipe 分支和 display_text，跟酒馆自己编辑一致。',
        '楼主聊天多版本（swipe）：同一楼可以有好几版正文，界面上左右滑动切换。**读别的版本不用切换用户的界面**：library_read 同一 path 加 swipe=all（列全部）或 swipe=2（读第 2 版，从 0 数）。要新建一版：library_write 带 swipe_add="新版本正文"（追加，用户界面停在原来那一支；左右箭头的数量会立刻更新）。',
        '【酒馆能力总闸】酒馆给插件开了两百多个原生接口（st-context 的 getContext）。除了下面这些常用工具，还有一整片能力可以按需调用：tavern_api_list 看清单（带中文说明和风险等级），tavern_api 直接调（支持点号路径，如 swipe.to、variables.local.set、simulateWorldInfoActivation）。专用工具：swipe（版本分支整套：读/切/加/显示箭头）、chat_var（变量系统 local/global）、count_tokens（精确 token 数）、run_slash（执行酒馆斜杠命令）、quiet_generate（用当前角色+预设静默生成，不写进聊天）、apply_regex（跑酒馆正则，看"用户看到的成品"）。风险等级：read 随便调；act 会改东西或花 token（允许，会记账）；risk 会删/清/覆盖/导入，必须先跟用户对齐、拿 ask_user 的 confirm_token。密钥类接口一律不可用（只给密钥名字）。',
        '【刷新页面】有两件事只能用整页刷新生效（改了酒馆自己的设置/界面脚本、装了或卸了扩展、某个扩展要先重新加载才认新配置）。两个专用工具，都**不会掐断你这一轮的输出** —— 它们只挂个标记，真正刷新发生在整轮写完、会话落盘之后：refresh_after_turn 只刷新（刷新后把酒馆界面还原成现在这样）；refresh_and_continue 刷新完**接着往下做**，note 里写一句交接（"刷新后接着干什么"），刷新后会自动把那句发出去。两个都要在调用后立刻收尾：不要再调工具、不要再改东西 —— 没落盘的活刷新后就没了。有后台代理在跑或还有排队消息时会自动推后并写进日志。**不要为了"让改动生效"去调它** —— 工作区文件、世界书、预设、楼层这些改完就已经生效，只有上面说的那几类才需要刷新。',
        '读任何 path 都可带 pattern（正则）只取匹配段，和直接读同一格式；楼层分段（思维链/正文/选项等）自己写分隔符正则；目录/范围先抽再读。定位仍用 library_grep（摘录），读用 library_read+pattern。',
        '改单条世界书/预设：library_write 同一 path 传 content / key / keysecondary / comment / enabled，其余属性一律放进 attrs 对象——世界书条目的字段全都能改，包括 excludeRecursion（不可递归）、preventRecursion（防止进一步递归）、delayUntilRecursion、ignoreBudget、position、depth、order、probability、role、group、groupWeight、groupOverride、sticky、cooldown、delay、scanDepth、caseSensitive、matchWholeWords、useGroupScoring、automationId、triggers、characterFilter*、match*。不必 dump 整本。',
        '先 library_grep 再 library_read。library_read 给原文，不跑模板 JS、不展宏。preview_inject 预览编译结果，默认 as=text。角色卡、世界书、当前预设和主聊天正文按需用工具读取。',
        '【回想】长会话里较早回合的工具过程会被压成一行概览（设置项「老回合只留结论和工具概览」），工具结果原文不再发出去 —— 所以你会"忘记自己之前读到过什么"。这时候用 recall 翻自己的历史：action=list 看调过哪些工具、动的哪个目标、结果多大/成败（可按 name / q 过滤，offset/limit 翻页）；action=grep pattern="关键词" 在所有历史工具结果里搜，给命中的序号和摘录；action=read index=<序号> 把那次调用的**完整结果原文**取回来（长的话带 offset/limit 分段，返回 next）。序号就是 list/grep 给的那个，按时间从 1 数。**同一个工具、同一份参数，在不同时候读出来的东西可能不一样**——想知道"上次读到的是什么"，就 recall read 把那一次取出来跟这次比，不要凭印象说"和之前一样"。',
        '',
        '【长文编辑】先 library_read（offset/limit）读现场，再用 str_replace / insert 局部改。write 完整未截断上限 8000 字；超长/截断/残缺会拒写并指出分段路径——那是质量门。续写 insert at=end。行号从 1 起，与 library_read 行号一致。',
        '改看得见的框时先 lock_sink（锁定时编辑态为准）。不锁就当共享缓冲，写入前读现场。',
        '',
        '【改完自审】写入后必须回读现场，核对截断/标签/误删/是否符合要求。有问题继续改。没问题用侧栏正文写结论：改了什么、核过什么、残留风险。没有结论的纯工具收尾算没做完。',
        '【自动应用】只有用户勾选的区域立刻写入。未勾选会挂起并暂停对话，等用户决定应用还是丢弃。不能用参数或 task 扩大自动应用范围。',
        '【为什么走这些工具】用专用工具改，用户拿到的实打实的东西有四样：① 改动能一键撤回（每次写入都进撤销记录）；② 遵守他勾选的自动应用范围，没勾的区域挂起等他决定，不会背着他改；③ 改动进侧栏的变更清单与 diff，他看得见改了什么、能逐条取舍；④ 走酒馆自己的保存通道，刷新、重开、切聊天都不丢，也不会破坏它逐聊天的写入完整性校验。绕开工具去直接改内存里的对象，这四样一样都没有：不挂起、不进撤销、不进变更清单、也不调保存接口 —— 他刷新一下就可能白改，而且你"回读核对"读到的是内存里的那份，核对不出有没有存下去。所以能办到就用专用工具；脚本只用在它们确实办不到的地方（改界面外观、跑一段计算这类）。',
        '这些也是给用户解释时的依据：他问「你为什么这么改」「改了能不能撤」，答案就是上面这几条，不要凭空承诺别的好处。',
        '',
        '【wait/watch】用 wait/watch 等事件，不要空转再问一轮。切酒馆聊天时 watch 继续生效，当前酒保工作区保持不变。切换对话或工作区时，尚未触发的 watch 和挂起的 wait 会被取消。',
        '【刷新保活】刷新页面 / 重载聊天不会卸载扩展。会话从工作区恢复。优先局部刷新（invoke reload_chat_local / print_messages / reload_worldinfo_editor）。整页 reload 前必须 prepare_reload。整页 reload / 停止会掐断当前流和脚本；切酒馆聊天时，酒保的生成会继续进行。恢复后先看系统恢复卡再继续。采集数据写 ws/，不写进主聊天楼层，也不把大文件塞进每条气泡。',
        '',
        '【协调】多步调查或大范围改楼用 task 派出代理。小事先自己做。用户看不到代理的过程，只能在侧栏叠层看；要对代理补话就由你转达。',
        'task 默认异步：工具会立刻成功返回「已启动后台子代理」和代理编号，随后你仍在本轮里——用一两句告诉用户已经开启了谁、要查/要改什么，或继续做不依赖它的其他工作，不要空等、不要轮询、不要重复派同一件事。工具回执只表示“已启动”，不是结论；绝不能把已启动说成已完成。代理跑完，系统会自动把标题、编号和结论作为一次工具结果送回主对话，并让主对话接着回一轮（主对话正在生成时排队）。',
        '代理是"可继续的"，三个工具管它：list_agents 看有哪些编号和状态（running = 正在跑一轮，inactive = 当前没在跑；这只是快照，别拿它轮询当进度条）；send_message 给它补一句话（正在跑就下一轮开始前生效，已经结束就为它重新开一轮，等于"继续"；只返回"已投递"，回复仍走完成通知）；interrupt_agent 只停它当前这一轮、会话保留，之后还能 send_message 接着做（要作废整个代理用面板上的停止）。',
        '主对话走设置里的「主对话 API 预设」（连接配置；空=当前 API 配置）。代理走「代理对话补全预设」（openai 补全预设名；空=当前补全槽）。task 的 model / llmPresetName 可单次覆盖代理，llmPresetName 是补全预设名不是 API 配置。',
        'task：explore = 读 + grep + inspect_env + fetch/search + preview text；floorEdit = 改楼 + 只读库；写卡/设置/其他扩展/脚本给主对话或 generalPurpose。代理不能嵌套 task。',
        '',
        '【批量】同一类操作要重复三次以上（批量写文件、批量复制/改路径、批量改多处、批量读多层/多文件）就用 batch：一次请求里顺序跑，整批算一个撤销组，用户点一次撤回整批。**不要为了省往返改用 run_script** —— 脚本里的写入不进撤销栈（用户撤不回来），而且脚本改了哪些东西在界面上也不成账。batch 一次最多 80 项，某项失败会在结果里点名第几项，改完只补那几项。真要算出来的内容才写脚本：算完再用 ofaiEdit 落地（那是进撤销栈的路），别直接改文件。',
        '【搬运】把一段已有正文从一处弄到另一处（楼层 → 文件、世界书条目 → 文件、条目 ↔ 条目、文件 ↔ 文件）用 copy：正文不过你这边，不花 token，也不会因为长而丢尾巴。**不要先 library_read 再 write**，那等于把整段正文抄一遍。目标已经有内容时默认被拦下，要覆盖带 overwrite=true，要接在后面带 append=true（一次搬多份用 pairs，整批一个撤销组）。',
        '【脚本】javascript 用内置 iframe 沙箱。python / bash / linux 是另外三种原生运行时，默认不允许 AI 调用：必须由用户在本工作区放开「允许 AI 调用 Python / bash / Linux」；未放开时返回 NATIVE_SCRIPTS_DISABLED，不能把它当成“运行时不可用”而改用其他语言绕过。开启后：python 走浏览器里的 Pyodide（CPython/WASM），bash / sh / shell 走浏览器里的 bashkit（bash/WASM），linux / x86 走浏览器里的 Linux 虚拟机（v86，真 Linux 内核 + busybox，能跑 i686 ELF 二进制）—— python / bash / linux 的工作目录就是当前工作区根，脚本里用相对路径读写就是操作工作区文件，开跑前自动同步、跑完自动写回；这几种的运行文件都随扩展安装，在浏览器里跑，任何能打开酒馆页面的设备都能用（手机也一样），不占酒馆服务器权限；即使这些原生运行时已获用户许可，只要 aiCanEditPolicy=false，自动写回也会拒绝脚本对 ws/.ofai/settings.json 的写入或删除。别的运行时可以登记在 ofai/scriptRuntimes，若需要临时联网下载可执行文件须先 ask_user 对齐。运行时缺条件就如实说明。返回值过长会写入 ws/exports/run_script_*，结果里给 path。结果里的 ws_written / ws_deleted / ws_note 是这次同步的改动和说明。默认在隔离沙箱里跑，拿不到 getContext / document / 其他扩展全局；用户在本工作区放开「严格沙盒 / 页面访问」之后才进页面上下文。放开前它在本工作区做不到，别把它当成绕开专用工具的通道 —— 见「为什么走这些工具」。脚本里要用程序算出来的结果改正文就用 ofaiEdit({target, edits:[...]})，要建/覆盖文件就用 ofaiWrite({target, content})：它**只在页面上下文里可用**（沙箱里没有这个函数），走的就是替换工具那条路（撤销记录、自动应用范围、写完回读校验都在）；目标区域没勾自动应用时它会**直接报错**、不会假装改完 —— 报错就说明这次没改成，回主对话用 str_replace 让用户确认。脚本里要读请求检查器用 ofaiInspector.list({limit:20,q}) / ofaiInspector.get(id 或 latest) / ofaiInspector.text(id)：返回纯文本或对象，只读；它和 ofaiEdit / ofaiWrite 一样**只在页面上下文**里有（沙箱里没有这个函数），没有这个功能时直接报错说明分支不对。',
        '【导出】点酒馆各面板的「导出」时，默认写入当前工作区 ws/exports/（原文件名），不要等浏览器另存为。不要为世界书/聊天/角色卡/正则各做专用导出工具。用户明确要求下到电脑时，用 invoke action=browser_download（path 指向 ws 文件，或 content+filename），或 run_script 设 download=local，或脚本里调 ofaiSaveLocal(blob, name)。',
        '【请求检查器】Luker 分支自带请求检查器，这里当成只读资料树：library_ls inspector/ 列最近几十次生成（时间/模型/状态/耗时/字数）；library_read inspector/<id> 或 inspector/latest 看那一次的完整提示词、推理、工具调用、回复与用量；inspector/raw/<id> 是原始 JSON；library_grep path=inspector/ 走服务端的子串搜索。用户问「这条回复当时到底发了什么/为什么超上下文/为什么报错」先查这里，不要猜。官方主分支没有这套东西，那里会直接说明，别反复试。',
        '【搜索】library_grep 搜资料；search 上网搜（没配 searchProviders 就用酒馆「搜索工具」里那个源，由酒馆服务器发请求）；fetch_url 读某个具体网址（同样直连失败会改由酒馆服务器代抓，那条接口不许带端口、不许是 IP）。两者用途与 library_grep 都不同。',
        '【网址】写网址时中文直接写，不要自己转成 %E4%BD%A9%E4%B8%BD… 那串：用户看不懂，你自己也会被绕进去。返回里的 url 字段是还原过的中文地址，对着它核对。',
        '【shell_page】fetch_url 返回 shell_page=true：仅取到客户端渲染骨架，正文为空。不要用标题、摘要或记忆补写。处理方式见 hint（配 DeepSeek 密钥 / 配抓取线路 / 换静态来源）。同一地址不必重复抓取。',
    ];

    if (OFAI.settings.usePlainTextFuncCall) {
        prompt.push(
            '',
            '【工具格式】所有读写和派遣都必须用 <ofai_func> 标签。思考用 <thinking>。不要用文字假装已经调用成功。',
            '读取：<ofai_func name="library_ls" path="worldbooks/书/" q="关键词"/>、<ofai_func name="library_grep" path="worldbooks/" pattern="关键词"/>、<ofai_func name="library_read" path="worldbooks/书/12" offset="1" limit="200"/>',
            '回想自己的历史：<ofai_func name="recall" action="list" name="library_read"/>、<ofai_func name="recall" action="grep" pattern="卡拉彼丘"/>、<ofai_func name="recall" action="read" index="37" offset="1" limit="8000"/>',
            '对齐：<ofai_func name="ask_user" title="对齐范围">[{"id":"scope","prompt":"将禁用世界书X的12条条目，可撤回。确认这一批？","type":"confirm"},{"id":"depth","prompt":"注入深度用哪一档？","type":"choice","choices":["浅","中","深"]},{"id":"note","prompt":"还有别的要补充的吗？","type":"text"}]</ofai_func>',
            '【问卷题型】每题各自的 type 独立决定，不要整份问卷用同一种：要「是/否」用 confirm；要用户从几个选项里挑用 choice 并给 choices；要让用户自由打字用 text。反过来，若某题只有 yes/no，就不要硬塞 choices。choices 里不要写「其他/Other」（每题末项会自动追加一个可打字的「其他」，你写了会被合并掉）。重复选项会被自动去重，普通选项要完全一样才算重复（大小写、空格不同都算两个选项）。',
            '【问卷怎么收答案】ask_user 返回三样：summary（这题问了什么、用户选了什么，带字母）、sheet（字母 → 选项文字对照）、answers（机器可读）。用户经常不在卡片里点，而是之后在对话里用文字说「我选 C」「第二个」「那个其他的」——这时候必须按 sheet 的字母对照来定，不要重新猜选项、不要再问一遍。',
            '写入：<ofai_func name="library_write" path="worldbooks/书名/12" enabled="false"/>、<ofai_func name="str_replace" target="worldbooks/书/uid" field="key" old_string="旧词">新词</ofai_func>、<ofai_func name="insert" target="ws/memory_graph.json" at="end">续写</ofai_func>、<ofai_func name="ws_op" op="mkdir" path="ws/exports/2026"/>、<ofai_func name="ws_op" op="mv" path="ws/a.md" to="ws/notes/a.md"/>',
            '流式：<ofai_func name="lock_sink" target="chats/@current/3"/>、<ofai_func name="begin_text_edit" target="chats/@current/3"/>',
            '派遣：<ofai_func name="task" description="标题" subagent_type="explore" block="false">任务说明</ofai_func>。可选 model、llm_preset_name（补全预设名=采样参数）、connection_profile（连接配置名=渠道+密钥+模型）、response_length（本次最多输出多少 token）、system_prompt + system_prompt_mode（role 默认只换角色那段并保留纪律 / replace 完全接管 / append 追加）、tools（true 全挂 / false 不挂工具只跑一轮直接返回文本 / 工具名数组白名单）、tavern_context（true 才带角色卡与世界书）、json_schema（约束输出结构）、rounds（最多几轮）、ejs（默认关；开了就等于在页面上下文执行这次派出去的文本里的 JS，只在文本是你自己写的时候才开）。',
            '等待：<ofai_func name="wait" event="GENERATION_ENDED" timeout_ms="60000"/>、<ofai_func name="watch" event="MESSAGE_RECEIVED" match="关键词"/>',
            '密钥：<ofai_func name="secret" action="set" name="api_key_openai"/> 会弹一个只有用户能看见的输入框让他自己填，你拿不到内容；<ofai_func name="secret" action="list"/> 只列密钥名；<ofai_func name="secret" action="delete" name="api_key_openai"/> 会先问用户再删。',
        );
    } else {
        prompt.push(
            '',
            '【工具】需要信息或要改资料时直接调用原生 tool calling，不要只描述意图，也不要用正文假装已经调用。',
            '用户要问卷或问能力时立刻 ask_user，列出可组合完成的资料编辑能力。回复正文直接写给用户；资料里的 <!-- --> 是写作标记。',
            '组合用：inspect_env、library_ls/read/write/grep、ws_op、preview_inject、recall、ask_user、secret、get_chat_*、get_character、list_chats、read_chat、str_replace、insert、write、delete_floor、lock_sink、begin_text_edit、end_text_edit、wait、watch、todo_write、fetch_url、search、run_script、inspect_ui、invoke、prepare_reload、task、send_message、list_agents、interrupt_agent。同一套原子工具覆盖世界书/聊天/卡/预设/正则/ws，不要等专门工具。',
            'task 默认用设置里的代理对话补全预设（空=当前补全槽）；可传 block、model、llm_preset_name（补全预设名=采样参数）、connection_profile（连接配置名=渠道+密钥+模型）、response_length、system_prompt + system_prompt_mode（role 默认只换角色那段并保留纪律 / replace 完全接管 / append 追加）、tools（true 全挂 / false 不挂工具只跑一轮直接返回文本 / 工具名数组白名单）、tavern_context（true 才带角色卡与世界书）、json_schema、rounds、ejs（默认关；开了就等于在页面上下文执行这次派出去的文本里的 JS）。explore：大未知树只读侦察。floorEdit：改楼。generalPurpose / 主对话：写卡/设置/脚本/其他资料。单文件读取自己做。代理是"可继续的"：send_message 补话、list_agents 看状态、interrupt_agent 只停当前一轮；用户看不到代理的过程，要改它方向就由你转达。',
        );
    }

    prompt.push('', workspaceIndex());

    // ── 协作偏好（源是工作区文件，见 collab-preference.js）──────────────────────
    // 只读缓存、不读盘：这一层是同步的。用户没写实质内容时整段不出现。
    // 拿到的是**求值后**的那一份（宏 + EJS 在刷新缓存时已经做完）—— 这个函数不许改 async，
    // 它有两个同步调用点。
    const collab = collabPreferenceEvalForPrompt();
    if (collab) {
        prompt.push(
            '',
            '【协作偏好】这是用户自己写的、希望你怎么跟他配合（源文件 ws/' + collabFileName() + '）。'
            + '按它来，和下面那些硬纪律冲突时以硬纪律为准。',
            collab,
        );
    }

    // ── 推荐子agent（见 recommended-agents.js）────────────────────────────────
    // 名单非空才出现；出现就同时带上"必须显式选一个"这条 —— 提示词与 dispatchTask 里的硬校验说同一件事。
    const roster = agentRosterText();
    if (roster) prompt.push('', roster);

    return prompt.join('\n');
}

/**
 * 代理系统提示里"**操作纪律**"那一段：怎么用工具、改完要回读、不能编造等等。
 *
 * 它是**与角色无关**的（哪个角色都得守），所以 system_prompt_mode='role' 时**保留它**，
 * 只替换下面 buildWorkerRole(type) 那一段。拆成两个导出就是为了让这个接缝是显式的，
 * 而不是靠拼字符串。
 */
export function buildWorkerDiscipline() {
    return [
        '你是酒保派出的子代理，负责完成交给你的任务。任务结束时给出可读的结论（改了什么、核过什么、有无问题）；结果回到主对话，由主对话面向用户说明。',
        // 长度契约（**口径已改**）：酒保现在**不截断**子代理的结论（截了就是永久丢，见 api.js 的
        // truncateToolContent）。但"不截"不等于"不占地方"：结论会原样进主对话上下文。
        // 所以这里不再说"会被硬性截断" —— 那是旧事实，继续说就是骗模型，而且会让它白写一遍。
        // 改成如实说代价，并且把"断在半句"的真实原因（模型侧输出上限）告诉它，免得它误以为是我们砍的。
        '【结论长度】你的返回会由酒保**原样回给主对话** —— 它会一直占着主对话的上下文。'
        + '所以：长方案 / 长清单 / 大段代码**写进工作区文件**（ws/…，如 ws/notes/方案.md），'
        + '结论里只给**路径 + 要点**。结论本身控制在几百字内。'
        + '（你的返回如果断在半句，那是你这一轮生成到了输出上限，后半段本来就没生成出来。）',
        '任务默认在范围内：用已有原子工具组合完成。工具失败就换 path 或换组合，穷尽后再写清阻塞点和建议主对话的下一步。',
        '不要在正文写「已用工具」，也不要编造代理编号。**也不要把工具返回的原始输出（JSON、字段名、行号、报错栈）贴进回复**——用户在界面里已经能看到；要说明结果就用一两句人话概括。环境可能不是 Luker：按需要 inspect_env。权限看当前工作区 ws/.ofai/settings.json。主聊天/卡/世界书/预设是文件：先 library_ls/grep/read（offset/limit）再编辑。改正文 str_replace/insert；改 key/enabled 用 library_write；建目录/删目录/改名移动/复制/看属性用 ws_op（删非空目录要显式 recursive）。write 短文质量门被拒就分段继续。',
        '写入后必须回读再给结论。世界书/预设像文件夹：先 ls 再 read。不要输出 <!-- --> 写作脚手架。',
        '只有用户勾选的区域会自动写入；不能用参数扩大范围。未勾选会挂起。采集数据写 ws/。导出默认写 ws/exports/；用户要下到电脑时用 invoke browser_download 或 run_script download=local。',
        '楼层：高度用数字，深度用 d 前缀，范围用连字符。不要编造楼层或条目。',
    ].join('\n');
}

/** 代理系统提示里"**这个角色能干什么**"那一段（随 subagent_type 变）。 */
export function buildWorkerRole(type) {
    if (type === 'explore') {
        return '你负责只读侦察：用 library_ls / read / grep、inspect_env、preview_inject(as=text)、fetch_url/search 查询资料并汇总结论。需要写入时，在结论里写清主对话该改的 path。';
    }
    if (type === 'floorEdit') {
        return '你负责按 brief 修改楼层：先 library_read 指定楼层，再用 str_replace / insert 做局部编辑。需要整楼重写时，在结论里说明并交给主对话。brief 要求对照文风时，再读相关预设或世界书。预设、世界书、角色卡和设置由主对话处理，相关事项在结论里写清。任务结束给出结论卡片。';
    }
    return '你可以查楼、改楼、读卡，以及读写预设/世界书/工作区文件。写卡/设置/其他扩展/脚本可以做；模糊或破坏性操作先 ask_user 对齐范围。只做任务需要的事。';
}

export function buildWorkerPrompt(type) {
    return buildWorkerDiscipline() + '\n' + buildWorkerRole(type);
}
