import { getCtx } from './state.js';
import { addLog } from '../ui/log.js';
import { refreshFloors, tavernPost, readGlobalWorldSelection, readChatWorldNames, readCharAuxWorlds } from './channels.js';
import { collectNoteSources, formatNoteSources } from './note-sources.js';

export function getLastMessageId() {
    const chat = getCtx().chat;
    return Array.isArray(chat) ? chat.length - 1 : -1;
}

export function depthToFloor(depth) {
    const lastId = getLastMessageId();
    if (lastId < 0) return -1;
    return Math.max(0, lastId - depth + 1);
}

/**
 * 现在这一秒，酒馆是不是正在生成（原生发送或插件自己发起都算）。
 *
 * 为什么要这个判断：流式期间酒馆**每个分片就重写一次 `chat[N].mes`**（酒馆 script.js 里
 * `chat[messageId].mes = processedText`），所以那一刻读楼层读到的是**半截正文**，
 * 而且看起来像整条（结尾的 `*`、引号、``` 被临时补齐过）。读的地方要能把这个事实**当参数**说出去，
 * 让调用方自己决定要不要等一下，而不是靠提示词叮嘱。
 *
 * 拿不到状态时返回 false（等于"没在生成"）：宁可少标一次，也不要无端给每次读都挂个标记。
 */
export async function isTavernGeneratingNow() {
    /* ① 界面信号（最可靠，也是酒馆自己判断"能不能撤销"用的那条）：
     *    生成期间酒馆把 `#mes_stop` 显示出来（display:flex），结束时置回 display:none。 */
    try {
        const stop = document.getElementById('mes_stop');
        if (stop) {
            const disp = getComputedStyle(stop).display;
            const 有布局 = stop.getClientRects().length > 0;
            if (disp !== 'none' && 有布局) return true;
        }
    } catch { /* 读不到就继续问脚本模块 */ }
    /* ② 脚本模块里的生成标志（有就信它）。 */
    let m = null;
    try { m = await import('/script.js'); } catch { m = null; }
    if (!m) return false;
    try {
        if (typeof m.isGenerationInFlight === 'function' && m.isGenerationInFlight()) return true;
        if (typeof m.isGenerating === 'function' && m.isGenerating()) return true;
    } catch { /* 拿不到就当没忙 */ }
    return false;
}

export function parseFloorValue(value) {
    const val = String(value ?? '').trim();
    if (val.toLowerCase().startsWith('d')) {
        const depth = parseInt(val.substring(1), 10);
        if (!Number.isNaN(depth) && depth > 0) return depthToFloor(depth);
    }
    return parseInt(val, 10);
}

export function parseFloorRange(rangeStr) {
    const parts = String(rangeStr).split('-');
    if (parts.length !== 2) return null;
    const start = parseFloorValue(parts[0].trim());
    const end = parseFloorValue(parts[1].trim());
    if (Number.isNaN(start) || Number.isNaN(end)) return null;
    return { start: Math.min(start, end), end: Math.max(start, end) };
}

export function parseFloorsParam(floorsStr, tagName) {
    const floors = [];
    if (!floorsStr) {
        throw new Error('缺少必填参数 floors，请指定楼层范围。正确用法：\n- <' + tagName + ' ... floors="5">... （楼层高度5）\n- <' + tagName + ' ... floors="d1">... （深度1，最新楼层）\n- <' + tagName + ' ... floors="5-10">... （楼层范围）\n- <' + tagName + ' ... floors="all">... （全部楼层）');
    }
    if (String(floorsStr).toLowerCase() === 'all') {
        const lastId = getLastMessageId();
        for (let f = 0; f <= lastId; f++) floors.push(f);
        return floors;
    }
    if (String(floorsStr).includes('-')) {
        const range = parseFloorRange(floorsStr);
        if (!range) throw new Error('楼层范围格式无效: ' + floorsStr + '，正确格式如 "5-10" 或 "d1-d5"');
        for (let f = range.start; f <= range.end; f++) floors.push(f);
        return floors;
    }
    const single = parseFloorValue(floorsStr);
    if (Number.isNaN(single)) throw new Error('楼层号无效: ' + floorsStr + '，支持 "5"（高度）或 "d1"（深度）');
    return [single];
}

export function normalizeMessage(index) {
    const msg = getCtx().chat?.[index];
    if (!msg) return null;
    return {
        message_id: index,
        role: msg.is_user ? 'user' : 'assistant',
        name: msg.name || (msg.is_user ? 'User' : 'Assistant'),
        message: String(msg.mes ?? ''),
        is_user: !!msg.is_user,
        raw: msg,
    };
}

export function getChatMessages(spec) {
    const lastId = getLastMessageId();
    if (lastId < 0) return [];
    if (typeof spec === 'number' || (typeof spec === 'string' && !String(spec).includes('-'))) {
        const floor = typeof spec === 'number' ? spec : parseFloorValue(spec);
        const msg = normalizeMessage(floor);
        return msg ? [msg] : [];
    }
    const range = parseFloorRange(String(spec));
    if (!range) return [];
    const out = [];
    for (let i = range.start; i <= range.end && i <= lastId; i++) {
        const msg = normalizeMessage(i);
        if (msg) out.push(msg);
    }
    return out;
}

/** 深拷贝一条酒馆原始楼消息。删除前的快照和写回时各拷一次，撤销栈里的对象不能与现场共用引用。 */
export function cloneChatMessage(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('要恢复的原始楼消息不是对象。');
    try {
        return typeof structuredClone === 'function' ? structuredClone(raw) : JSON.parse(JSON.stringify(raw));
    } catch {
        return JSON.parse(JSON.stringify(raw));
    }
}

function buildStMessage(descriptor) {
    const { role, name, message, rawMessage } = descriptor || {};
    // rawMessage 只供撤销恢复使用：保留原消息的全部分支、附加信息、时间与隐藏属性。
    // 新消息不带这个字段，仍按酒馆默认结构创建。
    if (rawMessage != null) return cloneChatMessage(rawMessage);
    const ctx = getCtx();
    const isUser = role === 'user';
    return {
        name: name || (isUser ? ctx.name1 : ctx.name2) || (isUser ? 'User' : 'Assistant'),
        is_user: isUser,
        is_system: false,
        send_date: Date.now(),
        mes: String(message ?? ''),
        extra: {},
    };
}

function bindingId(value) {
    return value == null || value === '' ? '' : String(value);
}

// 待确认项会随聊天动作存档，不能把整段正文再复制进去占空间。
// 这里存两路 32 位混合指纹和原文长度；它用于发现本地消息变化，不是密码学签名。
function bindingTextFingerprint(text) {
    const s = String(text ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ c, 0x85ebca6b);
        h2 ^= h2 >>> 13;
    }
    return s.length + ':' + (h1 >>> 0).toString(16).padStart(8, '0') + ':' + (h2 >>> 0).toString(16).padStart(8, '0');
}

function bindingMessageFingerprint(raw) {
    let serialized;
    try {
        serialized = JSON.stringify(raw);
    } catch {
        serialized = String(raw?.mes ?? '');
    }
    return bindingTextFingerprint(serialized);
}

function bindingMessageAt(chat, floor) {
    const raw = Array.isArray(chat) ? chat[floor] : null;
    if (!raw || typeof raw !== 'object') return { floor, present: false };
    return {
        floor,
        present: true,
        role: raw.is_user ? 'user' : 'assistant',
        name: String(raw.name ?? ''),
        textFingerprint: bindingTextFingerprint(raw.mes),
        messageFingerprint: bindingMessageFingerprint(raw),
        send_date: raw.send_date ?? null,
        swipe_id: raw.swipe_id ?? null,
        is_system: !!raw.is_system,
        is_hidden: !!raw.is_hidden,
    };
}

/**
 * 给待确认操作拍一张“属于哪个聊天、当时目标楼层是什么”的绑定。
 * 纯对象，可随消息 actions 进入会话存档。楼号本身不是身份：角色 A 和 B 都有 #1。
 */
export function captureChatBinding(floors = []) {
    const ctx = getCtx() || {};
    let chatFile = '';
    try { chatFile = typeof ctx.getCurrentChatId === 'function' ? String(ctx.getCurrentChatId() || '') : ''; } catch { chatFile = ''; }
    if (!chatFile) chatFile = String(ctx.chatId || '');
    const identity = {
        chatFile,
        characterId: bindingId(ctx.characterId ?? ctx.this_chid),
        groupId: bindingId(ctx.groupId ?? ctx.selected_group),
    };
    const unique = [...new Set((Array.isArray(floors) ? floors : []).map(Number).filter(Number.isInteger).sort((a, b) => a - b))];
    return {
        version: 1,
        identity,
        messages: unique.map((floor) => bindingMessageAt(ctx.chat, floor)),
    };
}

/** 空串表示仍可应用；否则返回面向用户的拒绝原因。 */
export function chatBindingProblem(binding) {
    if (!binding || typeof binding !== 'object' || binding.version !== 1
        || !binding.identity || typeof binding.identity !== 'object' || !Array.isArray(binding.messages)) {
        return '这条待确认操作缺少原聊天的绑定信息，无法确认它仍属于当前聊天；未执行。请丢弃这条待确认项并重新发起。';
    }
    const floors = binding.messages.map((m) => m?.floor).filter(Number.isInteger);
    const now = captureChatBinding(floors);
    const labels = { chatFile: '聊天文件', characterId: '角色', groupId: '群聊' };
    const changedIdentity = Object.keys(labels).filter((k) => String(binding.identity[k] ?? '') !== String(now.identity[k] ?? ''));
    if (changedIdentity.length) {
        return '这条待确认操作属于发起时的聊天，但当前' + changedIdentity.map((k) => labels[k]).join('、')
            + '已切换；为避免改到另一个聊天，本次未执行。请回到原聊天应用，或丢弃后重新发起。';
    }
    for (let i = 0; i < binding.messages.length; i++) {
        const expected = JSON.stringify(binding.messages[i]);
        const actual = JSON.stringify(now.messages[i]);
        if (expected !== actual) {
            const floor = binding.messages[i]?.floor;
            return '待确认操作的目标楼层 #' + floor + ' 在等待期间已被修改或移动；为避免删错内容，本次未执行。请核对当前楼层后重新发起。';
        }
    }
    return '';
}

/**
 * 写楼层正文时的"连带字段"。酒馆自己编辑楼层时（script.js 的编辑提交）是这样的：
 *     mes.mes = text;
 *     if (mes.swipe_id !== undefined) { ensureSwipes(mes); mes.swipes[mes.swipe_id] = text; }
 * 也就是 **mes 和 swipes[swipe_id] 必须一致**。只写 mes 的话，用户切一下 swipe 再切回来，
 * AI 的修改就被旧分支覆盖回去了 —— 看起来像"改了又变回去"。
 *
 * display_text 是"显示用正文"（渲染走 extra.display_text ?? mes，酒馆 4230 行）。
 * 有些前端脚本（酒馆助手那类）用它把界面上显示的内容和进提示词的 mes 分开。
 * 我们改了 mes 却不碰它，用户看到的就还是旧内容 —— 像是没改成功。所以存在时一起更新，
 * 前端脚本收到 MESSAGE_UPDATED 会重新渲染成它自己的样子。
 */
function linkedPatchFor(ctx, index, text) {
    const msg = Array.isArray(ctx.chat) ? ctx.chat[index] : null;
    if (!msg || text == null) return null;
    const patch = {};
    const isSmallSys = !!(msg.extra && msg.extra.isSmallSys);
    if (!msg.is_user && !isSmallSys) {
        const swipes = Array.isArray(msg.swipes) ? msg.swipes.slice() : null;
        const id = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        if (swipes) {
            while (swipes.length <= id) swipes.push('');
            swipes[id] = text;
            patch.swipes = swipes;
            if (typeof msg.swipe_id !== 'number') patch.swipe_id = id;
        } else if (typeof msg.swipe_id === 'number') {
            // 还没有分支数组但有 swipe_id：照着酒馆 ensureSwipes 的规矩补上
            patch.swipes = [msg.mes ?? ''];
            patch.swipes[id] = text;
        }
    }
    const extra = msg.extra && typeof msg.extra === 'object' ? msg.extra : null;
    if (extra && typeof extra.display_text === 'string' && extra.display_text !== text) {
        patch.extra = { ...extra, display_text: text };
    }
    // 每个 swipe 分支各有一份自己的附加信息（swipe_info[i].extra）。切换分支时酒馆会把那一份
    // 搬到顶层 extra 上，所以只同步顶层的话，用户切走再切回来，旧的显示用正文又回来了。
    // 只动"当前这一支"的那份，别的分支一个字不碰。
    if (!msg.is_user && !isSmallSys && Array.isArray(msg.swipe_info)) {
        const id2 = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        const info = msg.swipe_info.slice();
        const cell = info[id2];
        if (cell && cell.extra && typeof cell.extra.display_text === 'string' && cell.extra.display_text !== text) {
            info[id2] = { ...cell, extra: { ...cell.extra, display_text: text } };
            patch.swipe_info = info;
        }
    }
    return Object.keys(patch).length ? patch : null;
}

export async function setChatMessages(updates, { refresh = 'affected' } = {}) {
    const ctx = getCtx();
    if (!updates.length) {
        // 「整份重画」也是重画：走完必须补发渲染事件，否则靠事件的美化全掉（见 emitAllFloorsRendered）
        // 注意：这里是纯刷新，没有数据要写，所以刷新失败只记日志，不上抛。
        try {
            if (refresh === 'all' && typeof ctx.reloadCurrentChat === 'function') {
                await ctx.reloadCurrentChat();
            } else if (refresh === 'all' && typeof ctx.printMessages === 'function') {
                await ctx.printMessages();
            }
            if (refresh === 'all') await emitAllFloorsRendered();
        } catch (e) {
            addLog('整份重画没走完（靠事件的美化可能没刷新）', (e && e.message) || String(e));
        }
        return;
    }
    if (typeof ctx.updateMessages === 'function') {
        const patches = updates.map((u) => {
            const patch = {};
            // 只给 mes 就行；hidden 这类附加字段走 patch（message 缺省 = 只改属性，绝不清空正文）
            if (u.message != null) patch.mes = u.message;
            if (u.patch && typeof u.patch === 'object') Object.assign(patch, u.patch);
            // 正文改了就把连带的 swipes / display_text 一起摆正（不改正文就不动它们）
            if (u.message != null && patch.swipes === undefined) {
                const linked = linkedPatchFor(ctx, u.message_id, u.message);
                if (linked) Object.assign(patch, linked);
            }
            if (!Object.keys(patch).length) throw new Error('改楼层：message 和 patch 至少给一个。');
            return { index: u.message_id, patch };
        });
        // 关键：把"写数据"和"刷新/通知"分开看。
        // updateMessages(...,{rerender:true}) 会把数据写进去**并且**刷新界面里面的第三方监听器，
        // 监听器抛错会从这里冒上来。以前那会让整次编辑被报成"失败"，
        // 可内容其实已经写进去了 —— 实测出现过"连续 10 次改同一层全部报失败，
        // 但回读发现每一段都改对了"，还会害得模型以为自己没改成而反复重试。
        // 所以：先按 rerender:false 写数据（这一步失败必须上抛，是真失败）；
        // 刷新那一步失败只记日志 + 在返回值里说明，绝不让它把成功的写入报成失败。
        let refreshError = null;
        try {
            await ctx.updateMessages(patches, { rerender: refresh !== 'none' });
        } catch (e) {
            // 写数据的调用本身失败。有些 fork 的 updateMessages 会在"先应用再刷新"之后抛错，
            // 这里回读一次现场来判断到底写进去没有 —— 写进去了就当成功 + 提示刷新出了问题。
            const applied = updates.every((u) => {
                const m = Array.isArray(ctx.chat) ? ctx.chat[u.message_id] : null;
                return !m || u.message == null || String(m.mes) === String(u.message);
            });
            if (!applied) throw e;
            refreshError = (e && e.message) || String(e);
            addLog('楼层内容已写入，但酒馆的刷新步骤报错（内容不受影响）', refreshError);
        }
        // 只有真的重建过 DOM 才补发渲染事件（refresh:'none' 是刻意不碰 DOM 的场合）
        if (refresh !== 'none') await emitFloorRendered(updates.map((u) => u.message_id));
        if (refreshError) {
            addLog('楼层刷新异常，已保留写入结果', refreshError);
        }
        return;
    }
    if (!Array.isArray(ctx.chat)) throw new Error('updateMessages 不可用，且没有 chat 数组，无法改楼。');
    // 兜底路径：数据是**直接写数组**的，写完立刻就已经生效；
    // 后面的重画是"刷新"，失败不该让已经成立的写入变成失败。
    for (const u of updates) {
        const target = ctx.chat[u.message_id];
        if (!target) continue;
        if (u.message != null) {
            const linked = linkedPatchFor(ctx, u.message_id, u.message);
            target.mes = u.message;
            if (linked) Object.assign(target, linked);
        }
        if (u.patch && typeof u.patch === 'object') Object.assign(target, u.patch);
    }
    try {
        if (refresh !== 'none') {
            // 只重画改过的那几层 —— 平台的 updateMessageBlock 会连思考块、代码块复制按钮、
            // 附件一起刷，语义跟整段重画一致，但几百层的长聊天不用全部重画一遍。
            // 平台没这个函数时才退回整段重画。
            const painted = await refreshFloors(updates.map((u) => u.message_id));
            if (!painted && typeof ctx.printMessages === 'function') await ctx.printMessages();
        }
    } catch (e) {
        addLog('楼层的重画步骤报错（内容已写入，不受影响）', (e && e.message) || String(e));
    }
    try {
        if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
        else if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    } catch (e) {
        addLog('楼层内容已写入，但保存那一步报错', (e && e.message) || String(e));
    }
    if (refresh !== 'none') await emitFloorRendered(updates.map((u) => u.message_id));
}

/**
 * 手动「编辑楼层 → 保存」时酒馆会做三件事：重建这一楼的 HTML、发 MESSAGE_EDITED、发 MESSAGE_UPDATED。
 * fork 给插件用的 updateMessages() 只做第一件 + 落盘，**一个事件都不发**。
 *
 * 后果：靠 messageFormatting（正则那套）做的美化还在（HTML 重建过），但**靠事件驱动的美化**
 * （酒馆助手 / JS-Slash-Runner 那类前端脚本，比如「选项美化」）不会重跑，看起来就是"AI 改完楼层，
 * 选项美化掉了，手动编辑一次再退出又好了"。
 *
 * 这里把手动编辑那两个事件补上，语义上等于替用户做了一次「编辑并保存」。
 * 只给改过的楼层发；发之前确认 eventSource / eventTypes 都在（不是每个 fork 都有）。
 */
let emittingFloorRender = false;

function mutationMeta(ctx, id) {
    try {
        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        const m = chat[id];
        if (!m) return undefined;
        const upto = chat.slice(0, id + 1);
        const notSystem = (x) => !!x && !x.is_system;
        const isAssistant = (x) => notSystem(x) && !x.is_user;
        // 跟酒馆自己的 getChatMessageMutationMeta() 同形状：监听者可能要看这几个数
        return {
            messageId: id,
            playableSeq: notSystem(m) ? upto.filter(notSystem).length : null,
            assistantSeq: isAssistant(m) ? upto.filter(isAssistant).length : null,
            isUser: !!m.is_user,
            isAssistant: isAssistant(m),
            isSystem: !!m.is_system,
        };
    } catch { return undefined; }
}

export async function emitFloorRendered(ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((n) => Number.isInteger(n) && n >= 0);
    if (!list.length) return 0;
    // 防重入：监听者可能在事件里回头再写一次，别让它套娃。
    if (emittingFloorRender) return 0;
    const ctx = getCtx();
    const src = ctx.eventSource;
    const types = ctx.eventTypes || {};
    if (!src || typeof src.emit !== 'function' || !types.MESSAGE_UPDATED) return 0;
    emittingFloorRender = true;
    let n = 0;
    try {
        for (const id of list) {
            // MESSAGE_EDITED 放前面（跟酒馆的编辑保存一致）；它要是被某个扩展弄炸了，
            // 不能连累后面真正负责重绘的 MESSAGE_UPDATED。
            if (types.MESSAGE_EDITED) {
                try { await src.emit(types.MESSAGE_EDITED, id, mutationMeta(ctx, id)); } catch { /* 扩展自己的问题，不让它挡住重绘 */ }
            }
            await src.emit(types.MESSAGE_UPDATED, id);
            n++;
        }
    } catch (e) {
        addLog('楼层渲染事件没发出去（靠事件的美化可能不会刷新）', (e && e.message) || String(e));
    } finally {
        emittingFloorRender = false;
    }
    return n;
}

/**
 * 「整份聊天被重建」之后补发每一层的渲染事件。
 *
 * 为什么需要：`printMessages()` / `reloadCurrentChat()` 会把整个 #chat 拆了重画，
 * 这一趟只重跑**预设正则**（messageFormatting 那套），**一个事件都不发**。
 * 于是靠事件驱动的美化（酒馆助手的 render 模块：把 ```html 代码块换成沙箱 iframe，
 * 还有别的前端脚本）全部不会重跑 —— 用户看到的就是「刷新一下，选项栏变成一大段 HTML 源码」，
 * 而且不会自愈。纯 HTML 的正则美化不受影响，所以现场表现是「只有某几种美化掉了」。
 *
 * 光靠 printMessages 之后补发事件就够：手动编辑保存走的也是这两个事件，
 * 而实测（单层重渲染那条路）它确实能让美化重跑回来。
 * 这里**不直接调酒馆助手的 refreshOneMessage**：那是第三方扩展的私有接口，
 * 换一个前端脚本就得改一次；发标准事件则谁装了谁重跑。
 *
 * 几百层时监听者每层都要重排 DOM，所以分批发 + 每批之间让出主线程。
 */
export async function emitAllFloorsRendered({ chunk = 40 } = {}) {
    const ctx = getCtx();
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const ids = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        // 空的/纯空白楼层没东西可重绘，省掉
        if (typeof m.mes === 'string' && !m.mes.trim()) continue;
        ids.push(i);
    }
    if (!ids.length) return 0;
    let sent = 0;
    for (let i = 0; i < ids.length; i += chunk) {
        sent += await emitFloorRendered(ids.slice(i, i + chunk));
        // 让出主线程：监听者会在事件里改 DOM，几百层连着来会把界面顶住
        await new Promise((r) => setTimeout(r, 0));
    }
    addLog('已补发楼层渲染事件', ids.length + ' 层（整份重画之后，靠事件的美化会重跑）');
    return sent;
}

export async function deleteChatMessages(floors) {
    const ctx = getCtx();
    // 去重 + **从大到小**排序：删掉一层之后，后面的楼层号全往前挪，必须从后往前删。
    const ids = [...new Set((Array.isArray(floors) ? floors : [floors]).filter((n) => Number.isInteger(n) && n >= 0))]
        .sort((a, b) => b - a);
    if (!ids.length) return;

    // A 档 · 只有 Luker 有：一次删一批，平台自己落盘 + 发事件。
    if (typeof ctx.deleteMessages === 'function') {
        await ctx.deleteMessages(ids);
        return;
    }

    // A 档 · 两边都有：平台一次删一层。
    // 它内部会自己落盘、发「楼层被删」事件，还会把属于这一楼的工具调用一起清掉 —— 都不用我们操心。
    // 一个坑：它要求那一层的界面元素存在（没渲染出来就直接返回什么都不做），所以要回读长度确认。
    if (typeof ctx.deleteMessage === 'function') {
        const missed = [];
        for (const id of ids) {
            const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
            if (id >= chat.length) continue;
            const len = chat.length;
            await ctx.deleteMessage(id);
            if (Array.isArray(ctx.chat) && ctx.chat.length === len) missed.push(id);
        }
        if (missed.length) {
            throw new Error('这些楼层没删掉：' + missed.join('、')
                + '。原因是酒馆的删除接口要求那一层正在界面上显示着（长聊里早年的楼层没渲染）。');
        }
        return;
    }

    // C 档：两边都没有。只报事实 —— 这台酒馆没有能删楼层的接口，以及哪些楼层因此没删掉。
    throw new Error('这台酒馆没有能删楼层的接口（ctx.deleteMessages / ctx.deleteMessage 都不存在）。这些楼层没删掉：'
        + ids.join('、') + '。');
}

export async function createChatMessages(messages, { insert_before = 'end' } = {}) {
    const ctx = getCtx();
    const built = (Array.isArray(messages) ? messages : [messages]).map(buildStMessage);
    const lastId = getLastMessageId();
    const atEnd = insert_before === 'end' || insert_before == null || insert_before > lastId + 1;
    if (atEnd) {
        // A 档 · 只有 Luker 有：一次加一批。
        if (typeof ctx.addMessages === 'function') return ctx.addMessages(built);

        // A 档 · 两边都有：平台一次加一层。它的约定是「调用方先把消息塞进 chat 数组，再叫它」。
        // 注意平台的这个函数**不发任何事件**（它的调用方自己发），所以下面补一遍 ——
        // 不然靠事件驱动的美化（选项美化那类）不会在新楼层上跑。
        if (typeof ctx.addOneMessage === 'function') {
            const start = Array.isArray(ctx.chat) ? ctx.chat.length : 0;
            for (const m of built) {
                ctx.chat.push(m);
                ctx.addOneMessage(m, { scroll: false });
            }
            try {
                if (typeof ctx.saveChat === 'function') await ctx.saveChat();
                else if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
            } catch (e) {
                addLog('新楼层已加进去，但落盘那一步报错', (e && e.message) || String(e));
            }
            await emitFloorRendered(built.map((_, i) => start + i));
            return start;
        }

        throw new Error('这台酒馆没有能往聊天里加楼层的接口（ctx.addMessages / ctx.addOneMessage 都不存在），这一层没有加进去。');
    }
    const index = Math.max(0, Number(insert_before));
    ctx.chat.splice(index, 0, ...built);
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    if (typeof ctx.reloadCurrentChat === 'function') {
        await ctx.reloadCurrentChat();
        // 中间插入会整份重画 —— 同样要补发事件（新插入那层自己由酒馆的正常流程渲染，
        // 但重画会把**其它**楼层的靠事件美化一起抹掉）
        await emitAllFloorsRendered();
    }
    return index;
}

/**
 * 角色卡的"一眼看全"：**不给正文**（尤其不给开场白那种大块），只给
 *   · 基本信息 + 每个字段有多少字
 *   · 关联索引（绑定的世界书、当前聊天挂的世界书、卡级局部正则、其它扩展里跟这张卡有关的条目）——只给名称
 * 想读正文或深挖，让 AI 自己再调一轮工具（characters/<名>/<字段>、library_read 世界书、library_grep…）。
 * 关联索引的实现与理由见 character-links.js。
 */
export async function getCharacterInfo() {
    const ctx = getCtx();
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (!ch) return null;
    const data = ch.data || ch;
    const { characterLinks, formatCharacterIndex } = await import('./character-links.js');
    const links = await characterLinks(ctx, ch, { current: true });
    const stats = {};
    CARD_FIELDS.forEach((f) => {
        const v = data[f] ?? ch[f];
        stats[f] = v ? String(v).length : 0;
    });
    // 查设定时最容易漏的一层：作者注释（卡级/人物/当前聊天/全局）。
    // 卡索引里只给名称的原则不适用于它 —— 这几段通常就是设定本身，而且不长，
    // 直接摊开（长的给字数 + 预览 + 读法）。漏掉它，模型就会说"找不到设定"。
    try {
        links.noteBlock = formatNoteSources(collectNoteSources(ctx, ch));
    } catch (e) {
        links.noteBlock = '作者注释（读失败：' + (e.message || e) + '）';
    }
    return { name: links.name || '未知', content: formatCharacterIndex(ch, links, stats), links, raw: ch };
}

/** 角色卡的真实字段（跟 surfaces.js 的 CHAR_FIELDS 保持一致：那 8 个可读可写的文本字段）。 */
const CARD_FIELDS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions'];

async function collectWorldbookNames() {
    const ctx = getCtx();
    // 两个分支读法不同，收在 channels.js 一处（主分支没有那个命名空间，全局启用要从界面读）
    const names = [...readGlobalWorldSelection(), ...readChatWorldNames()];
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    const primary = ch?.data?.extensions?.world || ch?.data?.character_book?.name;
    if (primary) names.push(primary);
    const aux = await readCharAuxWorlds(ctx);   // 读不到时是 null（不是空数组），这里直接跳过就好
    if (Array.isArray(aux)) names.push(...aux);
    return [...new Set(names.filter(Boolean))];
}

function formatWorldbookEntries(bookName, book) {
    if (!book?.entries) return '';
    const parts = [];
    const entries = typeof book.entries === 'object' ? Object.values(book.entries) : book.entries;
    for (const e of entries) {
        if (!e || e.disable) continue;
        // 界面上世界书条目是按标题（comment）或键名认的；uid 只在 JSON 里，不当名字用
        const firstKey = Array.isArray(e.key) ? e.key[0] : (Array.isArray(e.keys) ? e.keys[0] : e.key || e.keys);
        const title = e.comment || firstKey || '未命名条目';
        const content = e.content || '';
        if (content) parts.push('【' + title + '】\n' + content);
    }
    if (!parts.length) return '';
    return '--- ' + bookName + ' ---\n' + parts.join('\n\n');
}

export async function getWorldbookText() {
    const ctx = getCtx();
    const names = await collectWorldbookNames();
    if (!names.length) return '没有找到世界书内容';
    const parts = ['=== 世界书内容 ==='];
    for (const name of names) {
        try {
            const book = await ctx.loadWorldInfo(name);
            const block = formatWorldbookEntries(name, book);
            if (block) parts.push(block);
        } catch (e) {
            parts.push('--- ' + name + ' ---\n读取失败: ' + (e.message || e));
        }
    }
    return parts.length > 1 ? parts.join('\n\n') : '没有找到世界书内容';
}

export async function listCharacterChats() {
    const ctx = getCtx();
    // A 档：Luker 有现成的函数，直接要。
    if (typeof ctx.getPastCharacterChats === 'function') {
        const list = await ctx.getPastCharacterChats();
        if (Array.isArray(list)) return list;
    }
    // B 档：前端没有这个函数时，自己问后端要 —— 主分支有这个接口。
    // 以前这里直接 return []，模型就会得出"没有别的聊天文件"这个**假结论**。
    // 假结论比报错坏得多：模型会据此告诉用户"确实没有"，而用户明明有。
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (!ch?.avatar) throw new Error('拿不到当前角色，列不出这个角色的其他聊天文件。');
    const data = await tavernPost('/api/characters/chats', { avatar_url: ch.avatar, simple: true }, { routeName: 'characterChats' });
    if (Array.isArray(data)) {
        return data.map((x) => ({ file_name: x.file_name || x.file_id || '', file_id: x.file_id || '' }));
    }
    if (data && data.error) return [];   // 这个角色还没有聊天目录 —— 这次是真的空
    throw new Error('这台酒馆列不出聊天文件（接口回了意料之外的东西）。');
}

export async function readCharacterChat(fileName) {
    const ctx = getCtx();
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (!ch) throw new Error('没有当前角色');
    const names = [fileName, String(fileName).replace(/\.jsonl$/i, '')];
    let lastError = null;
    for (const name of [...new Set(names)]) {
        const response = await fetch('/api/chats/get', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            cache: 'no-cache',
            body: JSON.stringify({
                ch_name: ch.name,
                file_name: name,
                avatar_url: ch.avatar,
            }),
        });
        if (!response.ok) {
            lastError = new Error('无法读取该聊天文件');
            continue;
        }
        const data = await response.json();
        if (Array.isArray(data)) return data;
    }
    throw lastError || new Error('无法读取该聊天文件');
}

/**
 * 把一串消息拼成"给模型看"的文本。
 *
 * 两条截断（取前 limit 条、每条裁到 clip 字）**必须自己说出来**：
 * 以前这里只 slice/substring 就返回，于是"200 条的真实长聊天"和"恰好 50 条的聊天"
 * 返回的文本逐字相同，模型会据此断言"这个聊天只有这些内容"。
 *
 * opts.total：这份列表的**真实总条数**（通常是上游读到的文件里有多少条）。
 *   · 不传时退化成"切片后长度"，那就判断不出有没有被切，所以只报"每条被裁"的部分；
 *     调用方知道总数就应该传进来。
 * 每条被裁时在该条末尾追加 `…（本条已截断，原文 N 字）`，不让半截正文看着像整条。
 *
 * 返回 { text, shown, total, truncated, clipped }；只要文本用 formatChatLines。
 */
export function formatChatLinesInfo(msgs, limit = 50, clip = 300, opts = {}) {
    const list = Array.isArray(msgs) ? msgs : [];
    const shown = list.slice(0, limit);
    const total = Number.isFinite(Number(opts.total)) ? Math.max(0, Number(opts.total)) : list.length;
    let clippedCount = 0;
    const lines = shown.map((m) => {
        const name = m.name || (m.is_user ? 'User' : 'Assistant') || '?';
        const text = String(m.mes ?? m.message ?? m.text ?? '');
        if (clip > 0 && text.length > clip) {
            clippedCount++;
            return name + ': ' + text.slice(0, clip) + '…（本条已截断，原文 ' + text.length + ' 字）';
        }
        return name + ': ' + text;
    });
    return {
        text: lines.join('\n'),
        shown: shown.length,
        total,
        truncated: shown.length < total,
        clipped: clippedCount,
    };
}

export function formatChatLines(msgs, limit = 50, clip = 300, opts = {}) {
    return formatChatLinesInfo(msgs, limit, clip, opts).text;
}
