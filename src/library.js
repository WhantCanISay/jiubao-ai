import { getCtx, OFAI, isVisibleUserMsg, checkConfirmToken } from './state.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from './undo.js';
import { splitPath, namesEqual, cloneJson, formatJson, globToRegExp, clip, pageItems, sliceLines, numberLines, parsePositiveInt, compileLibraryPattern, extractByPattern, sliceExtractedSpans, libraryBodyText } from './util.js';
import { surfacesLs, surfacesRead, surfacesWrite, wsOp, grepWorkspaceTree, CHAR_FIELDS } from './surfaces.js';
import { fetchInspectorItems, summaryLine } from './inspector.js';
import { getChatMessages, getLastMessageId } from './chat-ops.js';
import { findWorkspaceByName, loadWsPolicy } from './persist.js';
import { canAiEditPolicy } from './ws-policy.js';
import { 工具工作区 } from './runs.js';
import { getFloorLiveBuffer } from './sink.js';
import { settleWorldInfoWrite, tavernPost, readGlobalWorldSelection, readChatWorldNames, readCharAuxWorlds, replaceCharAuxWorlds } from './channels.js';
import { presetIoAvailable, presetCurrentName as presetCurrentNameIo, presetNames as presetNamesIo, presetReadBody, presetWriteBody } from './preset-io.js';
import { collectNoteSources, formatNoteSources } from './note-sources.js';
import { blobFromFileSnapshot, verifyFileSnapshot } from './file-snapshot.js';

const COMPLETION = 'openai';
const SAMPLING_KEYS = [
    'temp_openai', 'temperature', 'freq_pen_openai', 'pres_pen_openai',
    'top_p_openai', 'top_k_openai', 'top_a_openai', 'min_p_openai',
    'repetition_penalty_openai', 'openai_max_tokens', 'openai_max_context',
    'stream_openai', 'use_sysprompt', 'squash_system_messages',
];
const ENTRY_META_KEYS = [
    'identifier', 'name', 'role', 'system_prompt', 'marker', 'extension',
    'plugin_extra', 'forbid_overrides', 'injection_position', 'injection_depth',
    'injection_order', 'injection_trigger', 'position', 'enabled',
];
const WI_META_KEYS = [
    'uid', 'comment', 'key', 'keysecondary', 'constant', 'disable', 'selective',
    'order', 'position', 'depth', 'probability', 'useProbability', 'role',
    'vectorized', 'group', 'triggers', 'ignoreBudget',
];

function parseFloorRange(seg) {
    const s = String(seg || '').trim();
    const m = s.match(/^(\d+)\s*(?:\.\.|-|—|–)\s*(\d+)$/);
    if (!m) return null;
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return { start: Math.min(a, b), end: Math.max(a, b) };
}

export function parseLibraryPath(path) {
    const raw = String(path || '').trim();
    const parts = splitPath(raw);
    if (!parts.length) return { kind: 'root' };
    const top = parts[0].toLowerCase();
    if (top === 'ws' || top === 'files' || top === '.') {
        return { kind: 'ws', filePath: parts.slice(1).join('/') };
    }
    if (top === 'workspaces') {
        if (parts.length === 1) return { kind: 'workspaces' };
        const wsName = parts[1];
        if (parts[2] === 'conversations') {
            if (parts.length === 3) return { kind: 'ws_conversations', wsName };
            return { kind: 'ws_conversation', wsName, convId: parts[3] };
        }
        return { kind: 'workspace_files', wsName, filePath: parts.slice(2).join('/') };
    }
    if (top === 'conversations') {
        if (parts.length === 1) return { kind: 'conversations' };
        return { kind: 'conversation', convId: parts[1] };
    }
    if (top === 'presets' || top === 'preset') {
        if (parts.length === 1) return { kind: 'presets' };
        const name = (parts[1] === '@current' || parts[1] === '.') ? '@current' : parts[1];
        if (parts.length === 2) return { kind: 'preset', name };
        return { kind: 'preset_entry', name, entryId: parts.slice(2).join('/') };
    }
    if (top === 'worldbooks' || top === 'worldbook' || top === 'wi') {
        if (parts.length === 1) return { kind: 'worldbooks' };
        if (parts.length === 2) return { kind: 'worldbook', name: parts[1] };
        return { kind: 'worldbook_entry', name: parts[1], uid: parts.slice(2).join('/') };
    }
    if (top === 'characters' || top === 'character') {
        if (parts.length === 1) return { kind: 'characters' };
        const name = parts[1];
        if (parts.length === 2) return { kind: 'character', name };
        if (parts[2] === 'extensions') {
            return { kind: 'character_ext', name, key: parts.slice(3).join('/') };
        }
        return { kind: 'character_field', name, field: parts[2] };
    }
    if (top === 'chats' || top === 'chat') {
        if (parts.length === 1) return { kind: 'chats' };
        const isCurrent = (v) => v === '@current' || v === '.';
        /* 聊天文件那一层的数据（元数据 / 作者注释）**不该分是不是当前聊天**：
           以前只有 `chats/@current/metadata`，别的聊天文件就只能读楼层。
           现在两边同一套后缀：
             chats/@current/note[/<字段>]        ·  chats/<角色>/<文件>/note[/<字段>]
             chats/@current/metadata[/<键>]      ·  chats/<角色>/<文件>/metadata[/<键>]
           作者注释也认 `notes/…` 那套别名（notes/@current、notes/chats/<角色>/<文件>）。 */
        const noteField = (v) => {
            const f = String(v || '').toLowerCase();
            return (f === 'interval' || f === 'position' || f === 'depth' || f === 'role' || f === 'content') ? f : '';
        };
        if (isCurrent(parts[1])) {
            if (parts.length === 2) return { kind: 'chat_current' };
            // 聊天元数据（chat_metadata）：**扩展的持久数据不一定都在 extensionSettings**，
            // 有一类直接挂在当前聊天的元数据上。给它和楼层同一棵树里的一个正式位置：
            // chats/@current/metadata[/<键>]。
            if (parts[2] === 'metadata' || parts[2] === 'meta') {
                return { kind: 'chat_metadata', current: true, key: parts.slice(3).join('/') };
            }
            if (parts[2] === 'note' || parts[2] === 'notes' || parts[2] === 'an') {
                return { kind: 'chat_note', current: true, field: noteField(parts[3]) || 'content' };
            }
            const range = parseFloorRange(parts[2]);
            if (range) return { kind: 'chat_range', current: true, start: range.start, end: range.end };
            return { kind: 'chat_floor', current: true, floor: parts[2] };
        }
        if (parts.length === 2) return { kind: 'chat_character', name: parts[1] };
        if (parts.length === 3) return { kind: 'chat_file', character: parts[1], file: parts[2] };
        if (parts[3] === 'note' || parts[3] === 'notes' || parts[3] === 'an') {
            return { kind: 'chat_note', character: parts[1], file: parts[2], field: noteField(parts[4]) || 'content' };
        }
        if (parts[3] === 'metadata' || parts[3] === 'meta') {
            return { kind: 'chat_metadata', character: parts[1], file: parts[2], key: parts.slice(4).join('/') };
        }
        const range = parseFloorRange(parts[3]);
        if (range) return { kind: 'chat_range', character: parts[1], file: parts[2], start: range.start, end: range.end };
        return { kind: 'chat_floor', character: parts[1], file: parts[2], floor: parts[3] };
    }
    if (top === 'notes' || top === 'note') {
        if (parts.length === 1) return { kind: 'notes' };
        /* 作者注释的别名入口，跟 chats/ 那棵树指同一个东西：
             notes/chat | notes/@current        → 当前聊天
             notes/character | notes/default    → 人物 / 全局
             notes/chats/<角色>/<文件>[/<字段>]  → 那个聊天文件的作者注释（不用切过去）
           规则就一句：**是不是当前聊天，只影响"这条路径指的是哪份文件"，不影响能不能读写。** */
        const alias = String(parts[1] || '').toLowerCase();
        const field = (v) => {
            const f = String(v || '').toLowerCase();
            return (f === 'interval' || f === 'position' || f === 'depth' || f === 'role' || f === 'content') ? f : '';
        };
        if (alias === 'chats') {
            const rest = parts.slice(2);
            if (rest.length === 0 || rest[0] === '@current' || rest[0] === '.') {
                return { kind: 'chat_note', current: true, field: field(rest[1]) || 'content' };
            }
            if (rest.length === 1) return { kind: 'note_chat_files', character: rest[0] };
            return { kind: 'chat_note', character: rest[0], file: rest[1], field: field(rest[2]) || 'content' };
        }
        if (alias === '@current' || alias === '.' || alias === 'chat') {
            // notes/chat 是"当前聊天"的别名，跟 chats/@current/note 落到同一个 kind，
            // 这样 interval / position 两个字段也能一起读写。
            return { kind: 'chat_note', current: true, field: field(parts[2]) || 'content' };
        }
        return { kind: 'note', which: parts[1] || 'chat', field: field(parts[2]) || 'content' };
    }
    // regex/ 下面三档，作用域就是第二段原样透传：
    //   regex/global/    —— 正则扩展里的全局脚本（extension_settings.regex）
    //   regex/character/ —— 角色卡自己带的正则（data.extensions.regex_scripts）
    //   regex/preset/    —— **当前预设自带的正则**（预设文件里的 extensions.regex_scripts）
    if (top === 'regex') {
        if (parts.length === 1) return { kind: 'regex' };
        if (parts.length === 2) return { kind: 'regex_scope', scope: parts[1] };
        return { kind: 'regex_script', scope: parts[1], id: parts[2] };
    }
    if (top === 'personas' || top === 'persona') {
        if (parts.length === 1) return { kind: 'personas' };
        return { kind: 'persona', avatar: parts[1], field: parts[2] || 'description' };
    }
    if (top === 'bindings' || top === 'binding') {
        if (parts.length === 1) return { kind: 'bindings' };
        return { kind: 'binding', which: parts[1] || '' };
    }
    if (top === 'css') {
        if (parts.length === 1) return { kind: 'css' };
        return { kind: 'css', which: parts[1] || 'custom' };
    }
    if (top === 'extensions' || top === 'extension') {
        if (parts.length === 1) return { kind: 'extensions' };
        return { kind: 'extension', module: parts[1], view: parts.slice(2).join('/') };
    }
    if (top === 'ofai') {
        if (parts.length === 1) return { kind: 'ofai' };
        return { kind: 'ofai_key', key: parts.slice(1).join('/') };
    }
    /* 请求检查器（Luker 分支专有）：当成只读资料树挂在这里。
       inspector/            最近的请求列表
       inspector/<id>        单条请求的完整文本（library_read 按行翻页）
       inspector/latest      最新一条
       inspector/raw/<id>    同一条的原始 JSON
       数据来自 Luker 的 /api/request-inspector/*，官方主分支上整棵树是空的并给出说明。 */
    if (top === 'inspector') {
        if (parts.length === 1) return { kind: 'inspector_root' };
        if (parts[1] === 'raw') {
            if (parts.length === 2) return { kind: 'inspector_raw_dir' };
            return { kind: 'inspector_raw', id: parts.slice(2).join('/') };
        }
        return { kind: 'inspector_item', id: parts.slice(1).join('/') };
    }
    /* 报错会把用户/模型写的那串路径回显出来。以前是原样回显 ——
     * 实测一条 5000 字的路径把整条错误撑成一大坨，还跟着进了对话历史（模型下次还得再读一遍）。
     * 这里统一截断：超过 120 字就只留开头并标出总长。 */
    const 展示路径 = String(path == null ? '' : path);
    const 路径摘要 = 展示路径.length > 120 ? (展示路径.slice(0, 120) + '…（共 ' + 展示路径.length + ' 字）') : 展示路径;
    throw new Error('未知路径「' + 路径摘要 + '」。');
}

export function currentPresetName() {
    return presetCurrentNameIo();
}

function resolvePresetName(name) {
    if (!name || name === '@current' || name === '.') {
        const cur = currentPresetName();
        if (!cur) throw new Error('当前没有选中的提示词补全预设');
        return cur;
    }
    return name;
}

function pick(obj, keys) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    keys.forEach((k) => {
        if (obj[k] !== undefined) out[k] = obj[k];
    });
    return out;
}

function promptOrderDummyId() {
    const ctx = getCtx();
    const pm = ctx.openai?.promptManager || ctx.promptManager;
    const id = pm?.configuration?.promptOrder?.dummyId;
    return id != null ? String(id) : '100001';
}

function orderListForBody(body) {
    const lists = Array.isArray(body?.prompt_order) ? body.prompt_order : [];
    const dummy = promptOrderDummyId();
    return lists.find((l) => String(l.character_id) === dummy)
        || lists.find((l) => String(l.character_id) === '100001')
        || lists.find((l) => String(l.character_id) === '100000')
        || lists[0]
        || null;
}

function enabledMap(body) {
    const map = new Map();
    const list = orderListForBody(body);
    (list?.order || []).forEach((item, idx) => {
        if (!item) return;
        map.set(String(item.identifier), { enabled: !!item.enabled, index: idx });
    });
    return map;
}

function listPresetRefs() {
    const names = presetNamesIo();
    if (names.length) return names.map((name) => ({ name, collection: COMPLETION }));
    if (!presetIoAvailable()) {
        throw new Error('这台酒馆没开"列补全预设"的接口（预设管理器也没有），列不出补全预设名单。');
    }
    return [];
}

function loadPresetBundle(name) {
    const resolved = resolvePresetName(name);
    const got = presetReadBody(resolved);
    return {
        name: got.name,
        body: got.body,
        isSelected: got.isSelected,
        ref: { collection: COMPLETION, name: got.name },
        via: got.via,
    };
}

async function persistPresetBundle(bundle, note) {
    const ctx = getCtx();
    const result = await presetWriteBody(bundle.name, bundle.body, bundle.isSelected);
    addLog('已写入补全预设', { ...(note || {}), via: result?.via || '' });
    return { ok: true, mode: result?.via || 'ok' };
}

function findPrompt(body, entryId) {
    const prompts = Array.isArray(body.prompts) ? body.prompts : [];
    const exact = prompts.find((p) => p && String(p.identifier) === String(entryId));
    if (exact) return exact;
    const byName = prompts.filter((p) => p && namesEqual(p.name, entryId));
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) throw new Error('预设条目名不唯一: ' + entryId);
    return null;
}

function entryMeta(prompt, en) {
    return {
        identifier: prompt.identifier,
        name: prompt.name || '',
        enabled: en ? !!en.enabled : (prompt.enabled !== false),
        role: prompt.role || 'system',
        system_prompt: !!prompt.system_prompt,
        marker: !!prompt.marker,
        injection_position: prompt.injection_position ?? 0,
        injection_depth: prompt.injection_depth ?? 0,
        injection_order: prompt.injection_order ?? 100,
        injection_trigger: prompt.injection_trigger || [],
        forbid_overrides: !!prompt.forbid_overrides,
        plugin_extra: !!prompt.plugin_extra,
        extension: !!prompt.extension,
        position: prompt.position,
        contentChars: String(prompt.content || '').length,
    };
}

function listWorldbookNames() {
    const ctx = getCtx();
    if (typeof ctx.getWorldInfoNames === 'function') return ctx.getWorldInfoNames() || [];
    if (Array.isArray(ctx.worldInfoNames)) return ctx.worldInfoNames;
    if (typeof ctx.updateWorldInfoList === 'function') return [];
    throw new Error('getWorldInfoNames 不可用');
}

function bookSelectionFlags(name, auxBooks = null) {
    const ctx = getCtx();
    // 两个分支读法不同，收在 channels.js 一处（主分支没有那个命名空间，全局启用要从界面读）
    const globalSel = readGlobalWorldSelection();
    const chatNames = readChatWorldNames();
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    const primary = ch?.data?.extensions?.world || '';
    return {
        globallySelected: globalSel.some((n) => namesEqual(n, name)),
        chatSelected: chatNames.some((n) => namesEqual(n, name)),
        characterPrimary: namesEqual(primary, name),
        characterAux: Array.isArray(auxBooks) && auxBooks.some((n) => namesEqual(n, name)),
    };
}

function wiEntries(book) {
    if (!book?.entries) return [];
    const raw = typeof book.entries === 'object' ? Object.values(book.entries) : book.entries;
    return (raw || []).filter(Boolean);
}

/**
 * 世界书条目**全部**字段的出厂默认值。
 * 抄自 fork 的 public/scripts/world-info.js 里的 newWorldInfoEntryDefinition（那是唯一权威来源），
 * 用它来判断"这个字段是不是非默认" —— 索引里只列非默认的，不然一行写不下。
 * 顺带说明：老存档里可能出现 characterFilter（一个对象，{names,tags,isExclude} 那种老形态）
 * 和 extension 自己加的键（use_regex、display_index、name…），这些都原样透出来，不猜。
 */
const WI_DEFAULTS = {
    key: [], keysecondary: [], comment: '', constant: false, vectorized: false,
    selective: true, selectiveLogic: 0, addMemo: false, order: 100, position: 0,
    disable: false, ignoreBudget: false, excludeRecursion: false, preventRecursion: false,
    matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false, matchScenario: false, matchCreatorNotes: false,
    delayUntilRecursion: 0, probability: 100, useProbability: true, depth: 4,
    outletName: '', group: '', groupOverride: false, groupWeight: 100,
    scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null,
    automationId: '', role: 0, sticky: null, cooldown: null, delay: null,
    characterFilterNames: [], characterFilterTags: [], characterFilterExclude: false, triggers: [],
};
const WI_SELECTIVE_LOGIC = { 0: 'AND_ANY', 1: 'NOT_ALL', 2: 'NOT_ANY', 3: 'AND_ALL' };
const WI_ROLE = { 0: 'system', 1: 'user', 2: 'assistant' };
const WI_POSITION = {
    0: '角色定义之前', 1: '角色定义之后', 2: '作者注释之前', 3: '作者注释之后', 4: '@指定深度', 5: '示例消息之前', 6: '示例消息之后',
};

function arrLen(v) { return Array.isArray(v) ? v.length : 0; }
/** 键名列表的短预览：前 max 个 + "…共N个"。完整列表在单条读里。 */
function wiKeyPreview(v, max = 8) {
    const list = Array.isArray(v) ? v.map(String).filter(Boolean) : (v ? [String(v)] : []);
    if (!list.length) return '';
    if (list.length <= max) return list.join(',');
    return list.slice(0, max).join(',') + '…共' + list.length + '个';
}
/** 数值字段取"缺省就是默认值"，避免 undefined/NaN 被当成"非默认"而打印出 undefined。 */
function wiNum(v, def) {
    if (v == null || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
}
function isDefaultWi(field, entry) {
    const cur = entry ? entry[field] : undefined;
    const def = WI_DEFAULTS[field];
    if (Array.isArray(def)) return arrLen(cur) === 0;
    if (def === null) return cur == null || cur === '';
    return cur === def || (cur == null && (def === '' || def === false));
}

/* ── 世界书的几条"两边都能走"的动作 ────────────────────────────────
 * 以前这里直接调 fork 专属的命名空间（worldInfoEntry / chatWorldInfo / charUpdatePrimaryWorld），
 * 主分支上那些东西根本不存在，于是要么报错、要么更糟 —— 什么都没做却回一句"已更新"。
 * 下面这几个函数按 channels.js 的规矩重排：前端有的函数优先用，没有就如实说，
 * **绝不假装成功**。每一条都注明了它在两个分支上各自走什么。
 */

/** 酒馆现在的世界书书单（拿不到就给空数组，不抛）。 */
function liveWorldNames() {
    try {
        const ctx = getCtx();
        return typeof ctx.getWorldInfoNames === 'function' ? (ctx.getWorldInfoNames() || []) : [];
    } catch { return []; }
}

/** 照平台自己的规则挑一个没被占用的条目编号：从 0 往上找第一个空位，上限一百万。 */
function freeWiUid(entries) {
    for (let uid = 0; uid < 1000000; uid++) {
        if (!(uid in entries)) return uid;
    }
    return null;
}

/**
 * 在世界书里造一条新条目。
 * · Luker：有现成的 create，用它（它自己会用平台模板）。
 * · 主分支：没有这个命名空间。但造条目本身只是"编号 + 一份默认字段"这点纯数据活，
 *   照平台自己的规则做一遍就行（编号取第一个空位，字段用平台模板/我们抄的那份默认值）。
 */
function createWiEntryIn(ctx, name, book) {
    if (typeof ctx.worldInfoEntry?.create === 'function') {
        const made = ctx.worldInfoEntry.create(name, book);
        if (made) return made;
    }
    const uid = freeWiUid(book.entries);
    if (uid == null) throw new Error('这本世界书的条目编号用满了（上限一百万），加不进新条目。');
    const tpl = ctx.worldInfoEntry?.template;
    const entry = { uid, ...cloneJson((tpl && typeof tpl === 'object') ? tpl : WI_DEFAULTS) };
    book.entries[uid] = entry;
    return entry;
}

/**
 * 把一本世界书设成"全局启用 / 停用"。
 * 两条路都走平台自己的代码，所以设置会被正常存下来、界面也会跟着变：
 *   1. Luker 的专用设置函数；
 *   2. 两边都有的 /world 斜杠命令 —— 它内部会改选中集合、同步界面、并且 saveSettingsDebounced()。
 * 两个都没有时**故意不去改设置文件**：前端内存里那份"已选中的书"不会被更新，
 * 之后任何一次设置保存都会把它盖回去 —— 那正是"绕过前端"最容易翻车的地方。
 * 这种情况如实报错（走不通的两条路：专用设置函数、/world 斜杠命令）。
 * 返回：'专用接口' / '斜杠命令' / ''（都走不了）。
 */
async function setWorldBookGlobal(ctx, name, selected) {
    if (typeof ctx.worldInfoEntry?.setGlobalSelection === 'function') {
        await ctx.worldInfoEntry.setGlobalSelection(name, selected);
        return '专用接口';
    }
    const run = ctx.executeSlashCommandsWithOptions || ctx.executeSlashCommands;
    if (typeof run === 'function') {
        // 书名里可能有空格，用引号包起来，别让命令解析器把它拆成两个参数
        await run.call(ctx, '/world ' + JSON.stringify(String(name)) + ' state=' + (selected ? 'on' : 'off') + ' silent=true');
        return '斜杠命令';
    }
    return '';
}

/**
 * 设/撤当前角色的主世界书。
 * · Luker：有专用函数 charUpdatePrimaryWorld。
 * · 两边都有：平台通用的"写角色扩展字段"。角色的主世界书就存在 data.extensions.world
 *   这个字段里，写它 + 走平台的落盘路径，等价。
 * 返回实际走的那条路的名字（空 = 走不了）。
 */
async function setCharacterPrimaryWorld(ctx, name, on) {
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (!ch) throw new Error('没有当前角色，改不了角色的主世界书。');
    if (typeof ctx.charUpdatePrimaryWorld === 'function') {
        await ctx.charUpdatePrimaryWorld(on ? name : '');
        return '专用接口';
    }
    if (typeof ctx.writeExtensionField === 'function') {
        await ctx.writeExtensionField(chid, 'world', on ? name : '');
        return '通用写字段';
    }
    return '';
}

/**
 * 删掉一整本世界书。
 * · Luker：ctx.deleteWorldBook 就是干这个的。
 * · 主分支：没有这个函数 —— 这是真正需要"自己给后端发请求"的一处，
 *   走 /api/worldinfo/delete（两个分支都有这个接口，只是主分支没把它包成前端函数）。
 * 注意：主分支的这个接口在"书不存在"时回 404，而 express 在"路由不存在"时也回 404，
 * channels.js 的 tavernPost 靠响应正文区分这两种，不会把前者误判成"这台机器没有这个接口"。
 */
async function removeWholeWorldBook(name) {
    const ctx = getCtx();
    if (typeof ctx.deleteWorldBook === 'function') {
        await ctx.deleteWorldBook(name);
        await settleWorldInfoWrite(name, { listChanged: true });
        return '专用接口';
    }
    await tavernPost('/api/worldinfo/delete', { name }, { routeName: 'worldinfoDelete' });
    await settleWorldInfoWrite(name, { listChanged: true });
    return '后端接口';
}

/**
 * 存一本世界书，并且把编辑器刷到最新。
 * listChanged 只在"书的增删"时给 true（书单变了才需要刷书单 —— 那一步很贵，见 channels.js 的警告）。
 */
async function saveWorldBook(ctx, name, book, { listChanged = false } = {}) {
    // 第四个参数只有 Luker 认（它自己会把编辑器刷了）；主分支会忽略它，所以下面再自己刷一遍。
    await ctx.saveWorldInfo(name, book, true, { refreshEditor: true });
    await settleWorldInfoWrite(name, { listChanged });
}

/** 世界书条目的完整元数据（**不含正文**，正文只报字数）。读单条 / ls 都用这个。 */
export function wiMeta(entry) {
    const e = entry || {};
    const out = {
        uid: e.uid,
        comment: e.comment || '',
        key: e.key || [],
        keysecondary: e.keysecondary || [],
        enabled: !e.disable,
        disable: !!e.disable,
        constant: !!e.constant,
        selective: e.selective !== false,
        selectiveLogic: (e.selectiveLogic == null ? 0 : e.selectiveLogic),
        selectiveLogicName: WI_SELECTIVE_LOGIC[e.selectiveLogic == null ? 0 : e.selectiveLogic] || String(e.selectiveLogic),
        addMemo: !!e.addMemo,
        order: e.order == null ? 100 : e.order,
        position: e.position == null ? 0 : e.position,
        positionName: WI_POSITION[e.position == null ? 0 : e.position] || String(e.position),
        depth: e.depth == null ? 4 : e.depth,
        role: e.role == null ? 0 : e.role,
        roleName: WI_ROLE[e.role == null ? 0 : e.role] || String(e.role),
        probability: e.probability == null ? 100 : e.probability,
        useProbability: e.useProbability !== false,
        vectorized: !!e.vectorized,
        group: e.group || '',
        groupOverride: !!e.groupOverride,
        groupWeight: e.groupWeight == null ? 100 : e.groupWeight,
        useGroupScoring: e.useGroupScoring == null ? null : e.useGroupScoring,
        scanDepth: e.scanDepth == null ? null : e.scanDepth,
        caseSensitive: e.caseSensitive == null ? null : e.caseSensitive,
        matchWholeWords: e.matchWholeWords == null ? null : e.matchWholeWords,
        excludeRecursion: !!e.excludeRecursion,
        preventRecursion: !!e.preventRecursion,
        delayUntilRecursion: e.delayUntilRecursion == null ? 0 : e.delayUntilRecursion,
        sticky: e.sticky == null ? null : e.sticky,
        cooldown: e.cooldown == null ? null : e.cooldown,
        delay: e.delay == null ? null : e.delay,
        automationId: e.automationId || '',
        outletName: e.outletName || '',
        ignoreBudget: !!e.ignoreBudget,
        triggers: Array.isArray(e.triggers) ? e.triggers : [],
        contentChars: String(e.content || '').length,
    };
    // 角色过滤：新形态是三个分开的键，老形态是一个对象，两种都原样报
    if (e.characterFilter && typeof e.characterFilter === 'object') out.characterFilter = e.characterFilter;
    if (arrLen(e.characterFilterNames) || arrLen(e.characterFilterTags) || e.characterFilterExclude) {
        out.characterFilterNames = e.characterFilterNames || [];
        out.characterFilterTags = e.characterFilterTags || [];
        out.characterFilterExclude = !!e.characterFilterExclude;
    }
    // 「哪些匹配开关被打开了」（默认都是关的，一起列出来比逐字段翻好读）
    const matchFlags = ['matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality',
        'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes'].filter((f) => e[f]);
    if (matchFlags.length) out.matchFlags = matchFlags;
    // 不认识的键（扩展自己加的：use_regex、display_index、name、extensions…）原样透出，只给键和值
    const known = new Set(Object.keys(WI_DEFAULTS).concat(['uid', 'content', 'characterFilter', 'characterFilterNames', 'characterFilterTags', 'characterFilterExclude']));
    const others = {};
    Object.keys(e).forEach((k) => {
        if (known.has(k)) return;
        const v = e[k];
        const t = typeof v;
        if (v == null || t === 'function' || t === 'symbol') return;
        others[k] = t === 'string' ? clip(v, 200) : (t === 'object' ? clip(JSON.stringify(v), 200) : v);
    });
    if (Object.keys(others).length) out.otherFields = others;
    return out;
}

/** 世界书条目的**一行索引**：只列非默认的东西，方便一眼扫一本书。 */
export function wiIndexLine(entry, bookName) {
    const e = entry || {};
    // 名字（条目 comment）打头：uid 只在"世界书编辑器"的 JSON 里存在，界面上看不到，
    // 把 uid 写在这一行最前面，模型就会对着用户说"条目 12"，用户根本找不到那东西。
    const bits = [e.disable ? '禁用' : '启用'];
    if (e.constant) bits.push('常驻');
    // order 默认 100，没改过就不写（真实数据里 1386 条全是默认值，白占位置）
    const order = wiNum(e.order, 100);
    if (order !== 100) bits.push('order=' + order);
    // 键名列表：索引里只给前 8 个（真实数据里最长的一条有 40 个键，光键名就 300 字）。
    // 完整键名在 worldbooks/<书>/<uid> 里，需要时再读。
    const keys = wiKeyPreview(e.key);
    const sec = wiKeyPreview(e.keysecondary, 6);
    if (keys) bits.push('键=' + keys);
    if (sec) bits.push('次键=' + sec);
    const logic = wiNum(e.selectiveLogic, 0);
    if (e.selective === false) bits.push('不选择性');
    else if (logic !== 0) bits.push('选择性逻辑=' + (WI_SELECTIVE_LOGIC[logic] || logic));
    const prob = wiNum(e.probability, 100);
    if (e.useProbability === false) bits.push('不用概率');
    else if (prob !== 100) bits.push('概率=' + prob + '%');
    if (e.vectorized) bits.push('向量化');
    const pos = wiNum(e.position, 0);
    if (pos !== 0) {
        bits.push('位置=' + (WI_POSITION[pos] || pos) + (pos === 4 ? '(depth=' + wiNum(e.depth, 4) + ')' : ''));
    }
    const role = wiNum(e.role, 0);
    if (role !== 0) bits.push('角色=' + (WI_ROLE[role] || role));
    const gw = wiNum(e.groupWeight, 100);
    if (e.group) bits.push('组=' + e.group + (e.groupOverride ? '(独占)' : '') + (gw !== 100 ? '(权重' + gw + ')' : ''));
    // 计时器：0 和 null 都等于"没有"，只有真的设了秒数才说（真实数据里 975 条是 0）
    const timers = [];
    if (wiNum(e.sticky, 0) > 0) timers.push('粘连' + wiNum(e.sticky, 0));
    if (wiNum(e.cooldown, 0) > 0) timers.push('冷却' + wiNum(e.cooldown, 0));
    if (wiNum(e.delay, 0) > 0) timers.push('延迟' + wiNum(e.delay, 0));
    if (timers.length) bits.push(timers.join('/'));
    if (e.excludeRecursion) bits.push('不进递归');
    if (e.preventRecursion) bits.push('不触发递归');
    const dur = wiNum(e.delayUntilRecursion, 0);
    if (dur > 0) bits.push('递归时才启用(' + dur + ')');
    if (e.ignoreBudget) bits.push('不占预算');
    if (e.outletName) bits.push('出口=' + e.outletName);
    if (e.automationId) bits.push('自动化=' + e.automationId);
    if (e.scanDepth != null) bits.push('扫描深度=' + e.scanDepth);
    // 下面三个是三态（null=跟随全局，true/false=显式）：真实数据里 false 一大片（810/1365 条），
    // 那是"跟随默认"的等价写法，说了等于没说。只有显式打开才报。
    if (e.caseSensitive === true) bits.push('区分大小写');
    if (e.matchWholeWords === true) bits.push('整词匹配');
    if (e.useGroupScoring === true) bits.push('组内计分');
    if (Array.isArray(e.triggers) && e.triggers.length) bits.push('触发=' + e.triggers.join(','));
    // 角色过滤：空对象（names/tags 都空、也没排除）等于没设，真实数据里 1069 条是这种空壳，直接跳过
    const cf = e.characterFilter && typeof e.characterFilter === 'object' ? e.characterFilter : null;
    const cfNames = cf ? arrLen(cf.names) : arrLen(e.characterFilterNames);
    const cfTags = cf ? arrLen(cf.tags) : arrLen(e.characterFilterTags);
    const cfEx = cf ? !!cf.isExclude : !!e.characterFilterExclude;
    if (cfNames || cfTags || cfEx) {
        const names = cf ? cf.names : e.characterFilterNames;
        const tags = cf ? cf.tags : e.characterFilterTags;
        bits.push('角色过滤=' + (cfEx ? '排除' : '只对这些')
            + (cfNames ? ' 名字:' + names.join('|') : '')
            + (cfTags ? ' 标签:' + tags.join('|') : ''));
    }
    const matchFlags = ['matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality',
        'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes'].filter((f) => e[f]);
    if (matchFlags.length) bits.push('也匹配=' + matchFlags.map((f) => f.replace('match', '')).join(','));
    bits.push('正文' + String(e.content || '').length + '字');
    // 名字打头、编号只作为 path 的一段：uid 在酒馆界面上看不到，写在最前面模型就会对用户说"条目 12"
    const label = e.comment || keys || '未命名条目';
    return '- 「' + label + '」 ' + bits.join(' ') + '  path=worldbooks/' + bookName + '/' + e.uid;
}

/** 写入回执用：path 后面补上界面上看得见的名字。取不到名字就只回 path。 */
async function writeEcho(path) {
    const nice = await visibleLabelForPath(path);
    return nice ? (nice + '（path=' + path + '）') : path;
}

const VISIBLE_LABEL_CACHE = new Map();

/**
 * 把 path 翻成"用户在界面上看得见的说法"。
 *   worldbooks/<书>/<uid>      → 《书》·「条目标题」
 *   presets/<预设>/<identifier> → 预设「名」·条目名
 * 认不出来就返回空串，调用方保留自己原来的写法（宁可粗糙，也不要编）。
 * 缓存：对话流里同一个目标可能出现在好几张卡上，世界书加载一次就够。
 */
export async function visibleLabelForPath(path) {
    const p = String(path || '').replace(/\\/g, '/').trim();
    if (!p) return '';
    if (VISIBLE_LABEL_CACHE.has(p)) return VISIBLE_LABEL_CACHE.get(p);
    const parts = p.split('/').filter(Boolean);
    const keep = (v) => { if (v) VISIBLE_LABEL_CACHE.set(p, v); return v; };
    try {
        if (parts[0] === 'worldbooks' && parts.length >= 3) {
            const ctx = getCtx();
            if (typeof ctx.loadWorldInfo !== 'function') return '';
            const book = await ctx.loadWorldInfo(decodeURIComponent(parts[1]));
            const entry = findWiEntry(book, decodeURIComponent(parts[2]));
            if (!entry) return '';
            // 书名按原文显示：库在拼路径时对名字做过 encodeURIComponent，直接摆 parts[1] 会显示成
            // 「战争进行曲%20(默认-全开)」，看着像链接坏了（读文件那一步用的仍是原始段，不受影响）。
            let bookName = parts[1];
            try { bookName = decodeURIComponent(parts[1]); } catch { /* 保留原样 */ }
            return keep('《' + bookName + '》·「' + (entry.comment || wiKeyPreview(entry.key) || '未命名条目') + '」');
        }
        if (parts[0] === 'presets' && parts.length >= 3) {
            const bundle = loadPresetBundle(decodeURIComponent(parts[1]));
            const pr = bundle && bundle.body ? findPrompt(bundle.body, decodeURIComponent(parts[2])) : null;
            if (!pr) return '';
            return keep('预设「' + bundle.name + '」·' + (pr.name || pr.identifier));
        }
    } catch { /* 读不到就算了，别把卡片弄挂 */ }
    return '';
}

function findWiEntry(book, uid) {
    if (!book?.entries) return null;
    if (book.entries[uid]) return book.entries[uid];
    const hit = wiEntries(book).find((e) => String(e.uid) === String(uid));
    return hit || null;
}

function lastUserText() {
    const last = [...(OFAI.convHistory || [])].reverse().find(isVisibleUserMsg);
    return String(last?.content || '');
}

function userExplicitlyAsked(hints) {
    const text = lastUserText();
    if (!text) return false;
    const mentioned = (hints || []).some((h) => h && String(h).length > 1 && text.includes(String(h)));
    const verb = /改|删|禁用|启用|清空|换成|设为|调整|关闭|开启|写入|替换|采样|temperature|temp/i.test(text);
    return mentioned && verb;
}

function detectRiskyWrite(parsed, payload, before) {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (parsed.kind === 'worldbook' && (p.delete === true || p.remove === true)) return 'delete_book';
    if (parsed.kind === 'worldbook' && (p.enabled === false || p.globallySelected === false || p.disable === true)) return 'disable_book';
    if (parsed.kind === 'worldbook_entry' && (p.delete === true || p.remove === true)) return 'delete_entry';
    if (parsed.kind === 'worldbook_entry' && p.content === '' && String(before?.content || '').length > 80) return 'clear_entry';
    if (parsed.kind === 'preset_entry' && p.content === '' && String(before?.content || '').length > 80) return 'clear_entry';
    if (parsed.kind === 'preset' && SAMPLING_KEYS.some((k) => p[k] !== undefined || (p.settings && p.settings[k] !== undefined))) return 'sampling';
    if (p.injection_position != null && before && Number(p.injection_position) !== Number(before.injection_position)) return 'injection';
    if (p.disableAll === true) return 'disable_all';
    if (parsed.kind === 'worldbook' && Array.isArray(p.entries) && p.entries.length && p.entries.every((e) => e && e.disable)) return 'disable_all';
    if (typeof p.content === 'string' && before?.content && String(before.content).length > 200 && p.content.length < String(before.content).length * 0.3) {
        return 'large_replace';
    }
    return null;
}

function hasConfirm(args) {
    const token = args?.confirm_token || args?.confirmToken;
    if (!token) return false;
    // 唯一校验入口：令牌必须存在且未过期（TTL / 上限见 state.js）
    return checkConfirmToken(token).ok === true;
}

function riskAlignError(risk) {
    return '敏感操作（' + risk + '）需要用户确认，缺少有效的 confirm_token。';
}

function childSearchBlob(child) {
    if (!child || typeof child !== 'object') return '';
    const keys = Array.isArray(child.key) ? child.key.join(',') : (child.key || '');
    return [child.path, child.name, child.comment, child.label, child.identifier, keys, child.field].filter(Boolean).join(' ').toLowerCase();
}

function pageChildren(children, opts = {}) {
    const q = String(opts.q || opts.query || opts.filter || '').trim().toLowerCase();
    const globRe = globToRegExp(opts.glob);
    let filtered = children || [];
    if (q) filtered = filtered.filter((c) => childSearchBlob(c).includes(q));
    if (globRe) filtered = filtered.filter((c) => globRe.test(String(c.path || '').split('/').pop() || '') || globRe.test(String(c.name || '')));
    const offset = parsePositiveInt(opts.offset, 1);
    // limit 不能取 0（列表为空时 filtered.length 就是 0，那会做出一个空页），给个正常默认。
    const defaultLimit = filtered.length > 80 ? 80 : Math.max(1, filtered.length);
    const limit = parsePositiveInt(opts.limit, defaultLimit) || defaultLimit;
    const page = pageItems(filtered, offset, limit);
    // 剩余条数 = 过滤后总数 - 已经跳过的 - 本页给出的。
    // 以前直接拿 filtered.length 去减，offset 越过末页时会算出负数（"还有 -3 条"）。
    const remaining = Math.max(0, filtered.length - (page.offset - 1) - page.items.length);
    return {
        children: page.items,
        count: page.items.length,
        total: children.length,
        matched: filtered.length,
        remaining,
        offset: page.offset,
        limit: page.limit,
        truncated: page.truncated,
        q: q || undefined,
        nextOffset: page.nextOffset && remaining > 0 ? page.nextOffset : undefined,
    };
}

const DEFAULT_READ_LINES = 200;
const DIR_READ_CAP = 15;

function readPatternOf(opts) {
    return String(opts && opts.pattern != null ? opts.pattern : '').trim();
}

function patternArg(opts) {
    const p = readPatternOf(opts);
    return p ? ' pattern="' + p.replace(/"/g, '\\"') + '"' : '';
}

function filterPagedCandidates(obj, pattern) {
    if (!pattern || !obj || !Array.isArray(obj.candidates)) return obj;
    const re = compileLibraryPattern(pattern);
    const filtered = obj.candidates.filter((c) => {
        const blob = [c && c.id, c && c.title, c && c.type, c && c.name].filter(Boolean).join('\n');
        re.lastIndex = 0;
        return re.test(blob);
    });
    const view = { ...obj, candidates: filtered, count: filtered.length, pattern, matchCount: filtered.length };
    if (!filtered.length) view.notes = [...(Array.isArray(obj.notes) ? obj.notes : []), 'pattern 无匹配候选。'];
    return view;
}

function formatMultiLibraryRead(obj, path, opts) {
    const as = String(opts.as || 'text').toLowerCase();
    const childOpts = { pattern: opts.pattern, as: opts.as };
    const items = Array.isArray(obj.items) ? obj.items : [];
    if (as === 'json' || as === 'meta') {
        const mapped = items.map((item) => {
            const p = (item && item.path) || path;
            const formatted = formatLibraryReadForModel(item, p, { ...childOpts, as: 'json' });
            try { return JSON.parse(formatted); } catch { return item; }
        });
        return formatJson({
            ...obj,
            pattern: readPatternOf(opts) || obj.pattern,
            matchCount: mapped.reduce((n, it) => n + (Number(it && it.matchCount) || 0), 0),
            items: mapped,
        });
    }
    const blocks = items.map((item) => formatLibraryReadForModel(item, (item && item.path) || path, childOpts));
    const header = [
        'path=' + (obj.path || path),
        'type=library_multi',
        (readPatternOf(opts) || obj.pattern) ? 'pattern=' + (readPatternOf(opts) || obj.pattern) : '',
        'count=' + (obj.count != null ? obj.count : items.length),
        obj.scanned != null ? 'scanned=' + obj.scanned : '',
    ].filter(Boolean).join('  ');
    const note = obj.note || obj.hint || '';
    return [header, note, '', blocks.join('\n\n')].filter((line, i, arr) => line || i === arr.length - 1).join('\n');
}

export function formatLibraryReadForModel(raw, path, opts = {}) {
    const as = String(opts.as || 'text').toLowerCase();
    const offset = parsePositiveInt(opts.offset, 1) || 1;
    const limitGiven = opts.limit != null && String(opts.limit).trim() !== '';
    const limit = limitGiven ? (parsePositiveInt(opts.limit, DEFAULT_READ_LINES) || DEFAULT_READ_LINES) : DEFAULT_READ_LINES;
    const pattern = readPatternOf(opts);

    let obj = null;
    let text = '';
    if (raw == null) text = '';
    else if (typeof raw === 'object') obj = raw;
    else {
        const s = String(raw);
        try { obj = JSON.parse(s); } catch { text = s; }
    }

    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (obj.binary) return formatJson(obj);
        if (obj.type === 'library_multi') return formatMultiLibraryRead(obj, path, opts);
        const pagedApi = obj.paged === true
            || obj.asJsonPreferred === true
            || obj.type === 'extension_session'
            || obj.type === 'extension_node'
            || obj.type === 'extension_schema';
        if (pagedApi) {
            const view = filterPagedCandidates(obj, pattern);
            if (as === 'json' || as === 'meta') return formatJson(view);
            const header = [
                'path=' + (view.path || path),
                view.type ? 'type=' + view.type : '',
                view.total != null ? 'count=' + (view.count != null ? view.count : '') + '/' + view.total : '',
                view.offset != null ? 'offset=' + view.offset : '',
                view.limit != null ? 'limit=' + view.limit : '',
                view.query ? 'q=' + view.query : '',
                pattern ? 'pattern=' + pattern : '',
                pattern ? 'matches=' + (view.matchCount != null ? view.matchCount : 0) : '',
            ].filter(Boolean).join('  ');
            return [header, '', formatJson(view)].join('\n');
        }
        text = libraryBodyText(obj, text);
    }

    const extracted = pattern ? extractByPattern(text, pattern) : null;
    const viewText = extracted ? extracted.text : text;
    let sl;
    let numbered;
    if (extracted && extracted.matches === 0) {
        sl = { text: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false, nextOffset: null };
        numbered = '';
    } else if (extracted && extracted.spans && extracted.spans.length) {
        sl = sliceExtractedSpans(extracted.spans, offset, limit);
        numbered = sl.numbered;
    } else {
        sl = sliceLines(viewText, offset, limit);
        numbered = numberLines(sl.text, sl.startLine);
    }

    if (obj && typeof obj === 'object' && !Array.isArray(obj) && (as === 'json' || as === 'meta')) {
        const copy = { ...obj };
        if (typeof copy.content === 'string' || pattern) {
            if (pattern) {
                copy.content = sl.text;
                copy.pattern = pattern;
                copy.matchCount = extracted ? extracted.matches : 0;
                if (extracted && extracted.note) copy.extractNote = extracted.note;
            }
            if (sl.truncated || offset > 1) {
                copy.content = sl.text;
                copy.contentSliced = true;
                copy.lines = { start: sl.startLine, end: sl.endLine, total: sl.totalLines };
                if (sl.nextOffset) copy.nextOffset = sl.nextOffset;
            } else if (pattern) {
                copy.content = viewText;
            }
        }
        return formatJson(copy);
    }

    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        // 名字先出现：模型照着这行说话，用户看得到名字、看不到 path 里的编号
        const label = obj.comment || obj.name || obj.title || '';
        const header = [
            label ? ('「' + clip(label, 60) + '」') : '',
            'path=' + (obj.path || path),
            obj.enabled != null ? 'enabled=' + obj.enabled : '',
            obj.disable != null && obj.enabled == null ? 'disable=' + obj.disable : '',
            obj.key ? ('keys=' + (Array.isArray(obj.key) ? obj.key.join(',') : obj.key)) : '',
            obj.comment && obj.comment !== label ? ('comment=' + clip(obj.comment, 80)) : '',
            obj.field ? ('field=' + obj.field) : '',
            obj.name ? ('name=' + obj.name) : '',
            pattern ? 'pattern=' + pattern : '',
            pattern ? 'matches=' + (extracted ? extracted.matches : 0) : '',
            'chars=' + viewText.length,
            // 只有"这条正在生成"时才有这两个键：平时表头一字不差。
            obj.generating === true ? 'generating=1' : '',
            obj.generating === true && obj.generatingChars != null ? ('chars_so_far=' + obj.generatingChars) : '',
            'lines=' + sl.startLine + '-' + sl.endLine + '/' + sl.totalLines,
        ].filter(Boolean).join('  ');
        const next = sl.truncated && sl.nextOffset ? 'next_offset=' + sl.nextOffset : '';
        const note = extracted && extracted.note ? extracted.note : '';
        return [header, next, note, '', numbered].filter((line, i, arr) => line || i === arr.length - 1).join('\n');
    }

    const next = sl.truncated && sl.nextOffset ? 'next_offset=' + sl.nextOffset : '';
    const note = extracted && extracted.note ? extracted.note : '';
    return [
        'path=' + path
            + (pattern ? '  pattern=' + pattern + '  matches=' + (extracted ? extracted.matches : 0) : '')
            + '  chars=' + viewText.length + '  lines=' + sl.startLine + '-' + sl.endLine + '/' + sl.totalLines,
        next,
        note,
        '',
        numbered,
    ].filter(Boolean).join('\n');
}

export async function libraryLs(path, opts = {}, execOpts = {}) {
    const parsed = parseLibraryPath(path);
    const ctx = getCtx();

    if (parsed.kind === 'root') {
        return formatJson({
            type: 'dir',
            path: '/',
            children: [
                { path: 'ws/', type: 'dir', label: '当前酒保工作区文件' },
                { path: 'workspaces/', type: 'dir', label: '全部工作区' },
                { path: 'conversations/', type: 'dir', label: '当前工作区的酒保对话列表' },
                { path: 'presets/', type: 'dir', label: '提示词补全预设（含未启用）' },
                { path: 'worldbooks/', type: 'dir', label: '世界书' },
                { path: 'characters/', type: 'dir', label: '角色卡字段' },
                { path: 'chats/', type: 'dir', label: '酒馆楼层；@current 是酒馆当前聊天' },
                { path: 'notes/', type: 'dir', label: '作者注释' },
                { path: 'regex/', type: 'dir', label: '正则脚本' },
                { path: 'personas/', type: 'dir', label: '用户 persona' },
                { path: 'bindings/', type: 'dir', label: '世界书绑定' },
                { path: 'css/', type: 'dir', label: 'custom_css' },
                { path: 'extensions/', type: 'dir', label: '已加载扩展（含无 settings 的模块）；权限见 ws/.ofai/settings.json' },
                { path: 'ofai/', type: 'dir', label: '酒保自身设置' },
                { path: 'inspector/', type: 'dir', label: '请求检查器：最近的生成请求与响应（Luker 分支专有，只读）' },
            ],
        });
    }

    if (parsed.kind === 'presets') {
        const selected = currentPresetName();
        const children = listPresetRefs().map((ref) => ({
            path: 'presets/' + ref.name,
            type: 'dir',
            name: ref.name,
            selected: namesEqual(ref.name, selected),
            collection: ref.collection || COMPLETION,
        }));
        const page = pageChildren(children, opts);
        return formatJson({
            type: 'dir',
            path: 'presets/',
            selected,
            note: '列表来自页面加载时的快照；保存或新建预设后，需刷新页面才反映。',
            ...page,
        });
    }

    if (parsed.kind === 'preset') {
        const bundle = loadPresetBundle(parsed.name);
        const en = enabledMap(bundle.body);
        const prompts = Array.isArray(bundle.body.prompts) ? bundle.body.prompts : [];
        const children = prompts.map((p) => ({
            path: 'presets/' + bundle.name + '/' + p.identifier,
            type: 'file',
            ...entryMeta(p, en.get(String(p.identifier))),
        }));
        const page = pageChildren(children, opts);
        return formatJson({
            type: 'dir',
            path: 'presets/' + bundle.name + '/',
            preset: bundle.name,
            selected: bundle.isSelected,
            ...page,
        });
    }

    if (parsed.kind === 'worldbooks') {
        const names = listWorldbookNames();
        const auxBooks = await readCharAuxWorlds(ctx);
        const children = names.map((name) => ({
            path: 'worldbooks/' + name,
            type: 'dir',
            name,
            ...bookSelectionFlags(name, auxBooks),
        }));
        const page = pageChildren(children, opts);
        return formatJson({
            type: 'dir',
            path: 'worldbooks/',
            ...page,
        });
    }

    if (parsed.kind === 'worldbook') {
        if (typeof ctx.loadWorldInfo !== 'function') throw new Error('loadWorldInfo 不可用');
        const book = await ctx.loadWorldInfo(parsed.name);
        if (!book) throw new Error('找不到世界书: ' + parsed.name);
        const auxBooks = await readCharAuxWorlds(ctx);
        const children = wiEntries(book).map((e) => ({
            path: 'worldbooks/' + parsed.name + '/' + e.uid,
            type: 'file',
            ...wiMeta(e),
        }));
        const page = pageChildren(children, opts);
        return formatJson({
            type: 'dir',
            path: 'worldbooks/' + parsed.name + '/',
            book: parsed.name,
            ...bookSelectionFlags(parsed.name, auxBooks),
            ...page,
        });
    }

    const extra = await surfacesLs(parsed, opts, execOpts);
    if (extra != null) return extra;
        throw new Error('路径指向文件：' + path + '。');
}

function parseLibraryJson(raw) {
    if (raw == null) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch { return null; }
}

function childLooksLikeFile(child) {
    if (!child || typeof child !== 'object') return false;
    if (child.type === 'dir') return false;
    return !!(child.path || child.type === 'file' || child.floor != null);
}

function shouldReadMany(parsed, path, opts) {
    const pattern = readPatternOf(opts);
    if (parsed.kind === 'chat_range') return true;
    if (parsed.kind === 'chat_current' && (pattern || opts.offset != null || opts.limit != null)) return true;
    if (!pattern) return false;
    if (parsed.kind === 'extension' && String(parsed.view || '').trim()) return false;
    if (parsed.kind === 'character_ext' && parsed.key) return false;
    if (parsed.kind === 'ws' || parsed.kind === 'workspace_files') {
        return !parsed.filePath || String(path).endsWith('/');
    }
    return [
        'root', 'presets', 'worldbooks', 'preset', 'worldbook',
        'characters', 'character', 'character_ext', 'chats',
        'notes', 'regex', 'regex_scope', 'personas', 'bindings', 'css',
        'extensions', 'ofai', 'workspaces', 'conversations', 'ws_conversations',
        'chat_character', 'chat_file',
    ].includes(parsed.kind);
}

async function libraryReadOneChild(childPath) {
    const rawStr = await libraryRead(childPath, { _skipMulti: true });
    return parseLibraryJson(rawStr) || { path: childPath, content: String(rawStr ?? '') };
}

function childMatchesPattern(raw, pattern) {
    if (!pattern) return true;
    const body = libraryBodyText(raw, '');
    if (raw && raw.binary) return false;
    return extractByPattern(body, pattern).matches > 0;
}

async function libraryReadChatRange(parsed, path, opts) {
    const pattern = readPatternOf(opts);
    const items = [];
    let nextStart = null;
    for (let i = parsed.start; i <= parsed.end; i++) {
        if (items.length >= DIR_READ_CAP) {
            nextStart = i;
            break;
        }
        const childPath = parsed.current
            ? 'chats/@current/' + i
            : 'chats/' + parsed.character + '/' + parsed.file + '/' + i;
        try {
            items.push(await libraryReadOneChild(childPath));
        } catch {
            /* 缺层跳过 */
        }
    }
    const nextPath = parsed.current
        ? 'chats/@current/' + nextStart + '-' + parsed.end
        : 'chats/' + parsed.character + '/' + parsed.file + '/' + nextStart + '-' + parsed.end;
    return formatJson({
        type: 'library_multi',
        path,
        pattern: pattern || undefined,
        start: parsed.start,
        end: parsed.end,
        count: items.length,
        nextPath: nextStart != null ? nextPath : undefined,
        items,
    });
}

async function libraryReadMany(path, parsed, opts) {
    if (parsed.kind === 'chat_range') return libraryReadChatRange(parsed, path, opts);
    const pattern = readPatternOf(opts);
    const userLimit = parsePositiveInt(opts.limit, 0);
    const cap = userLimit ? Math.min(DIR_READ_CAP, userLimit) : DIR_READ_CAP;
    const listing = parseLibraryJson(await libraryLs(path, { ...opts, limit: cap }));
    if (!listing || !Array.isArray(listing.children)) {
        return formatJson({
            type: 'library_multi',
            path,
            pattern: pattern || undefined,
            count: 0,
            items: [],
        });
    }
    const children = listing.children.filter(childLooksLikeFile);
    if (!children.length) {
        return formatJson({
            type: 'library_multi',
            path: listing.path || path,
            pattern: pattern || undefined,
            count: 0,
            items: [],
            nextOffset: listing.nextOffset,
            note: '这是目录，没有可抽取的文件。',
        });
    }
    const items = [];
    let scanned = 0;
    for (const child of children) {
        if (items.length >= cap) break;
        scanned += 1;
        try {
            const raw = await libraryReadOneChild(child.path);
            if (!childMatchesPattern(raw, pattern)) continue;
            items.push(raw);
        } catch {
            /* 单个子文件失败则跳过 */
        }
    }
    const listed = children.length;
    const total = listing.total != null ? listing.total : listed;
    const off = Number(listing.offset) || 1;
    const more = !!(listing.truncated || listing.nextOffset || off - 1 + listed < total);
    const nextOff = listing.nextOffset || (more ? off + listed : null);
    return formatJson({
        type: 'library_multi',
        path: listing.path || path,
        pattern: pattern || undefined,
        count: items.length,
        scanned,
        offset: listing.offset,
        limit: cap,
        total: listing.total,
        truncated: more,
        nextOffset: more && nextOff ? nextOff : undefined,
        items,
    });
}

export async function libraryRead(path, opts = {}, execOpts = {}) {
    const parsed = parseLibraryPath(path);
    const ctx = getCtx();

    if (!opts._skipMulti && shouldReadMany(parsed, path, opts)) {
        return libraryReadMany(path, parsed, opts);
    }

    if (parsed.kind === 'root' || parsed.kind === 'presets' || parsed.kind === 'worldbooks' || parsed.kind === 'preset' && String(path).endsWith('/')) {
        return libraryLs(path);
    }

    if (parsed.kind === 'preset') {
        const bundle = loadPresetBundle(parsed.name);
        const settings = pick(bundle.body, SAMPLING_KEYS);
        const order = orderListForBody(bundle.body);
        return formatJson({
            type: 'preset_settings',
            path: 'presets/' + bundle.name,
            name: bundle.name,
            selected: bundle.isSelected,
            source: bundle.isSelected ? 'live' : 'stored',
            settings,
            prompt_order: order ? { character_id: order.character_id, order: order.order || [] } : null,
            promptCount: Array.isArray(bundle.body.prompts) ? bundle.body.prompts.length : 0,
        });
    }

    if (parsed.kind === 'preset_entry') {
        const bundle = loadPresetBundle(parsed.name);
        const prompt = findPrompt(bundle.body, parsed.entryId);
        if (!prompt) throw new Error('找不到预设条目: ' + parsed.entryId);
        const en = enabledMap(bundle.body).get(String(prompt.identifier));
        return formatJson({
            type: 'preset_entry',
            path: 'presets/' + bundle.name + '/' + prompt.identifier,
            raw: true,
            note: '原始字符串，未执行 Prompt Template / 未展开 {{宏}}，与编辑器框内一致。',
            ...entryMeta(prompt, en),
            content: prompt.content || '',
        });
    }

    if (parsed.kind === 'worldbook') {
        if (typeof ctx.loadWorldInfo !== 'function') throw new Error('loadWorldInfo 不可用');
        const book = await ctx.loadWorldInfo(parsed.name);
        if (!book) throw new Error('找不到世界书: ' + parsed.name);
        const auxBooks = await readCharAuxWorlds(ctx);
        const extras = { ...book };
        delete extras.entries;
        return formatJson({
            type: 'worldbook_settings',
            path: 'worldbooks/' + parsed.name,
            name: parsed.name,
            ...bookSelectionFlags(parsed.name, auxBooks),
            entryCount: wiEntries(book).length,
            extra: extras,
        });
    }

    if (parsed.kind === 'worldbook_entry') {
        if (typeof ctx.loadWorldInfo !== 'function') throw new Error('loadWorldInfo 不可用');
        const book = await ctx.loadWorldInfo(parsed.name);
        if (!book) throw new Error('找不到世界书: ' + parsed.name);
        const entry = findWiEntry(book, parsed.uid);
        if (!entry) throw new Error('《' + parsed.name + '》里没有编号 ' + parsed.uid + ' 这条（可能已被删掉）。'
            + '重新看有哪些条目：library_ls worldbooks/' + parsed.name + '/');
        return formatJson({
            type: 'worldbook_entry',
            path: 'worldbooks/' + parsed.name + '/' + entry.uid,
            raw: true,
            note: '原始字符串，未执行 Prompt Template / 未展开 {{宏}}。',
            ...wiMeta(entry),
            content: entry.content || '',
        });
    }

    const extra = await surfacesRead(parsed, path, opts, execOpts);
    if (extra != null) return extra;
    return libraryLs(path);
}

function applyPromptPatch(prompt, payload) {
    const src = payload.attrs && typeof payload.attrs === 'object' ? { ...payload.attrs } : { ...payload };
    if (payload.content != null) src.content = payload.content;
    if (src.enabled !== undefined) {
        prompt._ofaiEnabled = src.enabled === true || src.enabled === 'true';
        delete src.enabled;
    }
    ENTRY_META_KEYS.forEach((k) => {
        if (k === 'enabled' || k === 'content' || k === 'identifier') return;
        if (src[k] !== undefined) prompt[k] = src[k];
    });
    if (src.content !== undefined) prompt.content = src.content;
}

function applyOrderEnabled(body, identifier, enabled) {
    const list = orderListForBody(body);
    if (!list) return;
    if (!Array.isArray(list.order)) list.order = [];
    const row = list.order.find((x) => x && String(x.identifier) === String(identifier));
    if (row) row.enabled = !!enabled;
    else list.order.push({ identifier, enabled: !!enabled });
}

async function compileRawContent(content, label) {
    let text = String(content ?? '');
    const hasEjs = text.includes('<%');
    const ejs = globalThis.EjsTemplate;
    if (hasEjs) {
        if (!ejs || typeof ejs.evalTemplate !== 'function') {
            throw new Error('求值失败：' + (label || '内容') + ' 含 Prompt Template / EJS，但 ST-Prompt-Template 不可用，不能把原文当成编译结果');
        }
        try {
            const data = typeof ejs.prepareContext === 'function' ? await ejs.prepareContext() : {};
            text = await ejs.evalTemplate(text, data);
        } catch (e) {
            throw new Error('求值失败（Prompt Template / EjsTemplate.evalTemplate）：' + (e.message || e));
        }
    }
    const ctx = getCtx();
    if (typeof ctx.substituteParams === 'function') {
        try {
            text = ctx.substituteParams(text);
        } catch (e) {
            throw new Error('求值失败（宏展开 substituteParams）：' + (e.message || e));
        }
    } else if (/\{\{[^}]+\}\}/.test(text)) {
        throw new Error((label || '内容') + ' 含 {{宏}}，但 substituteParams 不可用，不能把原文当成编译结果。');
    }
    return String(text ?? '');
}

function formatActivatedWi(result, filter) {
    if (!result) throw new Error('求值失败：世界书激活没有返回结果');
    const chunks = [];
    const pushList = (title, arr) => {
        if (!Array.isArray(arr) || !arr.length) return;
        chunks.push('【' + title + '】\n' + arr.join('\n'));
    };
    if (result.worldInfoString) chunks.push(result.worldInfoString);
    else {
        pushList('before', result.worldInfoBeforeEntries);
        pushList('after', result.worldInfoAfterEntries);
        // 官方主分支只给拼好的两段字符串（没有"条目数组"那种形态），也别浪费
        if (result.worldInfoBefore) chunks.push('【before】\n' + result.worldInfoBefore);
        if (result.worldInfoAfter) chunks.push('【after】\n' + result.worldInfoAfter);
    }
    if (Array.isArray(result.worldInfoDepth)) {
        result.worldInfoDepth.forEach((d) => {
            const ents = Array.isArray(d.entries) ? d.entries.join('\n') : '';
            if (ents) chunks.push('【depth ' + (d.depth ?? '') + '】\n' + ents);
        });
    }
    if (filter && Array.isArray(result.activatedEntries)) {
        const wanted = result.activatedEntries.filter((e) => {
            if (filter.book && e.world && !namesEqual(e.world, filter.book) && !namesEqual(e.worldName, filter.book)) return false;
            if (filter.uids && filter.uids.length && !filter.uids.includes(String(e.uid))) return false;
            return true;
        });
        if (!wanted.length && !chunks.length) {
            return '（激活扫描完成，没有匹配到指定条目。这不是原文回退。）';
        }
        if (wanted.length) {
            chunks.push('【激活条目】\n' + wanted.map((e) => {
                const title = e.comment || '(未命名条目)';
                const book = e.world || e.worldName || '';
                return '- 「' + title + '」' + (book ? '  path=worldbooks/' + book + '/' + e.uid : '');
            }).join('\n'));
        }
    }
    // 走的是"平台没有模拟激活、只能真跑一遍扫描"那条路时，把能力边界说清楚 ——
    // 不提的话模型会以为"没列激活条目 = 没有条目被激活"，那是假结论。
    if (result.__ofaiLimited) {
        chunks.push('【说明】这台酒馆没有"模拟激活"的接口，上面是用平台自己的扫描**真跑了一遍**（dryRun，不写进聊天）。'
            + '所以这里只能给「最终会注入什么」，**给不出「哪几条被激活了」，也按不了条目筛选**。');
    }
    if (!chunks.length) return '（激活扫描完成，没有注入文本。）';
    return chunks.join('\n\n');
}

/**
 * "扫描时把说话人名字一起算进去"这个开关 —— 界面上有勾选框，直接读它。
 * 读不到就用平台的默认值（开）。读它的理由跟"全局启用哪几本"一样：
 * 走设置接口读要拉整个设置（实测几十 MB），不值当。
 */
function readWiIncludeNames() {
    try {
        const el = document.getElementById('world_info_include_names');
        if (el && 'checked' in el) return !!el.checked;
    } catch { /* 读不到就用默认 */ }
    return true;
}

async function activateWorldInfo(filter) {
    const ctx = getCtx();
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const maxContext = Number(ctx.chatCompletionSettings?.openai_max_context) || 8192;

    // A 档 · Luker：有"模拟激活"，能直接拿到"哪几条被激活了"。
    if (typeof ctx.simulateWorldInfoActivation === 'function') {
        return ctx.simulateWorldInfoActivation({
            coreChat: chat,
            maxContext,
            dryRun: true,
            type: 'quiet',
        });
    }

    // A 档 · 官方主分支：没有模拟激活，只能用平台的扫描真跑一遍（dryRun）。
    // 扫描输入照平台自己那行的拼法（读上游源码核过）：
    //   chat.filter(非系统) → 每层拼成 `名字: 正文`（看那个勾选框） → **倒序**（最近的排最前，深度从 0 起）。
    // 差一点：平台在开了工具调用时，还会把"带工具调用的系统楼层"算进来，这里没算 —— 可能少激活少量条目。
    if (typeof ctx.getWorldInfoPrompt === 'function') {
        const includeNames = readWiIncludeNames();
        const core = chat.filter((m) => m && !m.is_system);
        const chatForWI = typeof ctx.buildWorldInfoChatInput === 'function'
            ? ctx.buildWorldInfoChatInput(core, includeNames)
            : core.map((m) => {
                const body = String(m.mes || '');
                return (includeNames && m.name) ? (m.name + ': ' + body) : body;
            }).reverse();
        const scan = typeof ctx.buildWorldInfoGlobalScanData === 'function'
            ? ctx.buildWorldInfoGlobalScanData('quiet')
            : {};
        const out = await ctx.getWorldInfoPrompt(chatForWI, maxContext, true, scan);
        return (out && typeof out === 'object') ? { ...out, __ofaiLimited: true } : out;
    }

    throw new Error('求值失败：这台酒馆既没有"模拟激活"，也没有可用的世界书扫描接口，预览不了世界书会注入什么。');
}

async function compileItem(item) {
    const path = item.path || item;
    const mode = item.mode || '';
    const parsed = parseLibraryPath(path);
    if (mode === 'activated' || (parsed.kind === 'worldbook' && item.activated)) {
        const raw = formatActivatedWi(await activateWorldInfo({
            book: parsed.name,
            uids: parsed.kind === 'worldbook_entry' ? [String(parsed.uid)] : (item.uids || []),
        }), { book: parsed.name, uids: parsed.kind === 'worldbook_entry' ? [String(parsed.uid)] : (item.uids || []) });
        return compileRawContent(raw, path);
    }
    if (parsed.kind === 'worldbook_entry' || parsed.kind === 'preset_entry') {
        const read = JSON.parse(await libraryRead(path));
        return compileRawContent(read.content || '', path);
    }
    if (parsed.kind === 'worldbook') {
        const raw = formatActivatedWi(await activateWorldInfo({ book: parsed.name }), { book: parsed.name });
        return compileRawContent(raw, path);
    }
    if (parsed.kind === 'preset') {
        const bundle = loadPresetBundle(parsed.name);
        const en = enabledMap(bundle.body);
        const enabledPrompts = (bundle.body.prompts || []).filter((p) => {
            const row = en.get(String(p.identifier));
            return row ? row.enabled : true;
        });
        const parts = [];
        for (const p of enabledPrompts) {
            if (!p.content) continue;
            parts.push('--- ' + (p.name || p.identifier) + ' ---\n' + await compileRawContent(p.content, p.identifier));
        }
        return parts.join('\n\n');
    }
    throw new Error('preview_inject 不支持该路径: ' + path);
}

/**
 * 预览/编译结果的长度闸门。
 *
 * preview_inject 传一整本世界书或一整个预设时，会把**所有启用条目**编译拼起来 ——
 * 一个预设几万字很正常，一口气倒进上下文既贵又没必要（AI 真正要看的通常就一两条）。
 * 所以默认只给到 DEFAULT_PREVIEW_CAP，并明确告诉它"还差多少、怎么按条目接着拿"；
 * 真的要看全，用 full=true 掀到 HARD_PREVIEW_CAP（仍然留个硬上限，防止把上下文撑爆）。
 */
export const DEFAULT_PREVIEW_CAP = 6000;
export const HARD_PREVIEW_CAP = 40000;

export function capPreviewText(text, opts = {}) {
    const s = String(text ?? '');
    const limit = opts.full === true ? HARD_PREVIEW_CAP : DEFAULT_PREVIEW_CAP;
    if (s.length <= limit) return { text: s, capped: false, omitted: 0, note: '' };
    const omitted = s.length - limit;
    return {
        text: s.slice(0, limit),
        capped: true,
        omitted,
        note: '（已显示前 ' + limit + ' 字，共 ' + s.length + ' 字，余下 ' + omitted + ' 字未显示。）',
    };
}

export async function previewInject(args) {
    const as = String(args.as || 'text').toLowerCase();
    if (as !== 'text' && as !== 'prompt') throw new Error('as 只能是 text 或 prompt');
    let items = args.items || args.paths || args.path;
    if (typeof items === 'string') items = [{ path: items, mode: args.mode }];
    if (!Array.isArray(items) || !items.length) throw new Error('缺少 items / path');
    const compiled = [];
    for (const item of items) {
        const spec = typeof item === 'string' ? { path: item } : item;
        compiled.push('### ' + (spec.path || '') + '\n' + await compileItem(spec));
    }
    const text = compiled.join('\n\n');
    // 整本/整个预设一起编译时可能几万字（见 capPreviewText 的说明）：默认截断 + 给下一步
    const capped = capPreviewText(text, { full: args.full === true || args.full === 'true' });
    const head = capped.capped
        ? '【已截断】' + capped.note + '\n\n'
        : '';
    if (as === 'prompt') {
        return head + capped.text;
    }
    return head + capped.text;
}

/**
 * 从一处把正文搬到另一处，**正文不经过模型**：读的是原始字符串，写走 libraryWrite 那条路
 * （撤销记录、自动应用范围、写入校验都一样），所以大内容既不会被截断、也不花 token。
 *
 * 为什么需要它：跨资料搬运（楼层 → 文件、世界书条目 → 文件、条目 → 条目）以前只能
 * 「读出来再写回去」，正文要过一遍上下文。模型遇到大批量就会改成跑脚本，而脚本写入
 * 不进撤销栈 —— 与其堵脚本，不如给一条正经的搬运通道。
 */
export async function libraryCopy(fromPath, toPath, opts = {}, execOpts = {}) {
    const from = String(fromPath || '').trim();
    const to = String(toPath || '').trim();
    if (!from || !to) throw new Error('copy 需要 from 和 to。');
    const overwrite = opts.overwrite === true;
    const append = opts.append === true;
    const separator = typeof opts.separator === 'string' ? opts.separator : '\n\n';
    const writeArgs = opts.args || {};
    const src = parseLibraryPath(from);
    const dst = parseLibraryPath(to);

    // ws → ws 且不是「接在后面」：字节级复制（二进制原样、目录整树），走已有的 ws_op cp。
    // append 必须走下面的文本路径 —— cp 是整份替换，它没法把一段接在正文后面。
    if (!append && src.kind === 'ws' && dst.kind === 'ws' && src.filePath && dst.filePath) {
        const res = await libraryWsOp({ op: 'cp', path: from, to, overwrite }, { ...writeArgs, workspaceId: 工具工作区(execOpts) });
        // cp 本身不进撤销栈（它是纯增加）。但 copy 是用户让搬的，撤一次就该把那副本收走，
        // 所以这里单独记一笔 ws_copy：撤回删副本、重做再复制一次。
        let type = 'file';
        try { type = JSON.parse(res).type || 'file'; } catch { /* 返回不是 JSON 就按单文件算 */ }
        pushUndo({
            action: 'ws_copy',
            kind: 'ws_copy',
            path: to,
            wsId: OFAI.currentWorkspaceId,
            from: src.filePath,
            to: dst.filePath,
            type,
        });
        return res;
    }

    const srcJson = JSON.parse(await libraryRead(from));
    if (srcJson && (srcJson.truncated || srcJson.contentSliced)) {
        throw new Error('源内容是被截断读取的，拒绝按残片复制。');
    }
    const text = copyTextOf(srcJson);
    if (typeof text !== 'string') {
        throw new Error('这个源没有可复制的正文（' + from + '）'
            + (append ? '，二进制也没法接在后面。' : '。二进制文件只在 ws/ 之间能整份复制：ws_op op=cp。'));
    }

    // 目标现状：读不到就是不存在（新建），读到就按 overwrite / append 的规矩来。
    let existing = null;
    try {
        const dstJson = JSON.parse(await libraryRead(to));
        const t = copyTextOf(dstJson);
        if (typeof t === 'string') existing = t;
    } catch { existing = null; }
    if (existing != null && !overwrite && !append) {
        throw new Error('目标已经有内容：' + to + '。要覆盖就带 overwrite=true，要接在后面就带 append=true。');
    }
    const value = (append && existing != null) ? existing + separator + text : text;
    return libraryWrite(to, { content: value }, writeArgs);
}

/** 从 libraryRead 的 JSON 里取正文：内容、正则脚本对象、或本身就是字符串。 */
function copyTextOf(obj) {
    if (typeof obj === 'string') return obj;
    if (!obj || typeof obj !== 'object') return null;
    if (typeof obj.content === 'string') return obj.content;
    if (typeof obj.value === 'string') return obj.value;
    if (obj.script && typeof obj.script === 'object') return JSON.stringify(obj.script, null, 2);
    return null;
}
export async function libraryWrite(path, payload, args, execOpts = {}) {
    const parsed = parseLibraryPath(path);
    const ctx = getCtx();
    const pack = payload && typeof payload === 'object' ? payload : { content: payload };
    const hints = [parsed.name, parsed.entryId, parsed.uid, pack.name, pack.comment];

    // 权限文件只给读，不给写（默认）。能写它 = 能自己把沙盒关掉、把页面访问打开。
    // 路径先自己规整一遍（去掉空段和 "." 段），不能只按原样比对：ws/./.ofai/settings.json
    // 这种写法在落盘时会被 normalizeWsPath 折成同一份文件，不规整就能绕过去。
    const targetFile = String(parsed.filePath || '').replace(/\\/g, '/')
        .split('/').filter((s) => s && s !== '.').join('/');
    const isPolicyFile = /^\.ofai\/settings\.json$/i.test(targetFile);
    if (isPolicyFile) {
        if (parsed.kind !== 'ws') {
            throw new Error('目标不是当前工作区的权限文件：' + path + '。');
        }
        if (!canAiEditPolicy()) {
            throw new Error('权限文件（ws/.ofai/settings.json）默认只读，AI 不能改。这份权限由用户控制。');
        }
    }

    if (parsed.kind === 'root' || parsed.kind === 'presets' || parsed.kind === 'worldbooks' || parsed.kind === 'chat_current' || parsed.kind === 'chat_range') {
        throw new Error('不能直接写目录 ' + path);
    }

    if (parsed.kind !== 'preset' && parsed.kind !== 'preset_entry' && parsed.kind !== 'worldbook' && parsed.kind !== 'worldbook_entry') {
        const extra = await surfacesWrite(parsed, path, pack, args, execOpts);
        if (extra != null) {
            // 用户允许 AI 改权限文件时，写完立刻让新权限生效（否则要等切工作区/刷新）
            if (isPolicyFile) {
                try { await loadWsPolicy(); } catch { /* 读不回来就保持上一份有效缓存 */ }
            }
            return extra;
        }
        throw new Error('不能写入该路径: ' + path);
    }

    if (parsed.kind === 'preset' || parsed.kind === 'preset_entry') {
        const bundle = loadPresetBundle(parsed.name);
        const before = cloneJson(bundle.body);
        let beforeEntry = null;
        if (parsed.kind === 'preset_entry') {
            beforeEntry = findPrompt(bundle.body, parsed.entryId);
            if (!beforeEntry && pack.create !== true) throw new Error('预设条目不存在：' + parsed.entryId + '。新建需要 create=true。');
        }
        const risk = detectRiskyWrite(parsed, pack, beforeEntry || before);
        if (risk && !hasConfirm(args) && !userExplicitlyAsked(hints)) {
            throw new Error(riskAlignError(risk));
        }
        if (parsed.kind === 'preset') {
            const src = pack.settings && typeof pack.settings === 'object' ? pack.settings : pack;
            SAMPLING_KEYS.forEach((k) => {
                if (src[k] !== undefined) bundle.body[k] = src[k];
            });
            if (Array.isArray(src.prompt_order)) bundle.body.prompt_order = src.prompt_order;
            if (src.prompt_order && src.prompt_order.order && orderListForBody(bundle.body)) {
                orderListForBody(bundle.body).order = src.prompt_order.order;
            }
        } else {
            let prompt = findPrompt(bundle.body, parsed.entryId);
            if (!prompt) {
                prompt = {
                    identifier: parsed.entryId,
                    name: pack.name || parsed.entryId,
                    role: pack.role || 'system',
                    content: '',
                    system_prompt: false,
                    injection_position: 0,
                    injection_depth: 4,
                    injection_order: 100,
                    injection_trigger: [],
                };
                if (!Array.isArray(bundle.body.prompts)) bundle.body.prompts = [];
                bundle.body.prompts.push(prompt);
            }
            if (pack.delete === true || pack.remove === true) {
                bundle.body.prompts = bundle.body.prompts.filter((p) => p !== prompt);
                const list = orderListForBody(bundle.body);
                if (list?.order) list.order = list.order.filter((x) => String(x.identifier) !== String(prompt.identifier));
            } else {
                applyPromptPatch(prompt, pack);
                if (prompt._ofaiEnabled !== undefined) {
                    applyOrderEnabled(bundle.body, prompt.identifier, prompt._ofaiEnabled);
                    delete prompt._ofaiEnabled;
                }
            }
        }
        pushUndo({
            action: 'library_write',
            kind: 'preset',
            path: 'presets/' + bundle.name + (parsed.entryId ? '/' + parsed.entryId : ''),
            target: 'presets/' + bundle.name + (parsed.entryId ? '/' + parsed.entryId : ''),
            oldSnapshot: parsed.kind === 'preset_entry' ? cloneJson(beforeEntry) : before,
            newSnapshot: parsed.kind === 'preset_entry' ? cloneJson(findPrompt(bundle.body, parsed.entryId)) : cloneJson(bundle.body),
            expectedAfter: parsed.kind === 'preset_entry' ? cloneJson(findPrompt(bundle.body, parsed.entryId)) : cloneJson(bundle.body),
            entryOnly: parsed.kind === 'preset_entry',
            presetName: bundle.name,
            entryId: parsed.entryId || '',
            structural: parsed.kind === 'preset',
        });
        await persistPresetBundle(bundle, { path, keys: Object.keys(pack) });
        return '已写入 ' + await writeEcho(path) + '。';
    }

    if (typeof ctx.loadWorldInfo !== 'function' || typeof ctx.saveWorldInfo !== 'function') {
        throw new Error('这个酒馆没开世界书的读/存接口，改不了世界书。');
    }
    let book = await ctx.loadWorldInfo(parsed.name);
    if (!book) {
        // 原来这里一律抛"找不到世界书"，于是"新建一整本"这件事在主分支上根本做不了。
        // 平台的接口本来就能建（存一本空书就是建），所以分成三种情况，各自说清楚：
        //   · 书单里有这个名字，内容却读不回来 → 是读的问题，别再建，免得盖掉一本真书；
        //   · 没说要建 → 如实报错，并把"怎么建"告诉模型（不要手滑造出一本空书）；
        //   · 明说了 create=true → 建一本空书，往下走。
        const listed = liveWorldNames().some((n) => namesEqual(n, parsed.name));
        if (listed) {
            throw new Error('世界书 ' + parsed.name + ' 在酒馆的书单里，但内容没有读回来。');
        }
        if (pack.create !== true) {
            throw new Error('酒馆里没有这本世界书：' + parsed.name + '。');
        }
        book = { entries: {} };
    }
    const before = cloneJson(book);
    let beforeEntry = null;
    if (parsed.kind === 'worldbook_entry') {
        beforeEntry = findWiEntry(book, parsed.uid);
    }
    const risk = detectRiskyWrite(parsed, pack, beforeEntry);
    if (risk && !hasConfirm(args) && !userExplicitlyAsked(hints.concat([parsed.name]))) {
            throw new Error(riskAlignError(risk));
    }

    if (parsed.kind === 'worldbook') {
        if (pack.delete === true) {
            // 整本删除：以前这里是"没有专用工具 + 让模型自己想别的办法"。现在真做了。
            // 先记快照（撤销就是把它再存回去），再走 channels 里那条"两边都能走"的路。
            pushUndo({
                action: 'library_write',
                kind: 'worldbook',
                path,
                target: path,
                bookName: parsed.name,
                uid: '',
                entryOnly: false,
                oldSnapshot: before,
                newSnapshot: null,          // null = 删掉了；撤销时靠 oldSnapshot 存回来
                expectedAfter: null,
                structural: true,
            });
            const how = await removeWholeWorldBook(parsed.name);
            addLog('已删除整本世界书', { name: parsed.name, via: how });
            return '已删除世界书 ' + parsed.name + '（via=' + how + '）。';
        }
        let didSomething = false;
        const notes = [];
        if (pack.globallySelected != null || pack.enabled != null) {
            const selected = pack.globallySelected !== undefined ? !!pack.globallySelected : pack.enabled !== false;
            const how = await setWorldBookGlobal(ctx, parsed.name, selected);
            if (!how) {
                throw new Error('这台酒馆既没有世界书全局设置的专用接口，也没有 /world 斜杠命令，"全局启用"没改成。'
                    + '要改的书：' + parsed.name + '。');
            }
            didSomething = true;
            notes.push('全局' + (selected ? '停用' : '（走') + '（走' + how + '）');
        }
        if (pack.characterPrimary != null) {
            const how = await setCharacterPrimaryWorld(ctx, parsed.name, pack.characterPrimary === true);
            if (!how) {
                throw new Error('这台酒馆没有能改角色主世界书的接口，主世界书没改成 ' + parsed.name + '。');
            }
            didSomething = true;
            notes.push((pack.characterPrimary === true ? '设为' : '取消') + '当前角色的主世界书（走' + how + '）');
        }
        if (didSomething) {
            addLog('已更新世界书设置', { name: parsed.name, pack, notes });
            return '已更新 ' + parsed.name + ' 的设置：' + notes.join('；') + '。';
        }
        // 只是想把一本空书建出来（create=true 且没别的要求）
        await saveWorldBook(ctx, parsed.name, book, { listChanged: true });
        addLog('已新建世界书', { name: parsed.name });
        return '已新建世界书 ' + parsed.name + '（空书）。';
    }

    if (!book.entries || typeof book.entries !== 'object') book.entries = {};
    let entry = findWiEntry(book, parsed.uid);
    if (!entry) {
        if (pack.create === false) throw new Error('《' + parsed.name + '这条（create 传了 false）。 ' + parsed.uid + ' 这条（create 传了 false）。'
            + '看现有条目：library_ls worldbooks/' + parsed.name + '/');
        entry = createWiEntryIn(ctx, parsed.name, book);
    }
    if (pack.delete === true || pack.remove === true) {
        if (ctx.worldInfoEntry?.delete) await ctx.worldInfoEntry.delete(book, entry.uid, { silent: true });
        else delete book.entries[entry.uid];
    } else {
        // attrs 可能是对象，也可能（模型偷懒时）是一段 JSON 文本：两种都认，别让它静默失效。
        let attrsIn = pack.attrs;
        if (typeof attrsIn === 'string') { try { attrsIn = JSON.parse(attrsIn); } catch { attrsIn = null; } }
        const src = attrsIn && typeof attrsIn === 'object' ? { ...attrsIn, content: pack.content ?? attrsIn.content } : { ...pack };
        if (src.content !== undefined) entry.content = src.content;
        if (src.comment !== undefined) entry.comment = src.comment;
        if (src.key !== undefined) entry.key = Array.isArray(src.key) ? src.key : String(src.key).split(',').map((s) => s.trim()).filter(Boolean);
        if (src.keysecondary !== undefined) entry.keysecondary = Array.isArray(src.keysecondary) ? src.keysecondary : String(src.keysecondary).split(',').map((s) => s.trim()).filter(Boolean);
        if (src.enabled !== undefined) entry.disable = !(src.enabled === true || src.enabled === 'true');
        if (src.disable !== undefined) entry.disable = src.disable === true || src.disable === 'true';
            /* 写入时认的字段 = 索引用的那套元字段 + WI_DEFAULTS 里的**全部**条目字段。
             *
             * 以前只认 WI_META_KEYS 这一张手写表，表里没有的字段会被**静默丢掉**：
             * AI 调用时明明带了 excludeRecursion / preventRecursion，走到这里被跳过，
             * 存进去还是出厂默认的 false。用户看到的现象就是"这两个开关怎么点都写不进去"，
             * 而代码里不报错、日志里也看不出少写了什么。
             *
             * WI_DEFAULTS 抄自 fork 的 newWorldInfoEntryDefinition（唯一权威字段表），
             * 拿它当白名单，以后酒馆新增字段也不会再出现同一类丢失。 */
            const WI_WRITE_KEYS = Array.from(new Set(WI_META_KEYS.concat(Object.keys(WI_DEFAULTS))));
            WI_WRITE_KEYS.forEach((k) => {
            if (k === 'uid' || k === 'content' || k === 'key' || k === 'keysecondary' || k === 'disable') return;
            if (src[k] !== undefined) entry[k] = src[k];
        });
        book.entries[entry.uid] = entry;
    }
    const structural = parsed.kind !== 'worldbook_entry' || pack.delete === true || pack.remove === true;
    pushUndo({
        action: 'library_write',
        kind: 'worldbook',
        path,
        target: path,
        bookName: parsed.name,
        uid: parsed.uid || '',
        entryOnly: parsed.kind === 'worldbook_entry' && !structural,
        oldSnapshot: (parsed.kind === 'worldbook_entry' && !structural) ? cloneJson(beforeEntry) : before,
        newSnapshot: (parsed.kind === 'worldbook_entry' && !structural) ? cloneJson(findWiEntry(book, entry?.uid)) : cloneJson(book),
        expectedAfter: (parsed.kind === 'worldbook_entry' && !structural) ? cloneJson(findWiEntry(book, entry?.uid)) : cloneJson(book),
        structural,
    });
    await saveWorldBook(ctx, parsed.name, book);
    addLog('已写入世界书', { path, uid: entry?.uid });
    return '已写入 ' + await writeEcho(path) + '。';
}

export async function restoreLibrarySnapshot(entry, direction) {
    const ctx = getCtx();
    const snap = direction === 'undo' ? (entry.before != null ? entry.before : entry.oldSnapshot) : (entry.after != null ? entry.after : entry.newSnapshot);
    // ws_move（改名/移动）还原的是**路径**，不是正文快照：它记的是 from/to，没有 before/after
    // 是正常的（下面那条分支自己会用 renameWorkspacePath）。别的 kind 没有快照才是真异常。
    if (snap === undefined && entry.kind !== 'ws_move') throw new Error('没有可恢复的快照');
    if (entry.kind === 'preset') {
        if (entry.entryOnly && entry.entryId) {
            const bundle = loadPresetBundle(entry.presetName);
            const prompt = findPrompt(bundle.body, entry.entryId);
            if (!prompt) throw new Error('条目已不存在，无法只恢复单条');
            if (snap && typeof snap === 'object') Object.assign(prompt, snap);
            await persistPresetBundle(bundle, { undo: direction, path: entry.path });
            return;
        }
        const bundle = {
            name: entry.presetName,
            body: cloneJson(snap),
            isSelected: namesEqual(currentPresetName(), entry.presetName),
            ref: { collection: COMPLETION, name: entry.presetName },
        };
        await persistPresetBundle(bundle, { undo: direction, path: entry.path });
        return;
    }
    if (entry.kind === 'binding') {
        if (entry.which !== 'character' || !snap || typeof snap !== 'object') {
            throw new Error('这条世界书绑定记录没有可恢复的角色快照。');
        }
        const ch = ctx.characterId != null ? ctx.characters?.[ctx.characterId] : null;
        if (entry.characterKey && String(ch?.avatar || '') !== entry.characterKey) {
            throw new Error('当前角色已切换，不能把这条角色世界书绑定记录恢复到另一张卡。');
        }
        if (Object.hasOwn(snap, 'characterPrimary')) {
            const primary = String(snap.characterPrimary || '');
            if (typeof ctx.charUpdatePrimaryWorld === 'function') await ctx.charUpdatePrimaryWorld(primary);
            else if (typeof ctx.writeExtensionField === 'function' && ctx.characterId != null) await ctx.writeExtensionField(ctx.characterId, 'world', primary);
            else throw new Error('当前酒馆不能恢复角色主世界书。');
        }
        if (!Array.isArray(snap.aux)) throw new Error('写入前的角色附加世界书清单未知，不能确认恢复到什么状态。');
        await replaceCharAuxWorlds(snap.aux, ctx);
        return;
    }
    if (entry.kind === 'worldbook') {
        if (typeof ctx.saveWorldInfo !== 'function') throw new Error('这个酒馆没开世界书的存接口，恢复不了世界书。');
        // 这一笔原来是"把整本删了"吗？是的话恢复/重做都会让书单变，得刷书单（那一步很贵，别多刷）。
        const wasDelete = entry.newSnapshot === null || entry.after === null;
        if (snap == null) {
            // 快照是 null = 这一步是"整本删除"。撤销到删除态 = 再删一次。
            await removeWholeWorldBook(entry.bookName);
            return;
        }
        if (entry.entryOnly && entry.uid) {
            const book = await ctx.loadWorldInfo(entry.bookName);
            if (!book) throw new Error('找不到世界书');
            if (snap) book.entries[entry.uid] = cloneJson(snap);
            await saveWorldBook(ctx, entry.bookName, book);
            return;
        }
        await saveWorldBook(ctx, entry.bookName, cloneJson(snap), { listChanged: wasDelete });
        return;
    }
    if (entry.kind === 'ws_file') {
        const { writeWorkspaceFile, deleteWorkspaceFile } = await import('./persist.js');
        if (direction === 'undo') {
            if (entry.beforeKind === 'binary' && !entry.beforeBinary) {
                throw new Error('这条撤销记录的原始二进制快照缺失，无法恢复文件；未写入替代内容。');
            }
            if (entry.beforeBinary) {
                // 删除二进制，或把文本写进了原来的二进制文件：撤回时必须还原原始字节，而不是 before=''。
                const blob = await blobFromFileSnapshot(entry.beforeBinary);
                const written = await writeWorkspaceFile(entry.wsId, entry.filePath, blob, entry.beforeBinary.mime);
                await verifyFileSnapshot(written?.blob, entry.beforeBinary);
                return;
            }
            if (entry.beforeKind === 'binary') {
                throw new Error('这条撤销记录的原始二进制快照缺失，无法恢复文件；未写入替代内容。');
            }
            if (entry.deleted) {
                if (entry.beforeKind !== 'text' && entry.before === '') {
                    // 旧版本没有记录字节类型。before='' 可能是空文本，也可能是二进制被误记成空串；
                    // 后者已经无法找回，不能写一个零字节文件再报「已撤销」。
                    throw new Error('这条旧撤销记录没有保存被删文件的原始字节，无法恢复；未写入零字节文件。');
                }
                await writeWorkspaceFile(entry.wsId, entry.filePath, entry.before);
                return;
            }
            if (entry.beforeExists === false) {
                await deleteWorkspaceFile(entry.wsId, entry.filePath);
                return;
            }
            if (entry.beforeExists === true || entry.beforeKind === 'text') {
                await writeWorkspaceFile(entry.wsId, entry.filePath, entry.before);
                return;
            }
            // 旧条目的兼容分支：原本用于「新建的文件」；现有文件覆盖由上面的显式元数据区分。
            if (entry.before === '' && entry.after) {
                await deleteWorkspaceFile(entry.wsId, entry.filePath);
                return;
            }
            await writeWorkspaceFile(entry.wsId, entry.filePath, snap);
            return;
        }
        if (entry.deleted) {
            // 重做删除 = 再次删掉，不是把 after:'' 写回成一个空文件。
            await deleteWorkspaceFile(entry.wsId, entry.filePath);
            return;
        }
        await writeWorkspaceFile(entry.wsId, entry.filePath, snap);
        return;
    }
    if (entry.kind === 'ws_dir') {
        // ws_op rmdir（整目录删除）的还原：先把目录记录补回去（**包括空目录** —— 空目录
        // 只有显式记录才存在，不补就永远回不来），再把文件内容逐份写回去。
        const { writeWorkspaceFile, createWorkspaceDir, deleteWorkspaceDir } = await import('./persist.js');
        if (direction === 'undo') {
            for (const d of entry.deletedDirs || []) {
                // eslint-disable-next-line no-await-in-loop
                await createWorkspaceDir(entry.wsId, d);
            }
            for (const f of entry.before || []) {
                // eslint-disable-next-line no-await-in-loop
                await writeWorkspaceFile(entry.wsId, f.path, f.text);
            }
            return;
        }
        // 重做 = 再删一次（递归是必须的：撤销刚把整树还原回来）
        await deleteWorkspaceDir(entry.wsId, entry.dirPath, { recursive: true });
        return;
    }
    if (entry.kind === 'ws_move') {
        // ws_op mv（改名 / 移动）的还原：**反向改名**。
        // 正着做是 from → to；撤销就是把 to 改回 from，重做再改回来 —— 走的仍是
        // renameWorkspacePath 这一个入口，所以整目录移动时子文件路径、空目录记录都会
        // 跟着一起回来（不是只改一层名字，也不是"把文件一条条写回去"的第二套做法）。
        //
        // overwrite 一律传 false：撤销/重做问的是"能不能把路径改回去"，不是"允不允许再盖一次"。
        // 万一原位置现在已经有东西（中途手动建过），让它**报错**、由 undoLast 如实回失败 ——
        // 静默盖掉正是这一轮要修的毛病。
        const { renameWorkspacePath } = await import('./persist.js');
        const fromRaw = direction === 'undo' ? entry.toRaw : entry.fromRaw;
        const toRaw = direction === 'undo' ? entry.fromRaw : entry.toRaw;
        if (fromRaw == null || toRaw == null) throw new Error('这条改名记录里没有 from/to，还原不了。');
        await renameWorkspacePath(entry.wsId, fromRaw, toRaw, { overwrite: false });
        return;
    }
    if (entry.kind === 'character_field') {
        if (typeof ctx.updateCharacterData === 'function') {
            await ctx.updateCharacterData(entry.chid, { [entry.field]: snap });
        } else {
            throw new Error('无法恢复角色字段：updateCharacterData 不可用');
        }
        return;
    }
    if (entry.kind === 'css') {
        const pu = ctx.powerUserSettings;
        if (pu) pu.custom_css = String(snap || '');
        const style = document.getElementById('custom-style');
        if (style) style.innerHTML = String(snap || '');
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        return;
    }
    if (entry.kind === 'extension') {
        if (ctx.extensionSettings) ctx.extensionSettings[entry.module] = cloneJson(snap);
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        return;
    }
    if (entry.kind === 'note') {
        const ctx2 = getCtx();
        if (entry.which === 'chat') {
            if (ctx2.chatMetadata) ctx2.chatMetadata.note_prompt = String(snap || '');
            if (typeof ctx2.saveMetadataDebounced === 'function') ctx2.saveMetadataDebounced();
        } else {
            const note = ctx2.extensionSettings.note || (ctx2.extensionSettings.note = {});
            if (entry.which === 'default') note.default = String(snap || '');
            if (entry.which === 'character') note.chara = String(snap || '');
            if (typeof ctx2.saveSettingsDebounced === 'function') ctx2.saveSettingsDebounced();
        }
        return;
    }
}

export async function libraryGrep({ path, pattern, max_hits, glob } = {}, execOpts = {}) {
    const prefix = String(path || '').trim();
    if (!prefix) {
        throw new Error('library_grep 缺少 path。');
    }
    if (pattern == null || String(pattern).trim() === '') {
        throw new Error('library_grep 需要 pattern。library_grep path="' + prefix + '" pattern="关键词"。');
    }
    const parsed = parseLibraryPath(prefix === '/' ? '' : prefix);
    /* 请求检查器走服务端的子串搜索，用不上正则：先把它分流出去，免得用户随手贴一段
       带 [ ] ( ) 的原文（比如 "[引用1]"）在这里被判成"不是合法正则"整条失败。 */
    const isInspectorScope = parsed.kind === 'inspector_root' || parsed.kind === 'inspector_item'
        || parsed.kind === 'inspector_raw' || parsed.kind === 'inspector_raw_dir';
    let tester;
    if (!isInspectorScope) {
        try {
            tester = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'i');
        } catch (e) {
            throw new Error('pattern 不是合法正则: ' + e.message);
        }
    }
    const globRe = globToRegExp(glob);
    const isRoot = parsed.kind === 'root' || prefix === '/' || prefix === '';
    const maxHits = Math.min(Number(max_hits) || (isRoot ? 20 : 40), isRoot ? 20 : 80);
    const hits = [];
    const truncatedNote = [];

    const pushLines = (filePath, displayName, text, lineBase) => {
        const lines = String(text || '').split('\n');
        lines.forEach((line, i) => {
            if (hits.length >= maxHits) return;
            if (tester.test(line)) {
                hits.push({ path: filePath, name: displayName || filePath, line: (lineBase || 0) + i + 1, excerpt: clip(line, 160) });
            }
        });
    };

    /* 请求检查器：原文在服务端，本地拿不到，所以把关键词交给它的搜索接口（?q=）。
       它的搜索是**子串匹配**，不是正则 —— 这点要在结果里说明，免得模型以为 "a|b" 能生效。 */
    if (isInspectorScope) {
        const q = pattern instanceof RegExp ? pattern.source : String(pattern);
        const items = await fetchInspectorItems({ q });
        items.slice(0, maxHits).forEach((it) => {
            const one = summaryLine(it);
            hits.push({ path: 'inspector/' + it.id, name: one.slice(0, 60), line: 0, excerpt: clip(one, 200) });
        });
        return formatJson({
            type: 'grep',
            path: prefix,
            pattern: q,
            scope: '请求检查器（服务端子串搜索：来源 / 模型 / 消息 / 响应正文）',
            count: hits.length,
            truncated: hits.length >= maxHits,
            matchMode: 'literal_substring',
            notes: truncatedNote,
            hits,
        });
    }

    if (parsed.kind === 'root' || parsed.kind === 'ws' || parsed.kind === 'workspace_files' || prefix.startsWith('ws/')) {
        let wsId = 工具工作区(execOpts);
        if (parsed.kind === 'workspace_files') {
            const w = await findWorkspaceByName(parsed.wsName);
            if (w) wsId = w.id;
        }
        await grepWorkspaceTree(wsId, parsed.filePath || '', tester, globRe, maxHits, hits);
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'presets' || parsed.kind === 'preset' || parsed.kind === 'preset_entry')) {
        try {
            const refs = parsed.kind === 'presets' || parsed.kind === 'root' ? listPresetRefs() : [{ name: resolvePresetName(parsed.name) }];
            for (const ref of refs) {
                if (hits.length >= maxHits) break;
                const bundle = loadPresetBundle(ref.name || parsed.name);
                for (const p of bundle.body.prompts || []) {
                    if (hits.length >= maxHits) break;
                    const fp = 'presets/' + bundle.name + '/' + p.identifier;
                    if (globRe && !globRe.test(p.identifier)) continue;
                    if (parsed.kind === 'preset_entry' && String(p.identifier) !== String(parsed.entryId) && !namesEqual(p.name, parsed.entryId)) continue;
                    pushLines(fp, p.name || p.identifier, p.content || '');
                }
            }
        } catch (e) {
            truncatedNote.push('预设扫描跳过: ' + e.message);
        }
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'worldbooks' || parsed.kind === 'worldbook' || parsed.kind === 'worldbook_entry')) {
        const ctx = getCtx();
        try {
            const names = parsed.kind === 'worldbook' || parsed.kind === 'worldbook_entry' ? [parsed.name] : listWorldbookNames();
            for (const name of names) {
                if (hits.length >= maxHits) break;
                if (typeof ctx.loadWorldInfo !== 'function') break;
                const book = await ctx.loadWorldInfo(name);
                for (const e of wiEntries(book)) {
                    if (hits.length >= maxHits) break;
                    const fp = 'worldbooks/' + name + '/' + e.uid;
                    if (parsed.kind === 'worldbook_entry' && String(e.uid) !== String(parsed.uid)) continue;
                    if (globRe && !globRe.test(String(e.comment || e.uid))) continue;
                    const keys = Array.isArray(e.key) ? e.key.join(',') : String(e.key || '');
                    const meta = [e.comment || '', keys, Array.isArray(e.keysecondary) ? e.keysecondary.join(',') : ''].join('\n');
                    if (tester.test(meta)) {
                        hits.push({
                            path: fp,
                            name: e.comment || String(e.uid),
                            line: 0,
                            field: 'meta',
                            excerpt: clip('comment=' + (e.comment || '') + ' keys=' + keys + ' enabled=' + (!e.disable), 160),
                        });
                    }
                    pushLines(fp, e.comment || String(e.uid), e.content || '');
                }
            }
        } catch (e) {
            truncatedNote.push('世界书扫描跳过: ' + e.message);
        }
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'chats' || parsed.kind === 'chat_current' || parsed.kind === 'chat_floor' || parsed.kind === 'chat_range')) {
        const last = getLastMessageId();
        const start = parsed.kind === 'chat_floor' ? parseInt(parsed.floor, 10)
            : parsed.kind === 'chat_range' ? parsed.start : 0;
        const end = parsed.kind === 'chat_floor' ? start
            : parsed.kind === 'chat_range' ? parsed.end : last;
        if (parsed.kind === 'chat_floor' && Number.isNaN(start)) {
            throw new Error('无效楼层路径: ' + prefix);
        }
        for (let i = start; i <= end && i <= last; i++) {
            if (hits.length >= maxHits) break;
            const msgs = getChatMessages(i);
            if (!msgs[0]) continue;
            let text = msgs[0].message;
            try { text = getFloorLiveBuffer(i).text; } catch { /* 用内存正文 */ }
            pushLines('chats/@current/' + i, '#' + i, text, 0);
        }
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'characters' || parsed.kind === 'character' || parsed.kind === 'character_field')) {
        try {
            const ctx = getCtx();
            const list = ctx.characters || [];
            const focusCurrent = parsed.name === '@current' || parsed.name === '.';
            const chid = ctx.characterId;
            const want = parsed.kind === 'character' || parsed.kind === 'character_field'
                ? list.filter((c, i) => c && (focusCurrent ? i === chid : namesEqual(c.name, parsed.name) || namesEqual(c.avatar, parsed.name)))
                : list;
            for (const ch of want) {
                if (!ch || hits.length >= maxHits) break;
                const data = ch.data || ch;
                const name = ch.name || data.name || '';
                for (const field of CHAR_FIELDS) {
                    if (hits.length >= maxHits) break;
                    if (parsed.kind === 'character_field' && field !== parsed.field) continue;
                    pushLines('characters/' + name + '/' + field, name + '/' + field, String(data[field] ?? ch[field] ?? ''));
                }
            }
        } catch (e) {
            truncatedNote.push('角色卡扫描跳过: ' + e.message);
        }
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'notes' || parsed.kind === 'note')) {
        try {
            const which = parsed.kind === 'note' ? [parsed.which] : ['chat', 'character', 'default'];
            for (const w of which) {
                if (hits.length >= maxHits) break;
                const raw = await surfacesRead({ kind: 'note', which: w }, 'notes/' + w);
                let text = '';
                try { text = JSON.parse(raw).content || ''; } catch { text = String(raw || ''); }
                pushLines('notes/' + w, w, text);
            }
            // 第四层：角色卡自己的作者注（卡编辑页那个「深度提示」）。
            // 它不是 chat_metadata 也不是 note.chara，但一样是用户写设定常去的地方，
            // 少了它 grep 就只说"三层里没有"，等于又给模型一个假结论。
            if (hits.length < maxHits && parsed.kind !== 'note') {
                const ctx = getCtx();
                const chid = ctx.characterId;
                const ch = chid != null ? ctx.characters?.[chid] : null;
                const dp = ch?.data?.extensions?.depth_prompt?.prompt || '';
                if (dp) pushLines('characters/' + (ch?.name || '@current') + '/extensions/depth_prompt', '角色卡作者注', String(dp));
            }
        } catch (e) {
            truncatedNote.push('注释扫描跳过: ' + e.message);
        }
    }
    if (hits.length < maxHits && (parsed.kind === 'root' || parsed.kind === 'regex' || parsed.kind === 'regex_scope' || parsed.kind === 'regex_script')) {
        try {
            const scopes = parsed.kind === 'regex_scope' || parsed.kind === 'regex_script'
                ? [parsed.scope]
                : ['global', 'character', 'preset'];
            for (const scope of scopes) {
                if (hits.length >= maxHits) break;
                const listed = await surfacesLs({ kind: 'regex_scope', scope }, {});
                const dir = listed ? JSON.parse(listed) : { children: [] };
                for (const child of dir.children || []) {
                    if (hits.length >= maxHits) break;
                    const id = String(child.path || '').split('/').pop();
                    if (parsed.kind === 'regex_script' && String(parsed.id) !== String(id)) continue;
                    const raw = await surfacesRead({ kind: 'regex_script', scope, id }, child.path);
                    pushLines(child.path, child.name || child.path, raw);
                }
            }
        } catch (e) {
            truncatedNote.push('正则扫描跳过: ' + e.message);
        }
    }

    return formatJson({
        type: 'grep',
        path: prefix,
        pattern: String(pattern),
        count: hits.length,
        truncated: hits.length >= maxHits,
        notes: truncatedNote,
        maxHits,
        hits,
    });
}

/**
 * ws_op 的库层入口：结构操作（建/删目录、改名移动、复制、看属性）。
 *
 * 为什么这一层要存在（而不是让 tools.js 直接调 surfaces.wsOp）：
 *   ① 权限文件 ws/.ofai/settings.json 是**结构操作也能毁掉**的东西 —— 整目录改名/删除
 *      会把它一起搬走或删掉。libraryWrite 里那条"AI 不能改权限文件"的闸门必须在
 *      同一个地方生效，不然"改名 .ofai"就是绕过它的后门。
 *   ② 其它调用方（代理、脚本）走同一套，行为一致。
 */
export async function libraryWsOp(args = {}, execArgs = {}) {
    const op = String(args.op || '').trim().toLowerCase();
    // 权限文件相关的结构操作一律当"写权限文件"处理，走同一条闸门。
    // 判定要**双向**看：源路径在 .ofai/ 下面算，目标路径会落进 .ofai/ 也算
    // （把别的目录改名成 .ofai、或往 .ofai/ 里建东西，同样是往权限文件那儿写）。
    const segsOf = (p) => String(p == null ? '' : p).replace(/\\/g, '/')
        .replace(/^(\.\/|ws\/|files\/)+/g, '')
        .split('/').filter((s) => s && s !== '.');
    const touchesPolicy = (p) => {
        const segs = segsOf(p);
        return segs[0] === '.ofai';
    };
    const paths = [args.path, args.to != null ? args.to : args.dest].filter((x) => x != null);
    if (paths.some(touchesPolicy) && !canAiEditPolicy()) {
        throw new Error('这个结构操作会动到权限文件目录 ws/.ofai/。它默认只让读、不让改：'
            + '能改它就能自己把严格沙盒关掉、把页面访问打开。'
            + '这份权限由用户控制（设置项「允许 AI 改这份权限文件」）。'
            + '也可以照常 library_ls / library_read 读它来确认当前权限。');
    }
    // 五个 op 全都只改"结构"，不改正文；实现集中在 surfaces.wsOp（校验 + 策略 + 撤销）。
    return wsOp({ ...args, op }, execArgs);
}

export async function getWorldbookListing() {
    const ctx = getCtx();
    // 查设定不能只看世界书：作者注释四层里经常就是用户在用的设定。
    // 放在最前面说清楚，模型才不会在"世界书里没有"之后直接回"找不到设定"。
    const noteDigest = (() => {
        try {
            const chid = ctx.characterId;
            const ch = chid != null ? ctx.characters?.[chid] : null;
            return formatNoteSources(collectNoteSources(ctx, ch));
        } catch (e) {
            return '作者注释（读失败：' + (e.message || e) + '）';
        }
    })();
    const names = listWorldbookNames();
    const auxBooks = await readCharAuxWorlds(ctx);
    if (!names.length) {
        return [noteDigest, '', '没有找到世界书。'].join('\n');
    }
    const selected = names.filter((n) => {
        const flags = bookSelectionFlags(n, auxBooks);
        return flags.globallySelected || flags.characterPrimary || flags.characterAux || flags.chatSelected;
    });
    const focus = selected.length ? selected : names;
    const lines = ['世界书目录（元数据）', '当前相关：' + focus.join('、')];
    // 每本书的条目上限：大书几百条时，光元数据也能把上下文顶满。
    // 截断时明确说"还有 N 条"，并指向带分页的 library_ls。
    const PER_BOOK = 80;
    for (const name of focus) {
        try {
            const book = await ctx.loadWorldInfo(name);
            const flags = bookSelectionFlags(name, auxBooks);
            const flag = [flags.characterPrimary && '角色主世界', flags.characterAux && '角色附加', flags.globallySelected && '全局启用', flags.chatSelected && '本聊天'].filter(Boolean).join('/') || '未绑定';
            const entries = wiEntries(book);
            lines.push('');
            lines.push('## worldbooks/' + name + '  (' + flag + '，共 ' + entries.length + ' 条)');
            entries.slice(0, PER_BOOK).forEach((e) => {
                lines.push(wiIndexLine(e, name));
            });
            if (entries.length > PER_BOOK) {
                lines.push('- …还有 ' + (entries.length - PER_BOOK) + ' 条没列出（每本显示前 ' + PER_BOOK + ' 条）。');
            }
        } catch (e) {
            lines.push('## ' + name + ' 读取失败: ' + (e.message || e));
        }
    }
    return [noteDigest, '', ...lines].join('\n');
}
