/**
 * 会话自动命名 —— 照 DeepSeek harness（dsh-session-title + session-title-first-prompt-llm）
 * 的做法搬过来，**默认关**，用户要在设置里自己打开。
 *
 * 那套东西的核心三段（数值也照抄）：
 *   1. 回退名：会话第一次收到人类消息时，先拿这句话的**前 5 个词、最多 40 字节**顶上去
 *      （中文一句话就是开头十来个字）。这一步不花模型调用，所以名字立刻就有。
 *   2. 模型名：把**第一条人类消息**丢给当前这条会话用的同一个模型，要求「只回一行、
 *      纯文本、5 词或 10 个汉字、用消息本身的语言」，再取第一行、去掉 `**加粗**` 外壳、
 *      清掉控制符、按字节截断。失败就算了，回退名留着。
 *   3. 人工名最高：用户自己改过的名字（`titleSource` 记成 user，见 renameConversationTitle）
 *      以及任何非占位名，自动命名一律不碰。
 *
 * 与 DSH 的差别，两处，都是为了这个扩展的具体情况：
 *   · DSH 把标题存成会话日志里的 `session/title` 事件；这里会话名本来就是一个字段
 *     （`conversation.title`），所以直接写那个字段，走 putConversation（会标脏、会同步）。
 *   · DSH 只在"顶层会话"生成标题（子代理不给）；这里会话没有父子关系，改成
 *     "只给还是占位名的那条命名"，等价于"只给刚开的那条"。
 *
 * 三个不变量（改这个文件之前先读这三条）：
 *   · 开关关着的时候，一条请求都不发、一个字段都不写 —— 与加这个功能之前逐字节一致。
 *   · 绝不覆盖用户起的名字。判据是"当前名字还是不是占位名"，不是"有没有生成过"。
 *   · 命名失败只写日志，不弹错误、不影响这一轮生成。
 */
import { OFAI, currentConversationTitle } from './state.js';
import { addLog } from '../ui/log.js';
import { cleanConvName, CONV_NAME_MAX, getConversation, setConversationTitle, updateRecentConversationName } from './persist.js';
import { normalizeTitleSource } from './conversation-meta.js';

/** 回退名：最多几个空白分隔的词（照 DSH 的 fallbackMaxWords）。 */
const 回退词数 = 5;
/** 回退名：最多多少字节（照 DSH 的 fallbackMaxBytes）。 */
const 回退字节 = 40;
/** 任何来源的名字最多多少字节（照 DSH 的 maxTitleBytes=80；这里还要受 CONV_NAME_MAX 限制）。 */
const 名字字节上限 = 80;
/** 模型目标：非 CJK 语言几个词 / CJK 几个字（照 DSH 默认配置）。 */
const 目标词数 = 5;
const 目标汉字数 = 10;
/** 送给模型的第一条消息最多多少字节（超了直接放弃命名，不截断 —— 与 DSH 一致）。 */
const 输入字节上限 = 4096;

/** 新建会话时用的占位名（见 persist/settings.js 的 createConversation 与各处调用）。 */
const 占位名 = new Set(['', '新对话', '新会话', '新建会话', '导入的对话', '导入的会话', '未命名会话']);

/** 这条会话的名字还是"没起过"的状态吗。 */
export function isPlaceholderConvTitle(title) {
    return 占位名.has(String(title == null ? '' : title).trim());
}

/**
 * 还没被正式命名：占位名，或一条没有 titleSource 的老记录/刚落库草稿，其名字仍恰好等于第一楼默认名。
 * 后者不是用户起的名字，可以安全地进入自动命名；一旦有 auto/model/user 来源就不再碰。
 */
function 还没有正式标题(conv) {
    if (!conv) return false;
    if (isPlaceholderConvTitle(conv.title)) return true;
    if (normalizeTitleSource(conv.titleSource)) return false;
    const derived = cleanConvName(currentConversationTitle((conv.session && Array.isArray(conv.session.convHistory)) ? conv.session : []));
    return String(conv.title || '') === derived;
}

/** 标题事务成功后的统一轻量通知：只改显示名字，不重画整页；管理器缓存同步补丁。 */
async function 通知标题已写(result) {
    if (!result || !result.ok) return;
    const id = String(result.id || ''), title = String(result.title || ''), updatedAt = Number(result.updatedAt) || Date.now();
    try { updateRecentConversationName(id, title); } catch { /* 最近列表只是缓存 */ }
    try {
        const m = await import('../ui/session-manager.js');
        if (typeof m.noteConversationTitleChanged === 'function') m.noteConversationTitleChanged({ id, title, updatedAt, localDraft: result.localDraft === true });
        else m.refreshConvListIfOpen?.();
    } catch { /* 管理器没开/没加载也不影响改名 */ }
    try {
        const m = await import('../ui/sidebar.js');
        if (typeof m.noteConversationTitleChanged === 'function') m.noteConversationTitleChanged(id, title, updatedAt);
    } catch { /* 侧栏没建也不影响改名 */ }
}

/**
 * 清洗一段标题文本：去掉终端控制序列 / 方向性控制符 / 其余控制符，空白压成一个空格。
 * 抄的是 dsh-session-title 的 cleanTitleText —— 那些字符能让显示出来的名字骗人。
 */
export function cleanTitleText(input) {
    return String(input == null ? '' : input)
        .replace(/(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu, '')
        .replace(/(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu, '')
        .replace(/\u001B[@-_]/gu, '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, '')
        .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();
}

/** 按 UTF-8 字节截断，绝不切开一个码点（中文一个字 3 字节，按字符数截会超）。 */
export function truncateTitleBytes(input, maxBytes) {
    const s = String(input == null ? '' : input);
    const 上限 = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : 名字字节上限;
    if (new TextEncoder().encode(s).length <= 上限) return s;
    let 已用 = 0;
    let 出 = '';
    for (const ch of s) {
        const n = new TextEncoder().encode(ch).length;
        if (已用 + n > 上限) break;
        出 += ch;
        已用 += n;
    }
    return 出;
}

/**
 * 最终落库前的统一规整：先按 DSH 的方式清洗，再受"字节上限 + 会话名 60 字上限"两道夹。
 */
export function normalizeConvTitle(input) {
    return cleanConvName(truncateTitleBytes(cleanTitleText(input), 名字字节上限));
}

/**
 * 回退名：第一条人类消息的开头（前 5 个词 / 最多 40 字节）。
 *
 * 两个实际考虑：
 *   · 只看**第一行**：用户常常第一行是一句"帮我看看这个"，后面贴两大段；拿第一行更像名字。
 *   · 去掉 `【图片路径】` / `【文件路径】` / 引用块这类机器行：占位用的路径不该变成会话名。
 */
export function fallbackConvTitle(text) {
    const 行们 = String(text == null ? '' : text).split('\n');
    const 有意义的 = 行们
        .map((l) => l.trim())
        .filter((l) => l && !/^(【图片路径】|【文件路径】)\s*ws\//.test(l) && !/^〔引用/.test(l) && !/^>/.test(l));
    const 首行 = 有意义的[0] || '';
    const 词 = cleanTitleText(首行).split(' ').filter(Boolean).slice(0, 回退词数);
    return normalizeConvTitle(truncateTitleBytes(词.join(' '), 回退字节));
}

/** 模型那一侧的默认选题器：一次独立的小调用，不带工具、不流式、不进对话历史。 */
async function 默认选题器({ 输入 }) {
    const { runGenerateRound } = await import('./stream.js');
    const { titleSnapshot } = await import('./generate.js');
    const 系统 = [
        'Create a concise title for a conversation between a human and an AI assistant, from the supplied human message.',
        'Return only the title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
        'Use the language of the message.',
        `Aim for about ${目标词数} words in non-CJK languages or ${目标汉字数} CJK characters.`,
        'If the message gives little to name, still return a short best-effort title instead of explaining.',
    ].join('\n');
    const 结果 = await runGenerateRound({
        taskMessages: [
            { role: 'system', content: 系统 },
            { role: 'user', content: 'Generate the conversation title from this JSON array of human messages:\n' + JSON.stringify([{ text: 输入 }]) },
        ],
        tools: null,
        snapshot: titleSnapshot(),
    });
    const 全文 = String((结果 && (结果.assistantText || 结果.content)) || '');
    return 全文;
}

/** 从模型输出里取标题：第一行非空行，去掉整行 `*` / `**` / `***` 包裹。 */
export function titleFromModelOutput(text) {
    const 行 = String(text == null ? '' : text).split(/\r?\n/u).map((s) => s.trim()).find((s) => s.length > 0) || '';
    const m = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u.exec(行);
    const 组 = m && m.groups;
    if (!组) return 行;
    return String(组.inner).includes(组.marker) ? 行 : 组.inner;
}

/** 正在跑的命名任务，按会话 id 去重（同一会话不并发命名）。 */
const 在跑 = new Map();

async function 写回标题(convId, 新名, 期望旧名, 来源) {
    const id = String(convId || '');
    if (!id) return false;
    const 名 = normalizeConvTitle(新名);
    if (!名) return false;
    // 原子地只改标题元数据：事务内重新读当前记录、核对期望旧名，不把模型调用前的旧正文副本整条写回。
    // titleSource 随记录/同步保留，存盘（persistSessionFor）看到它就不会用第一楼前36字改回去。
    const result = await setConversationTitle(id, { title: 名, titleSource: 来源 || 'auto', expectedTitle: 期望旧名 });
    if (!result || !result.ok) return false;
    await 通知标题已写(result);
    return true;
}

/**
 * 会话第一次收到人类消息时叫一次。
 *
 * @param {{ conversationId?: string, text?: string }} 参数
 * @returns {Promise<{回退?: string, 模型?: string, 跳过?: string}>} 结果只给排障用
 */
export async function autoTitleOnFirstMessage({ conversationId, text } = {}) {
    const 结果 = {};
    if (OFAI.settings.autoConvTitle !== true) { 结果.跳过 = '开关关着'; return 结果; }
    const convId = String(conversationId || OFAI.currentConversationId || '');
    if (!convId) { 结果.跳过 = '没有当前会话'; return 结果; }
    const 原文 = String(text == null ? '' : text);
    if (!cleanTitleText(原文)) { 结果.跳过 = '这条消息没有文字'; return 结果; }

    const conv = await getConversation(convId);
    if (!conv) { 结果.跳过 = '会话记录读不到'; return 结果; }
    if (!还没有正式标题(conv)) { 结果.跳过 = '已经有名字了：' + String(conv.title); return 结果; }

    // ── 第一步：回退名（不花模型调用，先让列表里有个能认出来的名字）────────
    const 回退 = fallbackConvTitle(原文);
    if (回退) {
        const 写成 = await 写回标题(convId, 回退, String(conv.title || ''), 'auto');
        if (写成) 结果.回退 = 回退;
    }

    // ── 第二步：模型改名 ──────────────────────────────────────────────────
    if (new TextEncoder().encode(JSON.stringify([{ text: 原文 }])).length > 输入字节上限) {
        结果.跳过 = '第一条消息太长，不送模型';
        return 结果;
    }
    if (在跑.has(convId)) { 结果.跳过 = '这条已经在命名了'; return 结果; }
    const 任务 = (async () => {
        const 选题 = typeof globalThis.__ofaiConvTitleModel === 'function' ? globalThis.__ofaiConvTitleModel : 默认选题器;
        const 输出 = await 选题({ 输入: 原文, '会话 id': convId });
        const 名 = normalizeConvTitle(titleFromModelOutput(输出));
        if (!名) return '';
        // 只覆盖自己刚写的回退名：用户在这几秒里改了名，就不动。
        const 写成 = await 写回标题(convId, 名, 回退 || undefined, 'model');
        return 写成 ? 名 : '';
    })();
    在跑.set(convId, 任务);
    try {
        const 名 = await 任务;
        if (名) 结果.模型 = 名;
    } catch (e) {
        // 命名是锦上添花：失败只写日志，绝不弹错、绝不影响这一轮。
        addLog('会话自动命名失败（名字保持回退名）', (e && e.message) || String(e));
        结果.跳过 = '模型调用失败';
    } finally {
        在跑.delete(convId);
    }
    return 结果;
}

/** 发送路径上的入口：不 await、不抛错（命名慢不该拖住这一轮）。 */
export function noteFirstUserMessageOnSend(参数) {
    if (OFAI.settings.autoConvTitle !== true) return;
    try {
        void autoTitleOnFirstMessage(参数).then((结果) => {
            // 排障小镜子（和 __ofaiLastCopy 一个路数）：自动化/排障能直接看到这一笔的结果，
            // 不用去猜"到底跑没跑、跳过在哪一步"。
            try { globalThis.__ofaiConvTitleLast = 结果; } catch { /* 不影响命名 */ }
        }).catch((e) => {
            addLog('会话自动命名失败', (e && e.message) || String(e));
        });
    } catch (e) {
        addLog('会话自动命名没起来', (e && e.message) || String(e));
    }
}

/** 人工改名（会话管理器里的那支笔）。人工名最高：之后自动命名不再碰它。 */
export async function renameConversationTitle(convId, title) {
    const id = String(convId || '');
    const 名 = normalizeConvTitle(title);
    if (!id) throw new Error('缺少会话 id');
    if (!名) throw new Error('名字不能为空');
    // 人工名最高：titleSource=user 让自动命名与普通存盘都绕开它。草稿/正式记录都在同一入口处理。
    const finalTitle = 名.slice(0, CONV_NAME_MAX);
    const result = await setConversationTitle(id, { title: finalTitle, titleSource: 'user' });
    if (!result || !result.ok) {
        if (result && result.same) return finalTitle;
        throw new Error(result && result.reason === 'missing' ? '找不到这条会话' : '改名没有保存');
    }
    await 通知标题已写(result);
    return String(result.title || finalTitle);
}
