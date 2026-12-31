import { getCtx, getCapabilities, collectExtensions, resolveExtensionApi } from './env.js';
import { inspectorLsModel, inspectorReadJson, inspectorReadText } from './inspector.js';
import { readGlobalWorldSelection, readChatWorldNames, readCharAuxWorlds, replaceCharAuxWorlds, hasRoute, markRouteMissing } from './channels.js';
import { canSeeOtherExtensions } from './ws-policy.js';
import { OFAI, isVisibleUserMsg, checkConfirmToken } from './state.js';
import { saveSettings, writeWorkspaceFile, listWorkspaceFiles, readWorkspaceFile, listWorkspaces, listConversations, findWorkspaceByName, listWorkspaceDirs, normalizeWsPath, assertSafeWsFilePath, assertSafeWsDirPath, createWorkspaceDir, renameWorkspacePath, copyWorkspacePath, statWorkspacePath } from './persist.js';
import { cloneJson, formatJson, namesEqual, clip, SECRET_KEY_RE, stripSecrets, pageItems } from './util.js';
import { emitFloorRendered, getChatMessages, getLastMessageId, listCharacterChats, readCharacterChat, setChatMessages, getCharacterInfo, isTavernGeneratingNow } from './chat-ops.js';
import { addLog } from '../ui/log.js';
import { pushUndo } from './undo.js';
import { getFloorLiveBuffer } from './sink.js';
import { 工具工作区 } from './runs.js';
import { snapshotBinaryFile } from './file-snapshot.js';

const CHAR_FIELDS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions'];

// AI 可以用 library_write ofai/<key> 改全局设置，但权限相关的键不归它改。
const AI_SETTING_WRITE_DENY = new Set(['wsPolicyTemplate']);

export function lastUserText() {
    const last = [...(OFAI.convHistory || [])].reverse().find(isVisibleUserMsg);
    return String(last?.content || '');
}

export function userExplicitlyAsked(hints) {
    const text = lastUserText();
    if (!text) return false;
    const mentioned = (hints || []).some((h) => h && String(h).length > 1 && text.includes(String(h)));
    const verb = /改|删|禁用|启用|清空|换成|设为|调整|关闭|开启|写入|替换|采样|temperature|temp/i.test(text);
    return mentioned && verb;
}

export function hasConfirm(args) {
    const token = args?.confirm_token || args?.confirmToken;
    if (!token) return false;
    // 唯一校验入口：令牌必须存在且未过期（TTL / 上限见 state.js）
    return checkConfirmToken(token).ok === true;
}

function requireRisk(args, hints, risk) {
    if (hasConfirm(args) || userExplicitlyAsked(hints)) return;
        throw new Error('敏感操作（' + risk + '）需要用户确认，缺少有效的 confirm_token。');
}

function toPlain(value) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function parseExtensionView(view, opts = {}) {
    let raw = String(view || '').trim();
    let query = String(opts.q || opts.query || '').trim();
    const qMark = raw.indexOf('?');
    if (qMark >= 0) {
        const qs = raw.slice(qMark + 1);
        raw = raw.slice(0, qMark);
        try {
            const params = new URLSearchParams(qs);
            if (!query) query = String(params.get('q') || params.get('query') || '').trim();
        } catch { /* ignore */ }
    }
    const parts = raw.split('/').filter(Boolean);
    const head = (parts[0] || '').toLowerCase();
    const rest = parts.slice(1).join('/');
    if (head === 'search' && !query && rest) query = rest;
    return { head, rest, query };
}

function parseSessionTypes(opts) {
    const types = opts?.types || opts?.type;
    if (!types) return null;
    const list = Array.isArray(types) ? types : String(types).split(/[,|]/);
    const out = list.map((s) => String(s).trim()).filter(Boolean);
    return out.length ? out : null;
}

function compactNode(n) {
    if (!n || typeof n !== 'object') return n;
    const row = { id: n.id, type: n.type, title: n.title, level: n.level, seqTo: n.seqTo };
    if (n.archived) row.archived = true;
    if (n.score != null) row.score = n.score;
    if (n.scoreMode) row.scoreMode = n.scoreMode;
    return row;
}

function compactSchema(schema) {
    const types = Array.isArray(schema?.types) ? schema.types : [];
    return {
        types: types.map((t) => ({
            type: t.type,
            tableName: t.tableName,
            tableColumns: Array.isArray(t.tableColumns) ? [...t.tableColumns] : t.tableColumns,
            alwaysInject: t.alwaysInject,
            compressionMode: t.compressionMode,
        })),
    };
}

function resolveSettingsKey(ctx, module, info) {
    const settings = ctx.extensionSettings || {};
    const guesses = [
        info?.settingsKey,
        module,
        String(module || '').replace(/-/g, '_'),
        String(module || '').replace(/_/g, '-'),
    ].filter(Boolean);
    for (const k of guesses) {
        if (k in settings) return k;
    }
    return '';
}

function extensionModuleListing(module, apiKey, hasOpenSession) {
    const base = 'extensions/' + module + '/';
    if (hasOpenSession) {
        return {
            type: 'dir',
            path: base,
            module,
            apiKey: apiKey || '',
            hasOpenSession: true,
            asJsonPreferred: true,
            children: [
                { path: base + 'settings', type: 'file', label: 'extensionSettings（schema/开关，不含节点）' },
                { path: base + 'session', type: 'file', label: '召回池（listVisibleCandidates）' },
                { path: base + 'graph', type: 'file', label: 'session 别名' },
                { path: base + 'schema', type: 'file', label: '节点类型 schema' },
            ],
        };
    }
    return {
        type: 'dir',
        path: base,
        module,
        apiKey: apiKey || '',
        hasOpenSession: false,
        asJsonPreferred: true,
        children: [
            { path: base + 'settings', type: 'file', label: 'extensionSettings' },
        ],
    };
}

function sessionUnavailable(path, module, apiKey, type) {
    return {
        type: type || 'extension_session',
        path,
        module,
        apiKey: apiKey || '',
        session: null,
        error: true,
        paged: true,
        asJsonPreferred: true,
        note: 'openSession 返回空。可能原因：未打开聊天、缺少 chatId、createFloorState 缺失，或 floor-state 加载失败。',
    };
}

function readExtensionSettings(ctx, parsed, path, info) {
    const settings = ctx.extensionSettings || {};
    const settingsKey = resolveSettingsKey(ctx, parsed.module, info);
    // 通用判据（不看模块叫什么）：这个模块对外暴露了 openSession，说明它自己有一份运行态数据，
    // settings 里多半只有开关。那就把模型指向 extensions/<module>/session，
    // 而不是让它去刮 DOM 或开 indexedDB。
    let hasSession = false;
    try {
        const resolved = resolveExtensionApi(ctx, parsed.module || settingsKey || info?.name || '');
        hasSession = !!(resolved && resolved.api && typeof resolved.api.openSession === 'function');
    } catch { /* 取不到 API 就按没有处理 */ }
    const sessionNote = hasSession
        ? 'settings 只含设置/开关；该模块的运行态数据位于 extensions/' + (parsed.module || settingsKey) + '/session。'
        : '';
    if (!settingsKey) {
        if (info) {
            return formatJson({
                type: 'extension',
                path,
                module: parsed.module,
                value: null,
                displayName: info.displayName || parsed.module,
                scriptSrc: info.scriptSrc || '',
                thirdPartyPath: info.thirdPartyPath || '',
                globals: info.globals || [],
                hooks: info.hooks || [],
                eventNames: info.eventNames || [],
                note: sessionNote || '已加载但无 extension_settings。globals / hooks / eventNames 为公开钩子。',
            });
        }
        throw new Error('没有 extension_settings[' + parsed.module + ']，也未发现已加载模块。inspect_env 或 library_ls extensions/。');
    }
    return formatJson({
        type: 'extension_settings',
        path,
        module: parsed.module,
        settingsKey,
        displayName: info?.displayName || parsed.module,
        scriptSrc: info?.scriptSrc || '',
        value: stripSecrets(settings[settingsKey]),
        note: sessionNote || '原文 JSON。',
    });
}

function findCharacter(name) {
    const ctx = getCtx();
    const list = ctx.characters || [];
    if (!name || name === '@current' || name === '.') {
        const chid = ctx.characterId;
        return { ch: chid != null ? list[chid] : null, chid, name: 'current' };
    }
    const idx = list.findIndex((c) => c && (namesEqual(c.name, name) || namesEqual(c.avatar, name) || namesEqual(c.data?.name, name)));
    if (idx < 0) return { ch: null, chid: -1, name };
    return { ch: list[idx], chid: idx, name };
}

function charFieldValue(ch, field) {
    if (!ch) return '';
    const data = ch.data || ch;
    return String(data[field] ?? ch[field] ?? '');
}

/**
 * ws/ 某一层下面**直属**的子目录（含只有显式记录才存在的空目录）。
 * 为什么要单独算：listWorkspaceDirs 给的是全树的目录表，ls 只要当前这一层的孩子，
 * 不然 ls ws/ 会把 a/b/c 三层都倒出来。
 */
async function wsDirList(wsId, prefix, top) {
    const p = prefix ? normalizeWsPath(prefix).replace(/\/+$/, '') : '';
    const all = (await listWorkspaceDirs(wsId)).dirs;
    const seen = new Set();
    const out = [];
    for (const d of all) {
        if (!d) continue;
        if (p && !(d === p || d.startsWith(p + '/'))) continue;
        const rest = p ? d.slice(p.length + 1) : d;
        if (!rest) continue;
        const child = rest.split('/')[0];
        if (seen.has(child)) continue;
        seen.add(child);
        const full = p ? p + '/' + child : child;
        out.push({ path: top + full, type: 'dir', name: child });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function surfacesLs(parsed, opts = {}, execOpts = {}) {
    const ctx = getCtx();
    if (parsed.kind === 'inspector_root') {
        return inspectorLsModel({
            q: opts.q || opts.pattern || '',
            type: opts.type || '',
            offset: opts.offset,
            limit: opts.limit,
        });
    }
    if (parsed.kind === 'inspector_raw_dir') {
        const model = JSON.parse(await inspectorLsModel({ q: opts.q || '', type: opts.type || '', offset: opts.offset, limit: opts.limit }));
        const children = (model.children || []).map((c) => ({
            path: 'inspector/raw/' + String(c.path).split('/').pop(),
            type: 'file',
            time: c.time,
            model: c.model,
            state: c.state,
            note: '原始 JSON（字段和正文都在）',
        }));
        return formatJson({
            type: 'dir',
            path: 'inspector/raw/',
            available: model.available,
            note: model.available ? undefined : model.note,
            children,
        });
    }
    if (parsed.kind === 'characters') {
        const list = ctx.characters || [];
        return formatJson({
            type: 'dir',
            path: 'characters/',
            children: list.filter(Boolean).map((c) => ({
                path: 'characters/' + encodeURIComponent(c.name || c.avatar || ''),
                type: 'dir',
                name: c.name || c.data?.name,
                avatar: c.avatar,
            })),
        });
    }
    if (parsed.kind === 'character') {
        const { ch } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色: ' + parsed.name);
        const resolved = ch.name || parsed.name;
        const children = CHAR_FIELDS.map((f) => ({
            path: 'characters/' + resolved + '/' + f,
            type: 'file',
            field: f,
            chars: charFieldValue(ch, f).length,
        }));
        children.push({ path: 'characters/' + resolved + '/extensions/', type: 'dir' });
        return formatJson({ type: 'dir', path: 'characters/' + resolved + '/', name: resolved, children });
    }
    if (parsed.kind === 'chats') {
        return formatJson({
            type: 'dir',
            path: 'chats/',
            children: [
                { path: 'chats/@current/', type: 'dir', label: '当前酒馆聊天（与酒保工作区无关）' },
            ],
        });
    }
    if (parsed.kind === 'chat_current') {
        const last = getLastMessageId();
        const children = [];
        for (let i = 0; i <= last; i++) {
            const m = getChatMessages(i)[0];
            if (!m) continue;
            children.push({ path: 'chats/@current/' + i, type: 'file', floor: i, role: m.role, name: m.name, chars: (m.message || '').length });
        }
        const offset = opts.offset != null ? parseInt(opts.offset, 10) : Math.max(1, children.length - 79);
        const limit = opts.limit != null ? parseInt(opts.limit, 10) : 80;
        const start = Math.max(0, (Number.isFinite(offset) ? offset : 1) - 1);
        const cap = Number.isFinite(limit) && limit > 0 ? limit : 80;
        const page = children.slice(start, start + cap);
        return formatJson({
            type: 'dir',
            path: 'chats/@current/',
            count: page.length,
            total: children.length,
            offset: start + 1,
            nextOffset: start + cap < children.length ? start + cap + 1 : undefined,
            hasEarlier: start > 0,
            children: page,
        });
    }
    if (parsed.kind === 'notes') {
        return formatJson({
            type: 'dir',
            path: 'notes/',
            note: '作者注释共四层：当前聊天、人物、全局，'
                + '另外**任何聊天文件**都有自己的作者注释：notes/chats/<角色>/<文件>。',
            children: [
                { path: 'notes/chat', type: 'file', label: '当前聊天的作者注释' },
                { path: 'notes/chats/', type: 'dir', label: '任意聊天文件的作者注释（notes/chats/<角色>/<文件>）' },
                { path: 'notes/character', type: 'file', label: '当前角色的作者注释' },
                { path: 'notes/default', type: 'file', label: '全局默认作者注释' },
            ],
        });
    }
    /* notes/chats/<角色> —— 这个角色有哪些聊天文件（每个文件都有自己的作者注释）。 */
    if (parsed.kind === 'note_chat_files') {
        const ch = currentCharacterOrThrow(parsed.character);
        const list = await listCharacterChats();
        return formatJson({
            type: 'dir',
            path: 'notes/chats/' + ch.name + '/',
            character: ch.name,
            count: (list || []).length,
            note: '每个聊天文件各有一份作者注释。',
            children: (list || []).map((c) => ({
                // 文件名去掉 .jsonl：跟 library_read 的写法一致（两种都认，显示只留一种）
                path: 'notes/chats/' + ch.name + '/' + String(c.file_name || c.fileName || c.file_id || '').replace(/\.jsonl$/i, ''),
                type: 'file',
            })),
        });
    }
    // 聊天元数据（chat_metadata）：扩展的持久数据不一定都在 extensionSettings，
    // 有一类直接挂在当前聊天的元数据上。这是它在这棵树里的位置。
    if (parsed.kind === 'chat_metadata') {
        // 指定了别的聊天文件：列的是**那份文件**的键，不是当前聊天的。
        if (!parsed.current) {
            const { meta, fileKey, ch } = await readChatFileMeta(parsed.character, parsed.file);
            const keys = Object.keys(meta).sort((a, b) => sizeOfMetaValue(meta[b]) - sizeOfMetaValue(meta[a]));
            return formatJson({
                type: 'dir',
                path,
                chat: fileKey,
                character: ch.name,
                count: keys.length,
                note: '这份聊天文件的 chat_metadata（不是当前聊天）。',
                children: keys.map((k) => ({
                    path: 'chats/' + ch.name + '/' + fileKey + '/metadata/' + k,
                    type: 'file',
                    key: k,
                    bytes: sizeOfMetaValue(meta[k]),
                    preview: previewMetaValue(meta[k]),
                })),
            });
        }
        return formatJson(chatMetadataListing());
    }
    if (parsed.kind === 'regex') {
        return formatJson({
            type: 'dir',
            path: 'regex/',
            children: [
                { path: 'regex/global/', type: 'dir', name: '全局正则' },
                { path: 'regex/character/', type: 'dir', name: '角色卡自带的正则' },
                { path: 'regex/preset/', type: 'dir', name: '当前预设自带的正则' },
            ],
        });
    }
    if (parsed.kind === 'regex_scope') {
        const scripts = await listRegex(parsed.scope);
        return formatJson({
            type: 'dir',
            path: 'regex/' + parsed.scope + '/',
            children: scripts.map((s, i) => ({
                path: 'regex/' + parsed.scope + '/' + (s.id || i),
                type: 'file',
                name: s.scriptName || s.findRegex || s.id,
                disabled: !!s.disabled,
            })),
        });
    }
    if (parsed.kind === 'personas') {
        const pu = ctx.powerUserSettings || {};
        const personas = pu.personas || {};
        const children = Object.keys(personas).map((avatar) => ({
            path: 'personas/' + encodeURIComponent(avatar) + '/description',
            type: 'file',
            avatar,
            name: personas[avatar],
        }));
        return formatJson({ type: 'dir', path: 'personas/', children });
    }
    if (parsed.kind === 'bindings') {
        return formatJson({
            type: 'dir',
            path: 'bindings/',
            children: [
                { path: 'bindings/character', type: 'file' },
                { path: 'bindings/chat', type: 'file' },
            ],
        });
    }
    if (parsed.kind === 'css') {
        return formatJson({ type: 'dir', path: 'css/', children: [{ path: 'css/custom', type: 'file' }] });
    }
    if (parsed.kind === 'extensions') {
        if (!canSeeOtherExtensions()) {
            return formatJson({
                type: 'dir',
                path: 'extensions/',
                note: '当前工作区 otherExtensions=false，未列出其他扩展。',
                children: [],
            });
        }
        const items = collectExtensions(ctx);
        return formatJson({
            type: 'dir',
            path: 'extensions/',
            note: '已加载扩展索引（含无 extension_settings 的模块）。',
            children: items.map((e) => {
                const slug = e.settingsKey || e.name;
                const { key, api } = resolveExtensionApi(ctx, slug);
                const hasApi = !!api;
                const hasOpenSession = !!(api && typeof api.openSession === 'function');
                // next 只写"这个模块客观上有哪几个入口"，不写任何模块的专属知识
                const next = [];
                if (e.hasSettings) next.push('extensions/' + slug + '/settings');
                if (hasOpenSession) next.push('extensions/' + slug + '/session');
                next.push('chats/@current/metadata/');
                return {
                    path: 'extensions/' + slug + (hasApi ? '/' : ''),
                    type: hasApi ? 'dir' : 'file',
                    module: slug,
                    displayName: e.displayName || e.name,
                    hasSettings: !!e.hasSettings,
                    loaded: !!e.loaded,
                    scriptSrc: e.scriptSrc || '',
                    thirdPartyPath: e.thirdPartyPath || '',
                    apiKey: key || '',
                    hasOpenSession,
                    next,
                    note: e.hasSettings ? '' : (e.loaded ? '已加载但无 extension_settings。' : ''),
                };
            }),
        });
    }
    if (parsed.kind === 'extension') {
        if (!canSeeOtherExtensions()) {
            return formatJson({
                type: 'dir',
                path: 'extensions/' + parsed.module + '/',
                note: '当前工作区 otherExtensions=false，未列出其他扩展。',
                children: [],
            });
        }
        if (String(parsed.view || '').trim()) return null;
        const { key, api } = resolveExtensionApi(ctx, parsed.module);
        return formatJson(extensionModuleListing(parsed.module, key, !!(api && typeof api.openSession === 'function')));
    }
    if (parsed.kind === 'ofai') {
        return formatJson({
            type: 'dir',
            path: 'ofai/',
            children: [
                { path: 'ofai/settings', type: 'file' },
                { path: 'ofai/searchProviders', type: 'file' },
                { path: 'ofai/scriptRuntimes', type: 'file' },
                { path: 'ws/.ofai/settings.json', type: 'file', label: '当前工作区权限（真源，不是全局 ofai/settings）' },
            ],
        });
    }
    if (parsed.kind === 'workspaces') {
        const list = await listWorkspaces();
        return formatJson({
            type: 'dir',
            path: 'workspaces/',
            children: list.map((w) => ({ path: 'workspaces/' + encodeURIComponent(w.name) + '/', type: 'dir', id: w.id, name: w.name })),
        });
    }
    if (parsed.kind === 'conversations' || parsed.kind === 'ws_conversations') {
        let wsId = 工具工作区(execOpts);
        if (parsed.wsName) {
            const w = await findWorkspaceByName(parsed.wsName);
            if (!w) throw new Error('找不到工作区: ' + parsed.wsName);
            wsId = w.id;
        }
        const convs = await listConversations(wsId);
        const prefix = parsed.kind === 'ws_conversations'
            ? 'workspaces/' + parsed.wsName + '/conversations/'
            : 'conversations/';
        return formatJson({
            type: 'dir',
            path: prefix,
            children: convs.map((c) => ({ path: prefix + c.id, type: 'file', title: c.title, updatedAt: c.updatedAt })),
        });
    }
    if (parsed.kind === 'ws' || parsed.kind === 'workspace_files') {
        let wsId = 工具工作区(execOpts);
        if (parsed.kind === 'workspace_files' && parsed.wsName) {
            const w = await findWorkspaceByName(parsed.wsName);
            if (!w) throw new Error('找不到工作区: ' + parsed.wsName);
            wsId = w.id;
        }
        const prefix = parsed.filePath || '';
        const files = await listWorkspaceFiles(wsId, prefix);
        const top = parsed.kind === 'ws' ? 'ws/' : ('workspaces/' + parsed.wsName + '/');
        if (prefix && files.length === 1 && files[0].path === prefix) {
            throw new Error('路径指向文件。library_read path="' + top + prefix + '"（大文件加 offset/limit）。');
        }
        const mapped = files.map((f) => ({
            path: top + f.path,
            type: 'file',
            mime: f.mime,
            size: f.size,
            name: f.path,
        }));
        // 目录也要列出来。不列就只有"文件路径反推"的那部分目录可见 —— 而**空目录**
        // 反推不出来（见 persist.js 目录那段注释），于是"我刚建的空目录"在 ls 里凭空消失。
        //
        // 顺序是**先文件后目录**，不是目录在前。这里有个真实的下游约束：@ 引用面板
        // （ui/mention.js）直接吃这份 children，它的打分对"同分"是按列表顺序定胜负的
        // （rankCandidates：分一样就比下标）。`@ws/no` 这种前缀既能命中目录 `notes`
        // 也能命中文件 `notes/林云飞的设定.md`，两边同分；目录排前面的话回车选中的就
        // 变成了目录，把"打一半前缀直接选到文件"这条常用路给顶掉了。
        // 空目录仍然在（就在文件后面），只是不再抢文件的位置。
        const dirList = await wsDirList(wsId, prefix, top);
        const combined = [...mapped, ...dirList];
        const page = pageItems(combined, opts.offset || 1, opts.limit || (combined.length > 80 ? 80 : combined.length));
        return formatJson({
            type: 'dir',
            path: top + (prefix ? prefix + '/' : ''),
            count: page.items.length,
            total: combined.length,
            files: mapped.length,
            dirs: dirList.length,
            offset: page.offset,
            truncated: page.truncated,
            nextOffset: page.nextOffset,
            children: page.items,
        });
    }
    return null;
}

export async function surfacesRead(parsed, path, opts = {}, execOpts = {}) {
    const ctx = getCtx();
    if (parsed.kind === 'inspector_item') return inspectorReadText(parsed.id, opts);
    if (parsed.kind === 'inspector_raw') return inspectorReadJson(parsed.id);
    if (parsed.kind === 'inspector_root' || parsed.kind === 'inspector_raw_dir') {
        return surfacesLs(parsed, opts);
    }
    if (parsed.kind === 'character') {
        const isCurrent = parsed.name === '@current' || parsed.name === '.';
        const { ch, chid } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色');
        const target = ch || {};
        const data = target.data || target;
        // 字段只给"多少字 + 前 60 字"：读角色卡不该把正文（尤其开场白那种大块）倒进上下文。
        const fields = {};
        CHAR_FIELDS.forEach((f) => {
            const v = String(data[f] ?? target[f] ?? '');
            fields[f] = v ? { chars: v.length, preview: clip(v, 60) } : { chars: 0 };
        });
        const { characterLinks } = await import('./character-links.js');
        const links = characterLinks(getCtx(), target, { current: isCurrent || chid === getCtx().characterId });
        return formatJson({
            type: 'character',
            path: 'characters/' + (target.name || parsed.name),
            name: target.name || data.name || '',
            avatar: String(target.avatar || ''),
            fields,
            links,
        });
    }
    if (parsed.kind === 'character_field') {
        const { ch } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色: ' + parsed.name);
        if (!CHAR_FIELDS.includes(parsed.field)) throw new Error('未知角色字段: ' + parsed.field);
        return formatJson({
            type: 'character_field',
            path,
            field: parsed.field,
            content: charFieldValue(ch, parsed.field),
        });
    }
    if (parsed.kind === 'character_ext') {
        const { ch } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色');
        const ext = (ch.data && ch.data.extensions) || {};
        if (!parsed.key) return formatJson({ type: 'dir', path, children: Object.keys(ext).map((k) => ({ path: path.replace(/\/?$/, '/') + k })) });
        return formatJson({ type: 'character_ext', path, key: parsed.key, value: stripSecrets(ext[parsed.key]) });
    }
    if (parsed.kind === 'chat_floor') {
        if (parsed.current) {
            const floor = parseInt(parsed.floor, 10);
            const msgs = getChatMessages(floor);
            if (!msgs.length) throw new Error('楼层不存在: ' + floor);
            const m = msgs[0];
            const live = getFloorLiveBuffer(floor);
            // 酒馆的「隐藏楼层」（/hide）就是 is_system=true。隐藏的楼层不进酒馆自己的提示词，
            // 但酒保读得到，所以必须标出来 —— 不然 AI 会把它当普通楼层，删改范围就会算错。
            // 按需给：没被隐藏就一个多余字段都不加。
            const hidden = floorHidden(m);
            const attrs = floorAttrs(m);
            // 读其它版本分支：**不需要用户切换**，直接读数组。swipe=all 列全部，swipe=2 读第 2 支。
            const sw = readSwipeVariant(m, opts);
            /* 这条楼层是不是"正在吐字的那一条"。流式期间酒馆每来一个分片就把 `chat[N].mes`
             * 整条重写一次，所以此刻读到的只是**到目前为止**的半截正文，而且结尾被临时补过
             * （`*` / 引号 / ```），看着像整条。这里把这件事**当参数**带出去：
             * 平时一个字段都不加（和 hidden/attrs 同一套按需给法）。 */
            const 生成中 = floor === getLastMessageId() && await isTavernGeneratingNow();
            return formatJson({
                type: 'chat_floor',
                path: 'chats/@current/' + floor,
                floor,
                role: m.role,
                name: m.name,
                content: live.text,
                source: live.source,
                ...(生成中 ? { generating: true, generatingChars: String(live.text || '').length } : {}),
                swipeId: m.raw?.swipe_id,
                send_date: m.raw?.send_date,
                ...(hidden ? {
                    hidden: true,
                    hiddenNote: '此楼层已隐藏（酒馆 /hide，is_system=true），不进入酒馆提示词。',
                } : {}),
                // 其余属性按需给：正常楼层这里是空的，连字段都不出现
                ...(Object.keys(attrs).length ? { attrs } : {}),
                ...sw,
            });
        }
        const detail = await readCharacterChat(parsed.file);
        const idx = parseInt(parsed.floor, 10);
        const row = Array.isArray(detail) ? detail[idx] : null;
        if (!row) throw new Error('聊天文件楼层不存在');
        return formatJson({
            type: 'chat_floor',
            path,
            content: row.mes || row.message || '',
            name: row.name,
        });
    }
    if (parsed.kind === 'chat_character' || parsed.kind === 'chat_file') {
        const brief = await listCharacterChats();
        return formatJson({ type: 'dir', path, children: (brief || []).map((c) => ({ path: 'chats/' + (parsed.name || parsed.character) + '/' + (c.file_name || c.fileName), type: 'file' })) });
    }
    if (parsed.kind === 'note') {
        return formatJson(readNoteSurface(parsed.which, path, parsed.field));
    }
    /* 聊天元数据：整棵树的键清单。**这是"扩展数据不在 extensionSettings"的通用落脚点**
       —— 任何把状态挂在当前聊天上的扩展，它的键都在这一层，不用去扫 window 全局。 */
    if (parsed.kind === 'chat_metadata') {
        // 跨聊天：chats/<角色>/<文件>/metadata[/<键>]。
        // 是不是当前聊天只决定"读哪份文件"，不决定"读不读得到"。
        if (!parsed.current) {
            const { meta, fileKey, ch } = await readChatFileMeta(parsed.character, parsed.file);
            if (!parsed.key) {
                return formatJson({
                    type: 'chat_metadata',
                    path,
                    chat: fileKey,
                    character: ch.name,
                    count: Object.keys(meta).length,
                    keys: Object.keys(meta).sort((a, b) => sizeOfMetaValue(meta[b]) - sizeOfMetaValue(meta[a])),
                    note: '这是指定聊天文件的 chat_metadata（不是当前聊天）。',
                });
            }
            const value = readMetaKey(meta, parsed.key);
            if (value === undefined) {
                throw new Error('聊天文件 ' + fileKey + ' 的元数据里没有「' + parsed.key + '」。'
                    + 'library_read chats/' + ch.name + '/' + fileKey + '/metadata 看有哪些键。');
            }
            const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
            return formatJson({
                type: 'chat_metadata',
                path,
                chat: fileKey,
                key: parsed.key,
                bytes: sizeOfMetaValue(value),
                content: clip(text, 20000),
            });
        }
        if (!parsed.key) return formatJson(chatMetadataListing());
        const bag = currentChatMetadata();
        const value = readMetaKey(bag, parsed.key);
        if (value === undefined) {
            throw new Error('聊天元数据里没有「' + parsed.key + '」。library_ls chats/@current/metadata 看现在有哪些键。');
        }
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        const wantJson = String(opts.as || '').toLowerCase() === 'json';
        if (wantJson) {
            return formatJson({
                type: 'chat_metadata',
                path,
                key: parsed.key,
                bytes: sizeOfMetaValue(value),
                chars: String(text).length,
                content: clip(text, 20000),
            });
        }
        // 默认按 text 给：带 1-based 行号、可 offset/limit 翻页。
        // 不要包 JSON 外壳 —— 表格这类内容是几百行 CSV/JSON，外面再套一层转义
        // 等于让用户和模型都多读一倍，行号也没法定位。
        const lines = String(text).split('\n');
        const off = Math.max(1, parseInt(opts.offset, 10) || 1);
        const lim = Math.max(1, parseInt(opts.limit, 10) || 200);
        const slice = lines.slice(off - 1, off - 1 + lim);
        const body = slice.map((ln, i) => (off + i) + '  ' + ln).join('\n');
        const more = off - 1 + lim < lines.length
            ? '\n…（共 ' + lines.length + ' 行；本段至第 ' + (off + lim - 1) + ' 行，下一段 offset=' + (off + lim) + ' limit=' + lim + '）'
            : '';
        return path + ' · ' + sizeOfMetaValue(value) + ' 字符 / ' + lines.length + ' 行（chat_metadata）\n' + body + more;
    }
    /* 作者注释：当前聊天 / 别的聊天文件，同一套读法（notes/<which> 与 chats/…/note 都落到这里）。
       「是不是当前聊天」只影响指哪份文件，不影响能不能读。 */
    if (parsed.kind === 'chat_note') {
        const isCur = !!parsed.current;
        const info = isCur ? null : await readChatFileMeta(parsed.character, parsed.file);
        const meta = isCur ? currentChatMetadata() : info.meta;
        const payload = {
            type: 'note',
            path,
            scope: 'chat',
            chat: isCur ? '@current' : info.fileKey,
            ...(isCur ? {} : { character: info.ch.name, fromFile: true }),
            content: String(meta.note_prompt || ''),
            interval: describeNoteValue('chat', 'interval', meta.note_interval),
            position: describeNoteValue('chat', 'position', meta.note_position),
            depth: describeNoteValue('chat', 'depth', meta.note_depth),
            role: describeNoteValue('chat', 'role', meta.note_role),
        };
        if (parsed.field && parsed.field !== 'content') {
            return formatJson({ type: 'note', path, field: parsed.field, value: payload[parsed.field] });
        }
        return formatJson(payload);
    }
    if (parsed.kind === 'regex_script') {
        const scripts = await listRegex(parsed.scope);
        const s = scripts.find((x, i) => String(x.id) === String(parsed.id) || String(i) === String(parsed.id));
        if (!s) throw new Error('这个范围（' + parsed.scope + '）里没有第 ' + parsed.id + ' 条正则。'
            + '先 library_ls regex/' + parsed.scope + '/ 看现在有哪些（带脚本名）。');
        return formatJson({ type: 'regex', path, script: s });
    }
    if (parsed.kind === 'persona') {
        const pu = ctx.powerUserSettings || {};
        const avatar = decodeURIComponent(parsed.avatar);
        const desc = pu.persona_descriptions?.[avatar]?.description || '';
        return formatJson({ type: 'persona', path, avatar, name: pu.personas?.[avatar], content: desc });
    }
    if (parsed.kind === 'binding') {
        return formatJson({ type: 'binding', path, which: parsed.which, value: await readBinding(parsed.which) });
    }
    if (parsed.kind === 'css') {
        const pu = ctx.powerUserSettings || {};
        return formatJson({ type: 'css', path: 'css/custom', content: pu.custom_css || '' });
    }
    if (parsed.kind === 'extension') {
        if (SECRET_KEY_RE.test(parsed.module)) throw new Error('禁止读取密钥模块');
        if (!canSeeOtherExtensions()) {
            return formatJson({
                type: 'extension',
                path,
                module: parsed.module,
                note: '当前工作区 otherExtensions=false，不暴露其他扩展。',
            });
        }
        try {
            const items = collectExtensions(ctx);
            const info = items.find((e) => namesEqual(e.name, parsed.module) || namesEqual(e.settingsKey, parsed.module));
            const { key, api } = resolveExtensionApi(ctx, parsed.module);
            const parsedView = parseExtensionView(parsed.view, opts);
            const hasOpenSession = !!(api && typeof api.openSession === 'function');
            const viewHead = parsedView.head;

            if (!viewHead && hasOpenSession) {
                return formatJson(extensionModuleListing(parsed.module, key, true));
            }
            if (!viewHead || viewHead === 'settings') {
                return readExtensionSettings(ctx, parsed, path, info);
            }
            if (!api) {
                throw new Error('没有 getExtensionApi（' + parsed.module + '）。library_ls extensions/ 或 inspect_env。');
            }

            if (viewHead === 'schema') {
                const session = await api.openSession(ctx);
                let scope = null;
                if (typeof api.getSchemaScopeInfo === 'function') {
                    try {
                        const raw = api.getSchemaScopeInfo(ctx);
                        scope = raw ? {
                            scope: raw.scope,
                            characterName: raw.characterName,
                            hasOverride: raw.hasOverride,
                            avatar: raw.avatar,
                        } : null;
                    } catch { /* ignore */ }
                }
                if (!session) {
                    return formatJson({
                        ...sessionUnavailable(path, parsed.module, key, 'extension_schema'),
                        schemaScope: scope,
                    });
                }
                let schema = null;
                try { schema = compactSchema(session.getSchema()); } catch { schema = null; }
                return formatJson({
                    type: 'extension_schema',
                    path,
                    module: parsed.module,
                    apiKey: key,
                    schema: toPlain(schema),
                    schemaScope: scope,
                    asJsonPreferred: true,
                });
            }

            if (viewHead === 'session' || viewHead === 'graph') {
                const session = await api.openSession(ctx);
                if (!session) return formatJson(sessionUnavailable(path, parsed.module, key, 'extension_session'));
                const listOpts = {};
                const types = parseSessionTypes(opts);
                if (types) listOpts.types = types;
                const candidates = typeof session.listVisibleCandidates === 'function'
                    ? (session.listVisibleCandidates(Object.keys(listOpts).length ? listOpts : undefined) || [])
                    : [];
                const page = pageItems(candidates, opts.offset || 1, opts.limit || 40);
                let schema = null;
                try { schema = compactSchema(session.getSchema()); } catch { /* ignore */ }
                return formatJson({
                    type: 'extension_session',
                    path,
                    module: parsed.module,
                    apiKey: key,
                    paged: true,
                    asJsonPreferred: true,
                    offset: page.offset,
                    limit: page.limit,
                    count: page.items.length,
                    total: page.total,
                    truncated: page.truncated,
                    nextOffset: page.nextOffset,
                    schema: toPlain(schema),
                    candidates: page.items.map(compactNode),
                    note: 'listVisibleCandidates 是可见召回池，不是全部归档节点。',
                });
            }

            if (viewHead === 'node') {
                const id = parsedView.rest;
                if (!id) {
                    return formatJson({
                        type: 'extension_node',
                        path,
                        module: parsed.module,
                        error: true,
                        asJsonPreferred: true,
                        note: '缺少节点 id。library_read extensions/' + parsed.module + '/session 看召回池，再 library_read extensions/' + parsed.module + '/node/<id>。',
                    });
                }
                let node = null;
                if (typeof api.getNodeById === 'function') {
                    try { node = await api.getNodeById(ctx, id); } catch { node = null; }
                }
                const session = hasOpenSession ? await api.openSession(ctx) : null;
                let brief = null;
                let edges = null;
                if (session) {
                    if (!node && typeof session.getNodeBrief === 'function') {
                        try { brief = session.getNodeBrief(id); } catch { /* ignore */ }
                    }
                    if (typeof session.getEdgeSummary === 'function') {
                        try { edges = session.getEdgeSummary(id); } catch { /* ignore */ }
                    }
                }
                if (!node && !brief) {
                    return formatJson({
                        type: 'extension_node',
                        path,
                        module: parsed.module,
                        id,
                        node: null,
                        asJsonPreferred: true,
                        note: session
                            ? '找不到该节点。先 library_read session 看召回池 id。归档节点不在 listVisibleCandidates。'
                            : sessionUnavailable(path, parsed.module, key, 'extension_node').note,
                    });
                }
                return formatJson({
                    type: 'extension_node',
                    path,
                    module: parsed.module,
                    apiKey: key,
                    id,
                    node: toPlain(node),
                    brief: node ? undefined : toPlain(brief),
                    edges: toPlain(edges),
                    asJsonPreferred: true,
                });
            }

            if (viewHead === 'search') {
                const query = parsedView.query;
                if (!query) {
                    return formatJson({
                        type: 'extension_session',
                        path,
                        module: parsed.module,
                        error: true,
                        paged: true,
                        asJsonPreferred: true,
                        note: '缺少查询。library_read extensions/' + parsed.module + '/search/关键词，或 path="extensions/' + parsed.module + '/search?q=关键词"。',
                    });
                }
                const session = await api.openSession(ctx);
                if (!session) return formatJson(sessionUnavailable(path, parsed.module, key, 'extension_session'));
                const types = parseSessionTypes(opts);
                const findArg = types ? { query, types } : { query };
                let matches = [];
                if (typeof session.findByName === 'function') {
                    try {
                        const found = session.findByName(findArg);
                        matches = Array.isArray(found?.matches) ? found.matches : [];
                    } catch { matches = []; }
                }
                let ranked = [];
                if (typeof session.keywordSearch === 'function') {
                    try {
                        ranked = session.keywordSearch({ query, k: 20, ...(types ? { types } : {}) }) || [];
                    } catch { ranked = []; }
                }
                const page = pageItems(matches.map(compactNode), opts.offset || 1, opts.limit || 40);
                return formatJson({
                    type: 'extension_session',
                    path,
                    module: parsed.module,
                    apiKey: key,
                    query,
                    paged: true,
                    asJsonPreferred: true,
                    offset: page.offset,
                    limit: page.limit,
                    count: page.items.length,
                    total: page.total,
                    truncated: page.truncated,
                    nextOffset: page.nextOffset,
                    findByName: page.items,
                    keywordSearch: [...ranked].map(compactNode),
                    note: '搜索只覆盖可见召回池，不是全部归档节点。',
                });
            }

            throw new Error('未知扩展视图「' + parsed.view + '」。library_ls extensions/' + parsed.module + '/，再读 settings / session / schema。');
        } catch (e) {
            const msg = String(e && e.message || e);
            if (/禁止|不暴露|未知扩展|没有 getExtensionApi|没有 extension_settings/.test(msg)) throw e;
            return formatJson({
                type: 'extension_session',
                path,
                module: parsed.module,
                error: true,
                paged: true,
                asJsonPreferred: true,
                note: msg,
            });
        }
    }
    if (parsed.kind === 'ofai' || parsed.kind === 'ofai_key') {
        const key = parsed.key || 'settings';
        if (key === 'searchProviders') return formatJson({ path, value: stripSecrets(OFAI.settings.searchProviders || []) });
        if (key === 'scriptRuntimes') return formatJson({ path, value: OFAI.settings.scriptRuntimes || [] });
        const safe = { ...OFAI.settings };
        delete safe.resume;
        return formatJson({ path: 'ofai/settings', value: stripSecrets(safe) });
    }
    if (parsed.kind === 'conversation' || parsed.kind === 'ws_conversation') {
        return formatJson({
            type: 'conversation_meta',
            path,
            id: parsed.convId,
        });
    }
    if (parsed.kind === 'ws' || parsed.kind === 'workspace_files') {
        let wsId = 工具工作区(execOpts);
        if (parsed.kind === 'workspace_files') {
            const w = await findWorkspaceByName(parsed.wsName);
            if (!w) throw new Error('找不到工作区: ' + parsed.wsName);
            wsId = w.id;
        }
        const rec = await readWorkspaceFile(wsId, parsed.filePath);
        if (!rec) {
            /* 报错必须带上**用户写的那串路径**。以前只回 `parsed.filePath`，而 `ws/` 这种
             * "把目录当文件读"的写法解析完 filePath 是空串 —— 用户看到的是
             * 「工作区没有这个文件: 」（冒号后什么都没有），既不知道自己错在哪，也不知道读的是哪个工作区。 */
            const 原样 = String(path || '');
            const 剪 = (s) => (String(s).length > 120 ? (String(s).slice(0, 120) + '…（共 ' + String(s).length + ' 字）') : String(s));
            const 报的 = 剪(parsed.filePath || 原样) || '(空路径)';
            throw new Error('工作区没有这个文件: ' + 报的
                + (parsed.filePath ? '' : '（这看着是个目录，读文件要写到文件名，例如 ' + 剪(原样.replace(/\/+$/, '')) + '/说明.md）'));
        }
        if (typeof rec.text === 'string') {
            return formatJson({ type: 'workspace_file', path, mime: rec.mime, size: rec.size, content: rec.text });
        }
        return formatJson({ type: 'workspace_file', path, mime: rec.mime, size: rec.size, binary: true });
    }
    return null;
}

export async function surfacesWrite(parsed, path, pack, args, execOpts = {}) {
    const ctx = getCtx();
    if (parsed.kind === 'inspector_root' || parsed.kind === 'inspector_item'
        || parsed.kind === 'inspector_raw' || parsed.kind === 'inspector_raw_dir') {
        throw new Error('请求检查器是只读资料：里面的内容由酒馆服务端记录，改不了。');
    }
    if (parsed.kind === 'character_field') {
        requireRisk(args, [parsed.name, parsed.field], '改角色卡');
        const { ch, chid } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色: ' + parsed.name);
        if (!CHAR_FIELDS.includes(parsed.field)) throw new Error('未知字段: ' + parsed.field);
        const before = charFieldValue(ch, parsed.field);
        const after = pack.content != null ? String(pack.content) : String(pack[parsed.field] ?? '');
        await writeCharacterField(chid, parsed.field, after, before, path);
        return '已写入 ' + path + '。';
    }
    if (parsed.kind === 'character_ext') {
        requireRisk(args, [parsed.name, parsed.key], '改角色扩展字段');
        const { ch, chid } = findCharacter(parsed.name);
        if (!ch) throw new Error('找不到角色');
        if (typeof ctx.writeExtensionField !== 'function') {
            throw new Error('writeExtensionField 不可用，无法写 characters/.../extensions/' + parsed.key + '。云端/旧版可能只读。');
        }
        const before = ch.data?.extensions?.[parsed.key];
        pushUndo({
            action: 'library_write', kind: 'character_ext', path, chid, key: parsed.key,
            before, after: pack.content != null ? pack.content : pack.value,
            expectedAfter: pack.content != null ? pack.content : pack.value,
        });
        await ctx.writeExtensionField(chid, parsed.key, pack.content != null ? pack.content : pack.value);
        return '已写入 ' + path;
    }
    if (parsed.kind === 'chat_floor' && parsed.current) {
        const floor = parseInt(parsed.floor, 10);
        const msgs = getChatMessages(floor);
        if (!msgs.length) throw new Error('楼层不存在');
        const oldContent = msgs[0].message;
        const wasHidden = floorHidden(msgs[0]);
        const wasIgnored = isIgnoredNow(msgs[0]);
        // 只带 hidden / attrs 时就只改属性，正文一个字都不动（pack.content 缺省不再当成"清空"）
        const wantHidden = pack.hidden === true ? true : (pack.hidden === false ? false : null);
        const attrPlan = buildFloorAttrPatch(pack.attrs, msgs[0]);
        const swipeAdd = pack.swipe_add != null ? String(pack.swipe_add) : null;
        const onlyHidden = pack.content == null && wantHidden != null && !attrPlan.applied.length && attrPlan.ignored == null && swipeAdd == null;
        const onlyAttrs = pack.content == null && wantHidden == null && (attrPlan.applied.length > 0 || attrPlan.ignored != null) && swipeAdd == null;
        if (pack.content == null && wantHidden == null && !attrPlan.applied.length && attrPlan.ignored == null && swipeAdd == null) {
            throw new Error('library_write 改楼层至少要给 content（新正文）、hidden（true 隐藏 / false 取消隐藏）、attrs（楼层属性）或 swipe_add（新建一个版本分支）。'
                + (attrPlan.skipped.length ? ' 不认得的属性：' + attrPlan.skipped.join('、') : ''));
        }
        const newContent = pack.content != null ? String(pack.content) : oldContent;
        pushUndo({
            action: 'edit', kind: 'floor', path, floorId: floor, oldContent, newContent,
            expectedAfter: newContent, target: path,
            // 只有隐藏状态真变过才记这两项，撤销时才需要一起翻回去
            ...(wantHidden != null && wantHidden !== wasHidden ? { oldHidden: wasHidden, newHidden: wantHidden } : {}),
            anchor: floorAnchor(msgs[0]),
        });
        const patch = {};
        if (wantHidden != null) patch.is_system = wantHidden;
        if (attrPlan.extra) patch.extra = attrPlan.extra;
        Object.assign(patch, attrPlan.patch);
        let addedSwipeIndex = -1;
        let swipeBefore = null;
        if (swipeAdd != null) {
            const built = buildSwipeAdd(msgs[0], swipeAdd);
            swipeBefore = {
                swipes: Array.isArray(msgs[0].raw?.swipes) ? msgs[0].raw.swipes.slice() : [],
                swipe_info: Array.isArray(msgs[0].raw?.swipe_info) ? msgs[0].raw.swipe_info.slice() : [],
                swipe_id: msgs[0].raw?.swipe_id,
            };
            patch.swipes = built.swipes;
            patch.swipe_info = built.swipe_info;
            patch.swipe_id = built.swipe_id;     // 保持用户当前看的那一支不变
            addedSwipeIndex = built.index;
        }
        // ignored 是 Symbol 键：只能挂到当前会话的对象上（存档里存不住，第三方前端也是运行时标的）
        if (attrPlan.ignored != null) {
            try {
                const raw = msgs[0].raw;
                if (!raw.extra || typeof raw.extra !== 'object') raw.extra = {};
                if (attrPlan.ignored) raw.extra[IGNORE_SYMBOL_KEY] = true;
                else delete raw.extra[IGNORE_SYMBOL_KEY];
            } catch { /* 挂不上也不让整次写入失败 */ }
        }
        const writeContent = !(onlyHidden || onlyAttrs) && swipeAdd == null;
        if (writeContent || Object.keys(patch).length) {
            await setChatMessages([{ message_id: floor, message: writeContent ? newContent : null, patch }], { refresh: 'affected' });
        } else {
            // 只有运行时标记（ignored 是 Symbol，进不了 patch）变了：上面已经挂好了，
            // 这里只补发渲染事件，让前端脚本重算一次。别拿空 patch 去调 setChatMessages。
            await emitFloorRendered([floor]);
        }
        if (wantHidden != null) syncFloorHiddenDom(floor, wantHidden);
        // 加了新分支：让酒馆把左右切换箭头重新算一遍，不然界面上看不到新分支
        if (swipeAdd != null) {
            try {
                const ctx = getCtx();
                if (ctx.swipe && typeof ctx.swipe.refresh === 'function') ctx.swipe.refresh();
            } catch { /* 界面上没刷新也不影响数据 */ }
        }
        const bits = [];
        if (writeContent) bits.push('已写入正文');
        if (wantHidden != null) bits.push(wantHidden ? '已隐藏' : '已取消隐藏');
        if (attrPlan.applied.length) bits.push('已改属性 ' + attrPlan.applied.join('、'));
        if (attrPlan.ignored != null) bits.push(attrPlan.ignored ? '已标为不进提示词（仅本会话）' : '已取消不进提示词');
        if (swipeAdd != null) {
            bits.push('已新建第 ' + addedSwipeIndex + ' 个版本分支（共 ' + patch.swipes.length + ' 个，界面仍停在原来那一支）');
        }
        return (bits.length ? bits.join('；') : '没有改动') + ' ' + path
            + (attrPlan.skipped.length ? '。忽略了不认得的属性：' + attrPlan.skipped.join('、') : '');
    }
    if (parsed.kind === 'note') {
        const field = parsed.field || 'content';
        const raw = pack.content != null ? String(pack.content) : (pack.value != null ? String(pack.value) : '');
        requireRisk(args, ['作者注释', 'note', parsed.which, field], '改作者注释');
        return writeNoteSurface(parsed.which, field, raw, path);
    }
    /* 作者注释（聊天级）：当前聊天和别的聊天文件，同一套写法。
       当前聊天走内存 + 酒馆自己的落盘 + 同步界面那个输入框；
       别的聊天文件走 /api/chats/meta/patch（服务端留备份 + integrity 冲突检测）。 */
    if (parsed.kind === 'chat_note') {
        const field = parsed.field || 'content';
        const raw = pack.content != null ? String(pack.content) : (pack.value != null ? String(pack.value) : '');
        requireRisk(args, ['改聊天作者注释', 'note', field, parsed.file || parsed.character || '@current'], '改聊天作者注释');
        if (parsed.current) return writeNoteSurface('chat', field, raw, path);
        const value = normalizeNoteValue('chat', field, raw);
        const key = NOTE_CHAT_KEYS[field];
        const res = await patchChatFileMeta(parsed.character, parsed.file, key, value);
        if (res.unchanged) {
            return '没变：' + res.fileKey + ' 的作者注释 · ' + field + ' 已经是这个值。';
        }
        return '已写入 ' + path + '（' + res.fileKey + ' · ' + field + '，服务端已留备份）。正在酒馆中打开该文件的界面不会自动显示新值，直到切换或刷新。';
    }
    /* 写聊天元数据：**要 confirm_token**。这块是所有扩展共用的公共区（作者注释、
       变量、表格、别人的缓存都在里面），一次误写能把别人的数据一起带走。 */
    if (parsed.kind === 'chat_metadata') {
        const key = String(parsed.key || '').trim();
        if (!key) {
            throw new Error(parsed.current
                ? '要写哪个键？path 写成 chats/@current/metadata/<键>。先 library_ls chats/@current/metadata 看现有键。'
                : '要写哪个键？path 写成 chats/<角色>/<文件>/metadata/<键>。先 library_read 同一 path（不带键）看现有键。');
        }
        requireRisk(args, ['元数据', 'metadata', 'chat_metadata', key], '改聊天元数据');
        const raw = pack.content != null ? String(pack.content) : '';
        let value = raw;
        try { value = JSON.parse(raw); } catch { /* 不是 JSON 就按纯字符串写 */ }
        // 不是当前聊天：走服务端的 metadata patch（带 integrity，冲突就报错不硬写）。
        if (!parsed.current) {
            const res = await patchChatFileMeta(parsed.character, parsed.file, key, value);
            if (res.unchanged) return '元数据「' + key + '」已经是这个值：' + res.fileKey + '。';
            return '已写入 chats/' + res.ch.name + '/' + res.fileKey + '/metadata/' + key + '（服务端已留备份）。';
        }
        const ctx2 = getCtx();
        const bag = ctx2.chat_metadata || ctx2.chatMetadata;
        if (!bag || typeof bag !== 'object') throw new Error('取不到聊天元数据（chat_metadata 不可用），这次没写。');
        const before = readMetaKey(bag, key);
        // 下钻路径要逐层建容器，不然 chats/@current/metadata/a/b 会写到 undefined 上
        const segs = key.split('/').filter(Boolean);
        let cur = bag;
        for (let i = 0; i < segs.length - 1; i++) {
            const seg = segs[i];
            if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
            cur = cur[seg];
        }
        cur[segs[segs.length - 1]] = value;
        if (typeof ctx2.saveMetadataDebounced === 'function') ctx2.saveMetadataDebounced();
        else if (typeof ctx2.saveMetadata === 'function') await ctx2.saveMetadata();
        else throw new Error('saveMetadata 不可用。聊天元数据仅在内存中更新，刷新后会丢失。');
        pushUndo({
            action: 'library_write',
            kind: 'chat_metadata',
            path,
            key,
            before,
            after: value,
            expectedAfter: value,
        });
        return '已写入 chats/@current/metadata/' + key + '（已请求酒馆保存）。';
    }
    if (parsed.kind === 'regex_script' || parsed.kind === 'regex_scope') {
        requireRisk(args, ['正则', parsed.scope, parsed.id], '改正则');
        return writeRegex(parsed, pack, path);
    }
    if (parsed.kind === 'persona') {
        requireRisk(args, [parsed.avatar, 'persona'], '改 persona');
        const pu = ctx.powerUserSettings;
        if (!pu) throw new Error('powerUserSettings 不可用');
        const avatar = decodeURIComponent(parsed.avatar);
        if (!pu.persona_descriptions) pu.persona_descriptions = {};
        if (!pu.persona_descriptions[avatar]) pu.persona_descriptions[avatar] = {};
        const before = pu.persona_descriptions[avatar].description || '';
        const after = pack.content != null ? String(pack.content) : '';
        pu.persona_descriptions[avatar].description = after;
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        pushUndo({ action: 'library_write', kind: 'persona', path, avatar, before, after, expectedAfter: after });
        return '已写入 ' + path;
    }
    if (parsed.kind === 'binding') {
        return writeBinding(parsed.which, pack, path, args);
    }
    if (parsed.kind === 'css') {
        requireRisk(args, ['css', 'custom_css'], '改 custom_css');
        const pu = ctx.powerUserSettings;
        if (!pu) throw new Error('powerUserSettings 不可用，无法写 css/custom');
        const before = pu.custom_css || '';
        const after = pack.content != null ? String(pack.content) : '';
        pu.custom_css = after;
        applyCss(after);
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        pushUndo({ action: 'library_write', kind: 'css', path, before, after, expectedAfter: after });
        return '已写入 css/custom。';
    }
    if (parsed.kind === 'extension') {
        if (SECRET_KEY_RE.test(parsed.module) || parsed.module === 'secrets') throw new Error('禁止写 secrets');
        const viewHead = String(parsed.view || '').split('?')[0].split('/')[0].trim().toLowerCase();
        if (viewHead && viewHead !== 'settings') {
            throw new Error('library_write 只改 extensionSettings，不能写 extensions/' + parsed.module + '/' + parsed.view + '。');
        }
        requireRisk(args, [parsed.module, '扩展'], '改其他扩展设置');
        const settings = ctx.extensionSettings || {};
        const items = collectExtensions(ctx);
        const info = items.find((e) => namesEqual(e.name, parsed.module) || namesEqual(e.settingsKey, parsed.module));
        const settingsKey = resolveSettingsKey(ctx, parsed.module, info) || parsed.module;
        const before = cloneJson(settings[settingsKey]);
        let after = pack.content != null
            ? (typeof pack.content === 'string' ? JSON.parse(pack.content) : pack.content)
            : pack.value;
        after = stripSecrets(after);
        try {
            settings[settingsKey] = after;
            if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        } catch (e) {
            throw new Error('写失败：extension_settings[' + settingsKey + '] 可能在闭包/IndexedDB 里。用户在扩展页对应模块「' + parsed.module + '」。' + (e.message || ''));
        }
        pushUndo({ action: 'library_write', kind: 'extension', path, module: settingsKey, before, after, expectedAfter: after });
        return '已写入 ' + path + '。';
    }
    if (parsed.kind === 'ofai' || parsed.kind === 'ofai_key') {
        const key = parsed.key || 'settings';
        if (key === 'searchProviders') {
            const val = typeof pack.content === 'string' ? JSON.parse(pack.content) : (pack.value || pack.content);
            if (JSON.stringify(val).match(SECRET_KEY_RE) && !hasConfirm(args)) {
                requireRisk(args, ['searchProviders', 'apiKey'], '搜索源含密钥');
            }
            OFAI.settings.searchProviders = Array.isArray(val) ? val : [];
            // 不依赖 saveSettings 的返回值（它目前恒为 undefined，签名归 persist.js 管）。
            // 这里只判它真正的前提：没有 extensionSettings 就等于连内存都没写进去。
            // 落盘本身是防抖排期，返回文本不声称"已落盘"。
            if (!ctx.extensionSettings) throw new Error('extensionSettings 不可用，未写入 ofai/searchProviders。');
            saveSettings();
            return 'ofai/searchProviders 已更新，等待保存。';
        }
        if (key === 'scriptRuntimes') {
            const val = typeof pack.content === 'string' ? JSON.parse(pack.content) : (pack.value || pack.content);
            OFAI.settings.scriptRuntimes = Array.isArray(val) ? val : [];
            if (!ctx.extensionSettings) throw new Error('extensionSettings 不可用，未写入 ofai/scriptRuntimes。');
            saveSettings();
            return 'ofai/scriptRuntimes 已更新，等待保存。';
        }
        if (pack && typeof pack === 'object') {
            const skip = new Set(['resume']);
            const denied = [];
            Object.keys(pack).forEach((k) => {
                if (skip.has(k) || k === 'content' || k === 'path' || k === 'confirm_token') return;
                if (OFAI.settings[k] === undefined) return;
                // wsPolicyTemplate 是「以后新建工作区的出厂权限」。AI 改它 = 绕开
                // 「aiCanEditPolicy 默认关着」这条线，给自己将来的工作区放权，所以不给写。
                if (AI_SETTING_WRITE_DENY.has(k)) { denied.push(k); return; }
                OFAI.settings[k] = pack[k];
            });
            if (denied.length) {
                throw new Error('这几个设置不归 AI 改：' + denied.join(', ')
                    + '。它是权限的出厂默认，改它等于给自己放权；这份权限由用户控制，AI 不能自己开。');
            }
            if (!ctx.extensionSettings) throw new Error('extensionSettings 不可用，未写入 ofai 设置。');
            saveSettings();
            return 'ofai 设置已更新，等待保存。';
        }
        throw new Error('ofai/settings 不支持整体覆盖。写入 ofai/searchProviders 或 ofai/scriptRuntimes。');
    }
    if (parsed.kind === 'ws' || parsed.kind === 'workspace_files') {
        let wsId = 工具工作区(execOpts);
        if (parsed.kind === 'workspace_files') {
            const w = await findWorkspaceByName(parsed.wsName);
            if (!w) throw new Error('找不到工作区: ' + parsed.wsName);
            wsId = w.id;
        }
        const beforeRec = await readWorkspaceFile(wsId, parsed.filePath);
        const before = beforeRec && typeof beforeRec.text === 'string' ? beforeRec.text : '';
        // 撤销不能只记 rec.text：二进制文件的 text 不是字符串，旧记录把 before 记成 ''
        // 后，撤销会写回一个零字节文件还提示成功。这里在真正删除/覆盖之前保存原始字节。
        const beforeBinary = beforeRec ? await snapshotBinaryFile(beforeRec) : null;
        const beforeKind = beforeBinary ? 'binary' : 'text';
        const beforeExists = !!beforeRec;
        if (pack.delete === true) {
            const { deleteWorkspaceFile } = await import('./persist.js');
            // deleteWorkspaceFile 在"这条记录根本不存在"时走的是 return false（不抛错）。
            // 不读它就会变成：文件本来就没有，工具却回「已删除」，还往撤销栈压一条
            // deleted:true —— 撤销时会把一个幽灵文件"还原"出来。
            const gone = await deleteWorkspaceFile(wsId, parsed.filePath);
            if (!gone) {
                throw new Error('工作区没有这个文件，没有删除：' + path
                    + '（先 library_ls 看这个目录下到底有什么）。');
            }
            pushUndo({
                action: 'library_write', kind: 'ws_file', path, wsId, filePath: parsed.filePath,
                before, after: '', expectedAfter: '', deleted: true,
                beforeExists, beforeKind, ...(beforeBinary ? { beforeBinary } : {}),
            });
            return '已删除 ' + path;
        }
        const after = pack.content != null ? String(pack.content) : '';
        await writeWorkspaceFile(wsId, parsed.filePath, after, pack.mime);
        pushUndo({
            action: 'library_write', kind: 'ws_file', path, wsId, filePath: parsed.filePath,
            before, after, expectedAfter: after,
            beforeExists, beforeKind, ...(beforeBinary ? { beforeBinary } : {}),
        });
        try {
            const { refreshFileList } = await import('../ui/files.js');
            refreshFileList();
        } catch { /* ignore */ }
        return '（当前工作区文件，侧栏列表可见） ' + path + '（当前工作区文件，侧栏列表可见）';
    }
    return null;
}

/**
 * ws/ 的结构操作：建目录 / 删目录 / 改名移动 / 复制 / 看属性。
 *
 * 为什么单独一个入口，而不是塞进 library_write：library_write 的语义是"写这份对象的正文
 * 或属性"，它的 payload（content / key / enabled / attrs …）对建目录、删目录这些事一个字
 * 都对不上；混在一起只会让参数表越来越像猜谜。正文编辑仍然全部留在 library_write /
 * str_replace / insert，这里**只动结构**（一个字节的正文都不写）。
 *
 * 破坏性操作的约定**沿用现成那一套**（没有第二套）：
 *   · 删文件 = library_write delete=true 的既有语义 = 直接执行、默认自动应用区域为开、
 *     真正拦人的是撤销栈（surfacesWrite 会 pushUndo kind:'ws_file'）。
 *   · 删非空目录 = 跟 persist.deleteWorkspaceDir 的既有约定一样，**不传 recursive 一律拒绝**
 *     （返回 blocked 告诉模型少了什么），不默认递归。传了 recursive 才删，并且同样入撤销栈
 *     （一条整树快照）；不额外要求 confirm_token —— 因为既有的 ws 写/删路径（包括
 *     library_write delete=true 删文件）都不要求令牌，这里凭空多一道门就是第二套约定。
 *     真要大范围删的，提示词那条「敏感对齐」照旧管（先跟用户对齐再动手）。
 */
export async function wsOp(args = {}, execOpts = {}) {
    const op = String(args.op || '').trim().toLowerCase();
    const path = args.path;
    if (!op) throw new Error('ws_op 需要 op：mkdir / rmdir / mv / cp / stat。');    // 注意：下面所有校验都喂**原始入参**，绝不先过一遍 normalizeWsPath。
    // 这里踩过一次（测试台抓出来的）：normalizeWsPath 会把 `\` 折成 `/`、把前导 `/` 吃掉，
    // 先规整再校验 = `ws/a\b.txt` 和 `/etc/passwd` 都"变合法"了，校验形同虚设。
    // 去 ws/ 前缀这件事由 assertSafeWsXxxPath 自己在**原始串**上做。
    let wsId = 工具工作区(execOpts);
    if (args.workspace) {
        const w = await findWorkspaceByName(args.workspace);
        if (!w) throw new Error('找不到工作区: ' + args.workspace);
        wsId = w.id;
    }
    if (!wsId) throw new Error('没有当前工作区');
    const prefix = wsId === 工具工作区(execOpts) ? 'ws/' : ('workspaces/' + args.workspace + '/');

    // ── 「自动应用」那道门（plan §B1）─────────────────────────────────────────
    // 结构操作（建目录 / 删目录 / 改名移动 / 复制）原来**完全不看这道门、也不留撤销**，
    // 而内容写入（library_write）在同一种情况下会挂起等用户确认。
    // 为什么必须一致：工作区里**往往放着用户在意的东西**，不只是 AI 自己的草稿。
    // "删一个目录"和"把一条对话改名"这两件事，用户该有机会说"不"。
    //
    // 范围只包括**会改动东西**的四类；`stat` 是只读的，不拦。
    // 挂起的形状与 library_write 一致（`pending:true` + 重放所需的 attrs），
    // 所以应用/丢弃走的是同一套界面与重放路径（重放那条在 edits.js 的 applyPendingEdit 里）。
    if (op !== 'stat' && !args.force && !args.force_apply && !args.autoApply && !args.auto_apply) {
        const { shouldAutoApplyTarget, pendingWriteHint } = await import('./apply-policy.js');
        const targetPath = (op === 'mkdir' || op === 'rmdir') ? path : (path || args.from);
        const pTarget = assertSafeWsDirPath(targetPath) || assertSafeWsFilePath(targetPath);
        const target = prefix + (pTarget || '');
        if (target !== prefix && !shouldAutoApplyTarget(target)) {
            // 形状必须**能被 tools.js 的 ws_op 分支认出来**（它 `JSON.parse` 之后看 `pending === true`），
            // 所以这里直接返回一个普通对象序列化，不用 formatJson（那会再包一层）。
            return JSON.stringify({
                ok: false,
                pending: true,
                op,
                path: target,
                reason: pendingWriteHint(target),
            }, null, 2);
        }
    }

    if (op === 'mkdir') {
        const p = assertSafeWsDirPath(path);
        if (!p) throw new Error('目录名为空（不能建根目录，它本来就在）。');
        const r = await createWorkspaceDir(wsId, p);
        refreshFileListQuiet();
        return formatJson({
            ok: true, op, path: prefix + p, created: p, parents: true,
            type: 'dir', dirs: r.dirs.length,
            note: '父目录会自动补齐。目录记录挂在工作区上，跟着账号同步走。',
        });
    }

    if (op === 'rmdir') {
        const p = assertSafeWsDirPath(path);
        if (!p) throw new Error('目录名为空（不能删工作区根目录）。');
        const recursive = args.recursive === true;
        const all = await listWorkspaceFiles(wsId);
        const insidePaths = all.map((f) => normalizeWsPath(f.path))
            .filter((fp) => fp === p || fp.startsWith(p + '/'));
        const dirsBefore = (await listWorkspaceDirs(wsId)).dirs.filter((d) => d === p || d.startsWith(p + '/'));
        // 目录本身不存在就如实报错。deleteWorkspaceDir 对不存在的路径是**幂等成功**（界面上的
        // "删这个目录"重入时正好需要那样），但工具这条路上"删了个不存在的东西还报 ok"
        // 会让模型以为自己的路径写对了 —— 那种错它会一直带着走。
        if (!dirsBefore.length && !insidePaths.length) {
        throw new Error('找不到目录 ws/' + p + '。');
        }
        // 快照必须在删之前读：deleteWorkspaceDir 会把文件记录一起删掉，删完再读只能读到空。
        const snap = [];
        for (const fp of insidePaths) {
            // eslint-disable-next-line no-await-in-loop
            const rec = await readWorkspaceFile(wsId, fp);
            snap.push({ path: fp, text: rec && typeof rec.text === 'string' ? rec.text : '' });
        }
        const { deleteWorkspaceDir } = await import('./persist.js');
        const r = await deleteWorkspaceDir(wsId, p, { recursive });
        if (r.blocked) {
            return formatJson({
                ok: false, blocked: true, op, path: prefix + p,
                files: r.files, dirs: r.dirs,
                reason: '目录不是空的（' + r.files + ' 个文件在 ws/' + p + ' 下面）。',
                requiredParam: 'recursive=true',
            });
        }
        pushUndo({
            action: 'ws_op', kind: 'ws_dir', path: prefix + p, wsId, dirPath: p,
            before: snap, after: [], expectedAfter: [], deletedDirs: dirsBefore,
        });
        refreshFileListQuiet();
        return formatJson({
            ok: true, op, path: prefix + p, removedDirs: dirsBefore.length,
            removedFiles: r.files, removed: snap.map((s) => prefix + s.path),
            note: '可撤销（撤销会把文件内容和目录记录一起还原，含空子目录）。',
        });
    }

    if (op === 'mv') {
        const to = args.to != null ? args.to : args.dest;
        if (to == null || String(to).trim() === '') throw new Error('mv 需要 to（新路径）。');
        const overwrite = args.overwrite === true;
        const from = assertSafeWsDirPath(path);
        if (!from) throw new Error('源路径为空。');
        // 动手之前先看清楚两件事（都在**正向操作之前**读，改完就问不出来了）：
        //   ① 会不会真的盖掉一个已经存在的文件（那是丢正文）；
        //   ② 目标位置原本是不是就有东西（那是"并进一个已经存在的目录"）。
        // 两件事都让"反向改名"不再是这一次移动的忠实还原，所以都不能入撤销栈 ——
        // 撤销栈里放一条撤不回来的记录，就是"说能撤其实撤不回"。
        const pre = await mvPrecheck(wsId, from, to);
        const r = await renameWorkspacePath(wsId, path, to, { overwrite });
        refreshFileListQuiet();
        if (pre.clobbered.length) {
            // 覆盖 = 真丢数据。被盖掉的那份正文在撤销里回不来（撤销存的是路径，不是正文），
            // 所以这一笔**不入撤销栈**，并在返回里如实说清。
            return formatJson({
                ok: true, op, type: r.type, from: prefix + from, to: r.to,
                files: r.files, overwritten: pre.clobbered.length, undoable: false,
                overwrittenPaths: pre.clobbered.map((p) => 'ws/' + p),
                note: '已改名/移动并覆盖了已存在的路径；被覆盖的内容无法撤销。',
            });
        }
        if (pre.occupied.length || pre.newAncestors.length) {
            const bits = [];
            if (pre.occupied.length) bits.push('目标那头原本就有内容（' + pathList(pre.occupied) + '）');
            if (pre.newAncestors.length) bits.push('目标的上级目录原本不存在、正向操作会顺手新建（' + pathList(pre.newAncestors) + '）');
            return formatJson({
                ok: true, op, type: r.type, from: prefix + from, to: r.to,
                files: r.files, overwritten: 0, undoable: false,
                occupiedPaths: pre.occupied.map((p) => 'ws/' + p),
                note: '已改名/移动，但这一步不进撤销栈：' + bits.join('；') + '。',
            });
        }
        pushUndo({
            action: 'ws_op', kind: 'ws_move', path: prefix + from, wsId,
            fromRaw: path, toRaw: to, type: r.type,
        });
        return formatJson({
            ok: true, op, type: r.type, from: prefix + from, to: r.to,
            files: r.files, overwritten: 0, undoable: true,
            note: r.type === 'dir'
                ? '整目录连带子文件路径一起改，不是只改目录名。可撤销：撤销把整棵子树（含空目录记录）改回 ws/' + from + '。'
                : '文件路径已改。可撤销：撤销把路径改回 ws/' + from + '。',
        });
    }

    if (op === 'cp') {
        const to = args.to != null ? args.to : args.dest;
        if (to == null || String(to).trim() === '') throw new Error('cp 需要 to（目标路径）。');
        const overwrite = args.overwrite === true;
        const from = assertSafeWsDirPath(path);
        if (!from) throw new Error('源路径为空。');
        // cp **不进撤销栈**（判断见返回文案）：干净的复制是纯增加，撤销它等于删掉副本，
        // 用 library_write delete=true 就能做，不值得占一笔撤销额度（额度只有 200 笔，
        // 用完会把真的正文编辑挤出去）。
        // 但"覆盖"是另一回事：被盖掉的正文同样回不来，所以也要先算清楚，
        // 算到了就在返回里如实说 —— 不能让它长得像一次纯增加的复制。
        const clobbered = overwrite ? await clobberTargetsOf(wsId, from, to) : [];
        const r = await copyWorkspacePath(wsId, path, to, { overwrite });
        refreshFileListQuiet();
        if (clobbered.length) {
            return formatJson({
                ok: true, op, type: r.type, from: prefix + from, to: r.to,
                files: r.files, dirs: r.dirs, bytes: r.bytes,
                overwritten: clobbered.length, undoable: false,
                overwrittenPaths: clobbered.map((p) => 'ws/' + p),
                note: '已复制并覆盖了已存在的路径；覆盖无法撤销。',
            });
        }
        return formatJson({
            ok: true, op, type: r.type, from: prefix + from, to: r.to,
            files: r.files, dirs: r.dirs, bytes: r.bytes,
            note: r.type === 'dir' ? '整目录复制（含空目录），两边的正文互相独立。' : '正文已复制成两份，改一边不影响另一边。',
        });
    }

    if (op === 'stat') {
        const r = await statWorkspacePath(wsId, path);
        const out = { ...r };
        // 非当前工作区时把 ws/ 前缀换成 workspaces/<名>/，读起来才对得上手上的 path
        if (prefix !== 'ws/') out.path = prefix + String(r.path || '').replace(/^ws\//, '');
        return formatJson({
            ...out,
            note: r.type === 'file'
                ? 'chars 是字符数（存储记录里的 size 也是这个），bytes 是 UTF-8 实际占的字节。lines 按换行数出来，和 library_read 的行号一致。'
                : 'files / dirs 是这一层**往下的合计**（含子目录里的文件），不是直系数量。explicit=true 表示它在工作区记录（workspace.dirs）里有显式记录 —— 空目录只有靠这个才存在。',
        });
    }

    throw new Error('ws_op 不认识 op=' + op + '。mkdir（建目录）/ rmdir（删目录）/ mv（改名或移动）/ cp（复制）/ stat（看属性）。');
}

/** 把一串相对路径写成给模型的短清单（最多列 3 条，剩下的报个数）。 */
function pathList(paths) {
    const list = (paths || []).map((p) => 'ws/' + p);
    return list.slice(0, 3).join('、') + (list.length > 3 ? ' 等 ' + list.length + ' 个' : '');
}

/** 目标位置是不是在源的里面（那种移动 persist 会直接拒，这里也不用算）。 */
function isUnderPath(p, root) {
    return !!root && (p === root || p.startsWith(root + '/'));
}

/**
 * mv 之前先算三件事（都必须在**正向操作之前**读，改完就问不出来了）：
 *   · clobbered —— 带 overwrite 时，真的会被盖掉的**外部**文件（不属于被搬那棵树的）。
 *     口径和 persist.renameWorkspaceDir 里那段 external 判定一致：只有落在"搬过去之后
 *     的目标位置"上的外部文件才会被盖（同一个目录里别的文件不受影响）。
 *   · occupied —— 目标位置原本就有的东西（文件 + 目录记录）。哪怕一个字节都没被盖，
 *     "反向改名"也会把整个目标路径改名回去，等于把原本就在那里的东西一起带走。
 *   · newAncestors —— 目标的上级目录里，现在还不存在的那些。整目录改名会顺手把它们
 *     建成**显式目录记录**（persist.renameWorkspaceDir 的 need），而反向改名没有把
 *     目录记录摘掉的入口，那些空壳会留在原地 —— 也算还原不忠实。
 *
 * 为什么要算：撤销栈还原得了"路径"，还原不了被盖掉的正文，也还原不了"哪几条是这次搬的"。
 * 算清楚才能在返回文案里如实说"这一步不可撤销"，而不是留一条撤销不回来的假记录。
 */
async function mvPrecheck(wsId, from, to) {
    const out = { clobbered: [], occupied: [], newAncestors: [] };
    const toN = assertSafeWsDirPath(to);
    if (!toN || toN === from || isUnderPath(toN, from)) return out;
    const files = (await listWorkspaceFiles(wsId)).map((f) => normalizeWsPath(f.path));
    const dirs = (await listWorkspaceDirs(wsId)).dirs;
    const destFiles = files.filter((p) => isUnderPath(p, toN));
    const destDirs = dirs.filter((d) => isUnderPath(d, toN));
    if (dirs.includes(from)) {
        const movingTo = new Set(files.filter((p) => isUnderPath(p, from)).map((p) => toN + p.slice(from.length)));
        out.clobbered = destFiles.filter((p) => movingTo.has(p));
        out.occupied = [...new Set([...destFiles, ...destDirs])];
        const segs = toN.split('/');
        for (let i = 1; i < segs.length; i++) {
            const a = segs.slice(0, i).join('/');
            if (!dirs.includes(a)) out.newAncestors.push(a);
        }
    } else {
        // 源是文件：只改一条记录的路径，不新建目录记录，所以只有"目标就是同一个文件"才算占位。
        out.clobbered = destFiles.includes(toN) ? [toN] : [];
        out.occupied = out.clobbered.slice();
    }
    return out;
}

/** 同上，但只关心"会被盖掉的外部文件"（cp 用；cp 是纯增加，除了覆盖没有别的副作用）。 */
async function clobberTargetsOf(wsId, from, to) {
    return (await mvPrecheck(wsId, from, to)).clobbered;
}

/** 文件列表刷新是界面层的事，拿不到就算了 —— 数据已经落盘，刷新只是让用户早点看见。 */
function refreshFileListQuiet() {
    try {
        import('../ui/files.js').then((m) => m.refreshFileList?.()).catch(() => {});
    } catch { /* ignore */ }
}

/** 可写回去的属性白名单之外的"扩展自造字段"：extra 里那些不在已知清单里的键。
 *  类型定义是 BaseMessageExtra & Record<string, any> —— 扩展可以随便加，你的聊天里就有
 *  bookmark_link、luker_generation_id 这种。读要给出来，写不能抹掉（我们一律深合并）。 */
const KNOWN_EXTRA_KEYS = new Set([
    'api', 'model', 'type', 'gen_id', 'bias', 'uses_system_ui', 'memory', 'display_text',
    'reasoning_display_text', 'tool_invocations', 'title', 'isSmallSys', 'token_count', 'swipeable',
    'overswipe_behavior', 'files', 'file', 'inline_image', 'media_display', 'media_index', 'media',
    'image', 'video', 'image_swipes', 'append_title', 'generationType', 'negative',
    'reasoning', 'reasoning_blocks', 'reasoning_details', 'reasoning_duration', 'reasoning_signature',
    'reasoning_type', 'fileLength', 'var_ops', 'time_to_first_token',
]);

/** extra 里"清单外"的键：酒保原来根本看不见它们。列出来（长值截断），只读不改。 */
function extraOthers(msg) {
    const extra = msg && msg.raw && msg.raw.extra;
    if (!extra || typeof extra !== 'object') return null;
    const out = {};
    let n = 0;
    Object.keys(extra).forEach((k) => {
        if (KNOWN_EXTRA_KEYS.has(k)) return;
        const v = extra[k];
        const t = typeof v;
        if (v == null || t === 'function' || t === 'symbol') return;
        out[k] = (t === 'string') ? clip(v, 200) : (t === 'object' ? clip(JSON.stringify(v), 200) : v);
        n++;
    });
    return n ? out : null;
}

/** 读多版本分支。opts.swipe：'all' 列全部；数字读第 N 支；不给就还是当前分支。 */
function readSwipeVariant(msg, opts) {
    const raw = (msg && msg.raw) || {};
    const want = opts && opts.swipe != null ? String(opts.swipe).trim().toLowerCase() : '';
    if (!want) return {};
    const list = Array.isArray(raw.swipes) ? raw.swipes : null;
    const cur = typeof raw.swipe_id === 'number' ? raw.swipe_id : 0;
    if (!list || list.length <= 1) {
        return { swipeNote: '这一楼只有 1 个版本（没有可切换的分支），swipe 参数无效。' };
    }
    if (want === 'all' || want === '*') {
        const cap = 1500;
        const max = 12;
        const items = list.slice(0, max).map((t, i) => ({
            i,
            current: i === cur,
            chars: String(t || '').length,
            text: clip(String(t || ''), cap),
        }));
        return {
            swipesAll: items,
            swipeCount: list.length,
            swipeNote: '共 ' + list.length + ' 个版本分支' + (list.length > max ? '（这里只列前 ' + max + ' 个）' : '')
                + '；当前界面显示第 ' + cur + ' 个，版本列表读取未切换界面。',
        };
    }
    const idx = parseInt(want, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) {
        throw new Error('分支号超出范围：这一楼共 ' + list.length + ' 个分支（从 0 数）。');
    }
    return {
        content: String(list[idx] || ''),
        swipeIndex: idx,
        swipeIsCurrent: idx === cur,
        swipeNote: '读到的是第 ' + idx + ' 个版本分支（当前界面显示的是第 ' + cur + ' 个，没有替你切换）。',
    };
}

/** 这一楼是不是被隐藏了。酒馆的 /hide 就是把它标成 is_system=true（见 chats.js hideChatMessageRange）。 */
function floorHidden(msg) {
    return !!(msg && msg.raw && msg.raw.is_system);
}

/**
 * 楼层的其余属性，**只列"非默认"的那些**（按需给，正常楼层一个字段都不多）。
 * 字段名对着 fork 的 global.d.ts（ChatMessage / BaseMessageExtra），不是猜的：
 *   swipes/swipe_id、force_avatar、original_avatar、title、gen_started/gen_finished
 *   extra: api、model、type、bias、uses_system_ui、memory、display_text、isSmallSys、token_count、
 *          swipeable、overswipe_behavior、files、inline_image、media、reasoning*、tool_invocations
 *   extra[Symbol.for('ignore')]：第三方前端用它把这一楼排除出酒馆提示词（跑在运行时，不进存档）
 */
function floorAttrs(msg) {
    const raw = (msg && msg.raw) || {};
    const extra = raw.extra && typeof raw.extra === 'object' ? raw.extra : {};
    const out = {};
    if (Array.isArray(raw.swipes) && raw.swipes.length > 1) {
        out.swipes = raw.swipes.length;
        out.swipeId = typeof raw.swipe_id === 'number' ? raw.swipe_id : 0;
        out.swipeHint = '这一楼有 ' + raw.swipes.length + ' 个版本分支，读到的正文来自第 ' + out.swipeId + ' 个；改正文只影响这一分支。';
    }
    // 显示用正文可能挂在当前分支自己的附加信息里（swipe_info[swipe_id].extra），
    // 界面上渲染时酒馆会把那一份搬到顶层，所以两处都要看。
    const curInfo = Array.isArray(raw.swipe_info) && typeof raw.swipe_id === 'number' ? raw.swipe_info[raw.swipe_id] : null;
    const dt = (typeof extra.display_text === 'string' && extra.display_text)
        || (curInfo && curInfo.extra && typeof curInfo.extra.display_text === 'string' && curInfo.extra.display_text)
        || '';
    if (dt && dt !== raw.mes) {
        out.displayText = true;
        out.displayTextHint = '界面显示的是 extra.display_text，与提示词使用的 mes 正文不同。';
    }
    if (extra[IGNORE_SYMBOL_KEY] === true) {
        out.ignored = true;
        out.ignoredHint = '第三方前端把这一楼标成"排除出酒馆提示词"（extra[Symbol.for(\'ignore\')]，只在运行时有效，不进存档）。';
    }
    if (extra.isSmallSys) out.smallSys = true;
    if (extra.swipeable === false) out.swipeable = false;
    if (extra.inline_image === false) out.inlineImage = false;
    if (extra.bias) out.bias = clip(String(extra.bias), 160);
    const title = extra.title || raw.title;
    if (title) out.title = String(title);
    if (extra.model) out.model = String(extra.model);
    if (extra.api) out.api = String(extra.api);
    if (extra.type) out.type = String(extra.type);
    if (typeof extra.token_count === 'number') out.tokenCount = extra.token_count;
    if (extra.memory) out.memory = true;
    if (extra.reasoning) out.reasoning = true;
    if (Array.isArray(extra.media) && extra.media.length) out.media = extra.media.length;
    if (Array.isArray(extra.files) && extra.files.length) out.files = extra.files.length;
    if (Array.isArray(extra.tool_invocations) && extra.tool_invocations.length) out.toolInvocations = extra.tool_invocations.length;
    if (extra.overswipe_behavior) out.overswipe = String(extra.overswipe_behavior);
    if (raw.force_avatar) out.forceAvatar = String(raw.force_avatar);
    if (raw.original_avatar) out.originalAvatar = String(raw.original_avatar);
    if (raw.gen_started || raw.gen_finished) out.generated = true;
    // 扩展自造的字段也给它看（原来完全看不见）
    const others = extraOthers(msg);
    if (others) {
        out.extraOthers = others;
    }
    return out;
}

/** extra[Symbol.for('ignore')]：第三方前端（酒馆助手那类）用它把楼层排除出提示词。
 *  它在存档里不存在（Symbol 不能进 JSON），所以只能按当前会话读/写。 */
const IGNORE_SYMBOL_KEY = (() => {
    try { return Symbol.for('ignore'); } catch { return '__ignore__'; }
})();
function isIgnoredNow(msg) {
    const extra = msg && msg.raw && msg.raw.extra;
    return !!(extra && extra[IGNORE_SYMBOL_KEY] === true);
}

/** 可以写回去的属性白名单。不在名单里的不给写（swipes/swipe_id/media/files 这些
 *  一不小心就会把楼搞坏，或者本来该由用户的界面操作来定）。 */
const FLOOR_TOP_ATTRS = ['name', 'force_avatar', 'original_avatar', 'title'];
const FLOOR_EXTRA_ATTRS = ['bias', 'title', 'model', 'api', 'inline_image', 'display_text', 'swipeable', 'overswipe_behavior', 'isSmallSys'];

/** 把 AI 给的 attrs 变成一个安全的 patch。返回 { patch, extraPatch, ignored, applied } */
function buildFloorAttrPatch(attrs, msg) {
    const src = attrs && typeof attrs === 'object' ? attrs : {};
    const patch = {};
    const extraPatch = {};
    const applied = [];
    const skipped = [];
    Object.keys(src).forEach((k) => {
        if (k === 'ignored') return;                       // 单独特判（Symbol，进不了 JSON patch）
        // attrs.extra：整包写扩展自造字段（深合并，不动原有键）。扩展能往楼层加任意字段，
        // 所以这里不设白名单 —— 但必须显式放进 extra 这个子对象里，免得误伤顶层字段。
        if (k === 'extra') {
            const sub = src.extra && typeof src.extra === 'object' ? src.extra : {};
            Object.keys(sub).forEach((kk) => {
                if (kk === 'ignored') return;
                extraPatch[kk] = sub[kk];
                applied.push('extra.' + kk);
            });
            return;
        }
        if (FLOOR_TOP_ATTRS.includes(k)) {
            patch[k] = src[k] === null ? '' : String(src[k]);
            applied.push(k);
            return;
        }
        if (FLOOR_EXTRA_ATTRS.includes(k)) {
            extraPatch[k] = src[k];
            applied.push('extra.' + k);
            return;
        }
        skipped.push(k);
    });
    let extra = null;
    if (Object.keys(extraPatch).length) {
        const before = (msg && msg.raw && msg.raw.extra && typeof msg.raw.extra === 'object') ? msg.raw.extra : {};
        extra = { ...before, ...extraPatch };
    }
    return { patch, extra, ignored: src.ignored === true ? true : (src.ignored === false ? false : null), applied, skipped };
}

/** 新建一个版本分支（追加，不切换用户当前显示的那一支）。 */
function buildSwipeAdd(msg, text) {
    const raw = (msg && msg.raw) || {};
    const list = Array.isArray(raw.swipes) ? raw.swipes.slice() : [String(raw.mes ?? '')];
    const id = typeof raw.swipe_id === 'number' ? raw.swipe_id : 0;
    const info = Array.isArray(raw.swipe_info) ? raw.swipe_info.slice() : [];
    while (info.length < list.length) info.push({ extra: {} });
    list.push(String(text));
    info.push({ extra: {} });          // 新分支是我们手写的，没有生成信息，留空最诚实
    return { swipes: list, swipe_info: info, swipe_id: Math.min(Math.max(0, id), list.length - 1), index: list.length - 1 };
}

/** 隐藏/取消隐藏之后，把界面上的 is_system 属性也同步过去 —— 酒馆自己的 /hide 也是这么做的，
 *  不同步的话数据改了、界面看着没变，用户会以为没生效。 */
function syncFloorHiddenDom(floor, hidden) {
    try {
        const el = document.querySelector('.mes[mesid="' + Number(floor) + '"]');
        if (el) el.setAttribute('is_system', String(!!hidden));
    } catch { /* 拿不到 DOM 就算了，数据是对的 */ }
}

function floorAnchor(msg) {
    const raw = msg?.raw || {};
    return {
        swipe_id: raw.swipe_id,
        send_date: raw.send_date,
        fingerprint: String(msg.message || '').slice(0, 80),
    };
}

async function writeCharacterField(chid, field, after, before, path) {
    const ctx = getCtx();
    const caps = getCapabilities();
    pushUndo({
        action: 'library_write', kind: 'character_field', path, chid, field, before, after, expectedAfter: after,
    });
    if (typeof ctx.updateCharacterData === 'function') {
        // 有些平台以"返回 false / 0"表示没写成功而不抛错；不读返回值就会把失败报成「已写入」。
        const wrote = await ctx.updateCharacterData(chid, { [field]: after });
        if (wrote === false) {
            throw new Error('酒馆的 updateCharacterData 返回 false，角色卡 ' + path + ' 未写入。');
        }
        return;
    }
    if (!caps.characterWrite) {
        const ch = ctx.characters?.[chid];
        if (ch) {
            if (!ch.data) ch.data = {};
            ch.data[field] = after;
        }
        const fd = new FormData();
        const d = ch?.data || ch || {};
        fd.set('avatar_url', String(ch?.avatar || ''));
        fd.set('ch_name', String(d.name || ch?.name || ''));
        CHAR_FIELDS.forEach((f) => fd.set(f, String(f === field ? after : (d[f] ?? ''))));
        const headers = { ...(typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}) };
        delete headers['Content-Type'];
        delete headers['content-type'];
        const res = await fetch('/api/characters/edit', { method: 'POST', headers, body: fd });
        if (!res.ok) throw new Error('角色写入失败 HTTP ' + res.status + '（可能需要管理员 / 云端只读）。数据也许只改了内存。');
        return;
    }
    throw new Error('没有 updateCharacterData / 角色编辑 API，无法写卡。');
}

/* ── 聊天元数据（chat_metadata）─────────────────────────────────────────
   为什么要有这几个小函数：有一整类扩展**不把数据放在 extensionSettings**，
   而是挂在当前聊天的 chat_metadata 上（键名各家自己定）。
   以前没有正式 path，模型只能去扫 window / indexedDB 才摸得到，等于每次"破门而入"。
   现在 chats/@current/metadata 是它在这棵树里的正当位置：
   ls 看有哪些键、read 看某个键、write（要 confirm_token）改某个键。 */
function currentChatMetadata() {
    const ctx = getCtx();
    const bag = ctx.chat_metadata || ctx.chatMetadata || {};
    return (bag && typeof bag === 'object') ? bag : {};
}

/** 支持 a/b/c 这种下钻；取不到返回 undefined。 */
function readMetaKey(bag, key) {
    const path = String(key || '').split('/').filter(Boolean);
    let cur = bag;
    for (const seg of path) {
        if (cur == null || typeof cur !== 'object') return undefined;
        if (!(seg in cur)) return undefined;
        cur = cur[seg];
    }
    return cur;
}

function sizeOfMetaValue(v) {
    if (v == null) return 0;
    if (typeof v === 'string') return v.length;
    try { return JSON.stringify(v).length; } catch { return 0; }
}

function previewMetaValue(v) {
    const text = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
    const one = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return one.length > 90 ? one.slice(0, 90) + '…' : one;
}

/** ls 用的清单：键按体积从大到小，带类型/字节数/预览。 */
function chatMetadataListing() {
    const bag = currentChatMetadata();
    const keys = Object.keys(bag);
    keys.sort((a, b) => sizeOfMetaValue(bag[b]) - sizeOfMetaValue(bag[a]));
    return {
        type: 'dir',
        path: 'chats/@current/metadata/',
        count: keys.length,
        note: '当前聊天的 chat_metadata 键列表；键名由各扩展自己定义，这里不解释语义。',
        children: keys.map((k) => {
            const v = bag[k];
            return {
                path: 'chats/@current/metadata/' + k,
                type: 'file',
                key: k,
                valueType: Array.isArray(v) ? 'array' : (v && typeof v === 'object' ? 'object' : typeof v),
                bytes: sizeOfMetaValue(v),
                preview: previewMetaValue(v),
            };
        }),
    };
}

/* ── 聊天文件那一层（任何一份聊天文件，不只是当前这份）──────────────────────
   酒馆把这些东西放在聊天文件**第一行的头**里（chat_metadata）：作者注释、
   插入频率、插入深度、各扩展挂的键。以前酒保只有 `chats/@current/metadata`
   一条入口，于是"其他聊天文件"就只剩楼层可读 —— 明明同一个文件里、同一个
   结构，换个文件就读不到。这里把"取哪个文件的头"和"谁能读它"分开：
   文件由路径决定，能不能读写与"是不是当前聊天"无关。
   读：POST /api/chats/get  → [header, ...body]（header.chat_metadata，含 integrity）
   写：Luker 的 POST /api/chats/meta/patch 只动元数据；官方没有这条路由，但官方 POST /api/chats/save
       明确接受 avatar_url + file_name + 完整 chat 快照，同样走服务端备份和 integrity 校验。
       官方后备只在扩展的局部变量里改目标文件快照，不切换当前聊天、不改任何全局变量。 */

/** 酒馆作者注释的 7 个插入位置（chat_metadata.note_position 存的是这个字符串）。 */
const NOTE_POSITIONS = {
    '0': '角色定义之前', '1': '角色定义之后', '2': '作者注释之前', '3': '作者注释之后',
    '4': '@指定深度', '5': '示例消息之前', '6': '示例消息之后',
};

function notePositionName(v) {
    const key = String(v == null ? '' : v).trim();
    return NOTE_POSITIONS[key] || '';
}

/** 允许用户/AI 写 "4"、"@指定深度"、"作者注释之前" 这几种写法，统一成酒馆存的那个数字串。 */
function notePositionValue(input) {
    const raw = String(input == null ? '' : input).trim();
    if (raw === '') return '';
    if (/^[0-6]$/.test(raw)) return raw;
    const hit = Object.keys(NOTE_POSITIONS).find((k) => NOTE_POSITIONS[k] === raw);
    if (hit) return hit;
    throw new Error('作者注释位置只能是 0-6，或这七个名字之一：'
        + Object.keys(NOTE_POSITIONS).map((k) => k + '=' + NOTE_POSITIONS[k]).join(' / ')
        + '。收到的是「' + raw + '」。');
}

function noteIntervalValue(input) {
    const raw = String(input == null ? '' : input).trim();
    if (raw === '' || raw === '(默认)' || raw === '默认') return '';
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1 || n > 999) {
        throw new Error('作者注释插入频率要正整数（每几楼插一次），收到的是「' + raw + '」。');
    }
    return String(n);
}

function currentCharacterOrThrow(character) {
    const ctx = getCtx();
    if (character) {
        const { ch } = findCharacter(character);
        if (!ch) throw new Error('找不到角色「' + character + '」。library_ls characters/ 看有哪些。');
        return ch;
    }
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (!ch) throw new Error('没有当前角色。要么先打开一个角色，要么把角色名写进路径。');
    return ch;
}

/**
 * 读一份聊天文件的头（不走"必须切过去"那条路）。
 * 返回 { ch, fileKey, meta, integrity, lines }。
 */
async function readChatFileMeta(character, file) {
    const ctx = getCtx();
    const ch = currentCharacterOrThrow(character);
    const fileKey = String(file || '').replace(/\.jsonl$/i, '').trim();
    if (!fileKey) throw new Error('路径里缺聊天文件名。library_ls chats/' + ch.name + '/ 看有哪些文件。');
    const response = await fetch('/api/chats/get', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        cache: 'no-cache',
        body: JSON.stringify({ ch_name: ch.name, file_name: fileKey, avatar_url: ch.avatar }),
    });
    if (!response.ok) throw new Error('读不了聊天文件 ' + fileKey + '（HTTP ' + response.status + '）。');
    const data = await response.json();
    if (!Array.isArray(data) || !data.length) {
        throw new Error('不存在或没有内容（ ' + fileKey + ' 不存在或没有内容（' + ch.name + '）。'
            + 'library_ls chats/' + ch.name + '/ 看现有文件。');
    }
    const header = data[0] && typeof data[0] === 'object' ? data[0] : {};
    const meta = header.chat_metadata && typeof header.chat_metadata === 'object' ? header.chat_metadata : {};
    const integrity = typeof meta.integrity === 'string' ? meta.integrity : '';
    return { ch, fileKey, meta, integrity, header, lines: data };
}

/**
 * 往一份聊天文件的 chat_metadata 里写一个键（JSON Patch）。
 * 用于**不是当前聊天**的那些文件；当前聊天走内存 + saveMetadata，
 * 免得两条路抢同一个文件。
 */
function sameMetaValue(a, b) {
    if (Object.is(a, b)) return true;
    if (a == null || b == null) return String(a ?? '') === String(b ?? '');
    if (typeof a === 'object' || typeof b === 'object') {
        try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
    }
    return String(a) === String(b);
}

/** 按 a/b/c 只换目标分支，其余元数据对象保持原值；返回新对象，不改原始快照。 */
function setMetaKey(bag, key, value) {
    const path = String(key || '').split('/').filter(Boolean);
    if (!path.length) throw new Error('元数据键为空，不能写入。');
    const root = Array.isArray(bag) ? bag.slice() : { ...(bag && typeof bag === 'object' ? bag : {}) };
    let cur = root;
    for (let i = 0; i < path.length; i++) {
        const seg = path[i];
        const next = i === path.length - 1
            ? value
            : (() => {
                const old = cur[seg];
                return Array.isArray(old) ? old.slice() : (old && typeof old === 'object' ? { ...old } : {});
            })();
        // defineProperty 而非普通赋值：__proto__ 等键也只能成为自己的数据属性，不能改对象原型。
        Object.defineProperty(cur, seg, { value: next, enumerable: true, writable: true, configurable: true });
        if (i < path.length - 1) cur = next;
    }
    return root;
}

/**
 * 官方没有 metadata/patch 时的后备：读整份目标文件的局部快照 → 只改 header.chat_metadata 一个键 → 用官方
 * /api/chats/save 明确指定 avatar_url/file_name 保存整份快照。当前打开聊天的全局变量、DOM、滚动都不动。
 * 保存前再读一次目标防止盖掉期间别人写入；保存后读回核对目标键和所有楼层未变。不传 force，保留官方完整性检查。
 */
async function saveWholeChatMetaSnapshot(snapshot, key, value) {
    const { ch, fileKey, meta, header, lines } = snapshot;
    const ctx = getCtx();
    const nextMeta = setMetaKey(meta, key, value);
    const nextLines = lines.slice();
    nextLines[0] = { ...header, chat_metadata: nextMeta };

    // 缩小检查与提交之间的竞态窗口。官方完整性令牌是同一份文件的身份，不是内容版本；
    // 因此这里必须自己先对目标再读一次，发现变化就拒绝，不能依赖 save 的 force/integrity 代替。
    const latest = await readChatFileMeta(ch.name, fileKey);
    if (JSON.stringify(latest.lines) !== JSON.stringify(lines)) {
        throw new Error('目标聊天文件在准备写入期间已被其他操作修改，本次未写入：' + fileKey);
    }

    let response;
    try {
        response = await fetch('/api/chats/save', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            cache: 'no-cache',
            body: JSON.stringify({
                ch_name: ch.name,
                avatar_url: ch.avatar,
                file_name: fileKey,
                chat: nextLines,
                force: false,
            }),
        });
    } catch (e) {
        throw new Error('保存目标聊天文件时连接失败，本次未确认写入：' + (e?.message || e));
    }
    if (!response.ok) {
        let detail = '';
        try { detail = String(await response.text()).slice(0, 300); } catch { /* ignore */ }
        if (response.status === 400 && /"integrity"/i.test(detail)) {
        throw new Error('聊天文件完整性校验未通过，本次未覆盖：' + fileKey);
        }
        throw new Error('保存目标聊天文件失败（HTTP ' + response.status + '）。' + detail);
    }
    const after = await readChatFileMeta(ch.name, fileKey);
    if (!sameMetaValue(readMetaKey(after.meta, key), value)) {
        throw new Error('保存接口已返回，但读回 ' + fileKey + ' 的元数据键「' + key + '」仍不一致；不能当作成功。');
    }
    // 整份快照只允许动指定的元数据键，任何消息楼层都不该被这次操作重写。
    if (JSON.stringify(after.lines.slice(1)) !== JSON.stringify(lines.slice(1))) {
        throw new Error('写入后核对发现目标聊天的消息内容发生变化，已停止报告成功：' + fileKey);
    }
    return after;
}

async function patchChatFileMeta(character, file, key, value) {
    const ctx = getCtx();
    const snapshot = await readChatFileMeta(character, file);
    const { ch, fileKey, meta, integrity } = snapshot;
    const before = readMetaKey(meta, key);
    if (sameMetaValue(before, value)) {
        return { unchanged: true, fileKey, ch, before };
    }
    if (hasRoute('chatMetaPatch') === false) {
        const after = await saveWholeChatMetaSnapshot(snapshot, key, value);
        return { unchanged: false, fileKey, ch, before, after: value, via: '官方整份快照保存', integrity: after.integrity };
    }
    const body = {
        avatar_url: ch.avatar,
        file_name: fileKey,
        // add 在 fast-json-patch 里对"已存在"和"不存在"的键都成立，
        // 所以不用先判断这个键在不在。
        operations: [{ op: 'add', path: '/' + String(key).replace(/^\//, ''), value }],
    };
    if (integrity) body.integrity = integrity;
    let response;
    try {
        response = await fetch('/api/chats/meta/patch', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            cache: 'no-cache',
            body: JSON.stringify(body),
        });
    } catch (e) {
        throw new Error('写聊天文件 ' + fileKey + ' 的元数据时连接失败，本次未确认写入：' + (e?.message || e));
    }
    if (response.status === 409) {
        throw new Error('聊天文件已被其他操作修改（完整性冲突），本次未写入：' + fileKey);
    }
    if (response.status === 404) {
        let detail = '';
        try { detail = String(await response.text()); } catch { /* 忽略 */ }
        // 官方没有 meta/patch（Express 分支回纯文本 Cannot POST；官方 Flask 路由未命中回 HTML Not Found）。
        // 认出"路由不存在"才走整文件后备；已有路由的业务 404 仍然照常报错。
        const noSuchRoute = /Cannot\s+POST\s+\/api\/chats\/meta\/patch/i.test(detail)
            || (/<title>\s*Not Found<\/title>/i.test(detail) && /text\/html/i.test(response.headers.get('content-type') || ''));
        if (noSuchRoute) {
            markRouteMissing('chatMetaPatch');
            const after = await saveWholeChatMetaSnapshot(snapshot, key, value);
            return { unchanged: false, fileKey, ch, before, after: value, via: '官方整份快照保存', integrity: after.integrity };
        }
        throw new Error('写聊天文件 ' + fileKey + ' 的元数据失败（HTTP 404）。' + detail.slice(0, 300));
    }
    if (!response.ok) {
        let detail = '';
        try { detail = String(await response.text()).slice(0, 300); } catch { /* 忽略 */ }
        throw new Error('写聊天文件 ' + fileKey + ' 的元数据失败（HTTP ' + response.status + '）。' + detail);
    }
    return { unchanged: false, fileKey, ch, before, after: value, via: 'Luker 元数据补丁' };
}

/* ── 作者注释：一份实现，按"层"和"字段"取 ────────────────────────────────
   酒馆自己把作者注释拆成三层，字段名各不相同（见 authors-note.js）：
     聊天（每份聊天文件各一份） chat_metadata.note_prompt / note_interval /
                                note_position / note_depth / note_role
     人物（当前角色一条）        extension_settings.note.chara = [{name, prompt, useChara, position}]
     全局默认                    extension_settings.note.default / default{Interval,Position,Depth,Role}
   酒保以前只有"正文"一个字段，而且写人物那层是把整个数组替换成一个字符串 ——
   一写就把别的角色的作者注一起清掉。这里按结构来：数组还是数组，只改这条。 */

const NOTE_CHAT_KEYS = {
    content: 'note_prompt', interval: 'note_interval', position: 'note_position',
    depth: 'note_depth', role: 'note_role',
};
const NOTE_GLOBAL_KEYS = {
    content: 'default', interval: 'defaultInterval', position: 'defaultPosition',
    depth: 'defaultDepth', role: 'defaultRole',
};
/* 人物作者注只有"要不要用 / 插在哪"，酒馆那边是 0=替换 1=之前 2=之后。 */
const CHARA_NOTE_POSITIONS = { '0': '替换默认作者注释', '1': '插在默认作者注释之前', '2': '插在默认作者注释之后' };
/* 全局默认那份用的是 extension_prompt_types：0=提示词内 1=聊天内（跟聊天那份的 0-6 不是一套）。 */
const GLOBAL_NOTE_POSITIONS = { '0': '提示词内', '1': '聊天内' };
const NOTE_ROLES = { '0': 'system', '1': 'user', '2': 'assistant' };

function globalNotePositionValue(input) {
    const raw = String(input == null ? '' : input).trim();
    if (raw === '') return '';
    if (/^[01]$/.test(raw)) return Number(raw);
    const hit = Object.keys(GLOBAL_NOTE_POSITIONS).find((k) => GLOBAL_NOTE_POSITIONS[k] === raw);
    if (hit) return Number(hit);
    throw new Error('全局默认作者注释的位置只能是 0=提示词内 / 1=聊天内，收到的是「' + raw + '」。');
}

/** 当前角色在 note.chara 数组里的键名（酒馆的 getCharaFilename：avatar 去掉 .png）。 */
function charaNoteName() {
    const ctx = getCtx();
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    const avatar = String(ch?.avatar || '').trim();
    if (!avatar) return '';
    return avatar.replace(/\.png$/i, '');
}

function charaNoteEntry() {
    const ctx = getCtx();
    const arr = ctx.extensionSettings?.note?.chara;
    if (!Array.isArray(arr)) return null;
    const name = charaNoteName();
    if (!name) return null;
    return arr.find((e) => e && String(e.name) === name) || null;
}

function noteRoleValue(input) {
    const raw = String(input == null ? '' : input).trim().toLowerCase();
    if (raw === '') return '';
    if (/^[0-2]$/.test(raw)) return Number(raw);
    const hit = Object.keys(NOTE_ROLES).find((k) => NOTE_ROLES[k] === raw);
    if (hit) return Number(hit);
    throw new Error('作者注释的 role 只能是 0=system / 1=user / 2=assistant，收到的是「' + raw + '」。');
}

function noteDepthValue(input) {
    const raw = String(input == null ? '' : input).trim();
    if (raw === '' || raw === '(默认)' || raw === '默认') return '';
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0 || n > 999) {
        throw new Error('作者注释深度要是非负整数（从末尾数第几楼），收到的是「' + raw + '」。');
    }
    return String(n);
}

/** 人物作者注的位置是 0/1/2，跟聊天那份（0-6）不是一套。 */
function charaNotePositionValue(input) {
    const raw = String(input == null ? '' : input).trim();
    if (raw === '') return '';
    if (/^[0-2]$/.test(raw)) return Number(raw);
    const hit = Object.keys(CHARA_NOTE_POSITIONS).find((k) => CHARA_NOTE_POSITIONS[k] === raw);
    if (hit) return Number(hit);
    throw new Error('人物作者注的位置只能是 0=替换 / 1=之前 / 2=之后，收到的是「' + raw + '」。');
}

/** 按字段把"人能读的写法"规整成酒馆存的值。layer: chat | global | character */
function normalizeNoteValue(layer, field, input) {
    if (field === 'content') return String(input == null ? '' : input);
    if (field === 'interval') return noteIntervalValue(input);
    if (field === 'depth') return noteDepthValue(input);
    if (field === 'position') {
        if (layer === 'character') return charaNotePositionValue(input);
        if (layer === 'global') return globalNotePositionValue(input);
        return notePositionValue(input);
    }
    if (field === 'role') return noteRoleValue(input);
    throw new Error('作者注释没有「' + field + '」这个字段。可用：content / interval / position / depth / role（人物只有 content / position）。');
}

/** 把存着的值翻译成一眼能懂的写法。 */
function describeNoteValue(layer, field, value) {
    if (value == null || value === '') return '(默认)';
    if (field === 'position') {
        const v = String(value);
        if (layer === 'character') return v + ' ' + (CHARA_NOTE_POSITIONS[v] || '');
        if (layer === 'global') return v + ' ' + (GLOBAL_NOTE_POSITIONS[v] || '');
        return v + ' ' + notePositionName(v);
    }
    if (field === 'role') return String(value) + ' ' + (NOTE_ROLES[String(value)] || '');
    return String(value);
}

/** 读一份作者注释（三层共用）。返回要直接塞给模型的 JSON 对象。 */
function readNoteSurface(which, path, field) {
    const ctx = getCtx();
    const layer = which === 'character' ? 'character' : (which === 'default' ? 'global' : 'chat');
    if (layer === 'chat') {
        const meta = currentChatMetadata();
        const payload = { type: 'note', path, scope: 'chat', chat: '@current' };
        Object.keys(NOTE_CHAT_KEYS).forEach((f) => {
            payload[f] = describeNoteValue('chat', f, meta[NOTE_CHAT_KEYS[f]]);
            if (f === 'content') payload.content = String(meta.note_prompt || '');
        });
        return field && field !== 'content' ? { type: 'note', path, field, value: payload[field] } : payload;
    }
    if (layer === 'character') {
        const entry = charaNoteEntry();
        const payload = {
            type: 'note',
            path,
            scope: 'character',
            character: charaNoteName() || '(没有当前角色)',
            content: String(entry?.prompt || ''),
            position: describeNoteValue('character', 'position', entry?.position),
            ...(entry && entry.useChara ? { useChara: true, useCharaNote: '这条人物作者注会盖掉/并进默认作者注（酒馆界面那个勾）。' } : {}),
        };
        return field && field !== 'content' ? { type: 'note', path, field, value: payload[field] } : payload;
    }
    const note = ctx.extensionSettings?.note || {};
    const payload = { type: 'note', path, scope: 'global' };
    Object.keys(NOTE_GLOBAL_KEYS).forEach((f) => {
        const v = note[NOTE_GLOBAL_KEYS[f]];
        payload[f] = f === 'content' ? String(v || '') : describeNoteValue('global', f, v);
    });
    return field && field !== 'content' ? { type: 'note', path, field, value: payload[field] } : payload;
}

/** 写一份作者注释（三层共用）：返回给用户看的一句话。 */
function writeNoteSurface(which, field, raw, path) {
    const ctx = getCtx();
    const layer = which === 'character' ? 'character' : (which === 'default' ? 'global' : 'chat');
    if (layer === 'chat') {
        const meta = ctx.chatMetadata;
        if (!meta) throw new Error('chatMetadata 不可用，作者注释没有写。');
        const value = normalizeNoteValue('chat', field, raw);
        const before = meta[NOTE_CHAT_KEYS[field]];
        if (field === 'content') writeNote('chat', value);
        else {
            if (value === '') delete meta[NOTE_CHAT_KEYS[field]];
            else meta[NOTE_CHAT_KEYS[field]] = value;
            if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
            else if (typeof ctx.saveMetadata === 'function') ctx.saveMetadata();
            else throw new Error('saveMetadata 不可用，作者注释未持久化，刷新后会丢失。');
            if (typeof ctx.setFloatingPrompt === 'function') ctx.setFloatingPrompt();
        }
        pushUndo({ action: 'library_write', kind: 'note', path, which: 'chat', field, before, after: value, expectedAfter: value });
        return '（当前聊天的作者注释 · ' + path + '（当前聊天的作者注释 · ' + field + '）。';
    }
    if (layer === 'global') {
        const note = ctx.extensionSettings.note || (ctx.extensionSettings.note = {});
        const key = NOTE_GLOBAL_KEYS[field];
        const value = normalizeNoteValue('global', field, raw);
        const before = note[key];
        if (field === 'interval' || field === 'depth' || field === 'role') note[key] = value === '' ? undefined : Number(value);
        else if (field === 'position') note[key] = value === '' ? undefined : String(value);
        else note[key] = value;
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        pushUndo({ action: 'library_write', kind: 'note', path, which: 'default', field, before, after: note[key], expectedAfter: note[key] });
        return '（全局默认作者注释 · ' + path + '（全局默认作者注释 · ' + field + '）。';
    }
    // 人物：数组里只动这一条，绝不整份替换。
    const name = charaNoteName();
    if (!name) throw new Error('没有当前角色，写不了人物作者注。');
    const note = ctx.extensionSettings.note || (ctx.extensionSettings.note = {});
    if (!Array.isArray(note.chara)) note.chara = [];
    const idx = note.chara.findIndex((e) => e && String(e.name) === name);
    const value = normalizeNoteValue('character', field, raw);
    const entry = idx >= 0 ? note.chara[idx] : null;
    const before = field === 'content' ? (entry?.prompt || '') : entry?.[field];
    if (field === 'content') {
        const text = String(value);
        if (text === '' && entry && !entry.useChara) {
            // 酒馆自己的规则：清空且没勾"用这条"时，把这条删掉。
            note.chara.splice(idx, 1);
        } else if (entry) {
            entry.prompt = text;
            delete entry.can_hide; // 兼容旧字段，别让老数据挡住
        } else if (text !== '') {
            note.chara.push({ name, prompt: text, useChara: false, position: 0 });
        }
        const ta = document.getElementById('extension_floating_chara');
        if (ta) {
            ta.value = text;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
    } else if (entry) {
        entry.position = Number(value || 0);
    } else if (value !== '') {
        note.chara.push({ name, prompt: '', useChara: false, position: Number(value || 0) });
    }
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    pushUndo({ action: 'library_write', kind: 'note', path, which: 'character', field, before, after: value, expectedAfter: value });
    return '（人物作者注 · ' + path + '（人物作者注 · ' + name + ' · ' + field + '）。';
}

function readNote(which) {
    const ctx = getCtx();
    const meta = ctx.chatMetadata || {};
    const ext = ctx.extensionSettings?.note || {};
    if (which === 'chat') return String(meta.note_prompt || '');
    if (which === 'character') {
        const chid = ctx.characterId;
        const ch = chid != null ? ctx.characters?.[chid] : null;
        return String(ch?.data?.extensions?.note?.prompt || ext.chara || '');
    }
    return String(ext.default || '');
}

function writeNote(which, text) {
    const ctx = getCtx();
    if (which === 'chat') {
        const meta = ctx.chatMetadata;
        if (!meta) throw new Error('chatMetadata 不可用');
        meta.note_prompt = text;
        // 两个落盘入口都不存在时，上面那句只改了内存对象，刷新页面就没了 ——
        // 那不能报"已写入"。宁可抛错，让调用方如实告诉模型。
        if (typeof ctx.saveMetadataDebounced === 'function') ctx.saveMetadataDebounced();
        else if (typeof ctx.saveMetadata === 'function') ctx.saveMetadata();
        else throw new Error('saveMetadata / saveMetadataDebounced 不可用。作者注释仅在内存中更新，刷新后可能丢失。');
        if (typeof ctx.setFloatingPrompt === 'function') ctx.setFloatingPrompt();
        const ta = document.getElementById('extension_floating_prompt');
        if (ta) {
            ta.value = text;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
    }
    const note = ctx.extensionSettings.note || (ctx.extensionSettings.note = {});
    if (which === 'default') note.default = text;
    if (which === 'character') {
        note.chara = text;
        const ta = document.getElementById('extension_floating_chara');
        if (ta) {
            ta.value = text;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
}

/**
 * 当前预设是谁。预设正则存在**预设文件**里（extensions.regex_scripts），
 * 只有预设管理器读得到；api 名和预设名用正则扩展自己那两个函数取（它们就是界面在用的）。
 */
async function currentPresetRef() {
    const ctx = getCtx();
    if (typeof ctx.getPresetManager !== 'function') return null;
    let api = '';
    let name = '';
    try {
        const eng = await import('/scripts/extensions/regex/engine.js');
        api = String(eng.getCurrentPresetAPI?.() || '');
        name = String(eng.getCurrentPresetName?.() || '');
    } catch { /* 老版本没有这个模块：退回不带 api 的管理器 */ }
    let pm = null;
    try { pm = (api && ctx.getPresetManager(api)) || ctx.getPresetManager(); } catch { pm = null; }
    return pm ? { pm, api, name } : null;
}

async function listRegex(scope) {
    const ctx = getCtx();
    if (scope === 'character' || scope === 'scoped') {
        const chid = ctx.characterId;
        const ch = chid != null ? ctx.characters?.[chid] : null;
        return (ch?.data?.extensions?.regex_scripts || []).filter(Boolean);
    }
    if (scope === 'preset') {
        const ref = await currentPresetRef();
        if (!ref || typeof ref.pm.readPresetExtensionField !== 'function') {
            throw new Error('这台酒馆没有预设正则的读取接口');
        }
        const list = ref.pm.readPresetExtensionField({ path: 'regex_scripts' });
        return Array.isArray(list) ? list.filter(Boolean) : [];
    }
    return (ctx.extensionSettings?.regex || []).filter(Boolean);
}

async function writeRegex(parsed, pack, path) {
    const ctx = getCtx();
    const scope = parsed.scope === 'character' ? 'character'
        : parsed.scope === 'preset' ? 'preset'
            : 'global';
    const scripts = (await listRegex(scope)).map((s) => cloneJson(s));
    const before = cloneJson(scripts);
    if (parsed.kind === 'regex_script') {
        const idx = scripts.findIndex((x, i) => String(x.id) === String(parsed.id) || String(i) === String(parsed.id));
        if (pack.delete && idx >= 0) scripts.splice(idx, 1);
        else if (idx >= 0) Object.assign(scripts[idx], pack.script || pack, pack.content != null ? { replaceString: pack.content } : {});
        else scripts.push(pack.script || pack);
    }
    if (scope === 'global') {
        ctx.extensionSettings.regex = scripts;
        if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    } else if (scope === 'preset') {
        // 预设正则存在预设文件里：写它的是预设管理器，不是 extension_settings。
        const ref = await currentPresetRef();
        if (!ref || typeof ref.pm.writePresetExtensionField !== 'function') {
            throw new Error('这台酒馆没有预设正则的写入接口');
        }
        const presetName = ref.name || String((ref.pm.getPresetList?.() || {}).preset_name || '');
        if (!presetName) throw new Error('未取得当前预设名，未写入');
        await ref.pm.writePresetExtensionField({ name: presetName, path: 'regex_scripts', value: scripts });
    } else if (typeof ctx.writeExtensionField === 'function') {
        await ctx.writeExtensionField(ctx.characterId, 'regex_scripts', scripts);
    } else {
        throw new Error('无法保存角色正则：writeExtensionField 不可用');
    }
    pushUndo({ action: 'library_write', kind: 'regex', path, scope, before, after: scripts, expectedAfter: scripts });
    const where = scope === 'preset' ? '当前预设文件' : scope === 'character' ? '角色卡' : '全局正则';
    return '已写入 ' + path + '（' + where + '）。';
}

/**
 * 读世界书绑定。（读法都在 channels.js 里，两边都能走；这里只负责组织成给模型看的形状。）
 * · 角色主世界书 —— 两边都在卡里的同一个字段（data.extensions.world）。
 * · 角色附加世界书 —— 官方一直有这功能，存在 world_info.charLore；Luker 可直接读，官方走
 *   /getcharbook type=additional 读，channels.js 统一封装。两路都读不到时给 null 并说明，**不给假的空数组** ——
 *   空数组会让模型以为"就是没有"，那是假结论。
 * · 本次聊天挂的书 / 全局启用的书 —— 见 channels.js 那两个读函数。
 */
async function readBinding(which) {
    const ctx = getCtx();
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    if (which === 'character') {
        const aux = await readCharAuxWorlds(ctx);
        const hasAux = Array.isArray(aux);
        return {
            characterPrimary: ch?.data?.extensions?.world || '',
            aux: hasAux ? aux : null,
            auxNote: hasAux ? '' : '当前酒馆没有返回角色附加世界书清单（读取失败，不等于没有）。',
        };
    }
    return {
        chat: readChatWorldNames(),
        global: readGlobalWorldSelection(),
    };
}

async function writeBinding(which, pack, path, args) {
    const ctx = getCtx();
    requireRisk(args, [which, pack.world || pack.name, '绑定'], '改世界书绑定');
    const before = await readBinding(which);
    let note = '';
    if (which === 'character') {
        const name = String(pack.world || pack.name || pack.content || '');
        // 只给 aux/auxWorlds/additionalWorlds 时只改附加书，不动角色主书。
        const hasPrimary = ['world', 'name', 'content'].some((k) => pack[k] !== undefined);
        if (hasPrimary) {
            if (typeof ctx.charUpdatePrimaryWorld === 'function') {
                // A 档 · Luker 的专用函数。
                await ctx.charUpdatePrimaryWorld(name);
            } else if (typeof ctx.writeExtensionField === 'function') {
                // A 档 · 两边都有：角色的主世界书就是卡里的一个扩展字段，
                // 写它 + 走平台的落盘路径（它内部还会同步 json_data），等价。
                const chid = ctx.characterId;
                if (chid == null) throw new Error('没有当前角色，改不了 bindings/character。');
                await ctx.writeExtensionField(chid, 'world', name);
            } else {
                throw new Error('这台酒馆没有能改角色主世界书的接口（ctx.charUpdatePrimaryWorld / ctx.writeExtensionField 都不存在），主世界书没有改成 '
                    + name + '。');
            }
        }
        const auxRaw = pack.aux ?? pack.auxWorlds ?? pack.auxWorldbooks ?? pack.additionalWorlds;
        if (auxRaw !== undefined) {
            const auxList = await replaceCharAuxWorlds(auxRaw);
            note = '（角色附加世界书：' + (auxList.length ? auxList.join('、') : '已清空') + '）';
        }
    } else {
        const rawNames = pack.names || pack.worlds || (pack.content ? [pack.content] : []);
        const list = (Array.isArray(rawNames) ? rawNames : [rawNames]).map(String).map((s) => s.trim()).filter(Boolean);
        if (typeof ctx.chatWorldInfo?.setSelection === 'function') {
            // A 档 · Luker：一次设一批。
            await ctx.chatWorldInfo.setSelection(list);
        } else {
            // A 档 · 两边都有，但形状不同：主分支这个字段是**一个字符串**，不是数组。
            // 硬写数组会把平台的读取弄坏（它是 world_names.includes(那个值)），所以照它的形状来。
            const meta = ctx.chat_metadata || ctx.chatMetadata;
            if (!meta) throw new Error('无法读取当前聊天元数据，未写入 bindings/chat。');
            const chosen = list[0] || '';
            if (chosen) meta['world_info'] = chosen;
            else delete meta['world_info'];
            if (typeof ctx.saveMetadataDebounced === 'function') await ctx.saveMetadataDebounced();
            else if (typeof ctx.saveMetadata === 'function') await ctx.saveMetadata();
            else if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
            else if (typeof ctx.saveChat === 'function') await ctx.saveChat();
            // 平台上那个"本次聊天已挂世界书"的小标记，跟着一起摆正（平台自己也是这么做的）
            try {
                const btn = document.querySelector('.chat_lorebook_button');
                if (btn) btn.classList.toggle('world_set', !!chosen);
            } catch { /* 拿不到界面元素不影响数据 */ }
            if (list.length > 1) {
                note = '（此酒馆每个聊天只支持关联一本世界书，已写入第一本「' + chosen
                    + '」；另外 ' + (list.length - 1) + ' 本没写。）';
            }
        }
    }
    const characterKey = which === 'character' ? String(ctx.characters?.[ctx.characterId]?.avatar || '') : '';
    pushUndo({ action: 'library_write', kind: 'binding', path, which, characterKey, before, after: await readBinding(which), expectedAfter: await readBinding(which) });
    return '已写入 ' + path + (note ? ' ' + note : '');
}

function applyCss(css) {
    const ta = document.getElementById('customCSS');
    if (ta) {
        ta.value = css;
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof jQuery === 'function') jQuery(ta).val(css).trigger('change');
    }
    let style = document.getElementById('custom-style');
    if (!style) {
        style = document.createElement('style');
        style.id = 'custom-style';
        document.head.appendChild(style);
    }
    style.innerHTML = css;
}

/**
 * 在工作区里按正则搜正文。
 *
 * ⚠️ 为什么这里是并发而不是一个 `for` + `await`：
 * 开了账号同步之后本机只是缓存，正文**按需从服务器拉**（占位记录里没有内容）。
 * 串行跑的情况下，搜 40 个文件就是 40 次往返排队 —— 实测本机 40 个占位时
 * 三个并发搜索要 3951ms、44 次文件请求；文件再多、体积再大，AI 的工具调用就会
 * 卡在"进行中"好几分钟（用户看到的就是这个现象）。
 *
 * 8 路并发既能把隧道压满，又不会把连接池占死。结果按并发完成顺序落进 hits，
 * 对"搜到了哪些行"没有影响。
 */
const GREP_CONCURRENCY = 8;

export async function grepWorkspaceTree(wsId, prefix, tester, globRe, maxHits, hits) {
    const files = await listWorkspaceFiles(wsId, prefix);
    const todo = files.filter((f) => !(globRe && !globRe.test(f.path.split('/').pop())));
    if (!todo.length) return;
    let cursor = 0;
    const worker = async () => {
        while (true) {
            if (hits.length >= maxHits) return;
            const i = cursor++;
            if (i >= todo.length) return;
            const f = todo[i];
            let rec = null;
            try {
                rec = await readWorkspaceFile(wsId, f.path);
            } catch {
                // 单个文件取不到（正文还没拉回来、或网络抖动）不该让整次搜索失败。
                continue;
            }
            const display = 'ws/' + f.path;
            if (!rec) continue;
            if (typeof rec.text !== 'string') {
                if (tester.test(f.path)) hits.push({ path: display, name: f.path, line: 0, excerpt: '[二进制: 仅文件名命中]' });
                continue;
            }
            const lines = rec.text.split('\n');
            for (let j = 0; j < lines.length; j++) {
                if (hits.length >= maxHits) return;
                if (tester.test(lines[j])) hits.push({ path: display, name: f.path, line: j + 1, excerpt: clip(lines[j], 160) });
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(GREP_CONCURRENCY, todo.length) }, worker));
}

export { CHAR_FIELDS, floorAnchor };
