/**
 * 上下文压缩（compaction）—— 照 DeepSeek harness 的 `dsh-compaction-basic` 那一套做。
 *
 * 一句话讲清楚它和现有那两个开关的区别：
 *   · 「发送最近几轮对话」（historyDepth）和「压缩较早的对话」（ctxTrimToolResults）都是**按条数/回合**砍，
 *     不管这些内容到底占多少 token；
 *   · 这里是**按 token 预算**：先把整段历史按这套接口的窗口算压力，超过阈值才动手，
 *     把最旧的一段交给模型写成分节检查点，近期那段逐字保留 —— 也就是 DSH 的做法。
 *
 * 与 DSH 对齐的三件事（数值见 context-window.js）：
 *   1. 阈值 W×0.8 与 W−O−65536 取小；逐字保留 (W−O)×0.16；
 *   2. 摘要是一次**独立模型调用**，输出是一份固定结构的 Markdown 检查点；
 *   3. 替换而不是追加：检查点**顶替**被压缩的那段历史，后面接逐字保留的近期尾巴。
 *
 * 摘要输入**照抄 DSH**（`dsh-compaction-basic` 的 `summarizeWithLlm`）：
 *   messages = [...这一轮真正要发的 messages, { role: 'user', content: COMPACTION_INSTRUCTION }]
 *
 * 早先这里是"把被压缩的一段拍平成纯文本再拼一条 user 消息"。那条路有个死结：拍平的转写
 * **自己就可能比模型窗口还大**（逐条只截到 6000/1500 字，条数不设上限），于是"用来压缩的那次调用"
 * 先超窗 —— 撞超窗时本该救火的那一步，自己先烧了。改成"回放这一轮请求 + 一条指令"之后，
 * 只要请求能被裁到预算内，摘要调用就必然塞得下（见 summaryInputCap 的算术）。
 *
 * 预算的三种尺子（t320 起严格区分，混用会漏掉一条指令的钱）：
 *   threshold —— 整包输入的上限（`min(W×0.8, W−O−65536)`）；
 *   cap       —— 整包**实测**输入（messages + 指令）的上限 = threshold − 指令；
 *   fitCap    —— 裁"不含指令的那份副本"时用的预算 = cap − 指令 − 兜底余量（见 SUMMARY_INPUT_SLACK_*）。
 *
 * 与 DSH 一致的三处：先做**不花模型调用**的工具结果瘦身（参数照抄 dsh-compaction-tool-result-pruner）、
 * 仍然塞不下时从最旧整块丢并**写明丢了什么**、失败重试 1 次且不挡这一轮。
 * 与 DSH 不同的一处：瘦身只作用在摘要输入这份副本上，不改历史（历史里的工具结果保持原样，
 * 用户看到的对话不变）。
 */
import { OFAI } from './state.js';
import { addCompaction, checkpointMessage, COMPACT_PREAMBLE } from './compact-surface.js';
import { addLog } from '../ui/log.js';
import { getCtx } from './env.js';
import { lastContextUsage, readLiveApiSnapshot } from './api.js';
import { assistantTextOf, runGenerateRound } from './stream.js';
import { buildCoordinatorMessages, toolRecapLine } from './prompt.js';
import { scheduleSessionSave } from './persist.js';
import {
    RETAIN_RATIO, THRESHOLD_RATIO, resolveBudget, resolveContextWindow, summarizeBudget, summaryInputCap, windowKeysOf,
} from './context-window.js';

/**
 * 检查点开头的固定前导（与 DSH `CHECKPOINT_PREAMBLE` 逐字一致，定义在 compact-surface.js）。
 *
 * 为什么必须固定：它是"这段是被压缩过的"的唯一标记。模型看了这句才不会把检查点当成
 * 用户刚说的话去回应，也不会在下一轮里 recap 一遍"我之前做过什么"。
 */
export { COMPACT_PREAMBLE, SUMMARY_CLOSE_TAG, SUMMARY_OPEN_TAG } from './compact-surface.js';

/**
 * 摘要指令 —— **逐字照抄** `@deepseek-ai/dsh-compaction-basic/lib/index.js` 的
 * `COMPACTION_INSTRUCTION`（2026-12-04，随包的 0.2.1-rc.2）。
 *
 * 一处都不许改，理由（也是 DSH 的设计）：
 *   · 它以**普通 user 消息**的形式追加在"这一轮真正要发的对话"后面，而不是另设一条
 *     summarizer 系统提示词 —— 这样辅助调用就是上一轮请求的**真前缀**，提供方的 KV 缓存
 *     直接复用，不会为了一次压缩把整份上下文重新计费；
 *   · 八个分节是最小完备集：诉求、概念、文件代码、错误修正、未完成、当前进度、下一步、
 *     关键上下文。缺任何一节，接手的模型都会在某一类信息上瞎猜；
 *   · "Do NOT mention this summarization request or that the context was compacted" 是
 *     防止摘要里出现"上下文被压缩过"这类元信息 —— 它会让后面的模型开始解释自己。
 *
 * 早先这里被"本地化"过（分节标题翻成中文、语言要求改成跟随对话语言）。那是错的：
 * 用户要的是照抄，而且实测中文分节会让模型把摘要写成"总结这段剧情"而不是"工程交接"。
 */
export const COMPACT_INSTRUCTION = [
    'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
    '',
    'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
    '',
    '## Primary Request and Intent',
    "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
    '',
    '## Key Technical Concepts',
    '- [technologies, frameworks, patterns, and conventions in play]',
    '',
    '## Files and Code',
    '- [exact path: why it matters, key changes or snippets]',
    '',
    '## Errors and Fixes',
    '- [error: how it was resolved, plus any related user feedback]',
    '',
    '## Pending Jobs',
    '- [explicitly requested work not yet completed]',
    '',
    '## Current Work',
    '- [precisely what was in progress at this checkpoint]',
    '',
    '## Next Step',
    '- [the single next action, directly in line with the most recent request, or "(none)"]',
    '',
    '## Critical Context',
    '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
    '',
    'Rules:',
    '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
    '- Capture user feedback and explicit instructions faithfully, especially corrections.',
    '- Do NOT mention this summarization request or that the context was compacted.',
    '- Output only the checkpoint text: do not call any tool or take any other action.',
    '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
].join('\n');

const MSG_OVERHEAD = 4;
const CJK_RE = /[\u1100-\u11FF\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60\uFFE0-\uFFE6]/;

/**
 * 分词器不可用时的兜底估算。
 *
 * 不用 DSH 那条"四个字符一个 token"：它对中文低估得厉害（一个汉字通常就是 1 token），
 * 而这边对话几乎全中文 —— 用它会算出"还有一大截余量"，然后一头撞在上下文上限上。
 * 所以按字符类别分开算：CJK 一个字一个 token，其余四个字符一个。
 */
export function estimateTokens(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    let cjk = 0;
    let other = 0;
    for (const ch of s) {
        if (CJK_RE.test(ch)) cjk++;
        else other++;
    }
    return Math.ceil(cjk + other / 4) + MSG_OVERHEAD;
}

/** 一条消息里"模型看得到"的文本。 */
export function messageText(msg) {
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
        return msg.content.map((p) => (p && typeof p === 'object' ? String(p.text || '') : String(p || ''))).join('\n');
    }
    return msg.content == null ? '' : String(msg.content);
}

/**
 * 数一条文本的 token：**能用酒馆的真分词器就用它**（`getTokenCountAsync`，跑在 worker 里），
 * 拿不到才退回上面的估算。这就是"分词器 token 预算兼容"：预算单位是真 token，
 * 不是在字符数上做除法。
 */
export async function tokensOfText(text, ctx) {
    const s = String(text == null ? '' : text);
    if (!s) return MSG_OVERHEAD;
    const c = ctx || safeCtx();
    try {
        if (c && typeof c.getTokenCountAsync === 'function') {
            const n = await c.getTokenCountAsync(s);
            if (Number.isFinite(n) && n > 0) return n + MSG_OVERHEAD;
        }
    } catch { /* 分词器不可用就走估算 */ }
    return estimateTokens(s);
}

function safeCtx() {
    try { return getCtx(); } catch { return null; }
}

/** 一串消息（请求体形状）合计多少 token。 */
export async function measureMessages(messages, ctx) {
    const c = ctx || safeCtx();
    let total = 0;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
        total += await tokensOfText(messageText(list[i]), c);
        if ((i & 7) === 7) await new Promise((r) => setTimeout(r, 0));
    }
    return total;
}

/** 一条历史消息折算成"摘要看得懂的一行"，工具过程用一行概览代替。 */
function transcriptLine(msg) {
    if (!msg) return '';
    const clip = (s, n) => {
        const t = String(s == null ? '' : s);
        return t.length > n ? t.slice(0, n) + '…（共 ' + t.length + ' 字）' : t;
    };
    if (msg.kind === 'checkpoint') {
        return '## 早前的检查点（可以合并进这一次）\n' + clip(msg.summary || messageText(msg), 24000);
    }
    if (msg.kind === 'subagent_card') {
        return '[子 Agent「' + String(msg.title || '') + '」 ' + String(msg.status || '') + ']\n' + clip(msg.payload || msg.content, 3000);
    }
    if (msg.kind === 'system_card' || msg.kind === 'watch_card') {
        return '[系统] ' + clip(msg.payload || msg.content, 2000);
    }
    if (msg.role === 'tool') {
        return '[工具结果] ' + clip(messageText(msg), 1500);
    }
    if (msg.role === 'user') {
        return '[用户] ' + clip(messageText(msg), 6000);
    }
    if (msg.role === 'assistant') {
        const body = clip(messageText(msg) || msg.streamText || '', 6000);
        const recap = toolRecapLine(msg.parts);
        return '[助手] ' + body + (recap ? '\n' + recap : '');
    }
    return '';
}

/**
 * 拍平转写（**已经不用它当摘要输入了**，只留给验证脚本量"被压段本来多大"）。
 *
 * 保留的理由：改前改后的对照要一个"同样的历史，老办法会发多大"的基准。
 */
export function spanTranscript(history) {
    const list = Array.isArray(history) ? history : [];
    const out = [];
    for (const m of list) {
        const line = transcriptLine(m);
        if (line && line.trim()) out.push(line);
    }
    return out.join('\n\n');
}

/** 这条历史消息算不算"一个新的回合开始"（与 prompt.js 的回合定义一致：可见的用户消息）。 */
function isTurnStart(msg) {
    return !!msg && !msg.draft && msg.role === 'user'
        && msg.kind !== 'subagent_card' && msg.kind !== 'checkpoint' && msg.kind !== 'system_card' && msg.kind !== 'watch_card';
}

function newCheckpoint(summary, spanCount, scope) {
    const body = String(summary || '').trim();
    return {
        mid: 'm_cp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        role: 'user',
        kind: 'checkpoint',
        hidden: false,
        content: COMPACT_PREAMBLE + '\n\n<compacted-summary>\n' + body + '\n</compacted-summary>',
        summary: body,
        spanCount,
        scope: scope || 'main',
        at: Date.now(),
    };
}

/**
 * 工具结果瘦身参数：**照抄** `@deepseek-ai/dsh-compaction-tool-result-pruner` 的默认值
 * （thresholdChars 8192 / headChars 4096 / tailChars 1024）。
 *
 * 为什么先瘦身再摘要：这一步不花模型调用，往往一步就把"塞不下"变成"塞得下"；
 * 而且被裁掉的都是中段的大段日志，头尾（命令、结论、报错）都还在。
 */
export const PRUNE_TOOL_RESULT = { thresholdChars: 8192, headChars: 4096, tailChars: 1024 };
const PRUNE_MARKER = '\n\n[... 工具结果中段已裁掉（摘要输入瘦身） ...]\n\n';

/** 超长工具结果 → 头 + 标记 + 尾；没超就返回 null（表示不用动）。 */
function pruneText(text) {
    const s = String(text == null ? '' : text);
    if (s.length <= PRUNE_TOOL_RESULT.thresholdChars) return null;
    return s.slice(0, PRUNE_TOOL_RESULT.headChars) + PRUNE_MARKER + s.slice(s.length - PRUNE_TOOL_RESULT.tailChars);
}

/**
 * 摘要输入这份副本上的工具结果瘦身。
 *
 * 只改 role==='tool' 的 content；assistant 的 tool_calls 参数不动（那是"它要干什么"，
 * 比结果更能说明意图，而且通常不长）。改的是副本，历史原样。
 */
function pruneToolResults(list) {
    let pruned = 0;
    const messages = list.map((m) => {
        if (!m || m.role !== 'tool') return m;
        const next = pruneText(messageText(m));
        if (next == null) return m;
        pruned += 1;
        return { ...m, content: next };
    });
    return { messages, pruned };
}

/** 一条协议消息"实际发出去的样子"：正文 + tool_calls 的 JSON（参数也能很大）。 */
function protocolTextOf(msg) {
    if (!msg) return '';
    let text = messageText(msg);
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        try { text += '\n' + JSON.stringify(msg.tool_calls); } catch { /* 序列化不了就只算正文 */ }
    }
    return text;
}

/** "更早了省略多少"那句话的预留（宁可多留：它自己也算在预算里）。 */
const OMIT_NOTICE_RESERVE = 320;

/**
 * 摘要输入的**兜底余量**：在"扣掉指令"之外再留一段，保证实测整包一定 ≤ cap。
 *
 * 为什么要留两段（先扣指令、再扣余量）：
 *   · `cap = threshold − 指令` 这一步换算，是给**整包实测输入**（messages + 指令）定的上限；
 *     而 `fitSummaryMessages` 手上那份副本**不含**指令（指令在 `writeCheckpoint` 才追加）。
 *     早先把 cap 直接当"messages 副本"的预算用，等于把那条指令算了两遍又抵消掉 ——
 *     整包能顶到 `cap + 指令`。t320 之前的实测：b 场景整包 799,414 > cap 799,137（超 277），
 *     277 就是"整单元丢到哪停"的粒度把 863 的缺口补回去一部分。
 *   · 再一段余量兜"数不准"：我们逐条数的是 `getTokenCountAsync(正文) + 4`，提供方算的是带
 *     chat template 的整包，每条消息的 role / 分隔符未必只值 4 个 token，条数越多偏得越多；
 *     分词器 worker 挂掉时还会退到 `estimateTokens` 的字符估算，那本来就会飘。
 *
 * 取 `max(1024, cap × 2%)`：小窗口（子 Agent 20 万档，cap 8.36 万）留 1,672 token —— 约半条工具结果；
 * 大窗口（100 万档，cap 79.9 万）留 15,983 token —— 只有窗口的 1.5%，换"任何场景都撞不到上限"。
 */
const SUMMARY_INPUT_SLACK_MIN = 1024;
const SUMMARY_INPUT_SLACK_RATIO = 0.02;

export const SUMMARY_INPUT_MARGIN = { minTokens: SUMMARY_INPUT_SLACK_MIN, ratio: SUMMARY_INPUT_SLACK_RATIO };

/** 兜底余量（给 cap 算，不给窗口算：cap 已经扣过 65536 的绝对余量了）。 */
export function summaryInputSlack(capTokens) {
    const c = Math.max(0, Math.floor(Number(capTokens) || 0));
    return Math.max(SUMMARY_INPUT_SLACK_MIN, Math.ceil(c * SUMMARY_INPUT_SLACK_RATIO));
}

function omitNotice(dropped, droppedTokens) {
    return {
        role: 'system',
        content: '（本次摘要输入的更早部分已省略：' + dropped + ' 条消息、约 ' + droppedTokens
            + ' token 不在输入里。这部分内容你看不到，不要臆测或补写；需要时按下面能看到的证据说话。）',
    };
}

/**
 * 把消息切成"不可拆的单元"：assistant 的 tool_calls 与紧跟其后的 tool 结果算一个单元。
 *
 * 丢的时候只丢整单元，否则会留下一个"没有调用方的工具结果"—— 那比丢内容更糟：
 * 模型会把结果当成本轮的新信息去用。
 */
function splitUnits(list) {
    const units = [];
    for (let i = 0; i < list.length; i++) {
        const unit = { from: i, to: i + 1 };
        const m = list[i];
        if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            let j = i + 1;
            while (j < list.length && list[j] && list[j].role === 'tool') j++;
            unit.to = j;
            i = j - 1;
        }
        units.push(unit);
    }
    return units;
}

/**
 * 把"这一轮真正要发的那份 messages"裁进摘要输入预算。
 *
 * 顺序（与 DSH 一致）：① 工具结果瘦身（不花模型调用）② 还超就从最旧整单元丢，
 * 并留一条**声明**告诉模型"更早的部分不在输入里，别编"。
 *
 * `headLen` 之前的部分（系统提示词；子 Agent 还有任务书）永远不动 —— 那是"我是谁、我在干什么"。
 *
 * @returns {Promise<null | {messages: Array, totalTokens: number, dropped: number, droppedTokens: number, pruned: number}>}
 */
async function fitSummaryMessages({ messages, headLen, capTokens, ctx }) {
    const list = Array.isArray(messages) ? messages : [];
    const cut = Math.max(0, Math.min(Number.isInteger(headLen) ? headLen : 0, list.length));
    const head = list.slice(0, cut);
    const body = list.slice(cut);
    const prunedInfo = pruneToolResults(body);
    const body2 = prunedInfo.messages;

    let headTokens = 0;
    for (const m of head) headTokens += await tokensOfText(protocolTextOf(m), ctx);
    const cost = [];
    for (let i = 0; i < body2.length; i++) {
        cost.push(await tokensOfText(protocolTextOf(body2[i]), ctx));
        if ((i & 7) === 7) await new Promise((r) => setTimeout(r, 0));
    }

    const units = splitUnits(body2);
    const unitCost = units.map((u) => {
        let n = 0;
        for (let i = u.from; i < u.to; i++) n += cost[i] || 0;
        return n;
    });
    let bodyTokens = unitCost.reduce((n, v) => n + v, 0);

    // 最少留一个单元：全丢光等于"没有可摘要的内容"，那就该失败而不是编一份检查点。
    let droppedUnits = 0;
    let dropped = 0;
    let droppedTokens = 0;
    const need = () => headTokens + bodyTokens + (droppedUnits > 0 ? OMIT_NOTICE_RESERVE : 0);
    while (need() > capTokens && droppedUnits < units.length - 1) {
        const u = units[droppedUnits];
        dropped += u.to - u.from;
        droppedTokens += unitCost[droppedUnits];
        bodyTokens -= unitCost[droppedUnits];
        droppedUnits += 1;
    }
    if (droppedUnits >= units.length || need() > capTokens) return null;

    const keptFrom = units[droppedUnits].from;
    const kept = body2.slice(keptFrom);
    let notice = null;
    let noticeTokens = 0;
    if (dropped > 0) {
        notice = omitNotice(dropped, droppedTokens);
        noticeTokens = await tokensOfText(protocolTextOf(notice), ctx);
    }
    if (headTokens + bodyTokens + noticeTokens > capTokens) return null;

    return {
        messages: notice ? [...head, notice, ...kept] : [...head, ...kept],
        totalTokens: headTokens + bodyTokens + noticeTokens,
        dropped,
        droppedTokens,
        pruned: prunedInfo.pruned,
        kept: kept.length,
    };
}

/** 摘要失败重试几次：照 DSH 的 `compactionRetries: 1`（一次就够，且每次都是真金白银）。 */
const COMPACTION_RETRIES = 1;

/**
 * 让模型写检查点。失败就抛 —— 调用方决定是"这轮照常发"还是"强制截断兜底"。
 *
 * 请求形状照抄 DSH：**这一轮真正要发的 messages 原样回放**，指令作为最后一条 user 消息。
 * 这样摘要调用就是"这条对话的续写"，提供方的热前缀能复用，内容也不会经过二次转写失真。
 */
async function writeCheckpoint({ messages, snapshot, abortSignal, budget, scope }) {
    const snap = snapshot || readLiveApiSnapshot();
    const taskMessages = [...messages, { role: 'user', content: COMPACT_INSTRUCTION }];
    let lastError = null;
    for (let attempt = 0; attempt <= COMPACTION_RETRIES; attempt += 1) {
        if (abortSignal && abortSignal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
        try {
            const result = await runGenerateRound({
                taskMessages,
                tools: null,
                abortSignal,
                snapshot: snap,
                // 输出预算 = 余量与**这套接口的输出上限**取小（见 summarizeBudget）。
                // 上限就在这份 snapshot 里（`readLiveApiSnapshot().maxTokens`），必须一起传进去 ——
                // 只传 budget 的话 summarizeBudget 拿不到 maxTokens，会退回 65,536 的老行为。
                responseLength: summarizeBudget(budget, snap && snap.maxTokens),
                // 不流式：这是后台的一次辅助调用，界面只该看到"正在压缩上下文"。
                onDelta: null,
            });
            const text = String(assistantTextOf(result) || '').trim();
            if (!text) throw new Error('摘要模型没有返回文本');
            addLog('上下文压缩：摘要已生成', { scope: scope || 'main', chars: text.length });
            return text;
        } catch (e) {
            if (abortSignal && abortSignal.aborted) throw e;
            if (e && (e.name === 'AbortError' || e.name === 'abort')) throw e;
            lastError = e;
            addLog('上下文压缩：摘要调用失败' + (attempt < COMPACTION_RETRIES ? '，重试一次' : ''),
                String((e && e.message) || e).slice(0, 200));
        }
    }
    throw lastError || new Error('摘要调用失败');
}

/**
 * 摘要这一段：先算上限、再裁输入、再调模型。**任何情况下这次请求都不超窗。**
 *
 * @param {{messages: Array, headLen: number, snapshot: object, budget: object, ctx: object, scope: string, abortSignal: AbortSignal}} args
 * @returns {Promise<{summary: string, stats: object}>}
 */
async function summarizeSpan({ messages, headLen, snapshot, budget, ctx, scope, abortSignal }) {
    const envelope = await tokensOfText(COMPACT_INSTRUCTION, ctx);
    // cap 的口径 = **整包实测输入**（messages + 指令）的上限，见 context-window.js 的 arithmetic。
    const cap = summaryInputCap(budget, envelope);
    if (cap <= 0) throw new Error('摘要输入预算为 0（窗口装不下一份指令）');
    // 两份预算的差：cap 是"整包"，fit 手上这份不含指令 ⇒ 先减指令，再减兜底余量（见 SUMMARY_INPUT_SLACK_*）。
    // 恒等式：实测整包 = fit.totalTokens + 指令 ≤ fitCap + 指令 = cap − 余量 < cap。
    const slack = summaryInputSlack(cap);
    const fitCap = Math.max(0, cap - envelope - slack);
    const fit = await fitSummaryMessages({ messages, headLen, capTokens: fitCap, ctx });
    if (!fit) throw new Error('摘要输入装不下：连最新的一条都超出预算 ' + fitCap + ' token');
    const summary = await writeCheckpoint({
        messages: fit.messages, snapshot, abortSignal, budget, scope,
    });
    return {
        summary,
        stats: {
            // 整包口径（fit 的估算 + 那条指令）：跟 summaryCap 同一个尺子，日志里能直接对比。
            summaryInput: fit.totalTokens + envelope,
            summaryCap: cap,
            summaryFitCap: fitCap,
            summarySlack: slack,
            summaryEnvelope: envelope,
            summaryMessages: fit.messages.length,
            summaryDropped: fit.dropped,
            summaryDroppedTokens: fit.droppedTokens,
            summaryPruned: fit.pruned,
        },
    };
}

/** 开头连续几条系统消息（摘要输入里永远不动的那一段）。 */
function leadingSystemCount(messages) {
    let i = 0;
    while (i < messages.length && messages[i] && messages[i].role === 'system') i += 1;
    return i;
}

/**
 * 被压段归档：`.ofai/archive/<convId>/<时间>-<压缩id>.json`，写进**当前工作区**的文件树，
 * 所以它会跟着账号备份一起上服务端（客户端回写、分块、冲突副本那一套全都现成）。
 *
 * 为什么还要这一份，既然正文已经不删了：
 *   · 正文被"对端旧快照覆盖"这种事真的发生过（2026-12-04 12:25，那条终末地会话就被
 *     一份 11-29 的旧正文盖掉了索引指针）—— 覆盖发生时，归档文件是独立实体，不受影响；
 *   · 代价可控：一份 JSON，压缩一次写一次，不参与每次发送。
 * 上限 12 MB：再大就只写摘要 + 说明，不写正文 —— 归档不能变成第二个存储黑洞。
 */
export const ARCHIVE_MAX_BYTES = 12 * 1024 * 1024;

export async function archiveCompactedSpan({ convId, rec, span } = {}) {
    const id = String(convId || '');
    const 段 = Array.isArray(span) ? span : [];
    if (!id || !段.length || !rec) return '跳过（缺会话 id / 空段）';
    const payload = {
        magic: 'OFAI-COMPACTION-ARCHIVE',
        version: 1,
        convId: id,
        compactionId: String(rec.id || ''),
        startMid: String(rec.startMid || ''),
        endMid: String(rec.endMid || ''),
        spanCount: 段.length,
        spanTokens: Number(rec.spanTokens) || 0,
        at: Number(rec.at) || Date.now(),
        summary: String(rec.summary || ''),
        messages: 段.map((m) => ({
            mid: m && m.mid ? String(m.mid) : '',
            role: m && m.role ? String(m.role) : '',
            kind: m && m.kind ? String(m.kind) : '',
            at: Number(m && m.at) || 0,
            content: m ? m.content : '',
        })),
    };
    let text = JSON.stringify(payload);
    if (text.length > ARCHIVE_MAX_BYTES) {
        payload.truncated = true;
        payload.messages = [];
        text = JSON.stringify(payload) + '\n（被压段超过 ' + ARCHIVE_MAX_BYTES + ' 字节，正文未归档）';
    }
    const stamp = new Date(Number(rec.at) || Date.now()).toISOString().replace(/[:.]/g, '-');
    const rel = '.ofai/archive/' + id + '/' + stamp + '-' + String(rec.id || 'cp') + '.json';
    const mod = await import('./persist.js');
    if (typeof mod.writeWorkspaceFile !== 'function') return '跳过（持久层没有 writeWorkspaceFile）';
    const wsId = OFAI.currentWorkspaceId || '';
    if (!wsId) return '跳过（没有当前工作区）';
    await mod.writeWorkspaceFile(wsId, rel, text, 'application/json');
    return rel + '（' + text.length + ' B）';
}

/**
 * 主对话：按 token 预算把最旧的一段换成检查点。
 *
 * 切点永远落在**回合起点**（用户消息）上：切在回合中间会把 "助手说要调用工具 / 工具结果"
 * 拆散，下一轮请求直接协议不合法。
 *
 * @returns {Promise<null | {removed: number, kept: number, retained: number, threshold: number, window: number}>}
 */
export async function compactMainHistory({ snapshot, abortSignal, force = false, budgetOverride = null, buildMessages = null } = {}) {
    const history = Array.isArray(OFAI.convHistory) ? OFAI.convHistory : [];
    if (history.length < 4) return null;
    const snap = snapshot || readLiveApiSnapshot();
    const { window } = resolveContextWindow(windowKeysOf(snap, OFAI.settings && OFAI.settings.mainApiPreset));
    const budget = budgetOverride || resolveBudget(window, snap.maxTokens);
    if (!budget.ok) {
        addLog('上下文压缩：预算配置不成立，跳过', budget.reason);
        return null;
    }
    const ctx = safeCtx();
    const starts = [];
    for (let i = 0; i < history.length; i++) if (isTurnStart(history[i])) starts.push(i);
    if (starts.length < 2) return null;

    // 从最后往前数：先给"逐字保留"留够预算，剩下的才是最旧那一段。
    let retained = 0;
    let cutTurn = starts.length;
    for (let t = starts.length - 1; t >= 0; t--) {
        const from = starts[t];
        const to = t + 1 < starts.length ? starts[t + 1] : history.length;
        const segTokens = await measureMessages(history.slice(from, to).map((m) => ({ content: transcriptLine(m) })), ctx);
        // 强制档（上下文溢出了）：一条都不留，能压多少压多少。
        if (!force && retained + segTokens > budget.retain) { cutTurn = t + 1; break; }
        retained += segTokens;
        cutTurn = t;
    }
    // force（撞上提供方的上下文错误）时上面那个循环一条都不 break，cutTurn 会停在 0 —— 那等于
    // "没有要压的"，正好是我们最不想看到的结果。强制档的最小保留是**最后一个回合**：
    // 它是要接着说的那一轮，压掉它等于把用户刚说的话吃了。
    if (force && cutTurn <= 0) cutTurn = starts.length > 1 ? starts.length - 1 : 0;
    if (cutTurn <= 0) return null;
    const cutIdx = starts[cutTurn];
    if (!(cutIdx > 0)) return null;
    const span = history.slice(0, cutIdx);
    if (!span.length) return null;
    const tail = history.slice(cutIdx);

    // 摘要输入 = **这一轮真正要发的那份 messages**（generate.js 有现成的就传进来，
    // 没有就按同一个构建函数现建一份），再补一条指令。不再把这段历史拍平重拼 —— 见文件头。
    const prepared = typeof buildMessages === 'function' ? await buildMessages() : buildCoordinatorMessages();
    const requestMessages = Array.isArray(prepared) ? prepared : [];
    if (!requestMessages.length) return null;
    const { summary, stats } = await summarizeSpan({
        messages: requestMessages,
        headLen: leadingSystemCount(requestMessages),
        snapshot: snap,
        budget,
        ctx,
        scope: 'main',
        abortSignal,
    });
    const checkpoint = checkpointMessage({
        id: 'cp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        summary,
        spanCount: span.length,
        at: Date.now(),
    });

    // ── DSH 的两道闸 ───────────────────────────────────────────────────────────
    // ① 摘要必须真的**更小**，否则不许落盘（dsh-compaction-basic：拒绝不缩小源内容的摘要）。
    //    被压段照原文全量计费；检查点按它实际要发出去的正文（前导 + 摘要）计费。
    const spanTokens = await measureMessages(span.map((m) => ({ content: messageText(m) })), ctx);
    const cpTokens = await tokensOfText(checkpoint.content, ctx);
    if (!(cpTokens < spanTokens)) {
        addLog('上下文压缩：摘要没有变小，拒绝落盘', { spanTokens, cpTokens });
        return null;
    }

    // ② 只记一条压缩到**表层表**上，正文一个字都不删 —— 这是 DSH 的语义：
    //    原始事件仍在会话日志里，回放能重现同一份压缩后的对话，随时能把原文展开回来。
    const 记录 = addCompaction(OFAI.compactions, {
        id: checkpoint.mid.replace(/^m_cp_/, ''),
        startMid: span[0].mid,
        endMid: span[span.length - 1].mid,
        spanCount: span.length,
        spanTokens,
        summary,
        at: checkpoint.at,
    });
    OFAI.compactions = 记录;
    // ③ 被压段另存一份归档（`.ofai/archive/<convId>/<ts>.json`）：正文本来就没删，
    //    这一份是**给"会话正文本身坏了"留的后路**（比如对端拿旧快照覆盖、分块丢片）。
    //    写失败不挡压缩 —— 正文还在，归档只是多一层保险。
    const 归档 = await archiveCompactedSpan({
        convId: OFAI.currentConversationId,
        rec: 记录.find((c) => c.startMid === span[0].mid),
        span,
    }).catch((e) => '归档失败：' + String((e && e.message) || e));
    try { scheduleSessionSave(); } catch { /* 存盘失败不影响这一轮 */ }
    const info = {
        shadowedItems: span.length,
        shadowedTokens: spanTokens,
        summaryTokens: cpTokens,
        archive: 归档,
        kept: tail.length,
        retained,
        threshold: budget.threshold,
        window: budget.window,
        ...stats,
    };
    addLog('上下文压缩：已遮蔽较早历史（正文保留）', info);
    return info;
}

/**
 * 发送前的一次判断：压力过阈值就压。
 *
 * 压力取 `lastContextUsage()` —— 那是上一轮按**整份提示词**（含系统提示词、酒馆上下文、工具声明）
 * 数出来的真 token 数，正是 DSH 里"给最新一次已路由请求定价"的那个数。
 * 拿不到（首轮）就不压：首轮的历史本来也没多长。
 *
 * `buildMessages` 是"这一轮真正要发的那份 messages"的构建函数（generate.js 的 buildPrompts）。
 * 摘要输入直接回放它，见文件头。不传就退回 `buildCoordinatorMessages()` —— 同一个函数、同样的历史。
 */
export async function maybeCompactBeforeTurn({ snapshot, abortSignal, buildMessages = null } = {}) {
    if (!OFAI.settings || OFAI.settings.compactionEnabled === false) return null;
    if (compacting) return null;
    const snap = snapshot || readLiveApiSnapshot();
    const { window, source } = resolveContextWindow(windowKeysOf(snap, OFAI.settings && OFAI.settings.mainApiPreset));
    const budget = resolveBudget(window, snap.maxTokens);
    if (!budget.ok) return null;
    const used = Number((lastContextUsage() || {}).used) || 0;
    if (!used) return null;
    if (used < budget.threshold) return null;
    compacting = true;
    try {
        addLog('上下文压缩：触发', {
            used, threshold: budget.threshold, window: budget.window, source,
        });
        return await compactMainHistory({ snapshot: snap, abortSignal, buildMessages });
    } catch (e) {
        addLog('上下文压缩失败（这一轮照常发送）', String((e && e.message) || e));
        return null;
    } finally {
        compacting = false;
    }
}

let compacting = false;

/**
 * 子 Agent：把自己的 roundMessages 压一遍。
 *
 * 和主对话的差别：子代理没有"用户回合"这个概念，它是一条任务加一串工具往返。
 * 所以保留最近若干条（凑够 retain 预算），其余压成检查点插在最前面。
 *
 * @returns {Promise<Array|null>} 新的消息数组；没压就返回 null（调用方保持原数组）
 */
export async function compactRoundMessages(messages, { snapshot, abortSignal, agentTokens, presetKey } = {}) {
    if (!OFAI.settings || OFAI.settings.compactionEnabled === false) return null;
    const list = Array.isArray(messages) ? messages : [];
    if (list.length < 6) return null;
    const snap = snapshot || readLiveApiSnapshot();
    // presetKey 传的是**这个子 Agent 实际用的接口来源**（`worker.connectionProfile`，空 = 跟随全局）。
    // 不传就会退到主对话的 `mainApiPreset` —— 那可能是另一份接口，窗口会串台。
    const { window } = resolveContextWindow({
        ...windowKeysOf(snap, presetKey == null ? (OFAI.settings && OFAI.settings.mainApiPreset) : presetKey),
        agentTokens,
    });
    const budget = resolveBudget(window, snap.maxTokens);
    if (!budget.ok) return null;
    const ctx = safeCtx();
    const total = await measureMessages(list, ctx);
    if (total < budget.threshold) return null;

    // 不动的部分：前面连续的系统消息 **+ 紧跟其后的第一条 user 消息（任务书）**。
    // `agents.js` 组的是 [system, user(worker.prompt), ...工具往返] —— 任务书是 **user 不是 system**。
    // 早先只保护 system，任务书就被当成"较早历史"整条压进摘要里（实测 18 条那组：压完 4 条，
    // 任务书逐字消失）。子 Agent 丢掉"我被派去干什么"比丢掉几条工具结果严重得多。
    let headEnd = 0;
    while (headEnd < list.length && list[headEnd] && list[headEnd].role === 'system') headEnd++;
    if (headEnd < list.length && list[headEnd] && list[headEnd].role === 'user') headEnd += 1;
    const head = list.slice(0, headEnd);
    const body = list.slice(headEnd);
    if (body.length < 5) return null;

    let retained = 0;
    let cut = body.length;
    for (let i = body.length - 1; i >= 0; i--) {
        const one = [{ content: messageText(body[i]) }];
        const segTokens = await measureMessages(one, ctx);
        if (retained + segTokens > budget.retain) { cut = i + 1; break; }
        retained += segTokens;
        cut = i;
    }
    // 配对安全：不能切在 tool 结果之前把它的 assistant/tool_calls 抽走。
    while (cut < body.length && body[cut] && body[cut].role === 'tool') cut++;
    if (cut <= 0) return null;
    const span = body.slice(0, cut);
    let summarized;
    try {
        // 摘要输入同样是"这一轮真正要发的这份 messages"（`agents.js` 里的 [...taskMessages, ...roundMessages]），
        // 头和任务书不动，只从最旧整单元往预算里裁。
        summarized = await summarizeSpan({
            messages: list,
            headLen: headEnd,
            snapshot: snap,
            budget,
            ctx,
            scope: 'agent',
            abortSignal,
        });
    } catch (e) {
        addLog('子 Agent 上下文压缩失败（这一轮照常跑）', String((e && e.message) || e));
        return null;
    }
    const checkpoint = newCheckpoint(summarized.summary, span.length, 'agent');
    checkpoint.role = 'user';
    const next = [...head, checkpoint, ...body.slice(cut)];
    addLog('子 Agent 上下文压缩：已替换较早的工具往返', {
        removed: span.length,
        kept: body.length - cut,
        threshold: budget.threshold,
        window: budget.window,
        ...summarized.stats,
    });
    return next;
}

/**
 * 这次请求是不是撞上了"上下文超窗"。
 *
 * 认三种来源：DSH 那种规范化过的 code、提供方的错误正文措辞（各家不一样，英文常见几种）、
 * 以及我们自己拼的错误里带的 HTTP 413/400。认错一次的代价是"多压一次再重试"，可接受；
 * 漏认的代价是这一轮直接失败。
 *
 * 2026-12-03 补的两条：Google/Gemini 报的是
 * `The input token count (1048577) exceeds the maximum number of tokens allowed (1048576).` ——
 * 原来的正则一条都不匹配（"maximum context" / "too many tokens" 都没有），而现场正在用的就是
 * `gemini-4-hydrogen` 那一档，等于救援路径对主模型完全哑火。
 */
export function isContextOverflowError(err) {
    if (!err) return false;
    if (err.code === 'CONTEXT_WINDOW_EXCEEDED') return true;
    const s = String(err.message || err.detail || err || '');
    return /context[_ ]?(window|length)|maximum context|context length exceeded|too many tokens|prompt is too long|reduce the length|exceeds the maximum number of tokens|input token count|超出.{0,6}上下文|上下文.{0,8}(超|过长|上限)|token.{0,10}(超|上限)/i.test(s);
}

/** 状态栏/日志用：当前这套接口的窗口与阈值。 */
export function currentContextInfo(snapshot) {
    const snap = snapshot || safeSnapshot();
    const { window, source } = resolveContextWindow(windowKeysOf(snap, OFAI.settings && OFAI.settings.mainApiPreset));
    const budget = resolveBudget(window, snap && snap.maxTokens);
    return { ...budget, source };
}

function safeSnapshot() {
    try { return readLiveApiSnapshot(); } catch { return null; }
}

export const COMPACT_CONSTANTS = { THRESHOLD_RATIO, RETAIN_RATIO };
