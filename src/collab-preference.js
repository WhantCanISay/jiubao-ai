/**
 * 协作偏好：用户想怎么跟酒保合作，正文放在**工作区文件**里，读进来当系统提示的一部分。
 *
 * ── 为什么源是工作区文件而不是一个设置字符串 ──────────────────────────────────
 * 用户点名的口径："默认读的是工作区文件里的内容作为系统提示词，所以允许 AI 自己改它"。
 * 换成设置字符串的话，"AI 自己改"就得为它单开一个工具，而且改完还得同步回设置 ——
 * 工作区文件本来就在 AI 的读写工具覆盖范围内，它想改直接改，用户也能在侧栏文件列表里看到，
 * 两边共用同一个真相源，没有第二份要维护。
 *
 * ── 为什么单独一个模块而不是塞进 prompt.js ─────────────────────────────────────
 * `buildCoordinatorPrompt()` 是**同步**的（它被 generate.js 和 attach.js 两处同步调用），
 * 而读工作区文件是异步的。所以这里维护一份内存缓存（`OFAI.collabPreference`），
 * 提示词构建只读缓存；刷新的时机是显式的三处：启动、换工作区、每轮开始之前。
 * 不这么做的话，要么把整条提示词构建链改成异步（牵连两处调用点和一整轮循环），
 * 要么就得接受"AI 改完这一轮不生效、下一轮才生效"这种说不清的行为。
 *
 * ── 什么不做 ──────────────────────────────────────────────────────────────
 * 不解析 Markdown、不按场景改写、不替用户补内容。文件里写什么就注入什么（注释行除外）。
 */
import { OFAI } from './state.js';
import { readWorkspaceFile, writeWorkspaceFile } from './persist.js';
import { renderEjs } from './ejs-support.js';

/** 默认文件名（设置里可改）。放在 `.ofai/` 下：那是酒保自己的工作目录，不跟用户资料混。 */
export const DEFAULT_COLLAB_FILE = '.ofai/collab.md';

/**
 * 文件不存在时写进去的种子内容。
 * 全是注释（`#` 开头）和 HTML 注释，所以**一个字都不会进系统提示** ——
 * 没填就等于没这段。这样既能让人知道这文件是干什么的，又不会凭空给模型塞指令。
 */
export const COLLAB_FILE_SEED = [
    '# 协作偏好',
    '',
    '<!-- 在这里写下你希望酒保怎样配合你，例如：改稿前是否先给方案、每次修改多少、',
    '     遇到不确定的地方是先询问你还是自行判断，以及结论应写多长……',
    '     酒保会将此文件作为系统提示的一部分读取，也可以直接编辑此文件。',
    '     只需保留你实际采用的偏好。下面是格式示例，可直接删除：',
    '',
    '- 动手改稿前，先说明准备改哪些地方以及原因。',
    '- 请分批修改；待我确认一批后，再继续下一批。',
    '-->',
    '',
].join('\n');

/** 当前该用哪个文件名（设置里可改；空/非法就退回默认）。 */
export function collabFileName() {
    const raw = String((OFAI.settings && OFAI.settings.collabPreferenceFile) || '').trim();
    return raw || DEFAULT_COLLAB_FILE;
}

/**
 * 把文件正文变成"要注入的那段"。
 *
 * 过滤规则刻意很窄：空行和 `#` 开头的标题行不进提示词；`<!-- -->` 之间整块当注释。
 * 为什么必须过滤：种子文件里全是说明文字，不过滤的话每一轮系统提示里都会多出一段
 * "这是协作偏好文件"的自我描述 —— 那不是偏好，是噪声（而且会一直被模型当指令读）。
 * 返回空串 = 用户什么都没写 = 调用方不拼这一段。
 */
export function collabPreferenceText(raw) {
    const src = String(raw == null ? '' : raw);
    if (!src.trim()) return '';
    // 反向控制 `__ofaiNoCollabFilter`（**只有测试台会设置**，生产永不设置）：
    // 不过滤，把"注释与标题也当成偏好注入"的旧行为装回去 ——
    // 用来证明"种子内容一个字都不进提示词"这条断言真的在盯。
    if (globalThis.__ofaiNoCollabFilter === true) return src.trim();
    const kept = [];
    let inComment = false;
    for (const line of src.split(/\r?\n/)) {
        let s = line;
        // 逐行处理 `<!--` / `-->`：支持跨行注释（种子文件就是跨行的）。
        for (;;) {
            if (inComment) {
                const end = s.indexOf('-->');
                if (end < 0) { s = ''; break; }
                s = s.slice(end + 3);
                inComment = false;
                continue;
            }
            const start = s.indexOf('<!--');
            if (start < 0) break;
            const end = s.indexOf('-->', start + 4);
            if (end < 0) { s = s.slice(0, start); inComment = true; break; }
            s = s.slice(0, start) + s.slice(end + 3);
        }
        const t = s.trim();
        if (!t) continue;
        if (t.startsWith('#')) continue;
        kept.push(t);
    }
    return kept.join('\n').trim();
}

/** 缓存里此刻的偏好正文（已过滤、**未求值**）。求值那一份见 collabPreferenceEvalForPrompt。 */
export function collabPreferenceForPrompt() {
    return collabPreferenceText(OFAI.collabPreferenceRaw || '');
}

/**
 * 提示词构建此刻该注入的那一段：**求值后的**正文。
 *
 * 为什么要在这里落一份求值结果，而不是在 buildCoordinatorPrompt() 里现算：
 * 那个函数是**同步**的（generate.js 和 attach.js 两处同步调用它），而宏与 EJS 都是异步的。
 * 所以求值在刷新缓存的时候做完、结果存进 OFAI.collabPreferenceEval，提示词构建只读缓存 ——
 * 和"正文本身也只读缓存、不读盘"是同一个理由，没有第二套机制。
 *
 * 兜底：缓存里那一份是空串（还没求过值、或求值失败）时退回未求值的正文。
 * 退回是对的 —— 用户写的东西宁可原样发出去，也不该因为我们这一层没跑而整段消失。
 */
export function collabPreferenceEvalForPrompt() {
    const evalText = String(OFAI.collabPreferenceEval || '');
    return evalText || collabPreferenceForPrompt();
}

/**
 * 把过滤后的正文求值一份，存进缓存（`OFAI.collabPreferenceEval`）。
 *
 * 只在**刷新缓存的三处**（启动 / 换工作区 / 每轮开始前）被调用，不在提示词构建里调用：
 * 求值是异步的，而提示词构建是同步的（理由见文件头）。
 * 失败不抛：renderEjs 自己会返回原文 + 记日志，这里只负责把它存下来。
 */
export async function refreshCollabPreferenceEval() {
    const text = collabPreferenceForPrompt();
    OFAI.collabPreferenceEval = text
        ? await renderEjs(text, { label: '协作偏好（ws/' + collabFileName() + '）' })
        : '';
    return OFAI.collabPreferenceEval;
}

/**
 * 从工作区文件刷新缓存。返回是否成功读到。
 *
 * 读不到（文件还没建）**不算错**：顺手把种子内容写进去，让用户有个能编辑的东西。
 * 写失败也不抛 —— 协作偏好是锦上添花，不能因为它把一整轮生成弄挂。
 */
export async function refreshCollabPreference() {
    const name = collabFileName();
    try {
        const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, name);
        const text = rec && typeof rec.text === 'string' ? rec.text : '';
        if (text) {
            OFAI.collabPreferenceRaw = text;
            await refreshCollabPreferenceEval();
            return true;
        }
        // 文件不存在或空：写种子。**只在真的空/缺失时写**，不覆盖用户写空的内容。
        if (!rec) {
            try { await writeWorkspaceFile(OFAI.currentWorkspaceId, name, COLLAB_FILE_SEED, 'text/markdown'); } catch { /* 写不进去就算了 */ }
        }
        OFAI.collabPreferenceRaw = COLLAB_FILE_SEED;
        await refreshCollabPreferenceEval();
        return false;
    } catch {
        OFAI.collabPreferenceRaw = '';
        OFAI.collabPreferenceEval = '';
        return false;
    }
}

/**
 * 用户/设置面板保存偏好正文。写完立刻刷新缓存（含求值那一份），不必等下一轮。
 */
export async function writeCollabPreference(text) {
    const name = collabFileName();
    const body = String(text == null ? '' : text);
    await writeWorkspaceFile(OFAI.currentWorkspaceId, name, body, 'text/markdown');
    OFAI.collabPreferenceRaw = body;
    await refreshCollabPreferenceEval();
    return true;
}
