/**
 * 通路层 —— 每个功能动手之前，先问一句「这条路怎么走」。
 *
 * 三条路，按这个顺序选：
 *
 *   A 档 · 走酒馆自己的前端函数
 *       首选。它一次把「内存 / 文件 / 界面」三边对齐，还会发事件通知别的扩展，
 *       这些活酒保都不用自己干。
 *
 *   B 档 · 前端那条路不存在时，自己给后端发请求
 *       前端的函数没有，但后端有这个接口 —— 那就自己发。**必须做满四步收尾**（见 settleFloorWrite /
 *       下面那几个 refresh 函数）：先让前端把待保存的东西落盘 → 读写 → 就地把内存改对或只重画那一小块
 *       → 补发事件。少一步，用户下次随手一存就会把改动盖回去。
 *
 *   C 档 · 两边都没有
 *       明确报错，告诉用户"这台机器上做不到"。**绝不假装成功** —— 那比做不到更坏。
 *
 * 能力怎么知道：
 *   · 前端 —— 每次启动静态查（typeof，零请求）。就是 env.js 的 probeCapabilities()。
 *   · 后端 —— 读酒馆的 /version。它给的是 {"agent":"Luker:2.8.0:Cohee#1207", pkgVersion, gitRevision, …}，
 *             agent 的第一段就是分支名，gitRevision 是提交号。用「分支名 + 提交号」当指纹：
 *             指纹变了才重新推一遍后端通路，其余时间用存在用户设置里的那份（OFAI.settings.backendRoutes）。
 *             装在非 git 环境时提交号为空，退回版本号。
 *
 * 为什么不挨个发请求去探测后端：六十多个功能就是六十多个请求，启动会明显变慢，有的探测还带副作用。
 * 所以表写在代码里、按指纹失效；只有表里标了 null（不确定）的，才在第一次用到时试一次并记住结果。
 */
import { getCtx, OFAI } from './state.js';
import { probeCapabilities } from './env.js';
import { saveSettings } from './persist.js';
import { addLog } from '../ui/log.js';

/** 后端通路：名字 → 接口地址。名字是内部用的，接口地址才是真的。 */
const ROUTES = {
    worldinfoList: '/api/worldinfo/list',
    worldinfoGet: '/api/worldinfo/get',
    worldinfoEdit: '/api/worldinfo/edit',
    worldinfoDelete: '/api/worldinfo/delete',
    worldinfoPatch: '/api/worldinfo/patch',
    worldinfoGetBatch: '/api/worldinfo/get-batch',

    characterChats: '/api/characters/chats',
    characterEditAttribute: '/api/characters/edit-attribute',
    characterMerge: '/api/characters/merge-attributes',
    characterStatePatch: '/api/characters/state/patch',

    settingsGet: '/api/settings/get',
    settingsSave: '/api/settings/save',
    settingsPatch: '/api/settings/patch',

    presetsSave: '/api/presets/save',
    presetsDelete: '/api/presets/delete',
    presetsRestore: '/api/presets/restore',
    presetsStatePatch: '/api/presets/state/patch',

    chatSave: '/api/chats/save',
    chatGet: '/api/chats/get',
    chatMetaPatch: '/api/chats/meta/patch',
    chatDelete: '/api/chats/delete',
    chatRename: '/api/chats/rename',
    chatSearch: '/api/chats/search',
    chatRecent: '/api/chats/recent',
    chatStatePatch: '/api/chats/state/patch',
};

/**
 * 每个分支有哪些接口。true=确认有；false=确认没有；null=不确定（第一次用到时试一次，试完记住）。
 * 这张表是从两个分支的真实服务端代码里逐条拉出来的，不是猜的。
 * 主分支那份里那些 null，是这次没拉到对应文件、不敢写死的那几个。
 */
const PROFILES = {
    SillyTavern: {
        worldinfoList: true, worldinfoGet: true, worldinfoEdit: true, worldinfoDelete: true,
        worldinfoPatch: false, worldinfoGetBatch: false,
        characterChats: true, characterEditAttribute: true, characterMerge: true, characterStatePatch: false,
        settingsGet: true, settingsSave: true, settingsPatch: false,
        presetsSave: true, presetsDelete: true, presetsRestore: true, presetsStatePatch: false,
        chatSave: null, chatGet: null, chatDelete: null, chatRename: null,
        chatSearch: false, chatRecent: false, chatStatePatch: false, chatMetaPatch: false,
    },
    Luker: {
        worldinfoList: true, worldinfoGet: true, worldinfoEdit: true, worldinfoDelete: true,
        worldinfoPatch: true, worldinfoGetBatch: true,
        characterChats: true, characterEditAttribute: true, characterMerge: true, characterStatePatch: true,
        settingsGet: true, settingsSave: true, settingsPatch: true,
        presetsSave: true, presetsDelete: true, presetsRestore: true, presetsStatePatch: true,
        chatSave: true, chatGet: true, chatDelete: true, chatRename: true,
        chatSearch: true, chatRecent: true, chatStatePatch: true, chatMetaPatch: true,
    },
};

/** 分支名不认识时的默认态度：不写死，全按"不确定"处理，用到才试。 */
function unknownProfile() {
    const out = {};
    Object.keys(ROUTES).forEach((k) => { out[k] = null; });
    return out;
}

/* ────────────────────────── 版本指纹 ────────────────────────── */

let versionInfo = null;      // % 本次会话读到的 /version
let routesResolved = null;   // % 本次会话最终定下来的通路表（含运行时试出来的结果）

/**
 * 读酒馆的 /version。失败不抛，返回 null —— 读不到就当"分支未知"，一切照不确定处理。
 * 这个请求很轻（服务端只是回一个常量对象），启动时发一次没有任何感知。
 */
export async function readVersionInfo() {
    if (versionInfo) return versionInfo;
    const ctx = getCtx();
    try {
        const headers = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
        const res = await fetch('/version', { method: 'GET', headers });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const agent = String(data?.agent || '');
        versionInfo = {
            agent,
            fork: agent.split(':')[0] || '',
            // 2.9.0-rc.3 起 pkgVersion 改回"对应的酒馆版本"（1.19.0），Luker 自己是 lukerVersion。
            // 老版本没有 lukerVersion，就从 agent 的 "Luker:2.9.0-rc.2:Cohee#1207" 里取中间那段。
            version: String(data?.lukerVersion || agent.split(':')[1] || data?.pkgVersion || ''),
            revision: String(data?.gitRevision || ''),
            compat: String(data?.stCompatVersion || ''),
            isDocker: !!data?.isDocker,
        };
    } catch (e) {
        addLog('未能读取酒馆版本，后端通路标记为「不确定」', (e && e.message) || String(e));
        versionInfo = { agent: '', fork: '', version: '', revision: '', compat: '', isDocker: false };
    }
    return versionInfo;
}

/** 指纹 = 分支名 + 提交号（没有提交号就用版本号）。它变了，就说明后端代码动过了。 */
export function fingerprintOf(info) {
    if (!info) return '';
    const ver = info.revision || info.version || '';
    if (!info.fork && !ver) return '';
    return info.fork + '@' + ver;
}

/**
 * 把后端通路表同步到"当前这台机器"。
 * 指纹没变 → 什么都不做（直接用设置里那份）。指纹变了 → 重新推一遍并持久化。
 * force=true 时无视指纹重推（设置界面里的"重新检测"按钮用）。
 */
export async function syncChannels({ force = false } = {}) {
    const info = force ? (versionInfo = null, await readVersionInfo()) : await readVersionInfo();
    const fp = fingerprintOf(info);
    const storedFp = String(OFAI.settings.backendFingerprint || '');

    if (!force && fp && fp === storedFp && OFAI.settings.backendRoutes && typeof OFAI.settings.backendRoutes === 'object') {
        routesResolved = { ...OFAI.settings.backendRoutes };
        return { changed: false, fingerprint: fp, fork: info.fork, routes: routesResolved };
    }

    const base = PROFILES[info.fork] || unknownProfile();
    routesResolved = { ...base };
    // 认不出的分支：把"这里以前试出来的结果"留下来（换分支时不该串味，所以只在分支名相同时继承）
    const prevFork = String(OFAI.settings.backendFork || '');
    if (!PROFILES[info.fork] && prevFork === info.fork && OFAI.settings.backendRoutes) {
        Object.keys(ROUTES).forEach((k) => {
            if (OFAI.settings.backendRoutes[k] != null) routesResolved[k] = OFAI.settings.backendRoutes[k];
        });
    }

    OFAI.settings.backendFingerprint = fp;
    OFAI.settings.backendFork = info.fork;
    OFAI.settings.backendRoutes = { ...routesResolved };
    OFAI.settings.backendCheckedAt = Date.now();
    try { saveSettings(); } catch { /* 存不了也不影响本次会话 */ }
    addLog('已根据当前酒馆版本重新判断可用的后端通路', {
        fork: info.fork || '未知分支',
        version: info.version || '未知版本',
        revision: info.revision || '（无提交号）',
    });
    return { changed: true, fingerprint: fp, fork: info.fork, routes: routesResolved };
}

/**
 * 某个后端接口这台机器上有没有。
 * 表里是 null（不确定）时**不在这里发请求** —— 只回答"不确定"，
 * 由真正要用它的地方调 markRouteMissing() 把结果记下来。这样启动永远是零请求。
 */
export function hasRoute(name) {
    if (!routesResolved) {
        const stored = OFAI.settings.backendRoutes;
        routesResolved = (stored && typeof stored === 'object') ? { ...stored } : null;
    }
    const v = routesResolved ? routesResolved[name] : undefined;
    if (v === true) return true;
    if (v === false) return false;
    return null; // 不确定
}

/** 用完之后把"这台机器上没有这个接口"记下来，下次不再白试。 */
export function markRouteMissing(name) {
    if (!routesResolved) routesResolved = {};
    if (routesResolved[name] === false) return;
    routesResolved[name] = false;
    OFAI.settings.backendRoutes = { ...routesResolved };
    try { saveSettings(); } catch { /* ignore */ }
}

/* ────────────────────────── 功能通路表 ────────────────────────── */

/**
 * 每个功能：前端口（怎么判断它在不在）+ 后端口（不行时走哪个接口）。
 * front 收到的是 env.js 的能力表；back 是 ROUTES 里的名字（null = 这事本来就没有后端口）。
 */
const FEATURES = {
    // 改楼层正文：数据本来就在浏览器内存里，后端没有"更快的口"。
    // 前端能改就走前端；前端的批量改楼没有时，兜底是自己写数组 + 只重画改过的那几层。
    'floor.write': { front: (c) => c.ctxAvailable, back: null },

    // 删楼层 / 批量删：前端有现成函数（还会发渲染事件）。
    'floor.delete': { front: (c) => c.updateMessages || c.deleteMessage, back: null },

    // 整段重画（改完一堆楼层之后收尾用）。
    'floor.reprint': { front: (c) => c.reloadCurrentChat || c.printMessages, back: null },

    // 世界书：读 / 存 —— 两边都有，前端优先。
    'worldinfo.read': { front: (c) => c.worldInfoRead, back: 'worldinfoGet' },
    'worldinfo.save': { front: (c) => c.worldInfoWrite, back: 'worldinfoEdit' },

    // 新建一整本世界书：前端就是"存一本空书"，两边都能做；前端存不了才走后端的写接口。
    'worldinfo.book.create': { front: (c) => c.worldInfoWrite, back: 'worldinfoEdit' },

    // 删一整本：Luker 有现成函数；主分支只能自己发请求 —— 这是真·B 档。
    'worldinfo.book.delete': { front: (c) => c.worldInfoBookDelete, back: 'worldinfoDelete' },

    // 列表 / 刷新书单：前端的刷新函数两边都有。
    'worldinfo.list': { front: (c) => c.worldInfoNames, back: 'worldinfoList' },

    // 全局启用某本世界书：走平台自己的 /world 斜杠命令（它内部会把设置存好）。
    // **故意不给 B 档**：自己改设置文件的话，前端内存里那份"已选中的书"不会被更新，
    // 之后任何一次设置保存都会把它盖回去。这种情况宁可如实说做不到，也不做一半。
    'worldinfo.globalSelect': { front: (c) => c.slashCommands, back: null },

    // 设角色主世界书：平台通用的"写角色扩展字段"两边都有。
    // 真没有时的后备接口就是那个函数内部自己用的接口（写角色卡字段并落盘）。
    'worldinfo.charPrimary': { front: (c) => c.writeExtensionField, back: 'characterMerge' },

    // 把世界书绑到本次聊天：就是聊天元数据里的一个普通字段。
    'worldinfo.chatBind': { front: (c) => c.chatMetadata, back: null },
};

/**
 * 这个功能该走哪条路。
 * 'front' 前端有 → 走前端；'back' 前端没有但后端有/不确定 → 自己发请求；
 * 'none' 两边都没有 → 调用方必须明确报错，不许假装成功。
 */
export function routeFor(feature) {
    const spec = FEATURES[feature];
    if (!spec) return 'none';
    let caps = null;
    try { caps = probeCapabilities(false); } catch { caps = null; }
    let front = false;
    try { front = !!(caps && spec.front && spec.front(caps)); } catch { front = false; }
    if (front) return 'front';
    if (!spec.back) return 'none';
    // 表里写死没有 → 别再浪费一次请求
    if (hasRoute(spec.back) === false) return 'none';
    return 'back'; // 有，或不确定（不确定时值得试一次）
}

/** 给设置界面 / 排障用的一张总表。 */
export function channelStatus() {
    const caps = probeCapabilities(false);
    const out = [];
    Object.keys(FEATURES).forEach((name) => {
        const spec = FEATURES[name];
        const back = spec.back || '';
        out.push({
            feature: name,
            route: routeFor(name),
            backRoute: back,
            backPath: back ? (ROUTES[back] || '') : '',
            backKnown: back ? hasRoute(back) : null,
        });
    });
    return {
        fork: caps?.fork || '',
        backendFork: String(OFAI.settings.backendFork || ''),
        fingerprint: String(OFAI.settings.backendFingerprint || ''),
        version: versionInfo?.version || '',
        revision: versionInfo?.revision || '',
        checkedAt: Number(OFAI.settings.backendCheckedAt || 0),
        features: out,
    };
}

/**
 * 让聊天落盘。
 * 平台有"稍后写盘"（防抖）的就用它 —— 官方主分支**没有**那个函数，只有"立刻写盘"。
 * 立刻写盘在"边打字边存"的场合会很贵（每次全量序列化 + 重绘），所以没有防抖版时我们自己防抖。
 */
let chatSaveTimer = null;

export function scheduleChatSave() {
    const ctx = getCtx();
    try {
        if (typeof ctx.saveChatDebounced === 'function') { ctx.saveChatDebounced(); return true; }
        if (typeof ctx.saveChat !== 'function') return false;
        if (chatSaveTimer) clearTimeout(chatSaveTimer);
        chatSaveTimer = setTimeout(() => {
            chatSaveTimer = null;
            Promise.resolve().then(() => ctx.saveChat()).catch(() => { /* 存不下去不该打断用户正在做的事 */ });
        }, 800);
        return true;
    } catch { return false; }
}

/** 马上落盘（不能等防抖的场合，比如切换聊天之前）。 */
export async function flushChatSave() {
    const ctx = getCtx();
    if (chatSaveTimer) { clearTimeout(chatSaveTimer); chatSaveTimer = null; }
    try {
        if (typeof ctx.saveChat === 'function') { await ctx.saveChat(); return true; }
        if (typeof ctx.saveChatDebounced === 'function') { ctx.saveChatDebounced(); return true; }
    } catch (e) {
        addLog('写入磁盘失败', (e && e.message) || String(e));
    }
    return false;
}

/* ────────────────────── 读：世界书绑定（两边都能读） ────────────────────── */

/**
 * 读"全局启用"的世界书。
 * 酒馆把当前启用项放在世界书面板那个多选框里（选中项就是启用项）。
 * Luker 额外开了个只读属性，有就用它；主分支没有 —— 从界面读是唯一不花大代价的办法
 * （走设置接口读要拉整个设置，实测几十 MB，不值当）。
 */
export function readGlobalWorldSelection() {
    const ctx = getCtx();
    try {
        const sel = ctx.chatWorldInfo?.globalSelection;
        if (Array.isArray(sel)) return sel.map(String).filter(Boolean);
    } catch { /* 往下走界面 */ }
    try {
        const el = document.getElementById('world_info');
        if (!el) return [];
        return [...el.options].filter((o) => o.selected).map((o) => o.text).filter(Boolean);
    } catch { return []; }
}

/**
 * 读"本次聊天挂了哪些世界书"。
 * 两边都放在聊天元数据的同一个字段里，但形状不同：Luker 是一个数组，
 * 主分支是**一个字符串**（它的读取代码就是 `world_names.includes(那个值)`，写数组进去它会读不到）。
 * Luker 另有专用函数，有就用它（形状最准）。
 */
export function readChatWorldNames() {
    const ctx = getCtx();
    try {
        if (typeof ctx.chatWorldInfo?.getNames === 'function') {
            const v = ctx.chatWorldInfo.getNames();
            if (Array.isArray(v)) return v.map(String).filter(Boolean);
        }
    } catch { /* 往下读元数据 */ }
    let raw = null;
    try { raw = (ctx.chat_metadata || ctx.chatMetadata || {})['world_info']; } catch { return []; }
    if (raw == null) return [];
    if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
    if (typeof raw === 'string') return raw ? [raw] : [];
    if (typeof raw === 'object') {
        const list = raw.worlds || raw.names || raw.world_info;
        if (Array.isArray(list)) return list.map(String).filter(Boolean);
        if (typeof list === 'string') return list ? [list] : [];
    }
    return [];
}

/**
 * 读当前角色的"附加世界书"。
 * 这不是 Luker 专有功能：官方主分支的角色编辑页一直能挂多本额外世界书，数据在
 * world_info.charLore（持久化到 settings 的 world_info_settings 下），角色存的是去掉扩展名的头像键。
 * Luker 多的是 ctx.getCharaAuxWorlds() 这个便捷读取；官方则公开了 /getcharbook 斜杠命令，
 * 并通过 getContext().executeSlashCommandsWithOptions() 返回同一份列表（JSON 数组字符串）。
 * 两路都失败才返回 null（未知），绝不把读不到伪装成空列表。
 */
export async function readCharAuxWorlds(ctx = getCtx()) {
    try {
        const chid = ctx.characterId;
        const ch = chid != null ? ctx.characters?.[chid] : null;
        const avatar = ch?.avatar || chid;
        if (!avatar) return null;
        const fn = ctx.getCharaAuxWorlds;
        if (typeof fn === 'function') {
            const list = fn.call(ctx, avatar);
            if (Array.isArray(list)) return [...new Set(list.map(String).filter(Boolean))];
        }
        const run = ctx.executeSlashCommandsWithOptions || ctx.executeSlashCommands;
        if (typeof run !== 'function') return null;
        const res = await run.call(ctx, '/getcharbook type=additional', { showOutput: false, quiet: true });
        if (!res || res.isError || res.isAborted || res.isAbrupt || res.isBreak) return null;
        const pipe = typeof res === 'string' ? res : res.pipe;
        if (typeof pipe !== 'string' || !pipe.trim()) return null;
        const list = JSON.parse(pipe);
        return Array.isArray(list) ? [...new Set(list.map(String).filter(Boolean))] : null;
    } catch { return null; }
}

/**
 * 替换当前角色的附加世界书清单。官方角色编辑页自己也是调用 world-info.js 导出的 charSetAuxWorlds：
 * 它同时改内存里的 world_info.charLore 并走酒馆的设置防抖保存。Luker 的原生模块保留同一导出，
 * 所以两个分支都能用，不必直接写设置文件，也不会被下一次设置保存覆盖。
 * 名称顺序保留、去空白、去重；空数组 = 解除全部附加书。返回读回的实际列表。
 */
export async function replaceCharAuxWorlds(names, ctx = getCtx()) {
    const chid = ctx.characterId;
    const ch = chid != null ? ctx.characters?.[chid] : null;
    const avatar = ch?.avatar;
    if (!avatar) throw new Error('没有当前角色，改不了角色附加世界书。');
    const next = [...new Set((Array.isArray(names) ? names : [names]).map((x) => String(x ?? '').trim()).filter(Boolean))];
    let mod;
    try { mod = await import('/scripts/world-info.js'); } catch (e) {
        throw new Error('当前酒馆加载不到原生 world-info 模块，改不了角色附加世界书：' + (e?.message || e));
    }
    if (typeof mod.charSetAuxWorlds !== 'function') {
        throw new Error('当前酒馆的 world-info 模块没有提供 charSetAuxWorlds，改不了角色附加世界书。');
    }
    // 官方 getCharaFilename 的同一规则：去掉头像最后一个扩展名，保留其余名称。
    const fileKey = String(avatar).replace(/\.[^./\\]+$/, '');
    mod.charSetAuxWorlds(fileKey, next);
    const got = await readCharAuxWorlds(ctx);
    if (Array.isArray(got)) {
        if (got.length !== next.length || got.some((x, i) => x !== next[i])) {
            throw new Error('写入后读回的角色附加世界书与请求不一致，未把它当作成功。');
        }
        return got;
    }
    // 原生 setter 已成功执行；某些实现没有读取命令时不能确认回读，但不应把已生效的写入说成失败。
    return next;
}

/* ────────────────────────── B 档：自己发请求 ────────────────────────── */

/**
 * 自己给后端发一个请求（B 档用）。
 * 统一带酒馆的请求头（里面有 csrf），统一超时，错误说人话。
 * 404 会被记成"这台机器上没有这个接口"，下次不再白试。
 */
export async function tavernPost(path, body, { timeoutMs = 20000, routeName = '' } = {}) {
    const ctx = getCtx();
    const url = String(path || '');
    if (!url) throw new Error('B 档调用缺少接口地址');
    const headers = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body == null ? {} : body),
            signal: ac ? ac.signal : undefined,
        });
    } catch (e) {
        if (timer) clearTimeout(timer);
        const why = (e && e.name === 'AbortError') ? ('超过 ' + Math.round(timeoutMs / 1000) + ' 秒仍未收到响应') : ((e && e.message) || String(e));
        throw new Error('当前酒馆的 ' + url + ' 接口调用失败：' + why);
    }
    if (timer) clearTimeout(timer);

    const text = await res.text();
    if (res.status === 404) {
        // 404 有两种意思，必须分清：
        //   · 路由本身不存在 —— express 的默认 404 会回 "Cannot POST /api/xxx"（说明这台酒馆没这个接口）
        //   · 路由在，但要动的东西不在 —— 比如删一本不存在的世界书，接口自己 sendStatus(404)
        // 早先一律当成"没这个接口"会把第二种误记成"这台机器做不到"，所以只认前一种。
        const routeMissing = /Cannot\s+(POST|GET|PUT|DELETE)\s/i.test(text);
        if (routeMissing) {
            if (routeName) markRouteMissing(routeName);
            throw new Error('当前酒馆未提供 ' + url + ' 接口（可能与酒馆分支或版本有关）。');
        }
        throw new Error('接口可用，但找不到目标项（' + url + ' 返回 404）。');
    }
    if (!res.ok) {
        throw new Error('返回 ' + url + ' 返回 ' + res.status + '：' + String(text || '').slice(0, 300));
    }
    try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
}

/* ────────────────────────── 四步收尾 ────────────────────────── */

/**
 * 第 1 步：让前端把它手里"待保存"的东西先落盘。
 * 顺序很重要 —— 必须在我们动手之前。前端内存里那份是权威副本，
 * 它手里有没存完的东西时我们去改文件，等它一存就把我们的改动盖掉。
 */
export async function flushPendingSaves() {
    await flushChatSave();
}

/** 第 3 步之一：只重画指定的那几层，不是整段重画。 */
export async function refreshFloors(ids) {
    const ctx = getCtx();
    const list = (Array.isArray(ids) ? ids : [ids]).filter((n) => Number.isInteger(n) && n >= 0);
    if (!list.length) return 0;
    if (typeof ctx.updateMessageBlock !== 'function') return 0;
    let n = 0;
    for (const id of list) {
        const msg = Array.isArray(ctx.chat) ? ctx.chat[id] : null;
        if (!msg) continue;
        try { ctx.updateMessageBlock(id, msg, { rerenderMessage: true }); n++; } catch { /* 一层的显示失败不该挡住别的层 */ }
    }
    return n;
}

/**
 * 第 3 步之二：刷新世界书书单。
 *
 * ⚠️ **这个动作很贵，绝不能每次写完世界书都做。**
 * 平台的这个刷新函数内部会去拉 /api/settings/get，而那个接口会把整个设置**连带全部预设**读一遍。
 * 实测：52 MB / 153 秒。每次写都刷 = 每存一次世界书冻两分半钟。
 * 所以只在"书单真的变了"的时候调（新建整本 / 删整本），而且：
 *   · 不 await —— 写操作立刻返回，刷新放后台；
 *   · 同一段时间只刷一次，连着建好几本不会排队刷很多遍；
 *   · 刷不动也无所谓：数据已经落盘了，用户刷新一下页面就能看见。
 */
let worldListRefreshPending = false;

export function refreshWorldInfoListSoon(reason = '') {
    const ctx = getCtx();
    if (typeof ctx.updateWorldInfoList !== 'function') return false;
    if (OFAI.settings.refreshWorldInfoListAfterChange === false) {
        addLog('世界书列表已变更（新建 / 删除）', '按当前设置，未在后台刷新列表。刷新酒馆页面即可看到变更。');
        return false;
    }
    if (worldListRefreshPending) return true;
    worldListRefreshPending = true;
    addLog('正在后台刷新世界书列表', (reason || '') + ' 如果面板未显示变更，请刷新页面。'
        + '（酒馆需要重新读取全部设置和预设。预设较多时，数据量可达几十 MB，因此在后台刷新，不阻塞当前操作。）');
    Promise.resolve()
        .then(() => ctx.updateWorldInfoList())
        .catch((e) => addLog('世界书列表刷新失败。内容已保存，刷新页面即可查看。', (e && e.message) || String(e)))
        .finally(() => { worldListRefreshPending = false; });
    return true;
}

/** 要"现在就看到结果"时才用这个（会等，可能很慢 —— 见上面那段警告）。 */
export async function refreshWorldInfoList() {
    const ctx = getCtx();
    if (typeof ctx.updateWorldInfoList !== 'function') return false;
    try { await ctx.updateWorldInfoList(); return true; } catch (e) { addLog('刷新世界书列表失败', (e && e.message) || String(e)); return false; }
}

/**
 * 第 3 步之三：刷新世界书编辑器。
 * 便宜（只是把编辑器切到这本书，触发一次单本读取）。
 * 注意：主分支的"保存世界书"不吃第四个参数，所以保存完编辑器不会自己刷 —— 得我们自己叫一声。
 * 它只在"这本正在编辑器里打开着"时才动手，没打开就什么都不做，所以随便叫。
 */
export async function refreshWorldInfoEditor(name) {
    const ctx = getCtx();
    if (typeof ctx.reloadWorldInfoEditor !== 'function') return false;
    try { await ctx.reloadWorldInfoEditor(name, true); return true; } catch (e) { addLog('刷新世界书编辑器失败', (e && e.message) || String(e)); return false; }
}

/**
 * 世界书写完之后的标准收尾。
 * listChanged=true 只在"书的增删"时给 —— 改条目内容不会让书单变，别为它付那个代价。
 */
export async function settleWorldInfoWrite(name, { listChanged = false } = {}) {
    if (listChanged) refreshWorldInfoListSoon('世界书列表已变更');
    if (name) await refreshWorldInfoEditor(name);
}
