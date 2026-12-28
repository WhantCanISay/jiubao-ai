/**
 * 角色卡的"关联索引"：只给**名称**，不给正文。
 *
 * 为什么这么做（用户拍板）：读角色卡不该把开场白这种大块正文塞进上下文。
 * AI 真正需要先知道的是"这张卡跟什么挂着钩"——绑了哪几本世界书、当前聊天用哪几本、
 * 有哪些卡级局部正则、哪些扩展在这张卡上留了东西。知道名字之后，想深挖再自己调一轮工具。
 *
 * 数据来源（都是在 fork 源码里核对过的，不是猜的）：
 *   · 卡绑定的世界书：data.extensions.world（主）、data.character_book.name（内嵌）、角色附加书（两个分支都可读）
 *   · 当前聊天绑定的世界书：chatWorldInfo.globalSelection + chatWorldInfo.getNames()
 *     —— 只有"当前打开聊天的角色就是这张卡"时才给（别的卡身上列这个只会误导）
 *   · 卡级局部正则：data.extensions.regex_scripts（正则扩展的 engine.js 就是从这里跑卡级脚本的）
 *     能不能跑由 extension_settings.character_allowed_regex 里有没有这个头像决定
 *   · 全扩展扫描：遍历所有扩展设置，找"键名就是这张卡"或"条目里 avatar/character 指向这张卡"的地方，
 *     只回报路径名。
 *
 * 只回报名字还有一层安全意义：有些扩展会把密钥之类的东西挂在按角色分组的配置里，
 * 我们只给路径，永远不搬值。
 */
import { readCharAuxWorlds, readGlobalWorldSelection, readChatWorldNames } from './channels.js';

/** 用来认"这就是那张卡"的一组标识（小写）：头像文件名、去扩展名的头像、卡名、卡内名。 */
export function characterIds(ch) {
    const set = new Set();
    const push = (v) => {
        const s = String(v || '').trim().toLowerCase();
        if (s) set.add(s);
    };
    const data = (ch && ch.data) || {};
    push(ch && ch.avatar);
    push(String((ch && ch.avatar) || '').replace(/\.[a-z0-9]+$/i, ''));
    push(ch && ch.name);
    push(data.name);
    return set;
}

/** 卡级局部正则的名字（挂在卡自己的 extensions.regex_scripts 上）。 */
function cardRegexNames(ch) {
    const list = ch && ch.data && ch.data.extensions && ch.data.extensions.regex_scripts;
    const arr = Array.isArray(list) ? list : (list && typeof list === 'object' ? Object.values(list) : []);
    return arr.map((r, i) => {
        if (r == null) return '';
        if (typeof r === 'string') return r;
        return String(r.scriptName || r.name || r.id || ('第 ' + (i + 1) + ' 条'));
    }).filter(Boolean);
}

/** 角色卡扩展数据里的键名（把已知的那几个挑出来单说，其余当"其它键"列名字）。 */
function cardExtensionKeys(ch) {
    const ext = (ch && ch.data && ch.data.extensions) || {};
    const known = new Set(['world', 'regex_scripts']);
    return {
        all: Object.keys(ext),
        others: Object.keys(ext).filter((k) => !known.has(k)),
    };
}

/**
 * 全扩展扫描：在所有扩展设置里找跟这张卡有关联的地方，只回报路径名。
 * 认得两种关联：键名就是这张卡（按头像/卡名分组），或者条目里 avatar/character 字段指向这张卡。
 *
 * 这个扫描有四重上限（深度、命中条数、每个数组只看前 N 项、预算次数）。
 * 它们必须**跟着返回值一起报出去** —— 否则"没找到"会被读成"这张卡没被别的扩展引用"，
 * 而实际上可能只是被上限截掉了。
 */
function scanExtensionRefs(ctx, ids, opts = {}) {
    const skipTop = new Set(['disabledExtensions', 'hook_order', 'outfield-ai', ...(opts.skip || [])]);
    const hits = [];
    const seenObj = new WeakSet();
    const budgetTotal = Number(opts.budget) > 0 ? Number(opts.budget) : 20000;
    const limit = opts.limit || 40;
    const depthLimit = Number(opts.depth) > 0 ? Number(opts.depth) : 4;
    const arrayCap = Number(opts.arrayCap) > 0 ? Number(opts.arrayCap) : 200;
    let budget = budgetTotal;
    // 逐个记下"这次是不是被某个上限拦住了"，用来决定返回文本能说什么。
    const caps = { budget: false, depth: false, hits: false, array: false };
    const walk = (node, path, depth) => {
        if (budget-- < 0) { caps.budget = true; return; }
        if (depth > depthLimit) { caps.depth = true; return; }
        if (hits.length >= limit) { caps.hits = true; return; }
        if (!node || typeof node !== 'object') return;
        if (seenObj.has(node)) return;
        seenObj.add(node);
        if (Array.isArray(node)) {
            const n = Math.min(node.length, arrayCap);
            if (node.length > n) caps.array = true;
            for (let i = 0; i < n; i++) walk(node[i], path + '[' + i + ']', depth + 1);
            return;
        }
        let keys = [];
        try { keys = Object.keys(node); } catch { keys = []; }
        for (const k of keys) {
            if (!depth && skipTop.has(k)) continue;
            const child = node[k];
            const here = path ? path + '.' + k : k;
            if (ids.has(String(k).trim().toLowerCase())) { hits.push(here); continue; }
            if (child && typeof child === 'object' && !Array.isArray(child)) {
                let mark = '';
                try {
                    mark = String(child.avatar || child.character || child.chara || child.char || child.characterName || child.charaName || '');
                } catch { mark = ''; }
                if (mark && ids.has(mark.trim().toLowerCase())) { hits.push(here); continue; }
            }
            walk(child, here, depth + 1);
        }
    };
    let errored = '';
    try { walk(ctx.extensionSettings || {}, '', 0); } catch (e) { errored = (e && e.message) || String(e); }
    return {
        hits,
        errored,
        truncated: caps.budget || caps.depth || caps.hits || caps.array,
        caps,
        limits: { budget: budgetTotal, depth: depthLimit, hits: limit, arrayCap },
    };
}

/**
 * 一张卡的关联索引。current=true 表示当前打开聊天的角色就是这张卡（只有这时才报"当前聊天绑定的世界书"）。
 * 返回的全是**名字/键名**，没有任何正文。
 */
export async function characterLinks(ctx, ch, { current = false } = {}) {
    const data = (ch && ch.data) || {};
    const avatar = String((ch && ch.avatar) || '');
    const out = { name: String((ch && ch.name) || data.name || ''), avatar };

    // ── 世界书 ────────────────────────────────────────────────
    const worldbooks = [];
    const primary = data.extensions && data.extensions.world;
    if (primary) worldbooks.push(String(primary));
    const embedded = data.character_book && data.character_book.name;
    // 附加世界书：两个分支读法不同，收在 channels.js 一处。
    // 读不到时是 null（不是空数组）—— 空数组会让人以为"这张卡就是没有附加世界书"，那是假结论。
    const aux = await readCharAuxWorlds(ctx);
    if (Array.isArray(aux)) worldbooks.push(...aux.map(String));
    out.worldbooks = [...new Set(worldbooks.filter(Boolean))];
    out.auxWorldbooks = Array.isArray(aux) ? aux : [];
    out.auxWorldbooksUnknown = aux === null;
    out.embeddedWorldbook = embedded ? String(embedded) : '';
    out.embeddedWorldbookEntries = data.character_book && Array.isArray(data.character_book.entries)
        ? data.character_book.entries.length : 0;

    // ── 当前聊天绑定的世界书（只在这张卡就是当前角色时才有意义）──────
    const chatWb = current ? [...readGlobalWorldSelection(), ...readChatWorldNames()] : [];
    out.chatWorldbooks = [...new Set(chatWb.filter(Boolean))];
    out.chatWorldbooksNote = current
        ? '当前聊天额外绑定的世界书。'
        : '当前聊天的角色不是这张卡，因此不列出当前聊天的世界书。';

    // ── 卡级局部正则 ──────────────────────────────────────────
    const regexNames = cardRegexNames(ch);
    out.cardRegex = regexNames;
    if (regexNames.length) {
        let allowed = false;
        try {
            const allowList = ctx.extensionSettings && ctx.extensionSettings.character_allowed_regex;
            allowed = Array.isArray(allowList) && avatar ? allowList.includes(avatar) : false;
        } catch { allowed = false; }
        out.cardRegexAllowed = allowed;
        out.cardRegexNote = allowed
            ? '此卡已获准运行卡级局部正则（酒馆的正则扩展已启用此权限）。'
            : '此卡的卡级局部正则**尚未获准运行**。在正则扩展中勾选这张卡（酒馆将权限记录在 character_allowed_regex 中）。';
    }

    // ── 卡自己的扩展数据键 ────────────────────────────────────
    const extKeys = cardExtensionKeys(ch);
    out.cardExtensionKeys = extKeys.all;
    if (extKeys.others.length) out.cardExtensionOtherKeys = extKeys.others;

    // ── 全扩展扫描：别的地方还挂着这张卡的什么 ─────────────────
    const ids = characterIds(ch);
    const scan = scanExtensionRefs(ctx, ids);
    const refs = scan.hits;
    // 扫描上限必须一起报出去：不报，"没找到"就会被读成"这张卡没被别的扩展引用"，
    // 而真实原因可能只是被深度/条数/数组长度上限截掉了。
    out.extensionScan = {
        found: refs.length,
        truncated: scan.truncated,
        caps: scan.caps,
        limits: scan.limits,
        errored: scan.errored || '',
    };
    out.extensionScanNote = scan.errored
        ? ('扫描扩展设置时出错（' + scan.errored + '），扫描结果不完整。')
        : (scan.truncated
            ? ('扫描已达到上限（' + [
                scan.caps.depth ? '深度 ' + scan.limits.depth : '',
                scan.caps.hits ? '命中 ' + scan.limits.hits + ' 条' : '',
                scan.caps.array ? '每个数组仅扫描前 ' + scan.limits.arrayCap + ' 项' : '',
                scan.caps.budget ? '总预算 ' + scan.limits.budget + ' 步' : '',
            ].filter(Boolean).join('、') + '），结果可能不完整。')
            : '本次扫描未因达到上限而截断。');
    if (refs.length) {
        // 按顶层扩展名归拢，方便阅读
        const grouped = {};
        refs.forEach((p) => {
            const top = p.split('.')[0].split('[')[0];
            (grouped[top] = grouped[top] || []).push(p);
        });
        const REF_CAP = 10;
        out.extensionRefs = Object.keys(grouped).map((ext) => ({
            ext,
            paths: grouped[ext].slice(0, REF_CAP),
            // 每个扩展下面只列前 10 条：也标出来，不然看着像"这个扩展只有这些"。
            truncated: grouped[ext].length > REF_CAP,
            total: grouped[ext].length,
        }));
        out.extensionRefsNote = '其他扩展中与此卡相关的条目（仅列路径，不包含字段值）。'
            + '如需查看内容，请用 tavern_api / library_read 读取相应路径。';
    }
    const ATTACH_CAP = 20;
    const attachAll = characterAttachmentNames(ctx, avatar, { cap: 0 });
    out.attachments = attachAll.slice(0, ATTACH_CAP);
    out.attachmentsTruncated = attachAll.length > ATTACH_CAP;
    out.attachmentsTotal = attachAll.length;

    return out;
}

/** 角色附件名（酒馆的角色附件扩展按头像存）。只给名字。cap=0 表示不截断。 */
function characterAttachmentNames(ctx, avatar, opts = {}) {
    if (!avatar) return [];
    const cap = opts.cap === 0 ? 0 : (Number(opts.cap) > 0 ? Number(opts.cap) : Number.MAX_SAFE_INTEGER);
    try {
        const bag = (ctx.extensionSettings && ctx.extensionSettings.character_attachments) || null;
        if (!bag) return [];
        const list = bag[avatar];
        if (!Array.isArray(list)) return [];
        const all = list.map((f, i) => String((f && (f.name || f.file || f.url)) || ('附件 ' + (i + 1))));
        return cap > 0 ? all.slice(0, cap) : all;
    } catch { return []; }
}

/** 把人话版的关联索引拼出来（给 get_character 这种"一眼看全"的工具用）。 */
export function formatCharacterIndex(ch, links, fieldStats) {
    const L = [];
    L.push('角色卡：' + (links.name || '未命名'));
    if (fieldStats) {
        L.push('');
        L.push('字段（用 library_read characters/<名字>/<字段> 读取全文）：');
        Object.keys(fieldStats).forEach((f) => {
            const s = fieldStats[f];
            L.push('  ' + f + '：' + (s ? s + ' 字' : '空'));
        });
    }
    L.push('');
    L.push('关联项（仅列名称，内容需另行读取）：');
    L.push('  角色卡绑定的世界书（含主世界书与附加书）：' + (links.worldbooks.length ? links.worldbooks.join('、') : '（无）'));
    L.push('  角色附加世界书：' + (links.auxWorldbooksUnknown
        ? '当前宿主没返回这份清单（读取失败，不等于没有）'
        : (links.auxWorldbooks?.length ? links.auxWorldbooks.join('、') : '（无）')));
    if (links.embeddedWorldbook) {
        L.push('  内嵌世界书：' + links.embeddedWorldbook + '（' + links.embeddedWorldbookEntries + ' 条）');
    }
    L.push('  当前聊天绑定的世界书：' + (links.chatWorldbooks.length ? links.chatWorldbooks.join('、') : '（无）')
        + (links.chatWorldbooksNote ? '  —— ' + links.chatWorldbooksNote : ''));
    L.push('  卡级局部正则：' + (links.cardRegex.length ? links.cardRegex.join('、') : '（无）')
        + (links.cardRegexNote ? '\n     ' + links.cardRegexNote : ''));
    if (links.cardExtensionKeys && links.cardExtensionKeys.length) {
        L.push('  角色卡自身的扩展数据键：' + links.cardExtensionKeys.join('、'));
    }
    if (links.attachments && links.attachments.length) {
        L.push('  角色附件：' + links.attachments.join('、')
            + (links.attachmentsTruncated ? '（只列前 ' + links.attachments.length + ' 个，共 ' + links.attachmentsTotal + ' 个）' : ''));
    }
    if (links.extensionRefs && links.extensionRefs.length) {
        L.push('  其他扩展中与此卡相关的条目：');
        links.extensionRefs.forEach((g) => L.push('    ' + g.ext + ' → ' + g.paths.join('、')
            + (g.truncated ? '（此扩展仅列前 ' + g.paths.length + ' 条，共 ' + g.total + ' 条）' : '')));
        L.push('    ' + links.extensionRefsNote);
    } else {
        // 不再断言"扫了全部"：扫描是有上限的，得把上限说出来。
        // 不这么说，"没找到"会被读成"这张卡没被别的扩展引用"。
        L.push('  未在其他扩展中找到与此卡相关的条目。' + (links.extensionScanNote ? '（' + links.extensionScanNote + '）' : ''));
    }
    // 作者注释：设定常写在这里，而它不在上面任何一条"关联"里（既不属世界书也不属卡字段）。
    // 以前这里不给，模型查完世界书就收工，于是回答"找不到设定"。
    if (links.noteBlock) {
        L.push('');
        L.push(links.noteBlock);
        L.push('  ↑ 查找设定时，请平等对照这四类来源。世界书里没有的设定，仍可能出现在其他来源中。');
    }
    return L.join('\n');
}
