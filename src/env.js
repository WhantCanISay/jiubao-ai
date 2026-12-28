import { SECRET_KEY_RE } from './util.js';
import { canSeeOtherExtensions, describeWsPolicy } from './ws-policy.js';
import { presetNames as presetNamesIo } from './preset-io.js';

/** 环境探测：不绑 Luker。能力表 + getCtx 多 fork。 */

let cachedCaps = null;

export function getCtx() {
    if (typeof globalThis.Luker?.getContext === 'function') {
        return globalThis.Luker.getContext();
    }
    if (typeof globalThis.SillyTavern?.getContext === 'function') {
        return globalThis.SillyTavern.getContext();
    }
    if (typeof globalThis.getContext === 'function') {
        return globalThis.getContext();
    }
    throw new Error('酒馆上下文不可用（没有 Luker.getContext / SillyTavern.getContext）');
}

export function guessFork() {
    if (typeof globalThis.Luker?.getContext === 'function') return 'Luker';
    if (typeof globalThis.SillyTavern?.getContext === 'function') return 'SillyTavern';
    if (typeof globalThis.getContext === 'function') return 'unknown-getContext';
    return 'unknown';
}

function scriptSrcHint() {
    try {
        const scripts = [...document.getElementsByTagName('script')].map((s) => s.src || '');
        const hit = scripts.find((s) => /outfield-ai|outfield_ai|jiubao-ai|jiubao_ai|酒保/i.test(s));
        if (hit) return hit;
        const links = [...document.querySelectorAll('link[href]')].map((l) => l.href || '');
        return links.find((h) => /outfield-ai|jiubao-ai|酒保/i.test(h)) || '';
    } catch {
        return '';
    }
}

export function guessInstallScope() {
    const src = scriptSrcHint();
    if (/\/data\//i.test(src) || /user[s]?\/.*extensions/i.test(src)) return 'user';
    if (/scripts\/extensions/i.test(src) || /third-party/i.test(src)) return 'global';
    return 'unknown';
}

function guessAdmin(ctx) {
    try {
        if (typeof ctx.isAdmin === 'boolean') return ctx.isAdmin;
        if (ctx.account?.admin != null) return !!ctx.account.admin;
        if (ctx.user?.admin != null) return !!ctx.user.admin;
        if (ctx.accountStorage?.getItem) return null;
    } catch { /* ignore */ }
    return null;
}

const CORE_EXT_SETTING_KEYS = new Set([
    'notifyUpdates', 'disabledExtensions', 'expressionOverrides', 'memory', 'note',
    'caption', 'expressions', 'connectionManager', 'dice', 'regex', 'regex_presets',
    'character_allowed_regex', 'preset_allowed_regex', 'tts', 'sd', 'chromadb',
    'translate', 'objective', 'quickReply', 'randomizer', 'speech_recognition',
    'rvc', 'hypebot', 'vectors', 'variables', 'attachments', 'character_attachments',
    'disabled_attachments', 'gallery',
]);

function normalizeExtName(raw) {
    return String(raw || '').replace(/^third-party\/?/i, '').replace(/\/+$/, '').trim();
}

function slugVariants(name) {
    const base = normalizeExtName(name);
    if (!base) return [];
    const compact = base.replace(/[^a-zA-Z0-9]/g, '');
    const camel = base.replace(/[-_]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
    const under = base.replace(/-/g, '_');
    const kebab = base.replace(/_/g, '-');
    const titled = camel ? camel.charAt(0).toUpperCase() + camel.slice(1) : '';
    return [...new Set([name, base, compact, camel, under, kebab, titled, 'third-party/' + base])].filter(Boolean);
}

/** 官方扩展 API：`getExtensionApi('<模块名>')`。snake / kebab 都试。 */
export function resolveExtensionApi(ctx, moduleName) {
    if (!ctx || typeof ctx.getExtensionApi !== 'function') return { key: '', api: null };
    for (const key of slugVariants(moduleName)) {
        try {
            const api = ctx.getExtensionApi(key);
            if (api) return { key, api };
        } catch { /* ignore */ }
    }
    return { key: '', api: null };
}

function addExt(map, rawName, extra) {
    const name = normalizeExtName(rawName);
    if (!name || SECRET_KEY_RE.test(name) || name === 'secrets') return null;
    const cur = map.get(name) || { name };
    const next = { ...cur, ...extra, name };
    map.set(name, next);
    return next;
}

function describeGlobal(val) {
    if (val == null) return null;
    const t = typeof val;
    if (t === 'function') return { type: 'function', name: val.name || '' };
    if (t === 'object') {
        let keys = [];
        try { keys = Object.keys(val).filter((k) => !SECRET_KEY_RE.test(k)).slice(0, 12); } catch { keys = []; }
        return { type: 'object', keys };
    }
    return { type: t };
}

function eventNamesFor(ctx, name) {
    const types = ctx?.eventTypes || ctx?.event_types || {};
    const needle = normalizeExtName(name).replace(/[-_/]/g, '').toLowerCase();
    if (needle.length < 3) return [];
    const hits = [];
    Object.keys(types).forEach((k) => {
        if (k.replace(/[-_/]/g, '').toLowerCase().includes(needle)) hits.push(k);
    });
    return hits.slice(0, 12);
}

function collectScripts() {
    const out = [];
    try {
        [...document.getElementsByTagName('script')].forEach((s) => {
            const src = s.src || '';
            const m = src.match(/\/scripts\/extensions\/(?:third-party\/)?([^/]+)\/([^?#]+)/i)
                || src.match(/\/data\/[^/]+\/extensions\/(?:third-party\/)?([^/]+)\/([^?#]+)/i);
            if (!m) return;
            out.push({
                name: m[1],
                scriptSrc: src,
                file: m[2],
                thirdParty: /third-party/i.test(src) || /\/data\//i.test(src),
            });
        });
    } catch { /* ignore */ }
    return out;
}

function collectDrawerTitles() {
    const titles = [];
    try {
        ['#extensions_settings', '#extensions_settings2'].forEach((sel) => {
            const host = document.querySelector(sel);
            if (!host) return;
            host.querySelectorAll('.inline-drawer, .extension_container').forEach((el) => {
                const title = (el.querySelector('.inline-drawer-header, b, h3, h4')?.textContent || el.id || '')
                    .replace(/\s+/g, ' ').trim().slice(0, 80);
                if (title || el.id) titles.push({ id: el.id || '', title, host: host.id });
            });
        });
        document.querySelectorAll('.extension_block[data-name]').forEach((el) => {
            titles.push({
                id: el.getAttribute('data-name') || '',
                title: (el.querySelector('.extension_name')?.textContent || '').replace(/\s+/g, ' ').trim(),
                host: 'extension_block',
            });
        });
    } catch { /* ignore */ }
    return titles;
}

function applyManifest(rec, man) {
    if (!man || typeof man !== 'object') return rec;
    rec.displayName = rec.displayName || man.display_name || man.displayName || '';
    rec.version = rec.version || man.version || '';
    rec.author = rec.author || man.author || '';
    rec.js = rec.js || man.js || '';
    rec.homePage = rec.homePage || man.homePage || '';
    rec.hasManifest = true;
    return rec;
}

export function collectExtensions(ctx) {
    const map = new Map();
    const settings = ctx?.extensionSettings || ctx?.extension_settings || {};
    const disabled = new Set(
        (Array.isArray(settings.disabledExtensions) ? settings.disabledExtensions : []).map(normalizeExtName),
    );

    Object.keys(settings).forEach((k) => {
        if (SECRET_KEY_RE.test(k) || k === 'secrets') return;
        addExt(map, k, {
            settingsKey: k,
            hasSettings: true,
            builtinSettings: CORE_EXT_SETTING_KEYS.has(k),
        });
    });

    try {
        const exts = ctx?.extensions;
        if (Array.isArray(exts)) {
            exts.forEach((e) => addExt(map, e?.name || e?.display_name || String(e), {
                displayName: e?.display_name || e?.displayName || '',
                loaded: true,
            }));
        } else if (exts && typeof exts === 'object') {
            Object.keys(exts).forEach((k) => addExt(map, k, { loaded: true }));
        }
    } catch { /* ignore */ }

    collectScripts().forEach((s) => {
        addExt(map, s.name, {
            scriptSrc: s.scriptSrc,
            thirdPartyPath: s.thirdParty ? ('scripts/extensions/third-party/' + s.name) : ('scripts/extensions/' + s.name),
            loaded: true,
            thirdParty: !!s.thirdParty,
        });
    });

    collectDrawerTitles().forEach((d) => {
        if (d.id) addExt(map, d.id, { displayName: d.title || '', panelId: d.id, loaded: true });
        else if (d.title) addExt(map, d.title, { displayName: d.title, loaded: true });
    });

    try {
        document.querySelectorAll('#extensionsMenu [id], #extensionsMenu .list-group-item, #extensionsMenu .menu_button').forEach((el) => {
            const id = el.id || '';
            const title = (el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            if (id) addExt(map, id.replace(/^extensionsMenu/, ''), { menuId: id, displayName: title, loaded: true });
        });
    } catch { /* ignore */ }

    for (const rec of map.values()) {
        rec.disabled = disabled.has(rec.name) || disabled.has('third-party/' + rec.name);
        if (typeof ctx?.getExtensionManifest === 'function') {
            try {
                const man = ctx.getExtensionManifest(rec.name)
                    || ctx.getExtensionManifest('third-party/' + rec.name)
                    || (rec.settingsKey ? ctx.getExtensionManifest(rec.settingsKey) : null);
                if (man) applyManifest(rec, man);
            } catch { /* ignore */ }
        }
        const globals = [];
        const hooks = [];
        slugVariants(rec.name).concat(rec.settingsKey ? slugVariants(rec.settingsKey) : []).forEach((key) => {
            try {
                if (typeof ctx?.getExtensionApi === 'function') {
                    const api = ctx.getExtensionApi(key);
                    if (api) {
                        hooks.push({ via: 'getExtensionApi', name: key, ...describeGlobal(api) });
                        if (typeof api.openSession === 'function') rec.hasOpenSession = true;
                    }
                }
            } catch { /* ignore */ }
            try {
                if (key && key in globalThis && globalThis[key] != null) {
                    const desc = describeGlobal(globalThis[key]);
                    if (desc) globals.push({ name: key, ...desc });
                }
            } catch { /* ignore */ }
        });
        rec.globals = globals.slice(0, 8);
        rec.hooks = hooks.slice(0, 6);
        rec.eventNames = eventNamesFor(ctx, rec.name);
        rec.hasExtensionApi = hooks.some((h) => h.via === 'getExtensionApi');
        if (!rec.displayName) rec.displayName = rec.name;
        if (rec.hasSettings == null) rec.hasSettings = !!(rec.settingsKey && rec.settingsKey in settings);
        if (rec.loaded == null) rec.loaded = !!(rec.scriptSrc || rec.globals.length || rec.hooks.length || rec.hasManifest);
    }

    return [...map.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function fn(obj, name) {
    return obj && typeof obj[name] === 'function';
}

const CC_MODEL_KEYS = {
    openai: 'openai_model',
    claude: 'claude_model',
    makersuite: 'google_model',
    vertexai: 'vertexai_model',
    openrouter: 'openrouter_model',
    ai21: 'ai21_model',
    mistralai: 'mistralai_model',
    custom: 'custom_model',
    cohere: 'cohere_model',
    perplexity: 'perplexity_model',
    groq: 'groq_model',
    siliconflow: 'siliconflow_model',
    minimax: 'minimax_model',
    electronhub: 'electronhub_model',
    chutes: 'chutes_model',
    nanogpt: 'nanogpt_model',
    deepseek: 'deepseek_model',
    aimlapi: 'aimlapi_model',
    xai: 'xai_model',
    pollinations: 'pollinations_model',
    cometapi: 'cometapi_model',
    moonshot: 'moonshot_model',
    fireworks: 'fireworks_model',
    azure_openai: 'azure_openai_model',
    zai: 'zai_model',
    workers_ai: 'workers_ai_model',
};

function probeChatCompletion(ctx) {
    const oai = ctx?.chatCompletionSettings;
    const source = oai && oai.chat_completion_source ? String(oai.chat_completion_source) : '';
    const mainApi = String(ctx?.mainApi || ctx?.main_api || '');
    const available = !!source && (!mainApi || mainApi === 'openai');
    const modelKey = CC_MODEL_KEYS[source];
    const model = (modelKey && oai && oai[modelKey]) ? String(oai[modelKey]) : String(oai?.openai_model || oai?.custom_model || '');
    const onlineStatus = ctx?.onlineStatus;
    const statusText = onlineStatus == null ? '' : String(onlineStatus);
    const low = statusText.trim().toLowerCase();
    const online = !!statusText.trim() && low !== 'no_connection' && low !== 'offline' && low !== 'none' && low !== 'false' && low !== 'no';
    return {
        ofaiOwnClient: available,
        source,
        model,
        online,
        onlineStatus: statusText,
        mainApi,
    };
}

export function probeCapabilities(force) {
    if (cachedCaps && !force) return cachedCaps;
    let ctx = null;
    let ctxError = '';
    try { ctx = getCtx(); } catch (e) { ctxError = e.message; }

    const caps = {
        fork: guessFork(),
        installScope: guessInstallScope(),
        admin: ctx ? guessAdmin(ctx) : null,
        ctxAvailable: !!ctx,
        ctxError,
        generateTaskStream: !!(ctx && fn(ctx, 'generateTaskStream')),
        generateTask: !!(ctx && fn(ctx, 'generateTask')),
        generateRaw: !!(ctx && fn(ctx, 'generateRaw')),
        generateRawData: !!(ctx && fn(ctx, 'generateRawData')),
        chatCompletionService: !!(ctx && ctx.ChatCompletionService),
        chatState: !!(ctx && fn(ctx, 'getChatState') && fn(ctx, 'updateChatState')),
        indexedDB: typeof indexedDB !== 'undefined',
        // 预设：Luker 有专门的一套接口；官方主分支没有那套，但有通用的"预设管理器"。
        // 两个里有一个就算能用 —— 具体走哪条由 preset-io.js 决定。
        presetsApi: !!(ctx && (ctx.presets || typeof ctx.getPresetManager === 'function')),
        presetManager: !!(ctx && typeof ctx.getPresetManager === 'function'),
        openaiPresetFallback: !!(ctx && ctx.openai && (ctx.openai.settingNames || ctx.openai.settings)),
        worldInfoRead: !!(ctx && fn(ctx, 'loadWorldInfo')),
        worldInfoWrite: !!(ctx && fn(ctx, 'saveWorldInfo')),
        characterWrite: !!(ctx && (fn(ctx, 'updateCharacterData') || fn(ctx, 'persistCharacterData'))),
        writeExtensionField: !!(ctx && fn(ctx, 'writeExtensionField')),
        updateMessages: !!(ctx && fn(ctx, 'updateMessages')),
        printMessages: !!(ctx && fn(ctx, 'printMessages')),
        reloadCurrentChat: !!(ctx && fn(ctx, 'reloadCurrentChat')),
        reloadWorldInfoEditor: !!(ctx && (fn(ctx, 'reloadWorldInfoEditor') || fn(ctx, 'reloadEditor'))),
        // 只重画一层（连思考块/代码块按钮/附件一起）。两边的酒馆都有，是"改完楼层精准收尾"的正路。
        updateMessageBlock: !!(ctx && fn(ctx, 'updateMessageBlock')),
        // 楼层的插 / 删 / 单条读。这三个两边都有 —— 之前一直没用上，功能就"缺"了。
        deleteMessage: !!(ctx && fn(ctx, 'deleteMessage')),
        deleteLastMessage: !!(ctx && fn(ctx, 'deleteLastMessage')),
        addOneMessage: !!(ctx && fn(ctx, 'addOneMessage')),
        getMessage: !!(ctx && fn(ctx, 'getMessage')),
        // 世界书：书单、建整本、删整本、条目级那套命名空间。
        // 「建整本」和「删整本」两边都有等价能力，只是主分支不叫这个名字（见 channels.js）。
        worldInfoNames: !!(ctx && fn(ctx, 'getWorldInfoNames')),
        worldInfoBookCreate: !!(ctx && fn(ctx, 'createWorldBook')),
        worldInfoBookDelete: !!(ctx && fn(ctx, 'deleteWorldBook')),
        worldInfoEntryApi: !!(ctx && ctx.worldInfoEntry && typeof ctx.worldInfoEntry.create === 'function'),
        // 绑世界书到本次聊天：聊天元数据里的一个普通字段 + 平台的保存函数。
        chatMetadata: !!(ctx && (ctx.chat_metadata || ctx.chatMetadata)
            && (fn(ctx, 'saveMetadataDebounced') || fn(ctx, 'saveMetadata') || fn(ctx, 'saveChatMetadata'))),
        // 斜杠命令：全局启用世界书那条路（/world）靠它，两边都有。
        slashCommands: !!(ctx && (fn(ctx, 'executeSlashCommandsWithOptions') || fn(ctx, 'executeSlashCommands'))),
        eventSource: !!(ctx && ctx.eventSource),
        // 曾经的"服务端 CORS 代理"已彻底移除：让机主的服务器替用户抓网址，
        // 在公开酒馆上等于把机主内网交给任何使用者。抓取永远由浏览器自己发起。
        fetchVia: 'browser-only',
        secretsBlocked: true,
    };

    const cc = probeChatCompletion(ctx);
    caps.ofaiOwnClient = cc.ofaiOwnClient;
    caps.chatCompletionSource = cc.source;
    caps.chatCompletionModel = cc.model;
    caps.chatCompletionOnline = cc.online;
    caps.chatCompletionOnlineStatus = cc.onlineStatus;

    if (cc.ofaiOwnClient) caps.generateBackend = 'ofaiOwnClient';
    else if (caps.generateTaskStream) caps.generateBackend = 'generateTaskStream';
    else if (caps.generateTask) caps.generateBackend = 'generateTask';
    else if (caps.generateRaw) caps.generateBackend = 'generateRaw';
    else if (caps.chatCompletionService) caps.generateBackend = 'ChatCompletionService';
    else caps.generateBackend = 'none';

    if (caps.indexedDB) caps.persistBackend = 'indexedDB';
    else if (caps.chatState) caps.persistBackend = 'chatState-legacy';
    else caps.persistBackend = 'memory';

    cachedCaps = caps;
    return caps;
}

export function getCapabilities() {
    return probeCapabilities(false);
}

export function refreshCapabilities() {
    return probeCapabilities(true);
}

/**
 * 体检报告的**对象**版本。
 *
 * 为什么要把"造报告"和"转成字符串"拆开（以前是同一句 `return JSON.stringify(...)`）：
 *   · AI 工具 `inspect_env` 要的是字符串（它直接把返回值当文本交给模型）；
 *   · 而模板里写 `<%= ofai.inspect_env() %>` 拿到的字符串是**一整块 JSON**，
 *     想在模板里取其中一项（比如"当前模型叫什么"）还得自己 `JSON.parse` 一遍 ——
 *     这对酒保向外暴露的东西来说是个没必要的台阶。
 * 所以这里只保留**唯一**一份造报告的逻辑，两个出口（对象 / 字符串）都从它出；
 * 绝不各写一份（那种分家会静默漂移：一边多了字段、另一边看不见）。
 *
 * @returns {Promise<object>} 体检报告（可直接在模板里取字段）
 */
export async function inspectEnvObject() {
    try {
        const { loadWsPolicy } = await import('./persist.js');
        await loadWsPolicy();
    } catch { /* 工作区未就绪时用缓存策略 */ }
    const caps = probeCapabilities(true);
    let ctx = null;
    try { ctx = getCtx(); } catch { /* ignore */ }
    const chid = ctx?.characterId ?? ctx?.this_chid;
    const ch = chid != null ? ctx?.characters?.[chid] : null;
    const chatId = String(ctx?.getCurrentChatId?.() || ctx?.chatId || '');
    const seeOthers = canSeeOtherExtensions();
    const extensions = seeOthers
        ? collectExtensions(ctx || {}).map((e) => ({
            name: e.name,
            displayName: e.displayName || e.name,
            scriptSrc: e.scriptSrc || '',
            thirdPartyPath: e.thirdPartyPath || '',
            hasSettings: !!e.hasSettings,
            settingsKey: e.settingsKey || '',
            loaded: !!e.loaded,
            disabled: !!e.disabled,
            builtinSettings: !!e.builtinSettings,
            globals: e.globals || [],
            hooks: e.hooks || [],
            eventNames: e.eventNames || [],
            note: e.hasSettings ? '' : (e.loaded ? '已加载但无 extension_settings' : ''),
        }))
        : {
            hidden: true,
            note: '当前工作区 otherExtensions=false，不列出其他扩展。',
        };
    const report = {
        fork: caps.fork,
        installScope: caps.installScope,
        adminHint: caps.admin === true ? '像管理员' : (caps.admin === false ? '不像管理员 / 云端用户' : '未知'),
        generateBackend: caps.generateBackend,
        persistBackend: caps.persistBackend,
        workspacePolicy: describeWsPolicy(),
        extensions,
        capabilities: {
            ofaiOwnClient: caps.ofaiOwnClient,
            generateStream: caps.generateTaskStream,
            generateTask: caps.generateTask,
            generateRaw: caps.generateRaw,
            chatState: caps.chatState,
            indexedDB: caps.indexedDB,
            fetchVia: caps.fetchVia,
            characterWrite: caps.characterWrite,
            worldInfoWrite: caps.worldInfoWrite,
            presetsApi: caps.presetsApi || caps.openaiPresetFallback,
            eventSource: caps.eventSource,
        },
        current: {
            characterId: chid ?? null,
            characterName: (ch && (ch.name || ch.data?.name)) || ctx?.name2 || null,
            chatId: chatId || null,
            chatCompletionSource: caps.chatCompletionSource || null,
            model: caps.chatCompletionModel || null,
            online: caps.chatCompletionOnline,
            onlineStatus: caps.chatCompletionOnlineStatus || null,
        },
        notes: [
            '工作区权限保存在 ws/.ofai/settings.json（每个工作区各一份）。密钥 / secrets 不会出现在此报告里。',
            seeOthers
                ? '已加载扩展即使没有 extension_settings 也会列出；模块自己的数据不一定在 settings，也可能在 session / schema。'
                : '其他扩展详情已按工作区 otherExtensions=false 隐藏。',
            caps.ofaiOwnClient
                ? '酒保自管 Chat Completions：自己组 messages，POST /api/backends/chat-completions/generate。密钥只走 secret_id。'
                : '当前主 API 不是 Chat Completions：生成会回退 generateTask / generateRaw。',
            caps.generateBackend === 'generateRaw' || caps.generateBackend === 'ChatCompletionService'
                ? '当前没有 generateTask：工具调用会降级为纯文本 <ofai_func>。generateRaw 已关 instruct 包装和角色模式，仍不会走补全预设信封。'
                : '',
            caps.persistBackend !== 'indexedDB'
                ? 'IndexedDB 不可用：工作区文件只能做小文本降级，二进制预览可能挂。'
                : '工作区本机走 IndexedDB（快）；当前酒馆账号的 user/files 下存一份清单 + 每条一个文件的备份。另一端登录会自动拉/推。',
            caps.installScope === 'user' ? '当前像是用户级扩展目录。' : '',
            caps.admin === false ? '当前账号看起来不是管理员；管理员专属操作会失败。' : '',
        ].filter(Boolean),
    };
    return report;
}

/**
 * 体检报告的**字符串**版本（AI 工具 `inspect_env` 用的就是它）。
 *
 * 保留原样的 JSON 字符串：这个形状已经写进了模板指南、也已经被 AI 工具用了很久，
 * 换掉会让两边的既有用法突然坏掉。要字段的话用 `inspectEnvObject()`（同一份数据）。
 *
 * @returns {Promise<string>} 缩进过的 JSON 文本
 */
export async function inspectEnv() {
    return JSON.stringify(await inspectEnvObject(), null, 2);
}

export function generateSupportsWorldInfoSource() {
    const caps = getCapabilities();
    return caps.generateTask || caps.generateTaskStream;
}

// 服务端代理已移除，这个函数只保留空壳，避免还有旧调用点报错。
export function markCorsProxy() {
    /* 不再使用酒馆 /proxy/ */
}

export function currentChatKey() {
    try {
        const ctx = getCtx();
        return String(ctx.getCurrentChatId?.() || ctx.chatId || '');
    } catch {
        return '';
    }
}

export function currentCharacterName() {
    try {
        const ctx = getCtx();
        const chid = ctx.characterId;
        const ch = chid != null ? ctx.characters?.[chid] : null;
        return (ch && (ch.name || ch.data?.name)) || ctx.name2 || '';
    } catch {
        return '';
    }
}

export function extensionSettingsBag() {
    const ctx = getCtx();
    if (!ctx.extensionSettings) ctx.extensionSettings = {};
    return ctx.extensionSettings;
}

function uniquePush(list, value, label, kind) {
    const val = String(value == null ? '' : value);
    if (list.some((o) => o.value === val)) return;
    list.push({ value: val, label: String(label || val || '（默认）'), kind: kind || 'preset' });
}

export function listCompletionPresetNames() {
    // 两个分支各自怎么给预设，收在 preset-io.js 一处。拿不到就给空数组（不编造）。
    try { return presetNamesIo(); } catch { return []; }
}

export function listConnectionProfileOptions() {
    const out = [];
    try {
        const ctx = getCtx();
        let listed = [];
        try {
            const fn = ctx?.connectionProfiles?.list;
            listed = typeof fn === 'function' ? (fn() || []) : (Array.isArray(fn) ? fn : []);
        } catch { listed = []; }
        const cm = ctx?.extensionSettings?.connectionManager;
        const raw = Array.isArray(listed) && listed.length
            ? listed
            : (Array.isArray(cm?.profiles) ? cm.profiles : []);
        raw.forEach((p) => {
            if (!p || typeof p !== 'object') return;
            const mode = String(p.mode || 'cc');
            if (mode && mode !== 'cc') return;
            const id = String(p.id || '').trim();
            const name = String(p.name || '').trim();
            const value = id || name;
            if (!value) return;
            uniquePush(out, value, name || id, 'profile');
        });
    } catch { /* ignore */ }
    return out;
}

/**
 * 扩展内全局 API 预设：连接配置。'' = 跟随酒馆当前 API（插头页面那一份）。
 *
 * 语义（用户 2026-11-29 口径）：它是**酒保自己**的接口；子 Agent 没有被
 * 「推荐子agent」指定来源时就用它 —— 不是"插头页面里的主对话 API"，改它不动酒馆设置。
 */
export function listMainApiPresetOptions() {
    // 首项是"不指定"，也就是跟随酒馆插头页面的当前 API。
    const opts = [{ value: '', label: '跟随酒馆当前 API', kind: 'live' }];
    listConnectionProfileOptions().forEach((p) => uniquePush(opts, p.value, p.label, 'profile'));
    return opts;
}

/** 代理：对话补全预设名。'' = 酒馆此刻选中的补全槽。 */
export function listWorkerCompletionPresetOptions() {
    const opts = [{ value: '', label: '当前对话补全预设', kind: 'default' }];
    listCompletionPresetNames().forEach((n) => uniquePush(opts, n, n, 'preset'));
    return opts;
}

export function normalizeMainApiPreset(raw) {
    let s = String(raw || '').trim();
    if (s.startsWith('profile:')) s = s.slice('profile:'.length).trim();
    if (!s) return '';
    const profiles = listConnectionProfileOptions();
    const hit = profiles.find((p) => p.value === s || p.label === s);
    return hit ? hit.value : '';
}

export function normalizeWorkerLlmPreset(raw) {
    const s = String(raw || '').trim();
    if (!s || s.startsWith('profile:')) return '';
    const names = listCompletionPresetNames();
    if (!names.length) return s;
    return names.includes(s) ? s : '';
}

export function taskPresetNameOf(raw) {
    return normalizeWorkerLlmPreset(raw);
}

/** 旧版可能把 profile: 或补全名写进错误的键；打开设置 / 生成前洗一次。 */
export function migrateStoredPresetSettings(settings) {
    if (!settings || typeof settings !== 'object') return settings;
    settings.mainApiPreset = normalizeMainApiPreset(settings.mainApiPreset);
    settings.workerLlmPreset = normalizeWorkerLlmPreset(settings.workerLlmPreset);
    return settings;
}
