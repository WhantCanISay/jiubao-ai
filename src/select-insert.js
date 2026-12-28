// 选中酒馆页面里的内容 → 插到酒保输入框（或落到工作区再引用）。
//
// 用户要的四件事，也是这里的四条设计：
//  1. **一步到位的小胶囊**：选中就在选区正下方冒出一个写着「插入到光标处」的胶囊按钮，
//     点一下就插好，没有二级菜单（原来那套"＋ 再展开菜单"已经删掉了）。
//     **页面上任何地方选中非空文字都该出钮**：酒馆正文、角色卡、酒保侧栏里的字、输入框里的字，
//     连**同源 iframe 里**的字都算（各自挂同一套监听，坐标换算回主页面）。
//     唯一不管的是我们自己弹出来的胶囊/浮层 —— 点它自己会重进选区处理。
//  2. **输入框里只出现一个短指代**：插进去的是 ［引用1］ 这种短标记，**原文不进输入框**。
//     用户自己绕着这个指代写话（"你看看这段（指代1）为什么是这个文风"），排版不会被我们打断。
//  3. **原文作为"随消息一起走的块"**：每块在输入框上方显示成一张小胶囊卡片（序号 + 来源摘要，
//     点开看全文，× 单独删掉这一块）。发消息时它们和正文一起组装，正文逐字原样送达。
//  4. **不主动打开酒保对话框**：侧栏本来就开着就直接插进输入框；没开就暂存下来，
//     等用户自己打开侧栏时再补进去（绝不替他弹面板）。
//
// 定位为什么不是"网页标题 + 链接"：这个插件只在酒馆这一个页面里活动，"哪个网页"对它毫无意义。
// 来源写成酒保库里对应的路径、区域和定位元数据，只陈述出处，不写操作建议：
//   · 酒馆聊天楼层 → 给**绝对件** chats/<角色名>/<聊天文件名>/<楼号>（library_read 直接能读，
//     切了聊天也还是它）；角色名或聊天文件名有一个拿不到，就退回 chats/@current/<楼号>，
//     并在来源行里明说"（用 @current 写的，切聊天后可能不再是它）"—— 绝不假装它是绝对地址；
//   · 酒馆其它面板（角色卡 / 世界书 / 预设 …）→ 能写出确定路径就写（如 characters/<名>），
//     写不出就只报区域名 + 一句"拿不准路径，要核对就 library_grep 搜这句话"；
//     这些地方**没有地址、内容会随页面变**，所以来源行里只标快照事实，不写如何处理；
//   · 酒保自己的界面 → **也要认出来源，绝不出现"未识别区域"**：
//     对话区指到「会话标题 + 第几条消息（你是 AI）」，文件预览指到 ws 路径 + 行号，
//     日志区指到日志，其它浮层（子 agent 面板等）指到"酒保面板"。
//     这些浮层弹出时是 document.body 的子节点、不在 #ofai-sidebar 里，所以必须显式认 —— 见 ofaiOwnSource()；
//   · 什么都不像 → 如实说"未识别区域"，照样给一句 library_grep 搜原文的线索；
//   · iframe 里的字 → 按"iframe 区域名"处理（同样带快照说明）。
//
// **行号是元数据，绝不混进正文**：从文件预览里选一段代码时，行号只会出现在来源那一行
// （`行号元数据 startLine=12 endLine=18`），引用段里 `内容：` 后面
// 逐字就是用户选中的原文 —— 不让模型以为行号也是正文。
//   —— 拿不到就如实说拿不到，绝不编一个看起来像路径的东西。
// 这段定位就是卡片上的来源摘要，也是引用段里每条前面的"（来源：…）"，两边用的是同一个字符串。

import { OFAI, toast, noteUserActivity } from './state.js';
import { currentChatKey, currentCharacterName } from './env.js';
import { encodeSeg } from './util.js';
import { isMobileLayout, pinModalToVisualViewport, syncModalToVisualViewport } from '../ui/dom.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from '../ui/shield.js';
// addLog 是给"引用内容没能存到工作区"那条兜底分支用的：那一步本该优雅降级（把原文直接附在
// 消息里），从前这个文件里既没 import 也没定义 addLog —— 一旦真的走到那条分支，
// 兜底本身会抛 ReferenceError，把"降级"变成"整条引用流程炸掉"。补上这个 import（用的是
// 侧栏日志那套，和文件里其余提示方式一致：界面只说人话，技术细节进侧栏日志）。
import { addLog } from '../ui/log.js';
import { iconEl } from '../ui/icons.js';
import { applyInlineValue, beginInlineTokenDrag, configureInlineTokens, extendInlineTokenDrag, insertInlineText, readInlineValue, syncInlineTokens, takeAdjacentToken } from '../ui/inline-input.js';
import {
    bodyQuoteNumbers,
    insertTextForQuote,
    makeQuoteRecord,
    nextQuoteNumber,
    parseQuoteBlock,
    quoteMark,
    quoteNumbersIn,
    quoteSummary,
    relabelPastedQuotes,
    rewriteQuoteMarksByBody,
    stripQuoteMark,
} from './quotes.js';

const INLINE_MAX = 1800;        // 超过这么多字就不内联了，改存工作区再引用
const QUOTE_DIR = 'quotes';
const BTN_ID = 'ofai-quote-btn';
const QUOTE_HOST_ID = 'ofai-quote-pending';   // 输入框上方那排引用小卡片
const QUOTE_MODAL_ID = 'ofai-quote-modal';    // 点开卡片看全文的那个浮层
const LABEL = '插入到光标处';   // 按钮上的字，也是悬停/无障碍名字，就这一句、用户一眼看懂
const SNIPPET_MAX = 24;         // snippet 取选中文字的前 24 个字（去掉换行、压掉多余空格）
const UNKNOWN_REGION = '酒馆页面（未识别区域）';
const CHAT_REGION = '酒馆聊天楼层';
// 酒保自己的界面也"有来源"：对话区能指到会话+第几条消息，文件预览能指到 ws 路径+行号。
// 从前这些地方要么被笼统地叫成"酒保侧栏"，要么（浮层弹到 body 上时）直接掉成"未识别区域"。
const OFAI_FILE_REGION = '酒保文件预览';
const OFAI_CHAT_REGION = '酒保对话';
const OFAI_PANEL_REGION = '酒保面板';
const OFAI_SIDEBAR_REGION = '酒保侧栏';
// 工作区文件的内容：原处是那个文件本身，AI 直接读路径最准，所以快照说明要指向路径（跟"网页快照"不同）。
const WS_FILE_NOTE = '（快照：文件之后可能被改过）';
// 拿不到绝对件、只能用 @current 指代时，来源行标明作用域与可能变化的指向。
const CURRENT_NOTE = '（@current；切换聊天后指向可能变化）';
// 没有地址的地方（面板/侧栏/输入框/iframe 内容）：标注内容随页面变化的快照事实。
const SNAPSHOT_NOTE = '（快照：原处内容可能已变化）';
// 酒馆自己的聊天文件名带后缀，剥掉它当库里的 file 段（parseLibraryPath 认 chats/<角色>/<文件>/<楼号>）。
const CHAT_FILE_EXT = /\.jsonl?$/i;

// ── 纯逻辑（可单测，不碰 DOM）─────────────────────────────────────────

/** 文件名里能用的短标识：去掉路径/标点，截短。 */
export function slugOf(s, max = 24) {
    const t = String(s == null ? '' : s)
        .replace(/[\u0000-\u001f]/g, ' ')
        .replace(/[\\/:*?"<>|#%]+/g, ' ')
        .replace(/\s+/g, '-')
        .replace(/^[-\s]+|[-\s]+$/g, '');
    return (t || 'quote').slice(0, max);
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 落盘用的文件名：quotes/20260928-220612-区域名-尾巴.md */
export function quoteFileName(when, title, rand) {
    const d = when instanceof Date ? when : new Date(when || Date.now());
    const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
        + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
    const tail = String(rand == null ? Math.random().toString(36).slice(2, 6) : rand);
    return QUOTE_DIR + '/' + stamp + '-' + slugOf(title) + '-' + tail + '.md';
}

/** 选区快照用的短句：去掉换行、把连续空白压成一个空格，只留前 24 个字。 */
export function snip(text, max = SNIPPET_MAX) {
    const t = String(text == null ? '' : text)
        .replace(/[\r\n]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return t.slice(0, max);
}

/** 落盘文件名拿什么当名字：优先区域名（酒馆聊天楼层 / 角色卡…），没有就用兜底名。 */
export function nameForSource(src) {
    const s = src || {};
    const region = String(s.region || '').trim();
    return region || (s.kind === 'chat' ? CHAT_REGION : UNKNOWN_REGION);
}

/**
 * 酒馆聊天楼层的**绝对路径**：chats/<角色名>/<聊天文件名>/<楼号>。
 *
 * 为什么不用 chats/@current/<楼号>：@current 指的是"此刻酒馆打开的那个聊天"，
 * 用户切了聊天之后 AI 再去读就跑到别的文件里去了 —— 引用送出去之后不该再有这种歧义。
 *
 * 取名规则跟库里自己的写法对齐（见 library.js / surfaces.js 的 chats 那一族：
 * 列表给 chats/<角色>/<文件>，parseLibraryPath 认 chats/<角色>/<文件>/<楼号>）：
 *   · 段名做 encodeURIComponent（util.js 的 splitPath 解析时会 decode，两头对得上），
 *     名字里带 / 或 % 也不会把路径拆歪；
 *   · 聊天文件名先剥掉 .jsonl 后缀 —— 库里的 file 段就是不带后缀的那个名字。
 *
 * 角色名或聊天文件名有一个拿不到，就返回 null（调用方退回 @current 并写明）。
 */
export function chatLibraryPath(character, chatFile, floor) {
    const ch = String(character == null ? '' : character).trim();
    const file = String(chatFile == null ? '' : chatFile).trim().replace(CHAT_FILE_EXT, '');
    const f = String(floor == null ? '' : floor).trim();
    if (!ch || !file || !f) return null;
    return 'chats/' + encodeSeg(ch) + '/' + encodeSeg(file) + '/' + f;
}

/** 楼层来源的定位：能拿到绝对件就写绝对件，拿不到退回 @current 并把话说明白。 */
export function chatSourceInfo({ floor, role, character, chatKey, chatId } = {}) {
    const f = String(floor == null ? '' : floor).trim();
    const abs = chatLibraryPath(character, chatKey || chatId, f);
    if (abs) return { path: abs, note: '', absolute: true };
    return { path: f ? 'chats/@current/' + f : '', note: CURRENT_NOTE, absolute: false };
}

/**
 * 来源那行：只陈述区域、路径、片段、行号、快照与字数。
 * 有能读的 path 就给 path；只有区域名就如实说"路径拿不到"，附原文片段。
 * 没有地址的地方（面板/侧栏/输入框/iframe）额外标一句"这是快照"—— 内容随页面变，
 * 但短内容原文就在引用段里、长内容/图片在工作区，AI 手里本来就有一份，直接看就行。
 * 无论哪条路都不写网页标题、不写 http(s) 链接 —— 这插件只在酒馆里活动，网页链接对 AI 没用。
 */
export function describeSource(src) {
    const s = src || {};
    const region = String(s.region || '');
    const path = String(s.path || '').trim();
    const note = String(s.pathNote || '').trim();
    const snippet = String(s.snippet || '').trim();
    const where = region || (s.kind === 'chat' ? CHAT_REGION : UNKNOWN_REGION);
    // 酒保自己的界面 / 工作区文件：这两类区域名本身就是完整的说法，不要再套"酒馆「…」区域"。
    const ownish = s.ofai === true || s.kind === 'wsfile' || /^酒保/.test(where) || /^工作区文件/.test(where);
    const bits = [];
    if (s.kind === 'chat') {
        bits.push(where + (s.floor != null && s.floor !== '' ? '第 ' + s.floor + ' 楼' : ''));
        if (s.role) bits.push(s.role + ' 楼层');
    } else if (where === UNKNOWN_REGION || /^酒馆/.test(where) || ownish) {
        bits.push(where);                     // 已经是"酒馆页面 #xxx"/"酒保 …"这种写法了，别再套一层
    } else {
        bits.push('酒馆「' + where + '」区域');
    }
    if (path) bits.push('路径：' + path + note);
    else if (snippet) {
        bits.push('原文片段：「' + snippet + '」');
    }
    // 行号：**元数据字段**，写在来源这一行里，跟正文彻底分开。
    // 用户的原话："别让 AI 以为行号也是正文的一部分" —— 所以这里给的是 startLine/endLine 这种
    // 结构化写法，而且明说它跟正文无关；正文（引用段里"内容："后面那一段）一个字都不动。
    const sl = Number(s.startLine);
    if (Number.isFinite(sl) && sl > 0) {
        const el2 = Number(s.endLine);
        const el = Number.isFinite(el2) && el2 >= sl ? Math.floor(el2) : Math.floor(sl);
        bits.push('行号元数据 startLine=' + Math.floor(sl) + ' endLine=' + el);
    }
    // 快照说明：没有确定地址的地方都标上（聊天楼层是确定地址，不标）。
    // 文案可以按来源换（工作区文件要说"以那个路径里的为准"，见 WS_FILE_NOTE）。
    if (s.snapshot) bits.push(String(s.snapshotNote || SNAPSHOT_NOTE));
    if (s.chars) bits.push(s.chars + ' 字');
    return '【引用自 ' + bits.join(' · ') + '】';
}

/** 落盘用的路径是 quotes/xxx.md；引用给 AI 时要写成 ws/quotes/xxx.md —— ws/ 是全库路径里
 *  "当前工作区"那一层，library_read / @ 引用都认这个前缀，直接写 quotes/ 它找不到。 */
export function asWorkspaceCite(path) {
    const p = String(path || '').replace(/^\/+/, '');
    if (!p) return '';
    return /^ws\//.test(p) ? p : 'ws/' + p;
}

/**
 * 一条内容该以什么身份进清单（纯逻辑，探针直接测这个）：
 *   image —— 选中的是图片：走附件（模型直接看得到），清单里只记来源和图片路径；
 *   file  —— 文字太长：落到工作区 quotes/，清单里给 ws/ 路径让 AI 需要时去读；
 *   text  —— 短文字：清单里直接带原文。
 */
export function planQuote({ text, image, path, cite, srcLine, file, src } = {}) {
    if (image) return { kind: 'image', text: '', path: path || '', cite: cite || '', srcLine: srcLine || '', src: src || null };
    const body = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (path || file) return { kind: 'file', text: body, path: path || '', cite: cite || (path ? asWorkspaceCite(path) : ''), srcLine: srcLine || '', src: src || null };
    return { kind: 'text', text: body, path: '', cite: '', srcLine: srcLine || '', src: src || null };
}

/** 浮层高度上限：可见高度的 72%，再高就内部滚动。跟 CSS 里的 min(72dvh, 72vh) 是同一个数。 */
export const QUOTE_MODAL_MAX_RATIO = 0.72;

/**
 * 把选区快照里那些**结构化来源字段**抠成一份干净的普通对象，挂到引用记录上（record.src）。
 *
 * 为什么要显式挑字段，不能整个 `cur` 塞进去：
 *   · `cur` 里混着量位置用的 DOM 和几何（`image` 是 <img>、`rect`/`boxRect` 是矩形），
 *     记录要跟着会话落盘（IndexedDB 结构化克隆），塞一个元素进去会直接 DataCloneError；
 *   · 只要**能序列化的基本类型**，落盘、跨端同步、单测都不会炸。
 * 行号（startLine/endLine）就在这份字段里 —— 它是元数据，跟正文分开走。
 */
export function srcForRecord(cur) {
    const s = cur || {};
    const put = (o, k) => { if (s[k] !== undefined && s[k] !== null) o[k] = s[k]; };
    const out = {};
    ['kind', 'region', 'path', 'pathNote', 'snapshot', 'snapshotNote',
        'startLine', 'endLine', 'snippet', 'chars',
        'floor', 'role', 'absolute', 'chatKey', 'charKey',
        'ofai', 'wsPath', 'wholeFile', 'convId', 'msgNo', 'iframe', 'frameId',
    ].forEach((k) => put(out, k));
    return out;
}

/**
 * 布局视口坐标 → 视觉视口坐标。**只在不缩放（scale=1）时是恒等变换**；手机双指放大后
 * visualViewport 的 offsetLeft/offsetTop 是"布局坐标"（要乘上缩放比才是视觉坐标），
 * 直接拿它当 fixed 的 top 会算歪，所以这里按布局坐标的老规矩反算一次。
 * 桌面浏览器 scale 恒为 1，就是原样返回。
 */
export function toVisualViewportPoint(x, y, view) {
    const v = view || {};
    const vx = Number.isFinite(Number(v.x)) ? Number(v.x) : 0;
    const vy = Number.isFinite(Number(v.y)) ? Number(v.y) : 0;
    const scale = Number.isFinite(Number(v.scale)) ? Number(v.scale) : 1;
    const s = scale > 0 ? scale : 1;
    return {
        x: (Number(x) - Number(vx || 0)) * s,
        y: (Number(y) - Number(vy || 0)) * s,
    };
}

/**
 * 当前真正"看得见"的那块矩形（相对视口左上角）。有 visualViewport 就用它
 * （手机地址栏收放 / 键盘弹出 / 双指放大都改它）；没有就退回窗口。
 */
export function visibleViewportRect(win) {
    const w = win || (typeof window === 'undefined' ? null : window);
    if (!w) return { left: 0, top: 0, width: 0, height: 0 };
    const v = w.visualViewport;
    if (v && Number.isFinite(Number(v.width)) && Number(v.width) > 0
        && Number.isFinite(Number(v.height)) && Number(v.height) > 0) {
        return {
            left: Number(v.offsetLeft || 0),
            top: Number(v.offsetTop || 0),
            width: Number(v.width),
            height: Number(v.height),
        };
    }
    const de = w.document && w.document.documentElement ? w.document.documentElement : null;
    return {
        left: 0,
        top: 0,
        width: Number((de && de.clientWidth) || w.innerWidth || 0),
        height: Number((de && de.clientHeight) || w.innerHeight || 0),
    };
}

/**
 * 点开卡片看全文的那个浮层该放哪、能多高（**纯计算，不碰 DOM**，探针直接测这个）。
 *
 * 规矩（用户手机端实测那条 bug 就是没守这些）：
 *  1. 位置一律按 visibleViewportRect() 算 —— 也就是 visualViewport（含 offsetTop/offsetLeft），
 *     没有 visualViewport 才退回窗口。绝不按 0 或者 innerHeight 硬算。
 *  2. 结果整块夹在可见区里：top >= vv.top、bottom <= vv.top+vv.height、left >= vv.left、
 *     right <= vv.left+vv.width；高度再高也不超过"可见高度 × 72%"和"可见高度 - 上下留白"。
 *  3. 引用卡片在屏幕上半边就开在它**下面**，在下半边就开在它**上面**（空间都不够时挑宽的那边，
 *     剩下的交给内部滚动，绝不整块溢出）。
 *
 * anchor / vv 给的都必须是**相对视口左上角**的坐标（页面里是 getBoundingClientRect() 的结果）。
 */
export function placeQuotePanel(anchor, vv, opts) {
    const o = opts || {};
    const v = vv || { left: 0, top: 0, width: 0, height: 0 };
    const pad = Number.isFinite(Number(o.pad)) && Number(o.pad) >= 0 ? Number(o.pad) : 8;
    const gap = Number.isFinite(Number(o.gap)) && Number(o.gap) >= 0 ? Number(o.gap) : 8;
    const ratio = Number.isFinite(Number(o.maxRatio)) && Number(o.maxRatio) > 0
        ? Number(o.maxRatio) : QUOTE_MODAL_MAX_RATIO;
    const want = Number.isFinite(Number(o.wantWidth)) ? Number(o.wantWidth) : 0;
    const vvW = Math.max(0, Number(v.width) || 0);
    const vvH = Math.max(0, Number(v.height) || 0);
    const vvL = Number(v.left) || 0;
    const vvT = Number(v.top) || 0;

    // 宽度：先按"想要的宽度"（css 里那个 max-width），再夹进可见区（左右都不许冒出去）。
    const width = Math.max(0, Math.min(want > 0 ? want : vvW, vvW - pad * 2));
    // 高度上限：可见高度的 72%，并且上下还得各留出 pad+gap，绝不顶到屏幕外。
    const cap = Math.max(0, Math.min(vvH * ratio, vvH - (pad + gap) * 2));

    const a = anchor || null;
    const aTop = a && Number.isFinite(Number(a.top)) ? Number(a.top) : null;
    const aBottom = a && Number.isFinite(Number(a.bottom)) ? Number(a.bottom) : null;
    const aLeft = a && Number.isFinite(Number(a.left)) ? Number(a.left) : null;
    const aRight = a && Number.isFinite(Number(a.right)) ? Number(a.right) : null;

    // 上方/下方各剩多少空间（用可见区来量，不是整个窗口）。卡片拿不到就当它贴在顶部。
    const above = aTop == null ? 0 : (aTop - gap) - vvT;
    const below = aBottom == null ? vvH : (vvT + vvH) - (aBottom + gap);
    // 卡片在上半边 → 开在下面；在下半边 → 开在上面；上下都放不下时挑空间大的那边。
    const preferBelow = aTop == null
        ? true
        : (aTop - vvT < vvH / 2 ? true : (aBottom - vvT > vvH / 2 ? false : below >= above));
    // 高度：既不超过 cap，也不超过"那一侧真正剩的空间"，还不能超过可见区本身装得下的高度。
    // 最后这一条最关键：可见区被键盘/地址栏压到比 cap 还矮时，不取这个最小值就会算出一个
    // 比可见区还高的框子，夹取之后整块冒到屏幕外面去。
    const space = Math.max(0, preferBelow ? below : above);
    const height = Math.max(0, Math.min(cap, space, vvH - pad * 2));
    const top = preferBelow
        ? (aBottom == null ? vvT + pad : aBottom + gap)
        : (aTop == null ? (vvT + vvH) - pad - height : aTop - gap - height);

    // 横向**始终居中**在可见区里。
    // 之前是"贴着卡片左边"，于是卡片在屏幕右侧时（手机、或侧栏在右边时）会被夹取成右对齐、
    // 整块贴着屏幕边。这是个带遮罩的模态框，居中才对。
    const wantLeft = vvL + (vvW - width) / 2;
    const left = Math.max(vvL + pad, Math.min(wantLeft, (vvL + vvW) - width - pad));
    // 纵向最后再夹一次：先守下边（不许掉出屏幕外），再守上边。
    // 上边这条放最后，才保证"实在放不下时"框子贴住可见区顶边、而不是被推到下面看不见。
    const top2 = Math.max(vvT + pad, Math.min(top, (vvT + vvH) - pad - height));

    return { left, top: top2, width, height, side: preferBelow ? 'below' : 'above' };
}

/** 落盘文件的内容：先定位（跟卡片/引用段里那条来源行是同一套写法），再原文。 */
export function buildQuoteFile(text, src) {
    const s = src || {};
    return describeSource(Object.assign({}, s, { chars: String(text || '').length }))
        + (s.kind === 'chat' && s.chatKey ? '\n酒馆聊天：' + s.chatKey : '')
        + '\n抓取时间：' + new Date().toLocaleString()
        + '\n\n---\n\n' + String(text || '').replace(/\r\n?/g, '\n').trim() + '\n';
}

/**
 * 决定这块内容走哪条路（输入框里永远只插一个短指代，这里只管"原文放哪"）：
 *   inline —— 短文字：引用清单里直接带原文
 *   file   —— 太长：存工作区 quotes/，清单里只记 ws/ 路径
 *   image  —— 选中的是图片：走附件（模型才看得到）
 *   none   —— 什么都没选中
 */
export function planInsertion({ text, image } = {}) {
    if (image) return { mode: 'image' };
    const body = String(text == null ? '' : text).trim();
    if (!body) return { mode: 'none' };
    if (body.length > INLINE_MAX) return { mode: 'file', chars: body.length };
    return { mode: 'inline', chars: body.length };
}

// ── DOM：选区探测 + 选区下方的小胶囊按钮 ──────────────────────────────

let btnEl = null;
let current = null;         // 当前选区快照
let pending = [];           // 侧栏没开时暂存的引用（存的是"记录草稿"，侧栏一开就变成清单里的块）
let lastInsertText = '';    // 上一次往输入框里放的字符串（排障小镜子用）
let curDoc = null;          // 这一轮选区所在的文档（同源 iframe 里选中时就是那个 iframe 的 document）

function sel() {
    try { return window.getSelection(); } catch { return null; }
}

/** 这一轮选区来自哪个 window（主页面，或者某个同源 iframe 的 contentWindow）。
 *  由 onSelectionChanged() 在每次处理前设好；这里拿不到就退回主页面。 */
let selWin = null;
function curWin() {
    const w = selWin;
    try {
        if (w && (w === window || (w.getSelection && w.document))) return w;
    } catch { /* 跨域 window 取属性会抛，直接走兜底 */ }
    try { if (typeof window !== 'undefined' && window && window.getSelection) return window; } catch { /* ignore */ }
    return null;   // 探针那种假 DOM 环境：没有真 window，让 sel() 自己想办法
}
function curDocFor(win) {
    try { if (win && win.document) return win.document; } catch { /* 跨域拿不到就算了 */ }
    try { if (typeof document !== 'undefined') return document; } catch { /* ignore */ }
    return curDoc || null;
}
function selIn(win) {
    try { return win && win.getSelection ? win.getSelection() : sel(); } catch { return null; }
}

/**
 * 焦点是不是落在某个输入框里？是就返回那个 textarea / input。
 *
 * 为什么需要这一条：浏览器**不把输入框里的选中暴露给 window.getSelection()** ——
 * 用户在酒保输入框（或酒馆自己的输入框）里拖选一段字，getSelection() 只给一个塌掉的、
 * 落在 body 上的选区，文字一个字都读不到。要拿到就得看 document.activeElement。
 *
 * "有没有焦点"这层判断同时帮我们挡掉误报：用户点别处（比如点进 iframe 或点页面空白）之后，
 * activeElement 就不是输入框了，输入框里遗留的高亮我们不该再当成"用户正选着它"。
 */
function fieldHost() {
    try {
        const d = (typeof document === 'undefined') ? null : document;
        if (!d || !d.hasFocus || !d.hasFocus()) return null;
        const el = d.activeElement;
        if (!el || !el.closest) return null;
        return el.closest('textarea, input');
    } catch { return null; }
}

/** 我们自己弹出来的东西（胶囊按钮 / 看全文的浮层）—— 选区落在它们里面一律不管，
 *  否则点自己会重进选区处理（按钮压着选区时很容易发生）。 */
const OURS = '#' + BTN_ID + ', #' + QUOTE_MODAL_ID + ', .ofai-quote-modal';

// 已经挂过监听 window / iframe 文档。用 WeakSet：iframe 被扔掉时不留引用，也不会重复挂。
const wiredDocs = new WeakSet();
const wiredFrames = new WeakSet();

/** 选区所在的酒馆楼层号（能拿到就带上，AI 顺着能自己核对）。 */
function floorOf(node) {
    try {
        let el = node && node.nodeType === 1 ? node : (node && node.parentElement);
        const mes = el && el.closest ? el.closest('.mes') : null;
        if (!mes) return null;
        const id = mes.getAttribute('mesid');
        return id == null ? null : String(id);
    } catch { return null; }
}

/**
 * 这个节点是不是躺在酒馆的某个已知面板里？
 * 返回 { region, path, snapshot }：path 只有"能确定到 library 路径"时才写，拿不准就留空
 * （宁可少写，也不要编一个 AI 读不到的路径）；snapshot 恒为 true —— 这一族的选区都"没有地址"，
 * 内容随页面变，给 AI 的是快照（原文在引用段里 / 长内容在工作区）。
 */
export function regionInfo(node) {
    const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    const out = (region, path) => ({ region, path, snapshot: true });
    if (!el || !el.closest) return out('', '');

    const hit = (selText) => { try { return el.closest(selText) || null; } catch { return null; } };
    const attr = (host, name) => {
        try { return host ? String(host.getAttribute(name) || '').trim() : ''; } catch { return ''; }
    };
    const looksLikeChar = (s) => !!s && s.length <= 60 && !/[\r\n\t]/.test(s) && !/^(未命名|选择|新建|创建|导入)/.test(s);

    // 角色卡 / 角色编辑：能顺手拿到角色名，就给出确定路径 characters/<名>。
    const charHost = hit('#rm_ch_create_block, #character_popup, #right-nav-panel');
    if (charHost) {
        // 角色名藏在哪各版本不太一样，逐个试；名字必须"像个人名"才敢拿来拼路径，
        // 不然宁可不给路径（下面 describeSource 会用 library_grep 兜）。
        const namePole = hit('#character_name_pole');
        let name = attr(charHost, 'chid_name') || attr(hit('#avatar_zoom'), 'chid_name')
            || attr(namePole, 'chid_name') || attr(hit('input[name="ch_name"]'), 'value');
        if (!name && namePole) name = String(namePole.textContent || '').trim();
        return out('角色卡', looksLikeChar(name) ? 'characters/' + name : '');
    }

    // 世界书 / 预设 / 正则 / 扩展面板 / 设置：区域名认得出，但书名、预设名、扩展名
    // 不一定能从 DOM 稳稳读出来 —— 那就只报区域名，路径留空，绝不猜。
    if (hit('#WorldInfo, #world_popup, #WIDrawerIcon, #world-info-popup')) return out('世界书', '');
    if (hit('#preset_manager, #completion_preset_manager, #settings_presets')) return out('预设', '');
    if (hit('#regex_container, .regex_settings, [data-i18n="Regex"]')) return out('正则', '');
    const extHost = hit('#extensions_settings, #extensions_settings2, #extensionsMenu, .extension_container, .extension_block');
    if (extHost) {
        const title = ((extHost.querySelector && (extHost.querySelector('.inline-drawer-header, .extension_name, b, h3, h4') || {}).textContent) || '')
            .replace(/\s+/g, ' ').trim();
        return out('扩展面板' + (title ? '·' + title.slice(0, 24) : ''), '');
    }
    if (hit('#user-settings-block, #UI-Theme-Block, #settings')) return out('酒馆设置', '');

    // 酒保自己的侧栏：不写"酒馆页面 #ofai-sidebar"这种等于没说的名字，直接说"酒保侧栏"。
    if (hit('#ofai-sidebar')) return out(OFAI_SIDEBAR_REGION, '');

    // 酒馆请求检查器（Luker 分支自带的面板）：这次不一样 —— 面板 DOM 上挂着**请求 id**，
    // 认出来就能给 AI 一条确定路径 `inspector/<id>`，它自己 library_read 就能把这条请求的
    // 全文（提示词、每条消息、响应）调出来。不给的话只剩"拿这段文字去 grep"，泛词全中、
    // 工具调用 id 搜不到，等于没定位。
    //   · 列表视图：选中的格子上面就是 `<tr class="ri-row" data-id="<uuid>">`；
    //   · 详情视图：祖先链上没 id，但详情容器里带一个 `<button class="ri-export" data-id>` 等同一条 id
    //     （中断/跳转按钮也带）。所以先按行取，取不到再在容器里找。
    // 内容是服务端存档、不会随页面变，所以 snapshot 给 false，别再对它说"这是快照"。
    const riHost = hit('.ri-container, .ri-list-body');
    if (riHost) {
        const idOf = (n) => { try { return n ? String(n.getAttribute('data-id') || '').trim() : ''; } catch { return ''; } };
        let riId = idOf(hit('tr.ri-row[data-id]'));
        if (!riId) {
            const box = hit('.ri-container') || riHost;
            let cand = null;
            try {
                cand = box.querySelector('.ri-export[data-id], .ri-abort[data-id], .ri-jump-entry[data-id], [data-id]');
            } catch { cand = null; }
            riId = idOf(cand);
        }
        if (riId) {
            return {
                region: '酒馆请求检查器 · 请求 ' + riId.slice(0, 8),
                path: 'inspector/' + riId,
                snapshot: false,
            };
        }
        return { region: '酒馆请求检查器', path: '', snapshot: false };
    }

    // 兜底：向上找最近的带 id / 带标题的块，拿它的 id 或标题当区域名（还是不给路径）。
    // 遇到酒保自己的容器（`ofai-` 开头的 id 或类）就**必须认出来**：这些浮层（文件预览、
    // 子 agent 面板、引用浮层…）弹出时挂在 document.body 上、不在 #ofai-sidebar 里，
    // 从前那条"ofai- 前缀一律跳过"会让它们一路走到 body，最后掉成"未识别区域"。
    let up = el;
    for (let depth = 0; up && depth < 8; depth += 1, up = up.parentElement) {
        const tag = String(up.tagName || '').toLowerCase();
        if (tag === 'body' || tag === 'html') break;
        const id = String(up.id || '').trim();
        const cls = String(up.className || '');
        if (id === 'ofai-sidebar' || /(^|\s)ofai-[a-z]/.test(cls)) return out(OFAI_SIDEBAR_REGION, '');
        if (/^ofai-[a-z]/.test(id)) return out(OFAI_PANEL_REGION, '');
        if (id) return out('酒馆页面 #' + id, '');
        const title = ((up.querySelector && (up.querySelector('h1, h2, h3, h4, legend, .inline-drawer-header, summary') || {}).textContent) || '')
            .replace(/\s+/g, ' ').trim();
        if (title) return out('酒馆「' + title.slice(0, 24) + '」', '');
    }
    return out(UNKNOWN_REGION, '');
}

/**
 * 选区所在的文档是不是同源 iframe？是就把坐标平移回**主页面**（按钮挂在主页面上，
 * 拿 iframe 自己的坐标去摆会摆错地方）；跨域访问 frameElement 会抛错，那就老老实实不平移
 * （反正跨域 iframe 里我们也拿不到选中内容，压根不会走到这儿）。
 */
function iframeOffset(doc) {
    try {
        const fe = doc && doc.defaultView && doc.defaultView.frameElement;
        if (!fe) return { x: 0, y: 0 };
        const r = fe.getBoundingClientRect();
        const vv = (doc.defaultView && doc.defaultView.visualViewport) || window.visualViewport || { offsetLeft: 0, offsetTop: 0 };
        return { x: r.left + (vv.offsetLeft || 0), y: r.top + (vv.offsetTop || 0) };
    } catch {
        return { x: 0, y: 0 };
    }
}

/** 输入框（textarea / input）里选中的文字：窗口选区是"塌的"，得从元素自己的
 *  selectionStart/End 取文字，位置用一个临时 Range 量（量不到就退回元素外框）。 */
function fieldSelection(host) {
    if (!host || !host.getBoundingClientRect) return null;
    const start = Number(host.selectionStart);
    const end = Number(host.selectionEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    const value = String(host.value == null ? '' : host.value);
    const text = value.slice(start, end).trim();
    if (!text) return null;
    let rect = null;
    try {
        const d = host.ownerDocument || document;
        const r = d.createRange();
        const first = host.firstChild;
        if (first && first.nodeType === 3) {
            r.setStart(first, Math.min(start, first.length));
            r.setEnd(first, Math.min(end, first.length));
            rect = r.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) rect = (r.getClientRects() || [])[0] || null;
        }
    } catch { rect = null; }
    if (!rect || (!rect.width && !rect.height)) {
        try { rect = host.getBoundingClientRect(); } catch { rect = null; }
    }
    return { text, rect };
}

/**
 * 屏幕上正在看的那条酒保对话的「底细」：id + 标题。
 *
 * 为什么不直接读 OFAI.currentConversationId：标题不在内存里（会话记录在 persist 那边），
 * 而侧栏「工作区 / 对话」那两行里的第二个下拉，选中的那一条**就是屏幕上画着的那一条**
 * （预览别的对话时也成立），所以按 DOM 读最准、也不用 await。拿不到就退回内存里的 id。
 */
function ofaiConversationLabel() {
    try {
        const v = OFAI.viewConversation;
        if (v && v.title) return { id: String(v.id || ''), title: String(v.title) };
    } catch { /* 没有就算了 */ }
    try {
        const sel = document.querySelectorAll('#ofai-ws-chrome .ofai-ws-select')[1];
        const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
        if (opt) return { id: String(sel.value || ''), title: String(opt.textContent || '').trim() };
    } catch { /* 侧栏没建出来／假 DOM */ }
    return { id: String(OFAI.currentConversationId || ''), title: '' };
}

/**
 * 选区落在酒保 **自己的界面**里吗？是就给出"具体指到哪儿"的来源。
 *
 * 为什么必须显式认这几种（而不是交给 regionInfo 兜）：文件预览 / 子 agent 面板这些浮层
 * 弹出时会被挂到 document.body 上（见 overlay-shell.js 的弹出态），**不在 #ofai-sidebar 里**，
 * regionInfo 里那条 `hit('#ofai-sidebar')` 认不到它们，就会一路兜到"未识别区域"——
 * 用户看到的就是"引用酒保自己渲染出来的内容，来源却是未识别区域"。
 *
 * 返回 null = "这不是酒保特有的地方"，交给原来的楼层/面板判断。
 */
function ofaiOwnSource(node, range) {
    const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    if (!el || !el.closest) return null;
    const hit = (selText) => { try { return el.closest(selText) || null; } catch { return null; } };

    // ① 文件预览：不只是"认出来"，还要指到**哪个文件的哪一段**（ws 路径 + 行号）。
    if (hit('#ofai-file-overlay')) {
        const convEl = (typeof document === 'undefined') ? null : document.getElementById('ofai-file-overlay-conv');
        // 预览的文件路径挂在内容区的 dataset 上（file-preview.js 每次打开都会写上）。
        const wsPath = String((convEl && convEl.dataset && convEl.dataset.ofaiPath) || '').replace(/^\/+/, '');
        const lines = lineRangeOf(range, convEl);
        const label = OFAI_FILE_REGION + (wsPath ? '「' + wsPath + '」' : '')
            + (lines ? '第 ' + lines.startLine + (lines.endLine > lines.startLine ? '-' + lines.endLine : '') + ' 行' : '');
        return {
            kind: 'wsfile',
            ofai: true,
            region: label,
            wsPath,
            // 库路径写成 ws/… —— library_read / str_replace 都认这个前缀，AI 顺着就能核对、能改。
            path: wsPath ? asWorkspaceCite(wsPath) : '',
            snapshot: true,
            snapshotNote: WS_FILE_NOTE,
            startLine: lines ? lines.startLine : null,
            endLine: lines ? lines.endLine : null,
        };
    }

    // ② 酒保对话区里的某一条消息 → 指到"哪个会话的第几条（你是谁）"。
    //    楼层号给的是**消息序号**（1 起的第几条），不是酒馆的 mesid —— 这是酒保自己的会话。
    const mes = hit('.ofai-msg');
    if (mes && (hit('#ofai-sidebar') || hit('.ofai-agent-overlay'))) {
        const idx = Number(mes.dataset ? mes.dataset.ofaiIdx : NaN);
        const role = mes.classList.contains('ofai-msg-user') ? '你' : 'AI';
        const cv = ofaiConversationLabel();
        const head = OFAI_CHAT_REGION + (cv.title ? '「' + cv.title + '」' : '')
            + (Number.isFinite(idx) ? '第 ' + (idx + 1) + ' 条消息' : '里的一条消息') + '（' + role + '）';
        return {
            kind: 'page',
            ofai: true,
            region: head,
            path: '',
            snapshot: true,
            convId: cv.id,
            msgNo: Number.isFinite(idx) ? idx + 1 : null,
        };
    }

    // ③ 酒保自己的浮层面板（子 agent 面板等）。同样是 body 子节点，必须显式认。
    //    这里放在最后：文件预览已经先被认掉了，剩下的 .ofai-agent-overlay 就是子 agent 那套。
    if (hit('.ofai-agent-overlay')) {
        return { kind: 'page', ofai: true, region: OFAI_PANEL_REGION, path: '', snapshot: true };
    }

    // ⑤ 侧栏里的其它地方：**保持原来的"酒保侧栏"**（有断言钉着那条写法），交给 regionInfo。
    return null;
}

/**
 * 行号：文件预览里每行是一个 `.ofai-fpv-line` 块（见 ui/file-preview.js 的 createCodeView），
 * 行号栏是 CSS 计数器生成的，**不在文本里**。所以行号只能从 DOM 位置反查。
 *
 * ⚠️ **优先读行元素自带的 `data-line`，不能靠"第几个元素"**：预览是虚拟化的
 * （DOM 里只放看得见的那几十行 + 上下垫片），滚到文件中段时"第几个元素"跟真实行号
 * 可以差几千。`data-line` 是 1 基的绝对行号，只有它才是对的；
 * 没有这个属性的实现（老版本 / 别的调用方）才退回按位置数。
 *
 * 返回 { startLine, endLine }（1 起算），拿不到就 null（比如 .md 的渲染预览没有行元素）。
 */
function lineRangeOf(range, root) {
    if (!range || !root || !root.querySelectorAll) return null;
    let lines = null;
    try { lines = root.querySelectorAll('.ofai-fpv-line'); } catch { return null; }
    if (!lines || !lines.length) return null;
    const lineOf = (n) => {
        let el = n && n.nodeType === 1 ? n : (n && n.parentElement);
        let domIdx = -1;
        while (el && el !== root) {
            if (el.classList && el.classList.contains('ofai-fpv-line')) {
                domIdx = Array.prototype.indexOf.call(lines, el);
                break;
            }
            el = el.parentElement;
        }
        if (domIdx < 0) return -1;
        const marked = Number(lines[domIdx].dataset ? lines[domIdx].dataset.line : NaN);
        return Number.isFinite(marked) && marked > 0 ? marked : domIdx + 1;
    };
    const a = lineOf(range.startContainer);
    const b = lineOf(range.endContainer);
    if (a < 0 && b < 0) return null;                 // 选中的是行元素外面的东西（标题之类）
    const lo = a < 0 ? b : (b < 0 ? a : Math.min(a, b));
    const hi = a < 0 ? b : (b < 0 ? a : Math.max(a, b));
    return { startLine: lo, endLine: hi };
}

/**
 * 快照当前选区。返回 null 表示"不该管"：没选、选的是空文字、或者选区落在我们自己弹的东西里。
 *
 * **页面上任何地方选中非空文字都要管** —— 酒馆正文、角色卡、酒保侧栏里的字、输入框里的字，
 * 连同源 iframe 里的字（iframe 的 window 也挂了同一套监听，选完还是走这里）。
 * 从前那两条"侧栏里的选中不管 / 输入框里的选中不管"的排除已经拿掉了：
 * 用户要求"整个标签页任何地方都出钮"，自己家的文字同样值得引用。
 * 只给测试借出去用（探针要单独验"这段被认成酒馆哪儿"），正式代码里没有别的调用者。
 */
export function snapshotSelection() {
    const win = curWin();
    const doc = curDocFor(win);
    const s = selIn(win);
    const field = fieldSelection(fieldHost());
    let text = '';
    let rect = null;
    let range = null;
    let node = null;
    let host = null;
    let isFieldSel = false;

    if (s && !s.isCollapsed && s.rangeCount) {
        text = String(s.toString() || '').trim();
        range = s.getRangeAt(0);
        node = range.startContainer;
        host = node && (node.nodeType === 1 ? node : node.parentElement);
        // 只有一件事继续排除：选中的是我们自己的胶囊/浮层（点它自己会重进选区处理）。
        try {
            if (host && host.closest && host.closest(OURS)) return null;
        } catch { /* closest 挑食就算了，继续往下走 */ }
        try { rect = range.getBoundingClientRect(); } catch { rect = null; }
        if (!rect || (!rect.width && !rect.height)) {
            try { rect = range.getClientRects()[0] || null; } catch { rect = null; }
        }
    } else if (field) {
        // 输入框里选中：窗口选区是塌的、也量不出位置，改用元素自己的选区。
        text = field.text;
        rect = field.rect;
        node = fieldHost();
        host = node;
        isFieldSel = true;
    } else {
        return null;                                          // 没选中任何东西 → 不出钮
    }

    // 选中的正好是一张图？那就走图片附件（选中图片时 s.toString() 本来就是空的）。
    let image = null;
    if (range) {
        try {
            const frag = range.cloneContents();
            const imgs = frag.querySelectorAll ? frag.querySelectorAll('img') : [];
            if (imgs.length === 1 && !text) image = imgs[0];
            else if (imgs.length === 1 && text.length < 8) image = imgs[0];
        } catch { /* 拿不到就算了 */ }
    }

    if (!text && !image) return null;                        // 没选中任何东西 → 不出钮

    if (rect && doc !== document) {
        // iframe 里的 rect 是相对那个 iframe 的，加上 iframe 在页面里的位置才是主页面坐标。
        const off = iframeOffset(doc);
        rect = {
            left: rect.left + off.x, top: rect.top + off.y,
            right: rect.right + off.x, bottom: rect.bottom + off.y,
            width: rect.width, height: rect.height,
        };
    }

    // 定位：**先认酒保自己的界面**（对话区 / 文件预览 / 日志 / 浮层）—— 自己渲染出来的内容
    // 不该出现"未识别区域"；再在酒馆楼层里找（AI 能直接 library_read chats/<角色>/<文件>/<楼号>）；
    // 都不像才如实说未识别，只留一句"搜这句话"的线索。
    const floor = floorOf(node);
    const own = ofaiOwnSource(node, range);
    let src;
    if (own) {
        src = own;
    } else if (floor != null) {
        let role = '';
        try { role = host.closest('.mes').classList.contains('is_user') ? '你' : 'AI'; } catch { role = ''; }
        // 楼层：优先绝对件（chats/<角色>/<聊天文件名>/<楼号>），拿不到才退回 @current 并写明。
        const info = chatSourceInfo({
            floor,
            role,
            character: currentCharacterName(),
            chatKey: currentChatKey(),
        });
        src = {
            kind: 'chat',
            region: CHAT_REGION,
            floor,
            role,
            path: info.path,
            pathNote: info.note,
            absolute: info.absolute,
            chatKey: String(currentChatKey() || ''),
            charKey: String(currentCharacterName() || ''),
        };
    } else {
        // 没有地址的地方（含 iframe 内容）：区域名（iframe 里归到"iframe"区域）+ 快照说明，
        // 内容随页面变，所以给 AI 的是这一刻的快照。
        const info = regionInfo(node);
        src = {
            kind: 'page',
            region: info.region || UNKNOWN_REGION,
            path: info.path || '',
            // regionInfo 能明确说"这不是快照"（请求检查器那种服务端存档）时就不标快照说明。
            snapshot: info.snapshot !== false,
        };
        if (doc !== document) {
            // iframe 里的内容：只报"哪个 iframe"，不报 iframe 内部的 #id ——
            // 那个 id 是主页面里的选择器，对 AI 毫无意义（它连 iframe 都看不见）。
            src.iframe = true;
            let fid = '';
            try {
                const el = doc && doc.defaultView && doc.defaultView.frameElement;
                fid = (el && el.id) ? '#' + el.id : '';
            } catch { fid = ''; }
            src.frameId = fid;
            src.region = fid ? ('酒馆页面 iframe' + fid) : '酒馆页面 iframe（未识别）';
        }
    }
    src.snippet = snip(text);

    // 摆放用的几何（只给 placeUi 用，不给模型看）：输入框的外框、普通文字所在块的框、
    // 输入框里"选中那一行"的竖坐标。都要换算成主页面坐标。
    const geom = placeGeometry({ host, isFieldSel, node, doc, rect });
    return Object.assign({ text, image, rect }, src, geom);
}

/** 量出摆放需要的几个框（主页面坐标）。量不到就留空，placePill 会走兜底分支。 */
function placeGeometry({ host, isFieldSel, node, doc, rect }) {
    const off = doc && doc !== document ? iframeOffset(doc) : { x: 0, y: 0 };
    const shift = (r) => (r ? {
        left: r.left + off.x, top: r.top + off.y, right: r.right + off.x, bottom: r.bottom + off.y,
        width: r.width, height: r.height,
    } : null);
    let boxRect = null;
    let lineTop = null;
    if (isFieldSel && host && host.getBoundingClientRect) {
        boxRect = shift(host.getBoundingClientRect());
        lineTop = fieldLineTop(host, boxRect);
    }
    let blockRect = null;
    if (!isFieldSel && node) {
        // 往上找四层里最宽的那个（span 的框跟选区一样大，拿它当"块的右边缘"没意义）。
        // 只取最宽的一层，避免一路找到 body 去。
        try {
            let el = node.nodeType === 1 ? node : node.parentElement;
            let best = null;
            for (let i = 0; i < 4 && el; i++) {
                const r = el.getBoundingClientRect();
                if (r && r.width > 0 && (!best || r.width > best.width)) best = r;
                el = el.parentElement;
            }
            blockRect = shift(best);
        } catch { blockRect = null; }
    }
    return {
        fieldSel: !!isFieldSel,
        boxRect,
        blockRect,
        lineTop: lineTop == null ? null : (lineTop + off.y),
    };
}

/** 输入框里"选中那一行"的竖坐标（近似）。换行能数准，自动折行只能按每行装得下几个字估，
 *  所以只是个用来对齐的参考值，量不准就返回 null 让它退回去按框居中。 */
function fieldLineTop(host, boxRect) {
    try {
        if (!boxRect) return null;
        const win = (host.ownerDocument && host.ownerDocument.defaultView) || window;
        const cs = win.getComputedStyle(host);
        const fontSize = parseFloat(cs.fontSize) || 14;
        const lh = parseFloat(cs.lineHeight) || fontSize * 1.4;
        if (boxRect.height <= lh * 1.6) return null;              // 单行框：居中就行
        const padTop = parseFloat(cs.paddingTop) || 0;
        const padLeft = parseFloat(cs.paddingLeft) || 0;
        const innerW = Math.max(fontSize * 4, (boxRect.width || 0) - padLeft * 2);
        const perLine = Math.max(4, Math.floor(innerW / (fontSize * 0.95)));   // 中文近似 1 字宽
        const end = Number(host.selectionEnd);
        const value = String(host.value == null ? '' : host.value);
        const upto = value.slice(0, Number.isFinite(end) ? end : value.length);
        let visualLines = 0;
        upto.split('\n').forEach((seg) => { visualLines += Math.max(1, Math.ceil(seg.length / perLine)); });
        const top = boxRect.top + padTop + (visualLines - 1) * lh;
        return Math.min(Math.max(boxRect.top, top), Math.max(boxRect.top, boxRect.bottom - lh));
    } catch { return null; }
}

// 浏览器自带的「最上层」（popover 的 top layer）：那一层压得住任何 z-index 的面板。
// 之前用的是 z-index: 2147483647（已经拉满），但**同层的元素按 DOM 顺序比大小** ——
// 面板比胶囊后插进 body，就盖在它上面了。放进 top layer 就没有这个问题。
const HAS_POPOVER = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

/**
 * 现在有没有一个**模态**的 dialog 开着（酒馆的弹窗都是 `<dialog class="popup">` + showModal 打开的，
 * 比如请求检查器、世界书、预设管理器）。
 *
 * 为什么非认它不可：showModal() 会把 dialog 以外的一切变成 inert —— 胶囊虽然还在 top layer、
 * 画得比弹窗高，但**点不到**：鼠标按下会直接穿透到弹窗内部的内容上（用户的原话就是
 * "只看得到胶囊，一点就点穿到下面的面板上"）。inert 不会给元素加 [inert] 属性，所以
 * 从 DOM 上看一切正常，只有 hit-test 才知道它不在。
 *
 * 唯一的解法是搬进那个 dialog 的子树里 —— inert 只挡住子树外的东西。
 */
function modalDialogHost() {
    try {
        const list = document.querySelectorAll('dialog[open]');
        for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i].matches(':modal')) return list[i];
        }
    } catch { /* 不支持 :modal 的浏览器：当作没有弹窗，走原来的路 */ }
    return null;
}

function raiseToTop() {
    if (!btnEl) return;
    const host = modalDialogHost();
    if (host) {
        // 弹窗里不需要 popover：带着 popover 属性、又不是 open 状态的话会被 UA 样式
        // （display:none）藏起来，所以先关掉再摘属性，然后挂进 dialog。
        try { if (btnEl.matches(':popover-open')) btnEl.hidePopover(); } catch { /* ignore */ }
        try { btnEl.removeAttribute('popover'); } catch { /* ignore */ }
        if (btnEl.parentElement !== host) {
            try { host.appendChild(btnEl); } catch { /* ignore */ }
        }
        return;
    }
    // 常规情况：先确保它不在某个已经关掉的弹窗里（弹窗关了它还赖在里面就跟着一起没了）。
    if (btnEl.parentElement && String(btnEl.parentElement.tagName || '').toUpperCase() === 'DIALOG') {
        try { document.body.appendChild(btnEl); } catch { /* ignore */ }
    }
    if (HAS_POPOVER) {
        if (!btnEl.hasAttribute('popover')) btnEl.setAttribute('popover', 'manual');
        try {
            // 已经开着就别重复开（重复 showPopover 会报 InvalidStateError）
            if (!btnEl.matches(':popover-open')) btnEl.showPopover();
        } catch { /* 浏览器不给开就退回下面的老办法，不抛给用户 */ }
        return;
    }
    // 老浏览器没有 top layer：z-index 已经是最大值，只能再抢一次"排在最后"。
    if (btnEl.parentNode !== document.body || btnEl.nextElementSibling) {
        try { document.body.appendChild(btnEl); } catch { /* ignore */ }
    }
}

function dropFromTop() {
    if (!btnEl || !HAS_POPOVER) return;
    try { if (btnEl.matches(':popover-open')) btnEl.hidePopover(); } catch { /* ignore */ }
}

/* ── 胶囊的"让路"机制 ──────────────────────────────────────────────────────
 * 胶囊贴在选区正下方，压住下一行文字是常态。它一旦吃到 pointerdown，
 * 那一行的文字就选不起来了（浏览器认为你在按一个按钮）。用户的原话：
 * "被这个胶囊盖住的下方文字只能连选到之后或者其他行"。
 *
 * 三条让路的规矩：
 *   1. 任何一次按下（哪怕按在别处）→ 胶囊立刻点穿透，抬起再恢复。
 *      这样"从上面一行往下拖、正好划到胶囊"这一路完全不挡。
 *   2. 直接按在胶囊上：不动 = 就是要插（照旧），一动 = 其实是拖选，
 *      于是点穿透 + 用 caretRangeFromPoint 手工把选区续到指针处。
 *   3. 触屏：按住后一动就让开并收起来 —— 手机调选区靠那两把选择柄，
 *      被胶囊压住就调不动了。
 */
let pillPress = null;

function setPillPassthru(on) {
    if (!btnEl) return;
    if (on) btnEl.classList.add('ofai-quote-passthru');
    else btnEl.classList.remove('ofai-quote-passthru');
}

function caretRangeAt(x, y) {
    const d = document;
    try {
        if (d.caretRangeFromPoint) {
            const r = d.caretRangeFromPoint(x, y);
            if (r) return r;
        }
    } catch { /* 下面再试标准接口 */ }
    try {
        if (d.caretPositionFromPoint) {
            const p = d.caretPositionFromPoint(x, y);
            if (p && p.offsetNode) {
                const r = d.createRange();
                r.setStart(p.offsetNode, p.offset);
                r.collapse(true);
                return r;
            }
        }
    } catch { /* 拿不到就算了，这一下就当没拖 */ }
    return null;
}

/** 把选区续到指针处（浏览器没帮我们开这个头，自己接上）。
 *
 * 两种起点分开处理：
 *   · 已经有选区（用户在选中的文字上又按了胶囊）→ `extend`：保住原来的锚点，
 *     只把另一头拖到指针处。这才是"接着往下/往上选"，不是从胶囊那一点重新框一段。
 *   · 没有选区 → 用按下那一点拿到的 caret 当锚点，指针处当另一头。
 */
function extendSelectionTo(x, y) {
    const end = caretRangeAt(x, y);
    if (!end || !pillPress) return;
    const sel = window.getSelection();
    if (!sel) return;
    try {
        if (!sel.isCollapsed && sel.rangeCount) {
            sel.extend(end.startContainer, end.startOffset);
            return;
        }
    } catch { /* 跨影子根等边角情况：退回下面那套 */ }
    const base = pillPress.range;
    if (!base) return;
    try {
        sel.setBaseAndExtent(base.startContainer, base.startOffset, end.startContainer, end.startOffset);
    } catch { /* 跨节点边界等边角情况：放弃这一下 */ }
}

function onPillPointerMove(e) {
    if (!pillPress) return;
    const dx = e.clientX - pillPress.x;
    const dy = e.clientY - pillPress.y;
    if (!pillPress.moved) {
        if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;   // 手抖不算拖
        pillPress.moved = true;
        setPillPassthru(true);
        if (pillPress.touch) { hideUi(); return; }
    }
    if (!pillPress.touch) extendSelectionTo(e.clientX, e.clientY);
}

function onPillPointerUp() {
    if (!pillPress) return;
    const wasDrag = pillPress.moved;
    const wasTouch = pillPress.touch;
    pillPress = null;
    setPillPassthru(false);
    if (!wasDrag) return;               // 没动 = 点的就是胶囊，插入交给 click
    if (wasTouch) return;               // 触屏那一拖本来就跟胶囊无关
    // 自己续出来的选区：刷新一下胶囊位置（新的选区要配新的位置）
    setTimeout(() => { try { onSelectionChanged(); } catch { /* ignore */ } }, 0);
}

function ensureUi() {    if (btnEl && btnEl.isConnected) return;
    btnEl = document.createElement('button');
    btnEl.id = BTN_ID;
    btnEl.type = 'button';
    btnEl.className = 'ofai-quote-btn';
    // 就一个按钮，字面写清楚它干什么：点一下直接把选中的内容插到输入框光标处。
    btnEl.textContent = LABEL;
    btnEl.title = LABEL;
    btnEl.setAttribute('aria-label', LABEL);
    // 保住选区（老行为），同时接住"按下去之后是要拖选"的那种用法：
    // 胶囊贴在选区下方，正好压着下一行文字，用户想接着往下选就会按在它身上。
    // 所以按下时先记住点，一动就把自己变成点穿透（pointer-events:none），
    // 并且手工把选区从按下那一点续到当前指针 —— 等于让它"透明"，拖到哪选到哪。
    btnEl.addEventListener('mousedown', (e) => e.preventDefault());
    btnEl.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'mouse') {
            // 触屏：手指按下后一动就说明不是要点它，而是想调选区/滑过去。
            // 立刻让开（穿透 + 收起来），别让手指拖着它挡住下面的字。
            pillPress = { x: e.clientX, y: e.clientY, touch: true, moved: false };
            return;
        }
        pillPress = { x: e.clientX, y: e.clientY, touch: false, moved: false, range: caretRangeAt(e.clientX, e.clientY) };
    });    btnEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 选中图片时把 mode 明确说成 image —— doInsert 里"走附件"那条路原本是菜单点出来的，
        // 现在没菜单了，得由按钮自己把话带到。文字内容一律 'auto'，让 doInsert 按长短分流
        // （短的内联、长的落工作区），分流逻辑还在原来的地方，没重写。
        doInsert(planInsertion(current || {}).mode === 'image' ? 'image' : 'auto');
    });
    document.body.appendChild(btnEl);
    // 胶囊按钮：它自己已经在 mousedown 上 preventDefault 保选区了，但事件还会冒泡到
    // html —— 酒馆会当成"点了抽屉外面"把面板收掉，用户点一下胶囊就得重新开面板。
    // 装护盾拦掉冒泡即可。**不需要**再给它 `data-ofai-keep-focus`：那是个 <button>，
    // 护盾本来就会把它当"会抢焦点的控件"preventDefault，和上面它自己那句效果一样，
    // 加了反而等于让护盾放行、把"保选区"完全押在它自己那一句上，多一个没必要的手工约定。
    mountInputShield(btnEl);
    // 按住之后一动就切到"穿透 + 手工续选"（见上面的 onPillPointerMove）。
    //
    // ⚠️ 必须挂在 **window** 上，不能挂在胶囊自己身上：手指/鼠标一离开胶囊，
    // pointermove 就只发给指针下面那个元素了（胶囊收不到），于是"从胶囊上按下去往外拖"
    // 这条最要紧的用法一条事件都收不到 —— 实测就是"拖了半天选区没动"。
    try { window.addEventListener('pointermove', onPillPointerMove, true); } catch { /* ignore */ }
    try { window.addEventListener('pointerup', onPillPointerUp, true); } catch { /* ignore */ }
    try { window.addEventListener('pointercancel', onPillPointerUp, true); } catch { /* ignore */ }
}

function hideUi() {
    // 只把按钮藏起来。show 是"显示"类，收的时候必须摘掉；
    // 原来还有个 open（按钮的"展开"态）也要一起摘，不然插完之后按钮会一直杵在页面上。
    dropFromTop();   // 先退出最上层：留着它会挡住下面真正要点的东西（面板、抽屉）
    // 上一轮要是寄宿在某个弹窗里（见 raiseToTop / modalDialogHost），收回时就搬回 body：
    // 弹窗被关掉会把里面的东西一起带走，胶囊跟着没了就再也不会自己回来。
    try {
        if (btnEl && btnEl.parentElement
            && String(btnEl.parentElement.tagName || '').toUpperCase() === 'DIALOG') {
            document.body.appendChild(btnEl);
        }
    } catch { /* ignore */ }
    if (btnEl) { btnEl.classList.remove('show'); btnEl.classList.remove('open'); }
}

/**
 * 算胶囊该放哪儿。纯几何，不碰 DOM —— 探针直接喂假数据就能把每条分支测干净。
 *
 * 摆放原则（按优先级）：
 *   1. **绝不压住已选中的内容**。这是硬线 —— 从前"贴底就往上挪一点"的夹取会把胶囊
 *      挪回选区上面，等于盖住用户刚选的字。
 *   2. 选中内容在**输入框/文本域**里时，整个框都算"上下文"（用户可能是要改它、复制它、
 *      删它），所以一律贴到框**外面**：右 → 左 → 上 → 下。
 *   3. 普通文字：先看选区末行**右边那段空白**够不够放（够放、而且离块的右边缘不太远），
 *      不够再贴选区下方，下方没地方就贴上方。
 *   4. 实在都没地方（视口太小），贴到选区**旁边**，宁可压旁边的空白，也不压选中的字。
 *
 * anchor: { rect, field, box, block, lineTop }；size: { w, h }；vv: { left, top, width, height }
 * 返回 { top, left, side }，side 只是给探针/排查看的（哪条分支生效了）。
 */
export function placePill(anchor, size, vv, opts = {}) {
    const pad = opts.pad == null ? 8 : opts.pad;
    const gap = opts.gap == null ? 6 : opts.gap;
    const far = opts.far == null ? 240 : opts.far;
    const vvRight = vv.left + vv.width;
    const vvBottom = vv.top + vv.height;
    const w = Math.max(1, Number(size && size.w) || 1);
    const h = Math.max(1, Number(size && size.h) || 1);
    const clampX = (x) => Math.min(Math.max(vv.left + pad, x), Math.max(vv.left + pad, vvRight - w - pad));
    const clampY = (y) => Math.min(Math.max(vv.top + pad, y), Math.max(vv.top + pad, vvBottom - h - pad));
    const r = (anchor && anchor.rect) || null;
    const box = anchor && anchor.box && anchor.box.width ? anchor.box : null;

    // 竖着跟住"选中那一行"，别飘到框的另一头去（框很高时尤其重要）
    const lineMid = (area, fallback) => {
        const lt = anchor && anchor.lineTop;
        if (lt != null && Number.isFinite(lt)) return Math.min(Math.max(area.top, lt - h / 2), Math.max(area.top, area.bottom - h));
        return fallback;
    };

    if (anchor && anchor.field && box) {
        const midY = lineMid(box, box.top + (box.height - h) / 2);
        // ① 框右边外面
        if (box.right + gap + w <= vvRight - pad) {
            return { left: Math.round(clampX(box.right + gap)), top: Math.round(clampY(midY)), side: 'field-right' };
        }
        // ② 框左边外面
        if (box.left - gap - w >= vv.left + pad) {
            return { left: Math.round(clampX(box.left - gap - w)), top: Math.round(clampY(midY)), side: 'field-left' };
        }
        // ③ 框上方
        if (box.top - gap - h >= vv.top + pad) {
            return { left: Math.round(clampX(r ? r.left : box.left)), top: Math.round(clampY(box.top - gap - h)), side: 'field-above' };
        }
        // ④ 框下方
        if (box.bottom + gap + h <= vvBottom - pad) {
            return { left: Math.round(clampX(r ? r.left : box.left)), top: Math.round(clampY(box.bottom + gap)), side: 'field-below' };
        }
        // ⑤ 框几乎占满可见区：贴着余量更大的那一侧，仍然不压框内
        const roomL = box.left - vv.left;
        const roomR = vvRight - box.right;
        if (Math.max(roomL, roomR) >= w + gap) {
            const useRight = roomR >= roomL;
            return {
                left: Math.round(clampX(useRight ? box.right + gap : box.left - gap - w)),
                top: Math.round(clampY(midY)),
                side: useRight ? 'field-right' : 'field-left',
            };
        }
        // ⑥ 连左右一点缝都没有（框铺满可见区）：起码别压住"选中那一行" —— 贴到那一行的上/下方。
        //    这时按 h 当行高用，反正只是躲开一行。
        const lt = anchor.lineTop != null && Number.isFinite(anchor.lineTop) ? anchor.lineTop : null;
        if (lt != null) {
            const upTop = lt - gap - h;
            const useUp = upTop >= vv.top + pad;
            return {
                left: Math.round(clampX(box.right - w)),
                top: Math.round(clampY(useUp ? upTop : lt + h + gap)),
                side: useUp ? 'field-line-above' : 'field-line-below',
            };
        }
        // ⑦ 连"选中哪一行"都不知道：贴框的右上角，至少让左边正在看的内容露出来
        return { left: Math.round(clampX(box.right - w)), top: Math.round(clampY(midY)), side: 'field-inside' };
    }

    if (!r) return { left: Math.round(clampX(vv.left + 60)), top: Math.round(clampY(vv.top + 60)), side: 'default' };

    const below = r.bottom + gap;
    const above = r.top - gap - h;
    const belowFits = below + h <= vvBottom - pad;
    const aboveFits = above >= vv.top + pad;

    // 普通文字：先试"选区末行右边那段空白"。rect 是整段选区的并集框，right 就是所有行里最靠右的
    // 那个边，所以放在它右边一定不会压住已选中的字。余量太大说明这块地方离选区太远，不算"挨着"。
    const block = anchor.block && anchor.block.width ? anchor.block : null;
    if (block) {
        const tailRoom = block.right - r.right;
        if (tailRoom >= w + gap && tailRoom <= far && r.right + gap + w <= vvRight - pad) {
            return { left: Math.round(clampX(r.right + gap)), top: Math.round(clampY(r.top)), side: 'tail' };
        }
    }
    if (belowFits) return { left: Math.round(clampX(r.left)), top: Math.round(clampY(below)), side: 'below' };
    if (aboveFits) return { left: Math.round(clampX(r.left)), top: Math.round(clampY(above)), side: 'above' };
    // 上下都没地方：横向错开，压旁边的空白也不压选中的字
    let x = r.left;
    if (r.right + gap + w <= vvRight - pad) x = r.right + gap;
    else if (r.left - gap - w >= vv.left + pad) x = r.left - gap - w;
    const centerY = r.top + r.height / 2 - h / 2;
    return { left: Math.round(clampX(x)), top: Math.round(clampY(centerY)), side: 'beside' };
}

let lastPlaceSide = '';   // 排障小镜子：胶囊这一轮是按哪条规则摆的（placePill 的 side）
let lastPillW = null;     // 排障小镜子：这一轮算位置时用的宽度是怎么来的

/** 把胶囊贴到 placePill() 算出来的位置。
 *  传进来的 snap 必须已经是**主页面坐标**（iframe 里选中的，snapshotSelection 已经换算过）。 */
function placeUi(snap) {
    const rect = snap && snap.rect ? snap.rect : null;
    // 按钮是"按内容撑开"的，宽度得等它真的画出来才知道；第一次量不到就按字数估一个，
    // 免得位置算歪（真正显示之后再量就很准了）。
    let measuredW = 0;
    try { measuredW = btnEl.getBoundingClientRect().width; } catch { measuredW = 0; }
    const estW = Math.min(200, 34 + LABEL.length * 13);
    // 量到的宽度有时候不可信（按钮刚亮出来还没定稿、字体/布局没落定），量窄了就会算歪：
    // "贴框外面"是按这个宽度算的，差几十像素就等于压住输入框了。所以取"量到的"和"按字数估的"
    // 里更大的那个 —— 宁可离框远一点，也不许压上去。
    const w = Math.max(measuredW, estW);
    const h = btnEl.getBoundingClientRect().height || 24;
    lastPillW = { measured: Math.round(measuredW), est: estW, used: Math.round(w) };
    // 留一点余量：字体/像素取整会让实际宽度比量到的多一两个像素，而"贴框外面"是按这个宽度算的，
    // 差一像素就等于压住输入框了。
    const slack = 4;
    const spot = placePill({
        rect,
        field: !!(snap && snap.fieldSel),
        box: (snap && snap.boxRect) || null,
        block: (snap && snap.blockRect) || null,
        lineTop: (snap && snap.lineTop) == null ? null : snap.lineTop,
    }, { w: w + slack, h: h + slack }, visibleViewportRect());
    lastPlaceSide = spot.side;            // 排障小镜子：这一轮走的是哪条摆放分支
    btnEl.style.top = spot.top + 'px';
    btnEl.style.left = spot.left + 'px';
}

/** 在输入框光标处插一个短指代。**不换行、不加东西** —— 用户自己决定它前后写什么。
 *  opts.silent = 不抢焦点（手机用：一 focus 就弹输入法，整个画面会被顶起来）。
 *  opts.caret  = 指定插在第几个字符（拖拽落点用：拖到哪儿就插到哪儿）。
 *                不传就是原来的行为（按输入框自己的光标），胶囊按钮那条路一个字都没变。 */
function insertMarkAtCaret(mark, opts = {}) {
    const box = document.getElementById('ofai-input');
    if (!box) return false;
    const want = Number(opts.caret);
    // opts.caret 为 null / undefined 时必须走原来的光标路径：Number(null) 是 0，
    // 光看 Number.isFinite 会把"没给落点"当成"插到第 0 个字符"，那就插到最前面去了。
    const hasWant = opts.caret !== undefined && opts.caret !== null
        && Number.isFinite(want) && want >= 0;
    const at = hasWant
        ? Math.min(Math.floor(want), box.value.length)
        : (box.selectionStart == null ? box.value.length : box.selectionStart);
    const end = hasWant ? at : (box.selectionEnd == null ? at : box.selectionEnd);
    const before = box.value.slice(0, at);
    const after = box.value.slice(end);
    box.value = before + mark + after;
    lastInsertText = mark;      // 排障小镜子：上一次到底往输入框里放了什么字
    const caret = (before + mark).length;
    box.selectionStart = box.selectionEnd = caret;
    box.dispatchEvent(new Event('input', { bubbles: true }));   // 侧栏靠这个事件把输入框撑高
    // 只有侧栏已经在视口里、而且不是手机时，才抢焦点。抢焦点本身不会滚动页面（侧栏开着），
    // 但侧栏关着时它是被推到屏幕外的，focus 会让浏览器把整个文档横向滚过去。
    if (!opts.silent) {
        try { box.focus({ preventScroll: true }); } catch { try { box.focus(); } catch { /* ignore */ } }
    }
    return true;
}

function quoteList() {
    if (!Array.isArray(OFAI.pendingQuotes)) OFAI.pendingQuotes = [];
    return OFAI.pendingQuotes;
}

/** 把一段选中内容记进"本条消息的引用清单"，并在光标处插上它的指代。
 *  导出是给探针用的：编号递增、清空后回到 1 这条契约就落在这个函数里。 */
export function addQuoteAndMark(spec, opts = {}) {
    const list = quoteList();
    const rec = makeQuoteRecord(Object.assign({}, spec, { n: nextQuoteNumber(list) }));
    list.push(rec);
    insertMarkAtCaret(insertTextForQuote(rec), opts);
    renderPendingQuotes();
    return rec;
}

/**
 * 往输入框末尾追加一个指代（不靠光标）：粘贴重建引用时用。
 * 为什么不走 insertMarkAtCaret：那个函数读的是"输入框此刻的光标"，而粘贴这条链里光标
 * 由浏览器 / 我们自己的插入动作摆布，位置不可靠；追加到末尾是确定的，而且和"整条消息
 * 由已有正文 + 新引用组成"这件事语义一致（正文一个字都不改）。
 */
function appendMarkToInput(n) {
    const box = document.getElementById('ofai-input');
    if (!box) return false;
    const mark = quoteMark(n);
    const cur = String(box.value == null ? '' : box.value);
    // 正文里已经有这个指代了就别再插一个：往返粘贴时正文里本来就带着 ［引用N］
    // （用户复制的那条消息正文里就写着一个），再补一个会让同一句话里出现两个一样的指代
    // （发出去模型会以为用户引了两次）。"指代已经被正文提到"就是它存在的意义，不靠数量。
    if (cur.includes(mark)) return true;
    const needsBreak = cur && !/\n$/.test(cur);
    const next = cur + (needsBreak ? '\n' : '') + mark;
    box.value = next;
    lastInsertText = mark;
    box.selectionStart = box.selectionEnd = next.length;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
}

/** 机器块里的一条 → 一条待插入的引用记录。
 *  id 由 makeQuoteRecord 现发一个新的：粘回来的是一条**新的**引用，删它不该影响原来那条。 */
function pendingQuoteFromEntry(entry) {
    return makeQuoteRecord({
        n: entry.n,
        kind: entry.kind,
        text: entry.text,
        srcLine: entry.srcLine,
        cite: entry.cite,
        path: entry.path,
        chars: entry.chars,
    });
}

/**
 * 粘贴这条路：认出剪贴板里的机器块，把剪贴板拆成 { 干净正文, 引用记录[] }。
 * 返回 { kind:'plain', text } —— 没有机器块，调用方必须**什么都不做**（普通粘贴逐字照旧）；
 *      { kind:'roundtrip', body, recs } —— 有机器块，body 里已经没有那个块了。
 * 这里只做纯逻辑，不碰 DOM，所以能单独喂字符串测。
 */
export function quotePastedBlockData(raw) {
    const src = String(raw == null ? '' : raw);
    const parsed = parseQuoteBlock(src);
    if (!parsed.found) return { kind: 'plain', text: src };
    return { kind: 'roundtrip', body: parsed.text, recs: parsed.entries.map(pendingQuoteFromEntry) };
}

/** 往输入框光标处塞文本（优先走浏览器原生插入：退格历史 / 高度自适应 / input 事件都跟真粘贴一致）。
 *  execCommand 在个别环境不可用（无头、只读页面）→ 退回"按 selectionStart 自己拼"。 */
function insertTextAtCaret(box, text, caretAt) {
    if (!text) return true;
    if (box && box.__ofaiInlineInput) {
        return insertInlineText(box, text, caretAt);
    }
    const at = Number.isFinite(Number(caretAt)) ? Math.max(0, Math.floor(Number(caretAt))) : null;
    if (at !== null) { box.selectionStart = box.selectionEnd = at; }
    let viaNative = false;
    try { viaNative = document.execCommand('insertText', false, text); } catch { viaNative = false; }
    if (viaNative) return true;
    const start = box.selectionStart == null ? box.value.length : box.selectionStart;
    const end = box.selectionEnd == null ? start : box.selectionEnd;
    const before = box.value.slice(0, start);
    const after = box.value.slice(end);
    box.value = before + text + after;
    lastInsertText = text;
    const caret = (before + text).length;
    box.selectionStart = box.selectionEnd = caret;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
}

/**
 * 把一段"带机器块"的剪贴板文本落进输入框：摘掉块、正文按原样插进光标处、
 * 按块里的记录重建引用（编号冲突时把**新粘进来的**整体顺移，见 quotes.js 的 relabelPastedQuotes）。
 *
 * 返回 false 表示"这不是一次往返粘贴"（没有机器块 / 认不出块）—— 调用方**不许**
 * preventDefault，浏览器该干什么干什么，普通粘贴那条路一个字都没变。
 */
export function applyPastedQuoteBlock(raw) {
    const box = document.getElementById('ofai-input');
    if (!box) return false;
    const data = quotePastedBlockData(raw);
    if (data.kind !== 'roundtrip') return false;
    // 顺序说清楚（踩过坑，别调换）：
    //  ① 先按"框里**原有**的指代 + 现有记录"算新编号 —— 必须在插入粘进来的正文**之前**算，
    //     因为那段正文自己也带着旧编号（1、2 之类），算进去会把顺移起点顶到 3、4，
    //     于是"粘回一个空框也要重编号"，往返就不再是往返了；
    //  ② 替换只作用在**粘进来那段正文**上（连同记录一起改，两边同一张表）；
    //  ③ 最后才把它插进输入框（插进去的那份已经是新编号了）。
    const { recs, reps } = relabelPastedQuotes(quoteList(), data.recs, quoteNumbersIn(box.value));
    const body = recs.length ? rewriteQuoteMarksByBody(data.body, reps) : data.body;
    insertTextAtCaret(box, body, box.selectionStart);
    if (!recs.length) return true;                       // 块里没有可用记录：正文照旧留着
    quoteList().push(...recs);
    const host = document.getElementById(QUOTE_HOST_ID);
    if (!host) {
        // 输入框在、芯片容器还没建（极窄的时序：侧栏刚建好那一瞬间就粘贴）→ 先把容器补上，
        // 不然"引用重建了但用户看不见"，用户会以为粘丢了。
        const area = box.closest ? box.closest('.ofai-input-area') : null;
        if (area) mountQuoteUi(area, box.closest ? box.closest('.ofai-input-row') : null, box);
    }
    recs.forEach((r) => appendMarkToInput(r.n));
    renderPendingQuotes();
    return true;
}

/**
 * 输入框上的粘贴接线。**只认 #ofai-input 这一个框**：别处（酒馆正文、设置、文件预览…）
 * 的粘贴一概不碰 —— 我们自己那套机器块只会出现在这个框里，别处劫持只会给人添乱。
 * 幂等：每个 textarea 元素只接一次（侧栏每次重建都会换成新元素，所以要按元素打标记）。
 */
export function wireQuotePaste(el) {
    const box = el || document.getElementById('ofai-input');
    if (!box || box.__ofaiQuotePaste) return false;
    box.__ofaiQuotePaste = true;
    box.addEventListener('paste', (e) => {
        const raw = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (!raw) return;                                // 没有文本（纯图片）：这条链不碰
        let cut = false;
        try { cut = applyPastedQuoteBlock(raw); } catch { cut = false; }
        // 认不出机器块就一定不能拦：拦了等于把普通粘贴吞掉（用户要的是"普通粘贴逐字一致"）。
        if (!cut) return;
        e.preventDefault();
        toast('success', '已把复制的引用重新放回输入框');
    }, true);
    return true;
}

/**
 * 侧栏还没开就先暂存这条引用。
 * 电脑版会**先自动把侧栏打开**再插（用户点了"插入到光标处"，就该看到它插到哪儿了，
 * 而且不开侧栏直接 focus 会把视口横向滚走）；手机版不替用户弹面板，保持暂存。
 */
async function pushQuote(spec, opts = {}) {
    const silent = isMobileLayout();
    // 注意：侧栏 DOM 平时就在（关着时只是被 translateX(100%) 推到屏幕外），
    // 所以这里判的是"侧栏现在真的能用吗"（开着 + 输入框在），不是"输入框存不存在" ——
    // 判错了就会跳过开侧栏，然后在屏幕外的输入框上 focus，把整个文档横向滚过去。
    const usable = OFAI.sidebarOpen && !!document.getElementById('ofai-input');
    if (!silent && !usable) {
        try {
            const { openSidebar } = await import('../ui/sidebar.js');
            openSidebar();
        } catch { /* 开不了就退回暂存，下面那条分支会告诉用户 */ }
    }
    if (!document.getElementById('ofai-input')) {
        pending.push(spec);
        toast('info', '已暂存这段引用，打开侧栏时会自动插入输入框');
        return null;
    }
    // caret 只透传（拖拽落点用）；暂存那条路补插时不带 caret，回到"按光标插"。
    return addQuoteAndMark(spec, { silent, caret: opts.caret });
}

/**
 * 引用一个**工作区文件**（文件列表那一行上的「引用」按钮走这里）。
 *
 * 跟"选中一段文字"那条路的区别：这里不定行号 —— 引用的是**整个文件**，
 * 正文一个字都不带，给 AI 的是那份文件在库里的路径（library_read / str_replace /
 * library_write 都认 ws/ 前缀），它自己按需去读、去改。所以：
 *   · kind 记 'file' + cite = ws/<路径> → 引用段里写成"内容见工作区 ws/…（需要时读它）"；
 *   · text 留空 → 不会平白把整个文件（可能几十万字）塞进消息；
 *   · src.wholeFile = true → 卡片/浮层的文案要按"整份文件"说，不能沿用"内容太长已存工作区"。
 */
export async function quoteWorkspaceFile(path) {
    const p = String(path == null ? '' : path).replace(/^\/+/, '').trim();
    if (!p) return null;
    const cite = asWorkspaceCite(p);
    const src = {
        kind: 'wsfile',
        ofai: true,
        wholeFile: true,
        region: '工作区文件「' + p + '」',
        wsPath: p,
        path: cite,
        snapshot: false,          // 内容没被截下来，AI 要看的永远是那个文件本身
    };
    return pushQuote(planQuote({ path: p, cite, text: '', src, srcLine: describeSource(src) }));
}

/** 侧栏后来才打开时，把暂存的引用补进输入框。 */
export function flushPendingInserts() {
    if (!pending.length) return 0;
    const box = document.getElementById('ofai-input');
    if (!box) return 0;
    const list = pending.slice();
    pending = [];
    // 手机端补插同样不抢焦点：侧栏刚打开就 focus，软键盘会立刻顶上来
    const silent = isMobileLayout();
    list.forEach((spec) => addQuoteAndMark(spec, { silent }));
    toast('success', '已把 ' + list.length + ' 段引用插进输入框');
    renderPendingQuotes();
    return list.length;
}

export function pendingInsertCount() {
    return pending.length;
}

/**
 * 发消息时把清单整份取走：取完就清空，序号自然从 1 重新开始。
 * （跟 snapshotPendingAttachments() 一个套路，generate.js 里并排调用。）
 */
export function snapshotPendingQuotes() {
    const list = quoteList().slice();
    OFAI.pendingQuotes = [];
    renderPendingQuotes();
    return list;
}

/** 删掉一块引用：正文里对应的指代也一并摘掉（只摘整串 ［引用N］，不动别的字）。 */
export function removePendingQuote(id) {
    const list = quoteList();
    const rec = list.find((q) => q && q.id === id);
    if (!rec) return false;
    OFAI.pendingQuotes = list.filter((q) => !(q && q.id === id));
    const box = document.getElementById('ofai-input');
    if (box) {
        const next = stripQuoteMark(box.value, rec.n);
        if (next !== box.value) {
            const caret = box.selectionStart == null ? next.length : box.selectionStart;
            box.value = next;
            box.selectionStart = box.selectionEnd = Math.max(0, Math.min(caret, next.length));
            box.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }
    renderPendingQuotes();
    return true;
}

/** 输入框里的引用指代（绿色胶囊）挂哪儿、怎么接线。
 *
 *  **以前**这里画的是"输入框上方那排引用小卡片"。用户后来改口径（旧版电脑端 QQ 的 @ 人逻辑）：
 *  指代就长在输入框里，那排卡片整个去掉。所以现在这个函数的活变成三件：
 *   ① 把输入框包进 .ofai-input-wrap，并在里面铺一层 .ofai-ref-layer（重排那层，见文件后半段）；
 *   ② 接上悬停出叉号 / 点开看内容 / 退格整块删这三条；
 *   ③ 顺手把老版本留在 DOM 里的那排卡片删掉（侧栏热更新时它可能还在）。
 *
 *  `inputBox` 是显式传进来的输入框。为什么要这个参数（实测踩过，整整找了半天）：
 *  createSidebar() 里这个函数是**在 sb 还没 appendChild 到 body 之前**被调的，
 *  那一刻 `document.getElementById('ofai-input')` 返回 null —— 元素已经在内存里建好了，
 *  只是还没进文档。所以以前这里靠"现查 DOM"是查不到的（粘贴接线因此从来没装上，
 *  用户那条"粘回来引用不出现"就有一半是这个原因）。优先用调用方递进来的元素，
 *  没有才退回查 DOM（老调用方/探针仍然照旧能用）。
 */
export function mountQuoteUi(inputArea, inputRow, inputBox) {
    if (!inputArea) return null;
    // 老的那排卡片：不留、不占位。
    const legacy = document.getElementById(QUOTE_HOST_ID);
    if (legacy) legacy.remove();

    const box = inputBox || inputArea.querySelector('#ofai-input');
    if (box) {
        if (box.__ofaiInlineInput) {
            configureInlineTokens(box, {
                resolveToken: (n) => quoteList().find((q) => q && Number(q.n) === Number(n)) || null,
                renderToken: (q) => paintRefToken(q),
            });
        } else {
            // 兼容单独喂旧 textarea 的旧探针；正式侧栏已经直接使用内联原子 token 编辑器。
            let wrap = box.parentElement;
            if (!wrap || !wrap.classList.contains('ofai-input-wrap')) {
                wrap = document.createElement('div');
                wrap.className = 'ofai-input-wrap';
                box.parentNode.insertBefore(wrap, box);
                wrap.appendChild(box);
            }
            let layer = document.getElementById(REF_LAYER_ID);
            if (!layer) {
                layer = document.createElement('div');
                layer.className = 'ofai-ref-layer';
                layer.id = REF_LAYER_ID;
                layer.setAttribute('aria-hidden', 'true');
                wrap.insertBefore(layer, box);
            }
        }
        wireRefLayer(box);
    }
    renderPendingQuotes();
    // 侧栏输入区同时是"拖进来的引用"的落点。只在这里接线：输入框是每次 createSidebar()
    // 现建的，元素一换接线就得跟着换，而这个函数正好在每次建侧栏时被调一次。
    wireDropTarget(inputArea);
    // 粘贴往返那条链同理只在这里接：认了机器块就重建引用，认不出就完全不插手（普通粘贴照旧）。
    // 输入框优先用递进来的那个（此刻它可能还没进文档，查 DOM 查不到，见函数头注释）。
    wireQuotePaste(box);
    return box && box.__ofaiInlineInput ? box : document.getElementById(REF_LAYER_ID);
}

// ── 拖拽引用：把选中的文字拖到侧栏输入框上（仅电脑端）───────────────────────
//
// 用户要的是"选中一段文字，把它拖到侧栏的输入框上；侧栏要是没开，屏幕右侧先冒一条绿边条，
// 鼠标停一下自动开侧栏"。这里**刻意不自己实现一套 pointer 拖拽**，理由三条：
//   ① 浏览器原生就允许拖"已选中的文字"，dragstart / dragover / drop 是现成的标准路子，
//      拖影、跨窗口（拖到别的程序里去）全是浏览器自己的行为，我们一个字都不用管；
//   ② 自己用 pointer 造一套，就得和侧栏现有的两套 pointer 拖拽互相让路 ——
//      #ofai-drag-handle（拖宽度）和悬浮球都是 pointerdown/move/up，抢事件是迟早的事；
//   ③ shield.js 只拦 mousedown / click / touchstart / keydown 的冒泡，**drag\* 一律不碰**，
//      所以"从酒保侧栏里选中文字再往外拖"这条也通（护盾装着时实测过，见测试台 ⑨）。
//
// 落下之后插进去的是**引用**，不是纯文本：用户先前专门要求过"行号要以元数据形式附带、
// 来源要能指到具体位置"。所以这里走的是**和「插入到光标处」胶囊完全同一条链** ——
// 同一个 snapshotSelection() 快照、同一个 srcForRecord()/describeSource() 来源行、
// 同一个 pushQuote()/addQuoteAndMark()（doInsert 只是多收一个 snap 参数）。
// 产物一个字都不差（测试台里逐字段比对过），拖拽只是给这同一个动作又加了一个触发方式。
//
// 绿边条是"拖拽能被发现"的载体（用户明确反感没有任何可见提示的操作）：它有形状、有短提示
// 文字，停 420ms 自动开侧栏，侧栏一开它立刻收掉；**拖拽本身不断** —— 用户接着把鼠标挪到
// 输入框上松手就行（drop 用的还是 dragstart 那一刻抓的快照），这条链是通的，不是"开了就断"。
// 手机端整个不出现：用的是项目既有的 isMobileLayout()（和 dom.js / shield.js 同一个判据，
// 不另造一套），而且只有电脑端才会接管拖拽事件。

const EDGE_ID = 'ofai-drag-edge';
/* 停在右侧边条上多久自动开侧栏。
   为什么是 420ms：短于 250ms 时，用户只是从右边缘"扫过去"（比如想放弃这次拖拽、或者绕到
   右边别的地方）就会误开侧栏 —— 侧栏一开就是一大块面板，误触一次很烦；长于 500ms 又会
   变成"我明明停了它却没反应"的迟钝感。项目里另一处"停一下才触发"的交互（从前发送键长按
   开菜单）用的也是 420ms —— 两处统一成同一个"停一下"的手感，用户只需要学一次。 */
const EDGE_DWELL_MS = 420;
/* 命中带的宽度（比边条本身 18px 宽一点，见 styles.css 的 #ofai-drag-edge）。
   为什么按 x 坐标算而不是靠拖到边条元素上：边条压着浏览器滚动条那一侧，
   真的拿指针去命中一个 18px 的窄条很容易差几个像素，差一点就"停了没反应"。
   命中带宽一点，用户瞄着边条过来就一定落得进去。 */
const EDGE_HIT_W = 26;
const EDGE_HINT_IDLE = '停一下，打开侧栏';
const EDGE_HINT_WAIT = '正在打开侧栏…';
/* 拖的是"我们自己的文字"时挂在 body 上的类：用来压掉酒馆那套拖放高亮（见 styles.css 那段）。
   酒馆的 public/style.css 里 `.dragover { filter: brightness(1.1) saturate(1.0); outline: 3px dashed …;
   animation: pulse … }` —— filter 作用在整个 body 上等于把**整个前端提亮一档**（用户明确说难看），
   而它加这个类是为了"拖文件进来"的观感，跟我们拖一段文字没关系。 */
const TEXT_DRAG_CLASS = 'ofai-text-drag';

let dragSnap = null;    // 这一轮拖拽手里捏着的选区快照（dragstart 那一刻抓下来的）
let edgeEl = null;      // 绿边条：**按需建、收起来就整个摘掉**（不靠 CSS 隐藏，有没有残留一眼可查）
let edgeTimer = 0;      // "停在边条上"的计时器
let hotBox = null;      // 正在高亮的那个输入框
let dragWired = false;  // 全局那几条监听只挂一次

/** 侧栏此刻是不是"真的能用"（开着 + 输入框在）。
 *  判据和 pushQuote() 里那条一样：侧栏关着时 DOM 也在（只是被推到屏幕外），
 *  所以不能只判"输入框存不存在"。 */
function sidebarUsable() {
    return !!(OFAI.sidebarOpen && document.getElementById('ofai-input'));
}

/** 现在该不该立绿边条：拖拽进行中 + 侧栏没开 + 电脑端。三者缺一个就收掉。 */
function syncEdgeBar() {
    let want = false;
    try { want = !!dragSnap && !isMobileLayout() && !sidebarUsable(); } catch { want = false; }
    if (!want) { removeEdgeBar(); return; }
    if (!edgeEl) createEdgeBar();
}

/** 指针是不是停在右边那条命中带上（拖拽期间的 dragover 带着坐标，够用了）。 */
function isOverEdgeStrip(clientX) {
    const x = Number(clientX);
    if (!Number.isFinite(x)) return false;
    let right = 0;
    try { right = window.innerWidth || 0; } catch { right = 0; }
    if (!right) return false;
    return x >= right - EDGE_HIT_W;
}

/** 把绿边条建出来（只在拖拽进行中、侧栏关着、电脑端才会走到这儿）。 */
function createEdgeBar() {
    if (typeof document === 'undefined' || !document.body) return;
    const el = document.createElement('div');
    el.id = EDGE_ID;
    el.className = 'ofai-drag-edge';
    el.setAttribute('role', 'presentation');   // 纯视觉引导，读屏软件不用念它
    const hint = document.createElement('div');
    hint.className = 'ofai-drag-edge-hint';
    hint.textContent = EDGE_HINT_IDLE;
    el.appendChild(hint);
    // 边条自己**不收任何指针/拖拽事件**（CSS 里 pointer-events:none）：
    // 是不是"停在上面"由 document 上的 dragover 按坐标算，命中判定和元素是否压着
    // 滚动条、有没有被别的层盖住全都无关 —— 少一层"依赖命中测试"的脆弱环节。
    document.body.appendChild(el);
    edgeEl = el;
}

function removeEdgeBar() {
    cancelEdgeDwell();
    if (edgeEl) {
        try { edgeEl.remove(); } catch { /* 已经被别处摘掉了 */ }
        edgeEl = null;
    }
}

function setEdgeHint(text, waiting) {
    if (!edgeEl) return;
    const h = edgeEl.querySelector('.ofai-drag-edge-hint');
    if (h) h.textContent = text;
    edgeEl.classList.toggle('ofai-waiting', !!waiting);
}

/** 开始"停一下"的计时。**已经在计时就绝不再开一个** —— dragover 是反复发的，
 *  每次都重开计时器的话它永远不会到点，侧栏就永远开不了。 */
function startEdgeDwell() {
    if (!dragSnap || edgeTimer) return;
    setEdgeHint(EDGE_HINT_WAIT, true);       // 立刻给一个"收到了"的可见反馈，别让用户干等
    edgeTimer = setTimeout(() => {
        edgeTimer = 0;
        openSidebarFromEdge();
    }, EDGE_DWELL_MS);
}

function cancelEdgeDwell() {
    if (edgeTimer) { clearTimeout(edgeTimer); edgeTimer = 0; }
    setEdgeHint(EDGE_HINT_IDLE, false);
}

/** 停够了：把侧栏打开。开完边条就没用了（syncEdgeBar 会收掉它），但**拖拽状态留着** ——
 *  用户还要接着把内容拖到输入框上松手。 */
async function openSidebarFromEdge() {
    if (!dragSnap) return;
    try {
        const { openSidebar } = await import('../ui/sidebar.js');
        openSidebar();     // 失败时它自己会记日志并返回 false，这里不用再报一次
    } catch { /* 打不开就当没这回事 */ }
    syncEdgeBar();
}

/** 这一轮拖拽是从哪个 window 发起的（主页面 / 某个同源 iframe）。
 *  选中快照要按"发起拖拽的那个文档"来读，不能拿上一次选区事件的窗口凑。 */
function winOfEvent(e) {
    try {
        const t = e && e.target;
        if (!t) return null;
        const d = t.nodeType === 9 ? t : t.ownerDocument;
        return (d && d.defaultView) || null;
    } catch { return null; }
}

/**
 * 拖拽开场：抓一份选区快照。**只在 dragstart 抓这一次** —— 拖拽过程中浏览器可能把选区清掉，
 * 等落下时再去读就读不到了；而且"来源"这东西必须在内容还看得见的时候记下来。
 * 没有选中任何内容（或者选的是空文字）就整条链不启用，什么都不做。
 */
function onDragStart(e) {
    clearDragState();                     // 万一上一轮没收到 dragend，先把残留清干净
    let snap = null;
    try {
        if (isMobileLayout()) return;     // 仅电脑端：手机连状态都不记
        const prev = selWin;
        selWin = winOfEvent(e);
        snap = snapshotSelection();
        selWin = prev;
    } catch { snap = null; }
    if (!snap || (!snap.text && !snap.image)) return;
    dragSnap = snap;
    // 是我们接管的这次拖拽、而且拖的**不是文件** → 压掉酒馆那套拖放高亮（整个前端被 filter 提亮一档）。
    // 拖文件时不加这个类，酒馆"这里可以放"的观感一个字不动。
    if (!isFileDrag(e && e.dataTransfer)) setTextDrag(true);
    // 刻意**不**往 dataTransfer 里补写文字：落下那一步的判据就是"dataTransfer 里到底有没有文本"
    // （用户要求：拿不到文本就什么都不做）。这里要是替浏览器补一份，那条判据就永远为真、
    // 等于没有 —— 而且真拖拽时浏览器本来就会把选中的文字放进 text/plain（把选中的字拖进
    // textarea 会变成纯文本，用的就是这条），不需要我们插手。
    syncEdgeBar();
}

/** 拖拽期间的坐标只在 document 上的 dragover 里最全（不管指针落在哪个元素上都有）。 */
function onDragOverDoc(e) {
    if (!dragSnap) return;
    // 先对一次账：侧栏可能在拖拽中途被别的路径打开 / 关掉了（快捷键、别的面板）。
    // 拖拽期间 dragover 是持续来的，所以这里对账就等于"边条跟着侧栏状态走"。
    syncEdgeBar();
    if (!edgeEl) return;
    if (isOverEdgeStrip(e.clientX)) startEdgeDwell();
    else cancelEdgeDwell();
}

/** 指针被拖出窗口（坐标跑到视口外面去了）→ 别再"停一下就开侧栏"，用户已经不看这边了。 */
function onDragLeaveDoc(e) {
    if (!edgeTimer) return;
    const x = Number(e.clientX);
    const y = Number(e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    let w = 0;
    let h = 0;
    try { w = window.innerWidth; h = window.innerHeight; } catch { return; }
    if (x < 0 || y < 0 || x > w || y > h) cancelEdgeDwell();
}

/** 收场：拖拽无论怎么结束（落下 / 松开取消 / Esc / 窗口失焦）都走这里。
 *  "绿边条绝不许残留"这条不变式就靠它；"压掉酒馆那套拖放高亮"的类也在这里摘掉。 */
function clearDragState() {
    dragSnap = null;
    removeEdgeBar();
    setDropHot(false);
    setTextDrag(false);
}

/** 把输入框点亮 / 熄灭（"可以放这儿"的可见反馈）。只加一个类，不动 DOM 结构 ——
 *  侧栏输入行的结构被别的测试台的断言钉着（第一个子元素必须是附件按钮）。 */
function setDropHot(on) {
    if (on) {
        const box = document.getElementById('ofai-input');
        if (!box) return;
        if (hotBox && hotBox !== box) hotBox.classList.remove('ofai-drop-hot');
        hotBox = box;
        hotBox.classList.add('ofai-drop-hot');
    } else if (hotBox) {
        try { hotBox.classList.remove('ofai-drop-hot'); } catch { /* 元素可能已经被重画掉 */ }
        hotBox = null;
    }
}

function pointIn(el, x, y) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
    try {
        const r = el.getBoundingClientRect();
        return nx >= r.left && nx <= r.right && ny >= r.top && ny <= r.bottom;
    } catch { return false; }
}

/** dataTransfer 里带着文件吗（拖文件进来是酒馆那套外观的适用场景）。
 *  拖拽进行中 dataTransfer 是保护模式、getData() 读不到东西，但 **types 读得到**。 */
function isFileDrag(dt) {
    try {
        const types = dt && dt.types ? Array.prototype.slice.call(dt.types) : null;
        return !!types && types.indexOf('Files') >= 0;
    } catch { return false; }
}

/** 挂 / 摘"这是我们的文本拖拽"这个类（它只负责压掉酒馆那套拖放高亮，不参与任何判定）。 */
function setTextDrag(on) {
    try {
        const b = document.body;
        if (!b || !b.classList) return;
        if (on) b.classList.add(TEXT_DRAG_CLASS);
        else b.classList.remove(TEXT_DRAG_CLASS);
    } catch { /* 没有 body / 假 DOM：无所谓 */ }
}

/**
 * dragover / dragenter 阶段能不能收下这次拖拽。
 *
 * ⚠️ 这里**只能看 types，绝不能拿 getData() 当判据**：拖拽进行中的 dataTransfer 处于
 * "保护模式"，规范规定 getData() 返回空串 —— 拿它判断会让"拖到输入框"永远接不上。
 * 真正的文本判据放在 drop（那时候保护模式已经解除，getData 读得到真东西）。
 */
function canHighlightDrop(e) {
    if (!dragSnap) return false;
    try { if (isMobileLayout()) return false; } catch { /* 判不出来就按电脑端走 */ }
    const dt = e && e.dataTransfer;
    if (!dt) return false;
    if (dragSnap.image) return true;
    let types = null;
    try { types = dt.types ? Array.prototype.slice.call(dt.types) : null; } catch { types = null; }
    if (!types || !types.length) return true;    // 拿不到 types 就当它带着文字（dragstart 已经确认有选中内容）
    return types.indexOf('text/plain') >= 0 || types.indexOf('text') >= 0 || types.indexOf('Text') >= 0;
}

/**
 * 落下那一刻能不能真的插。dataTransfer 里拿不到文本（又不是图片）就**什么都不做** ——
 * 用户明确要求：这种时候不报错、不插半截东西。
 */
function canAcceptDrop(e) {
    if (!dragSnap) return false;
    try { if (isMobileLayout()) return false; } catch { /* 同上 */ }
    const dt = e && e.dataTransfer;
    if (!dt) return false;
    let text = '';
    try { text = String(dt.getData('text/plain') || ''); } catch { text = ''; }
    if (!text.trim() && !dragSnap.image) return false;
    return true;
}

/**
 * 松手那一点对应输入框里的第几个字符（拖到哪儿就插到哪儿）。
 *
 * 拿不到就返回 null，调用方退回"输入框原来的光标位置" —— 绝不拿一个瞎猜的偏移去动用户的字。
 * 三道检查：落点得在输入框里；解析出来的容器得就是这个 textarea（或它自己那个文本子节点）；
 * 文本子节点的长度必须和 value 对得上（对不上说明两份不同步，那就别信它）。
 */
function dropCaretAt(e) {
    const box = document.getElementById('ofai-input');
    if (!box || !e) return null;
    const x = Number(e.clientX);
    const y = Number(e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (!pointIn(box, x, y)) return null;
    try {
        const d = box.ownerDocument || document;
        let container = null;
        let offset = null;
        // **优先 caretPositionFromPoint**：实测（Edge/Chromium 154）它才给得出"框里的第几个字符"——
        // offsetNode 就是这个 textarea、offset 就是 value 的下标。换成 caretRangeFromPoint 会踩坑：
        // 它在 textarea 上报的容器是**父元素**（实测 .ofai-input-row、offset=1），拿它算会插错地方。
        // 没有这个 API 的浏览器（老 Firefox）再退回 caretRangeFromPoint，下面的三道检查照旧把关。
        if (typeof d.caretPositionFromPoint === 'function') {
            const p = d.caretPositionFromPoint(x, y);
            if (p && p.offsetNode) { container = p.offsetNode; offset = p.offset; }
        }
        if (!container && typeof d.caretRangeFromPoint === 'function') {
            const r = d.caretRangeFromPoint(x, y);
            if (r) { container = r.startContainer; offset = r.startOffset; }
        }
        if (!container) return null;
        const value = String(box.value == null ? '' : box.value);
        if (container === box) {
            // 容器就是框自己：offset 就是字符偏移
        } else if (container.parentElement === box && container.nodeType === 3) {
            // 容器是框里那个文本子节点：Node 的 offset 和字符偏移在 textarea 里是一回事，
            // 但只在两份长度对得上时才敢信。
            if (container.length !== value.length) return null;
        } else {
            return null;
        }
        const off = Number(offset);
        if (!Number.isFinite(off) || off < 0) return null;
        return Math.max(0, Math.min(Math.floor(off), value.length));
    } catch { return null; }
}

/**
 * 把侧栏的输入区做成"可以放下引用"的落点。
 * 高亮给的是输入框（.ofai-input-box），收下的范围是整个输入区（输入框 + 上面那排引用卡片 +
 * 状态栏那一小块）—— 落点大一点更不容易失手，反正效果都是"往输入框光标处插一个指代"。
 *
 * ⚠️ 这三个监听全部挂**捕获阶段**，和下面 installDragQuote() 里那几条同一个理由（见那段说明）：
 * 酒馆的 dragdrop.js 在 body 上做的是冒泡阶段的 stopPropagation，虽然输入区在 body 里面、
 * 自己的冒泡监听本来还来得及跑，但**任何在 body 之下插一脚的 stopPropagation 都会把它吃掉**
 * （别的扩展、酒馆以后改层级都算）。捕获阶段从 window 一路下来，谁都拦不住，最稳。
 */
function wireDropTarget(inputArea) {
    if (!inputArea || typeof inputArea.addEventListener !== 'function') return false;
    if (inputArea.dataset) {
        if (inputArea.dataset.ofaiDropWired === '1') return true;
        inputArea.dataset.ofaiDropWired = '1';
    }
    inputArea.addEventListener('dragover', (e) => {
        if (!canHighlightDrop(e)) return;
        // 只有 preventDefault 了，这次拖拽才算"这个落点收下了"，drop 才会发过来。
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'copy'; } catch { /* 有些环境不让写 */ }
        setDropHot(true);
    }, true);
    inputArea.addEventListener('dragleave', (e) => {
        if (!hotBox) return;
        // 挪到自己的子元素上不算"离开"（经典的一进子元素高亮就闪）
        if (e.relatedTarget && inputArea.contains(e.relatedTarget)) return;
        // relatedTarget 拿不到的场合按坐标再确认一次：还在输入区里就不撤高亮
        if (pointIn(inputArea, e.clientX, e.clientY)) return;
        setDropHot(false);
    }, true);
    inputArea.addEventListener('drop', (e) => {
        if (!canAcceptDrop(e)) return;       // 拿不到文本 → 什么都不做，也不报错
        e.preventDefault();
        const snap = dragSnap;
        const caret = dropCaretAt(e);
        setDropHot(false);
        if (!snap) return;
        // 和胶囊按钮**同一个落点函数**：image 走附件那条分流，其余按长短走内联/落工作区
        doInsert(snap.image ? 'image' : 'auto', snap, { caret });
    }, true);
    return true;
}

/**
 * 装拖拽这一套。index.js 启动时由 installSelectInsert() 调一次；测试台也可以单独调。
 *
 * ⚠️ **全部挂捕获阶段（第三个参数 true），这不是洁癖，是真机上唯一能work的挂法**：
 * 酒馆有 `public/scripts/dragdrop.js`，它的 DragAndDropHandler 对 `body` 是这样接的 ——
 *     $(document.body).on('dragover', handler)   // 绑在 body、冒泡阶段
 *     handleDragOver(e) { e.preventDefault(); e.stopPropagation(); … }
 * 也就是说**事件在 body（document 的子节点）就被截断了**，挂在 document 上、冒泡阶段的监听
 * 永远收不到。用户实测到的现象正是这个：绿边条能出来（那是 dragstart 阶段画的），但停上去
 * 侧栏不开（dragover 收不到、停留计时根本没启动）。捕获阶段从 window → document 一路下来，
 * 跑在 body 的冒泡之前，stopPropagation() 拦不住 —— 和本项目另外两处（输入护盾、Esc 关面板）
 * 为同一个原因用捕获阶段是同一条经验。
 */
export function installDragQuote() {
    if (typeof document === 'undefined') return;
    if (dragWired) return;
    dragWired = true;
    // drop 这条清场**必须推迟一拍**再清：它现在是捕获阶段，会跑在落点自己的处理**之前**，
    // 当场清就把 dragSnap 清了、落点那一拍什么都拿不到。所以只安排清场，动作留给落点。
    try { document.addEventListener('drop', () => { setTimeout(clearDragState, 0); }, true); } catch { /* ignore */ }
    try { document.addEventListener('dragend', () => clearDragState(), true); } catch { /* ignore */ }
    try { document.addEventListener('dragover', onDragOverDoc, true); } catch { /* ignore */ }
    try { document.addEventListener('dragleave', onDragLeaveDoc, true); } catch { /* ignore */ }
    // 窗口失焦（拖到浏览器外面去了）也收：用户都看不到了，不该留一条绿边条杵在那儿。
    try { window.addEventListener('blur', () => clearDragState()); } catch { /* ignore */ }
}

function paintQuoteChip(q, opts = {}) {
    const chip = document.createElement('div');
    chip.className = 'ofai-attach-chip ofai-quote-chip';
    chip.dataset.ofaiQuoteNo = String(q.n);
    const no = document.createElement('span');
    no.className = 'ofai-quote-no';
    no.textContent = quoteMark(q.n);
    const src = document.createElement('span');
    src.className = 'ofai-quote-src';
    src.textContent = quoteSummary(q.srcLine);
    src.title = q.srcLine || '';
    chip.appendChild(no);
    chip.appendChild(src);
    if (q.cite) {
        const p = document.createElement('span');
        p.className = 'ofai-quote-path';
        p.textContent = q.cite;
        p.title = q.cite;
        chip.appendChild(p);
    }
    if (opts.removable) {
        const x = document.createElement('span');
        x.className = 'ofai-chip-x';
        x.textContent = '×';
        x.title = '删掉这块引用（正文里的 ' + quoteMark(q.n) + ' 也会一起去掉）';
        x.onclick = (e) => {
            e.stopPropagation();
            removePendingQuote(q.id);
        };
        chip.appendChild(x);
    }
    chip.onclick = (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('ofai-chip-x')) return;
        // 把卡片自己传进去：浮层要贴着它开（卡片上半边就开下面，下半边就开上面）。
        openQuoteModal(q, chip);
    };
    return chip;
}

// ── 输入框里的引用：绿色胶囊（用户口径 = 旧版电脑端 QQ 的 @ 人逻辑）────────────
//
// 要的效果：正文里的 ［引用1］ 不再是裸文本，而是一块带绿色标识的「引用1」。
// 点它看内容；电脑端鼠标移上去才冒出隐藏的叉号，点叉删掉；手机端没有 hover，
// 改成"点开浮层里有一个移除"，或者把光标挪到它右面按退格 —— 电脑也照样能用退格。
// 输入框上方那排引用小卡片（QUOTE_HOST_ID）整个不要了。
//
// 为什么是这个形状（textarea 里画不出富文本，只有这一条稳路）：
//   ① 输入框的值一个字都不动 —— 里面永远就是 ［引用1］ 这串纯文本。发送、粘贴往返、
//      暂存补插、编号顺移、去重全靠"正文里有这一串"，这些既有逻辑一行都不用改；
//   ② 另铺一层 .ofai-ref-layer 盖在输入框上（pointer-events:none，点得上但接不到事件），
//      把整段正文用**透明字色**重排一遍，只把指代那一段包成实心胶囊。透明是关键：
//      普通字不重复显示（否则会和输入框里的真字叠成重影），而胶囊用实心底色盖住底下那
//      两个方括号，看上去就是「引用1」；
//   ③ 胶囊里的方括号不能真删 —— 少两个字符整行字宽就变，胶囊会飘到错的位置。所以它们
//      换成 visibility:hidden 的同宽占位（.ofai-ref-ghost）：宽度照算、字形不显示。
//   ④ 只有指代块是可见的，所以重排那层就算和输入框差个一两像素（字体栈细微差异）也看不
//      出来 —— 相比"整段文字都要对齐"的方案，这个对字体差异完全不敏感。
const REF_LAYER_ID = 'ofai-ref-layer';
const REF_PILL = 'ofai-ref-pill';

/** 真正的内联原子胶囊：文本标签由 CSS 从 data-label 生成，不进入 DOM 文本节点；
 *  逻辑上仍是一个不可拆的值。桌面点胶囊看详情；悬停时左侧引用图标原位变成删除
 *  按钮（不额外占位）；按住拖动则交还给浏览器做文本选择，由 inline-input 把跨过的
 *  整块胶囊按同一个选区高亮。触屏没有悬停，只能点开详情后用底部移除。 */
function paintRefToken(q) {
    const pill = document.createElement('span');
    pill.className = 'ofai-ref-pill ofai-ref-token';
    pill.contentEditable = 'false';
    pill.tabIndex = 0;
    pill.dataset.ofaiRefNo = String(q.n);
    pill.dataset.ofaiRefId = String(q.id || '');
    pill.dataset.ofaiValue = quoteMark(q.n);
    pill.dataset.label = '引用' + q.n;
    pill.setAttribute('role', 'group');
    pill.setAttribute('aria-label', '引用' + q.n + '：查看引用内容');
    pill.setAttribute('aria-haspopup', 'dialog');
    pill.title = '点击查看引用内容';
    const ico = iconEl('quote', 11);
    ico.setAttribute('class', 'ofai-ico ofai-ref-glyph');
    ico.setAttribute('aria-hidden', 'true');
    pill.appendChild(ico);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ofai-ref-x';
    x.tabIndex = -1;
    x.title = '删掉这块引用';
    x.setAttribute('aria-label', '删掉引用' + q.n);
    x.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removePendingQuote(q.id);
    });
    pill.appendChild(x);
    let downX = 0, downY = 0, downButton = null, tokenDrag = null, draggedSelection = false;
    pill.addEventListener('pointerdown', (e) => {
        downX = e.clientX; downY = e.clientY; downButton = e.button;
        draggedSelection = false;
        if (e.button !== 0 || e.pointerType === 'touch' || (e.target && e.target.closest && e.target.closest('.ofai-ref-x'))) return;
        const box = pill.closest('.ofai-inline-input');
        if (!box) return;
        tokenDrag = { box, id: e.pointerId, startX: e.clientX, startY: e.clientY, active: false, anchor: null };
        e.preventDefault();
        try { pill.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    pill.addEventListener('pointermove', (e) => {
        if (!tokenDrag || e.pointerId !== tokenDrag.id) return;
        const dx = e.clientX - tokenDrag.startX, dy = e.clientY - tokenDrag.startY;
        if (!tokenDrag.active) {
            if (Math.hypot(dx, dy) <= 3) return;
            tokenDrag.anchor = beginInlineTokenDrag(tokenDrag.box, pill);
            if (!tokenDrag.anchor) { tokenDrag = null; return; }
            tokenDrag.active = true;
        }
        e.preventDefault();
        extendInlineTokenDrag(tokenDrag.box, tokenDrag.anchor, e.clientX, e.clientY);
    });
    const endTokenDrag = (e) => {
        if (!tokenDrag || e.pointerId !== tokenDrag.id) return;
        draggedSelection = !!tokenDrag.active;
        tokenDrag = null;
        try { pill.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    pill.addEventListener('pointerup', endTokenDrag);
    pill.addEventListener('pointercancel', (e) => { tokenDrag = null; draggedSelection = false; try { pill.releasePointerCapture(e.pointerId); } catch { /* ignore */ } });
    pill.addEventListener('lostpointercapture', () => {
        if (!tokenDrag) return;
        draggedSelection = !!tokenDrag.active;
        tokenDrag = null;
    });
    pill.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('.ofai-ref-x')) return;
        // 拖动是在选文本，不弹详情。按钮上的按下归删除；其余区域允许原生选区从
        // 胶囊落点开始/经过，不再 preventDefault 把整块隔离在文本之外。
        const moved = downButton === 0 && Math.hypot(e.clientX - downX, e.clientY - downY) > 4;
        downButton = null;
        if (moved || draggedSelection) { draggedSelection = false; return; }
        e.preventDefault();
        e.stopPropagation();
        openQuoteModal(q, pill);
    });
    pill.addEventListener('keydown', (e) => {
        if (e.target !== pill) return;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        openQuoteModal(q, pill);
    });
    return pill;
}

function refLayerEl() {
    return document.getElementById(REF_LAYER_ID);
}

/** 正文里每一块指代落在哪：{q, start, end}[]（按 start 排好，重叠不可能出现）。 */
function refRanges(text) {
    const s = String(text == null ? '' : text);
    const out = [];
    quoteEntriesForUi().forEach((q) => {
        const mark = quoteMark(q.n);
        let i = s.indexOf(mark);
        while (i >= 0) {
            out.push({ q, mark, start: i, end: i + mark.length });
            i = s.indexOf(mark, i + mark.length);
        }
    });
    return out.sort((a, b) => a.start - b.start);
}

/** 重排层必须照抄输入框的字体度量，否则胶囊的宽窄和正文里的字对不上。
 *
 *  为什么非要抄：酒馆主题会往全局塞一条 font-family，字段填错时那串值可能根本不是一个字体
 *  （实测服务器上算出来是「字体名称」这种占位字），输入框于是落到浏览器默认字体，而重排层
 *  用的是我们的系统无衬线栈 —— 同一个「［引用N］」两边量出来的宽度不一样。胶囊是实心方块、
 *  又盖在输入框上面，宽出去的那几像素就会把紧跟其后的第一个字盖掉半截，看着像"块太窄、字挤
 *  上来了"。与其猜主题用了什么字体，不如每次重画时把输入框算出来的值抄过来，永远一致。
 */
const REF_FONT_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

function syncRefMetrics(layer, box) {
    if (!layer || !box) return;
    // 字体度量只跟「主题 + 输入框的样式」有关，跟敲了什么字无关。
    // 所以一份缓存就够：以前每敲一个字都要 getComputedStyle(box) 一次、再把 13 个字段
    // 一个一个写进重排层的行内样式。用户那份 trace 里这段是 **每键 2.4ms、最长 31.8ms**
    // （select-insert.js 的 input 监听），纯属重复劳动。
    // 失效条件只有两个：输入框换了（WeakMap 跟着走）或者窗口宽度变了（断点/字号可能变）。
    const cached = refMetricCache.get(box);
    if (cached && cached.vw === window.innerWidth && cached.layer === layer) return;
    // 输入框的字体就地写死：酒馆主题可能往全局塞一条 font-family，值可能根本不是字体名
    // （实测服务器上算出来是「字体名称」这种占位文字）。那时 textarea 会掉到"浏览器默认等宽"、
    // 普通 div 掉到"默认衬线"，同一串「［引用N］」两边宽度不同 —— 胶囊就会压住前后那个字。
    // 行内样式优先级足够压住主题的全局声明，写完再抄给重排层，两层必然一致。
    // 必须走行内 + !important：酒馆里那份主题样式写了
    //   body, textArea, input, pre, code { font-family: "字体名称" !important; }
    // 占位符没填，等于把一个不存在的字体按 !important 砸在输入框上。普通声明压不住它，
    // 行内的 !important 才可以 —— 不压的话 textarea 落到"浏览器默认等宽"，而重排层是普通
    // div、落到"默认衬线"，两边宽度就对不上，胶囊会压住前后那个字。
    if (box.style.getPropertyValue('font-family') !== REF_FONT_SANS
        || box.style.getPropertyPriority('font-family') !== 'important') {
        box.style.setProperty('font-family', REF_FONT_SANS, 'important');
    }
    const cs = getComputedStyle(box);
    const fields = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant',
        'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'textTransform',
        'padding', 'borderWidth', 'boxSizing'];
    fields.forEach((k) => {
        const v = cs[k];
        if (v) layer.style[k] = v;
    });
    refMetricCache.set(box, { vw: window.innerWidth, layer });
}
const refMetricCache = new WeakMap();

/** 重排那层：普通字一串、指代一块胶囊，位置跟输入框里的字逐字对齐。 */
function paintRefLayer(layer, box) {
    const text = String(box.value == null ? '' : box.value);
    const ranges = refRanges(text);
    // 绝大多数时候输入框里一块指代都没有（用户就是纯打字）。这条快路必须存在：
    // 老写法不管有没有指代，都会把**整段正文**重新建成文本节点塞进重排层，
    // 一个字一个字删了重建 —— 草稿越长越贵（trace 里最长 31.8ms 一帧）。
    if (!ranges.length) {
        if (layer.dataset.ofaiRefEmpty !== '1') {
            layer.textContent = '';
            layer.dataset.ofaiRefEmpty = '1';
            syncRefMetrics(layer, box);
            syncRefLayer(layer, box);
        }
        return;
    }
    delete layer.dataset.ofaiRefEmpty;
    // 有指代时才重建；但重建也一样先比一下签名（正文 + 各块编号），
    // 没变就不动 DOM —— 比如光标移动、滚动、粘贴同样内容。
    const sig = ranges.map((r) => r.start + ':' + r.end + ':' + r.q.id).join('|') + '\u0001' + text;
    if (layer.dataset.ofaiRefSig === sig) {
        syncRefMetrics(layer, box);
        syncRefLayer(layer, box);
        return;
    }
    layer.dataset.ofaiRefSig = sig;
    syncRefMetrics(layer, box);
    layer.textContent = '';
    let at = 0;
    ranges.forEach((r) => {
        if (r.start > at) layer.appendChild(document.createTextNode(text.slice(at, r.start)));
        const pill = document.createElement('span');
        pill.className = 'ofai-ref-pill';
        pill.dataset.ofaiRefNo = String(r.q.n);
        pill.dataset.ofaiRefId = String(r.q.id);
        // 两个方括号换成同宽的空占位：宽度照算、字不显示（见上面第 ③ 条）
        const open = document.createElement('span');
        open.className = 'ofai-ref-ghost';
        open.textContent = r.mark.slice(0, 1);
        const leaf = document.createElement('span');
        leaf.className = 'ofai-ref-leaf';
        leaf.textContent = r.mark.slice(1, -1);     // 「引用1」
        const close = document.createElement('span');
        close.className = 'ofai-ref-ghost';
        close.textContent = r.mark.slice(-1);
        pill.appendChild(open);
        pill.appendChild(leaf);
        pill.appendChild(close);
        // 电脑端 hover 才出现的叉号（手机端由 CSS 整个藏掉，改走浮层里的「移除」/退格）
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'ofai-ref-x';
        x.textContent = '×';
        x.title = '删掉这块引用';
        x.setAttribute('aria-label', '删掉这块引用');
        x.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();
            removePendingQuote(r.q.id);
        };
        pill.appendChild(x);
        // 点胶囊 = 看内容。为什么接在胶囊自己身上、而不是"给输入框算光标位置"：
        // 胶囊在这里是能接事件的实体（其余地方 pointer-events:none 点透），
        // 点它就是点它，不用拿坐标去猜、也不受"输入框内边距/折行"影响。
        pill.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openQuoteModal(r.q, pill);
        });
        layer.appendChild(pill);
        at = r.end;
    });
    if (at < text.length) layer.appendChild(document.createTextNode(text.slice(at)));
    syncRefLayer(layer, box);
}

/** 输入框滚了，重排那层跟着滚（内容超过 max-height 时输入框内部是能滚的）。 */
function syncRefLayer(layer, box) {
    if (!layer || !box) return;
    layer.scrollTop = box.scrollTop;
    layer.scrollLeft = box.scrollLeft;
}

/** 指针底下是哪块胶囊 —— 现在只有排障/探针用得到（真正的点按接在胶囊自己身上）。 */
export function refPillAtPoint(x, y) {
    const layer = refLayerEl();
    if (!layer) return null;
    const pills = layer.querySelectorAll('.' + REF_PILL);
    for (let i = 0; i < pills.length; i++) {
        const rects = pills[i].getClientRects();
        for (let k = 0; k < rects.length; k++) {
            const r = rects[k];
            if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return pills[i];
        }
    }
    return null;
}

/** 退格 / Delete 这两条接线只接一次（输入框是每次建侧栏现建的，所以由 mountQuoteUi 调）。
 *
 *  悬停出叉号**没有 JavaScript**：叉号是胶囊的子元素，显示与否交给 `.ofai-ref-pill:hover`
 *  （见 styles.css）。曾经用 pointermove 自己算"指针在哪块胶囊上"，结果一往叉号上挪，
 *  指针就离开了输入框、pointerleave 把状态清了、叉号在按下去之前自己消失 —— 那个 bug 的
 *  修法就是干脆不自己跟踪。同理，"点胶囊看内容"也接在胶囊自己身上，不去给输入框算光标位置。 */
function wireRefLayer(box) {
    if (!box || box.dataset.ofaiRefWired === '1') return;
    box.dataset.ofaiRefWired = '1';

    // ① 内容一变就重画（打字、粘贴、我们自己的程序化插入都会派 input）
    box.addEventListener('input', () => {
        // 打字算"用户在手上操作"：账号备份那种整库 getAll（单次 200~670ms）先让路。
        noteUserActivity('type');
        // 指代被手动删掉一半（比如选中一块按了删除）之后，那条引用记录就成了孤儿：
        // 正文里没有它的号码了，发出去 AI 也不会看到它 —— 直接清掉，别留个看不见的幽灵。
        const list = quoteList();
        if (list.length) {
            const text = String(box.value == null ? '' : box.value);
            const alive = list.filter((q) => q && text.includes(quoteMark(q.n)));
            if (alive.length !== list.length) OFAI.pendingQuotes = alive;
        }
        renderPendingQuotes();
    });
    box.addEventListener('scroll', () => syncRefLayer(refLayerEl(), box));

    // ② 退格 / Delete：光标正好贴在胶囊一头时，整块一起删（不是删掉一个字符把它拆散）
    box.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key !== 'Backspace' && e.key !== 'Delete') return;
        if (box.selectionStart !== box.selectionEnd) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const pos = box.selectionStart;
        const ranges = refRanges(box.value);
        const hit = e.key === 'Backspace'
            ? ranges.find((r) => r.end === pos)
            : ranges.find((r) => r.start === pos);
        if (!hit) return;
        e.preventDefault();
        removePendingQuote(hit.q.id);
    });
}

/**
 * 画（或重画）输入框里那些绿色胶囊。
 * 名字沿用 renderPendingQuotes：改块、加块、清空、编号顺移这些地方都在调它，
 * 以前它画的是输入框上方那排小卡片 —— 现在那些卡片没了，它就只负责重画输入框这一层。
 */
export function renderPendingQuotes() {
    const box = document.getElementById('ofai-input');
    if (!box) return;
    if (box.__ofaiInlineInput) {
        syncInlineTokens(box);
        return;
    }
    const layer = refLayerEl();
    if (!layer) return;
    paintRefLayer(layer, box);
}

function quoteEntriesForUi() {
    return quoteList().filter((q) => q).slice().sort((a, b) => Number(a.n) - Number(b.n));
}

/** 用户气泡里也把这块列出来（只读，没有 ×）。 */
export function renderMessageQuotes(parent, quotes) {
    if (!parent || !Array.isArray(quotes) || !quotes.length) return null;
    const wrap = document.createElement('div');
    wrap.className = 'ofai-msg-quotes';
    quotes.filter((q) => q).slice().sort((a, b) => Number(a.n) - Number(b.n))
        .forEach((q) => wrap.appendChild(paintQuoteChip(q, { removable: false })));
    parent.appendChild(wrap);
    return wrap;
}

// 点开卡片看全文的小浮层。用自建的一个 div，不依赖侧栏里别的面板（文件面板可能没开）。
//
// 手机端的坑（用户实测报的那个 bug）：原来浮层的框子是 flex 居中 + max-height:82vh，
// 遮罩是 position:fixed; inset:0。手机浏览器地址栏收放/软键盘弹出时，visualViewport 的
// offsetTop/height 跟布局视口对不上，fixed 的"页面坐标"就把整块顶到屏幕外面（上半截看不见），
// 内容一长更没有边。现在：
//   · 遮罩交给 ui/dom.js 的 pinModalToVisualViewport() 钉在视觉视口上（跟 diff/settings 同一套机制）；
//   · 框子的位置/宽高由 placeQuotePanel() 纯算（按 visualViewport 夹取，卡片上半边开下面、
//     下半边开上面），高度上限是可见高度的 72% 且内部滚动；
//   · visualViewport 的 resize/scroll（键盘、地址栏、旋转）都会重算，不是只算打开那一下。
//
// 视觉（用户提的"点开后的正文是原生样式"）：浮层挂在 document.body 上，body 上没写字体，
// 正文又是 <pre> —— 不显式给字体就会掉回浏览器默认的等宽裸文本。所以样式全在 ui/styles.css
// 的 .ofai-quote-modal-* 里写死（字体栈跟侧栏同一套、13px、行高 1.65、pre-wrap 保换行且自动折行），
// 结构是「meta 条（类型/字数）→ 提示行（内容在附件/工作区）→ 正文卡片」，亮暗两套配色都给了。
let modalEl = null;
let modalBox = null;
let modalChip = null;
let modalGeom = '';
let modalWrapGeo = null;    // 遮罩被钉住后的几何值（相对布局视口），框子的坐标要减掉它
/** 给探针看的：遮罩和框子现在各在哪（排障/断言"两者坐标别差一份"用）。 */
export function quoteModalWrapGeo() {
    return modalWrapGeo ? Object.assign({}, modalWrapGeo) : null;
}
/** 给探针看的：框子现在的位置/尺寸（就是最后一次算出来的结果，跟真实 rect 应该对得上）。 */
export function quoteModalBoxGeo() {
    return modalBox ? {
        top: parseFloat(modalBox.style.top) || 0,
        left: parseFloat(modalBox.style.left) || 0,
        width: parseFloat(modalBox.style.width) || 0,
        maxHeight: parseFloat(modalBox.style.maxHeight) || 0,
    } : null;
}
function onModalKey(e) {
    if (e && e.key === 'Escape') closeQuoteModal();
}

/** 把框子摆到该在的地方（每次可见区变化都重新算一遍，所以键盘弹出也跟着走）。 */
function applyQuoteModalPlacement() {
    if (!modalEl || !modalBox) return;
    // 先让遮罩把可见区框住，并把最新的几何值拿回来：框子是相对遮罩定位的，这里必须先刷新，
    // 不然会拿着上一个尺寸的遮罩偏移去减，框子就整块偏出去了（手机上地址栏一动就复现）。
    // 用 sync 版：这里只是"刷新"，监听器在打开时已经挂过一次了，不能每次重算再挂一遍。
    try { modalWrapGeo = syncModalToVisualViewport(modalEl); } catch { modalWrapGeo = null; }
    const vv = visibleViewportRect();
    // 滚动事件很密，但可见区没变就不用重算（框子内部自己滚也会冒泡到 scroll）。
    const sig = [vv.left, vv.top, vv.width, vv.height,
        (window.visualViewport && window.visualViewport.scale) || 1].join('|');
    if (sig === modalGeom) return;
    modalGeom = sig;
    // 卡片整张都在可见区外面（滚走了、被键盘顶出去了）→ 就当没有卡片，退回"贴着可见区"，
    // 免得跟着一个看不见的位置把框子也算到屏幕外面去。
    let anchor = null;
    if (modalChip && modalChip.isConnected) {
        try {
            const r = modalChip.getBoundingClientRect();
            const p = toVisualViewportPoint(r.left, r.top, window.visualViewport);
            const p2 = toVisualViewportPoint(r.right, r.bottom, window.visualViewport);
            const overlaps = p2.x > vv.left && p.x < vv.left + vv.width
                && p2.y > vv.top && p.y < vv.top + vv.height;
            if ((p2.x > p.x || p2.y > p.y) && overlaps) {
                anchor = { left: p.x, top: p.y, right: p2.x, bottom: p2.y };
            }
        } catch { anchor = null; }
    }
    // 想要的宽度跟 CSS 里的 max-width 一个数（760 / 屏幕的 92%），定位时再夹进可见区。
    const want = Math.min(760, Math.round(vv.width * 0.92));
    const g = placeQuotePanel(anchor, vv, { wantWidth: want });
    // 遮罩本身用 fixed 钉在可见区左上角（pinModalToVisualViewport 干的，差一份就错位）。
    // placeQuotePanel 给的是"相对可见区"的坐标，而框子是**相对遮罩**定位的 ——
    // 所以这里必须减掉遮罩自己的 top/left；手机上遮罩的 top 不是 0（地址栏/键盘一挪就有值），
    // 不减的话框子会整整多偏一个遮罩偏移量，正好就是"跑到屏幕外面"那种结果。
    const wg = modalWrapGeo || { top: 0, left: 0 };
    modalBox.style.position = 'absolute';
    modalBox.style.margin = '0';
    modalBox.style.right = 'auto';
    modalBox.style.bottom = 'auto';
    modalBox.style.left = Math.round(g.left - (Number(wg.left) || 0)) + 'px';
    modalBox.style.top = Math.round(g.top - (Number(wg.top) || 0)) + 'px';
    modalBox.style.width = Math.round(g.width) + 'px';
    modalBox.style.maxWidth = '100%';
    // 高度上限就是"可见高度 72%"（内联写死，不靠 dvh/vh —— 手机地址栏收放时 vh 是不动的），
    // 框子本身 max-height 顶着这个数，里面的正文自己滚，滚到底就能看全。
    modalBox.style.maxHeight = Math.round(g.height) + 'px';
    modalBox.dataset.ofaiQuoteSide = g.side;
}

export function closeQuoteModal() {
    const hadModal = !!modalEl;
    if (modalEl) {
        try { modalEl.remove(); } catch { /* ignore */ }
    }
    modalEl = null;
    modalBox = null;
    modalChip = null;
    modalGeom = '';
    modalWrapGeo = null;
    try { document.removeEventListener('keydown', onModalKey, true); } catch { /* ignore */ }
    // 只有"真的关掉了一个浮层"才还焦点：openQuoteModal 开头也会调本函数做清理，
    // 那种情况下并没有东西被关掉，还焦点会把用户刚点开新浮层的操作打回去。
    if (hadModal) restoreTavernFocusIfDesktop();
}

export function openQuoteModal(q, anchorEl) {
    if (typeof document === 'undefined' || !q) return null;
    closeQuoteModal();
    const wrap = document.createElement('div');
    wrap.className = 'ofai-quote-modal';
    wrap.id = QUOTE_MODAL_ID;
    // 谁点开的就贴在谁旁边：手机端这样一眼能看出浮层跟上面那张卡片是一对。
    // 拿不到卡片（比如按坐标调用的测试）就退回"可见区居中"。
    modalChip = (anchorEl && anchorEl.nodeType === 1) ? anchorEl
        : (typeof q === 'object' && q && q.nodeType === 1 ? q : null);
    const box = document.createElement('div');
    box.className = 'ofai-quote-modal-box';
    const head = document.createElement('div');
    head.className = 'ofai-quote-modal-head';
    const title = document.createElement('span');
    title.className = 'ofai-quote-modal-title';
    title.textContent = quoteMark(q.n) + ' ' + (q.srcLine || '（来源不明）');
    const x = document.createElement('span');
    x.className = 'ofai-quote-modal-x';
    x.textContent = '×';
    x.title = '关闭';
    x.setAttribute('role', 'button');
    x.setAttribute('aria-label', '关闭');
    x.onclick = (e) => { e.stopPropagation(); closeQuoteModal(); };
    head.appendChild(title);
    head.appendChild(x);
    const body = document.createElement('pre');
    body.className = 'ofai-quote-modal-body';
    // 正文块外面套一层"来源 / 类型 / 字数"的小 meta 条：
    // 字号更小、颜色更暗，和下面的正文拉开层级（原来只有标题一条，没有这类信息）。
    const meta = document.createElement('div');
    meta.className = 'ofai-quote-modal-meta';
    // 整份工作区文件的引用：它既不是"太长所以存进工作区"（原文本来就在工作区），
    // 也不是"纯文本"（正文没随消息走），所以类型和提示都要单独说。
    const isWholeFile = !!(q.src && q.src.wholeFile);
    const kindText = q.kind === 'image' ? '图片'
        : (isWholeFile ? '工作区文件' : (q.kind === 'file' ? '已存工作区' : '纯文本'));
    const kindEl = document.createElement('span');
    kindEl.className = 'ofai-quote-modal-kind';
    kindEl.textContent = kindText;
    meta.appendChild(kindEl);
    const chars = Number(q.chars) || String(q.text || '').length;
    if (chars > 0) {
        const charsEl = document.createElement('span');
        charsEl.className = 'ofai-quote-modal-chars';
        charsEl.textContent = chars + ' 字';
        meta.appendChild(charsEl);
    }
    // 内容不在浮层里（图片走附件、超长文本只在工作区留一份）时，直说去哪儿找。
    let hintText = '';
    if (q.kind === 'image') hintText = '内容是一张图片，已作为本条消息的附件发出' + (q.path ? '；原图存在工作区 ' + q.path : '');
    else if (isWholeFile) hintText = '引用的是整份文件，正文没有随消息发出去；AI 会自己去读 ' + (q.cite || '');
    else if (q.kind === 'file' && q.cite) hintText = '内容太长，已经存进工作区 ' + q.cite + '（发给 AI 时它自己会去读）';
    const hint = document.createElement('div');
    hint.className = 'ofai-quote-modal-hint';
    hint.textContent = hintText;
    hint.style.display = hintText ? 'block' : 'none';
    // 正文文字块：样式全在 CSS 里（.ofai-quote-modal-text），这里只装原文字。
    const textEl = document.createElement('div');
    textEl.className = 'ofai-quote-modal-text';
    textEl.textContent = q.text || (q.kind === 'image' ? '（这是一张图片，作为附件随消息发出）' : '');
    body.appendChild(meta);
    body.appendChild(hint);
    body.appendChild(textEl);
    box.appendChild(head);
    box.appendChild(body);
    // 从输入框里那块胶囊点开时，这里给一个「移除」：手机端没有 hover 叉号，
    // 删掉一块引用就靠它（或者把光标挪到胶囊右面按退格）。
    // 只是"想看内容"的时候不该被这个按钮带偏，所以它放最底下、走次要样式。
    if (quoteList().some((it) => it && it.id === q.id)) {
        const foot = document.createElement('div');
        foot.className = 'ofai-quote-modal-foot';
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'ofai-quote-modal-remove';
        rm.id = 'ofai-quote-modal-remove';
        rm.textContent = '移除这块引用';
        rm.onclick = (e) => {
            e.stopPropagation();
            removePendingQuote(q.id);
            closeQuoteModal();
        };
        foot.appendChild(rm);
        box.appendChild(foot);
    }
    if (q.kind === 'image' && q.path) {
        const img = document.createElement('img');
        img.className = 'ofai-quote-modal-img';
        img.alt = '';
        box.appendChild(img);
        import('./persist.js').then((m) => m.readWorkspaceFile(OFAI.currentWorkspaceId, q.path)).then((rec) => {
            if (!rec || !rec.blob || !img.isConnected) return;
            img.src = URL.createObjectURL(rec.blob);
        }).catch(() => { /* 读不到就只留文字说明 */ });
    }
    wrap.appendChild(box);
    wrap.onclick = (e) => { if (e.target === wrap) closeQuoteModal(); };
    document.body.appendChild(wrap);
    mountInputShield(wrap);
    modalEl = wrap;
    modalBox = box;
    // 遮罩先把可见区框住（复用的现成机制，返回值就是它钉在哪），框子再按纯逻辑算出来的位置摆。
    try { modalWrapGeo = pinModalToVisualViewport(wrap); } catch { modalWrapGeo = null; }
    applyQuoteModalPlacement();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyQuoteModalPlacement);
    const reflow = () => applyQuoteModalPlacement();
    // 手机键盘弹出 / 地址栏收放 / 旋转屏幕：事件都要重算一遍，不能只算打开那一下。
    const vv = window.visualViewport;
    if (vv && typeof vv.addEventListener === 'function') {
        vv.addEventListener('resize', reflow);
        vv.addEventListener('scroll', reflow);
    }
    window.addEventListener('resize', reflow);
    window.addEventListener('orientationchange', reflow);
    try {
        const obs = new MutationObserver(() => {
            if (wrap.isConnected) return;
            obs.disconnect();
            if (vv && typeof vv.removeEventListener === 'function') {
                vv.removeEventListener('resize', reflow);
                vv.removeEventListener('scroll', reflow);
            }
            window.removeEventListener('resize', reflow);
            window.removeEventListener('orientationchange', reflow);
        });
        obs.observe(document.body, { childList: true });
    } catch { /* 没有 MutationObserver 就算了（事件监听顶多多挂一会儿） */ }
    try { document.addEventListener('keydown', onModalKey, true); } catch { /* ignore */ }
    return wrap;
}

async function saveToWorkspace(text, src) {
    const { writeWorkspaceFile } = await import('./persist.js');
    const wsId = OFAI.currentWorkspaceId;
    if (!wsId) throw new Error('还没有工作区');
    const path = quoteFileName(new Date(), nameForSource(src));
    await writeWorkspaceFile(wsId, path, buildQuoteFile(text, src), 'text/markdown');
    try { const m = await import('../ui/files.js'); m.refreshFileList(); } catch { /* 侧栏没开 */ }
    return path;
}

/**
 * 把一份选区快照变成"引用 + 输入框里的指代"。
 *
 * snap 不传就是胶囊按钮那条路（用模块手里那份当前选区）；传了就按传进来的这份做 ——
 * 拖拽那条路在 dragstart 那一刻就把快照抓下来，落下时用同一份，两边走的是**同一个函数**，
 * 所以来源元数据 / 指代写法 / 长内容分流 / 编号规则全都一模一样，不存在第二套实现。
 * opts.caret 只在拖拽那条路上有值（拖到哪儿插到哪儿）。
 */
async function doInsert(mode, snap, opts = {}) {
    const cur = snap || current;
    if (!cur) return;
    hideUi();
    try {
        if (mode === 'image' && cur.image) {
            const attach = await import('./attach.js');
            const blob = await imageToBlob(cur.image);
            // 拿不到就**明说拿不到**，绝不静默插一个空引用进去（用户会以为引用成功了）。
            if (!blob) {
                toast('error', '这块内容拿不到：跨站图片读不出来，既进不了附件也落不了工作区，所以没有加进引用清单');
                return;
            }
            const file = new File([blob], 'quote.png', { type: blob.type || 'image/png' });
            const att = await attach.addPendingImage(file, { name: 'quote' });
            const path = (att && att.path) || '';
            // 图片继续走附件（模型直接看得到）；清单里只记来源和图片路径，不搬像素。
            await pushQuote(planQuote({
                image: cur.image,
                path,
                cite: path ? asWorkspaceCite(path) : '',
                src: srcForRecord(cur),
                srcLine: describeSource(Object.assign({}, cur, { chars: 0 })),
            }), opts);
            return;
        }
        const text = String(cur.text || '');
        const plan = planInsertion(cur);
        // 图 + 一点说明文字（<1800 字）时，走附件的同时把原图/文字也落到工作区
        // （原来菜单里"只存到工作区"那条路，现在并到图片这一条里一起做）。
        const wantFile = plan.mode === 'file' || (!text && cur.image);
        if (!wantFile) {
            await pushQuote(planQuote({
                text,
                // src 是要跟着记录走的**结构化来源**（行号也在里面）。从前这条路上没传，
                // 于是短引用只剩一句人读的 srcLine，程序侧拿不到 startLine/endLine。
                src: srcForRecord(cur),
                srcLine: describeSource(Object.assign({}, cur, { chars: text.length })),
            }), opts);
            return;
        }
        const payload = text || (cur.image ? '（这是一张图片，已存进工作区原图）' : '');
        // **落盘推迟到"真的发出去"那一刻**（见 flushQuoteFiles）：
        // 引用插进输入框后用户可能改主意删掉、或者干脆不发，那时不该在工作区留垃圾文件。
        // 这里只把原文留在内存里的引用记录上，发送前再统一落盘。
        await pushQuote(planQuote({
            text: payload,
            file: true,             // 长内容：先记成"等待保存"，发送时才真的写文件
            src: srcForRecord(cur),
            srcLine: describeSource(Object.assign({}, cur, { chars: payload.length })),
        }), opts);
    } catch (e) {
        toast('error', '没插进去：' + ((e && e.message) || e));
    }
}

/**
 * 消息真的要发出去时，把"长内容"那些引用落到工作区（插入时不落盘）。
 * 落盘失败就退回内联：宁可把原文塞进引用段让 AI 拿到，也不要给一个读不到的空路径。
 */
export async function flushQuoteFiles(quotes) {
    const list = Array.isArray(quotes) ? quotes : [];
    for (const q of list) {
        if (!q || q.kind !== 'file' || q.path || !q.text) continue;
        try {
            q.path = await saveToWorkspace(String(q.text), q.src || {});
            q.cite = asWorkspaceCite(q.path);
        } catch (e) {
            // 落盘失败就把 cite 留空 —— 引用段那边会自动退回"把原文附在消息里"，
            // 宁可让 AI 直接看到全文，也不要给一个读不到的空路径。
            q.inlineFallback = true;
            // ⚠️ 这里的 addLog 是靠文件头那个 import 来的，别当成没用就删掉（删了这条兜底就会抛）。
            addLog('引用内容没能存到工作区，改为直接附在消息里', (e && e.message) || String(e));
        }
    }
    return list;
}

/** 把 <img> 变成 Blob（同源或允许跨域的图能拿到；拿不到就返回 null）。
 *  跨域的图是最典型的"两样都拿不到"：fetch 被 CORS 挡、canvas 又是 tainted 画不出像素。 */
async function imageToBlob(img) {
    const src = img.currentSrc || img.src;
    if (!src) return null;
    try {
        const res = await fetch(src, { mode: 'cors' });
        if (res.ok) return await res.blob();
    } catch { /* 跨域/失败 → 退回画布 */ }
    try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx || !canvas.width) return null;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        return await new Promise((r) => canvas.toBlob((b) => r(b), 'image/png'));
    } catch { return null; }
}

/** 这一轮是哪一路事件触发的：把"选区在哪个 window"定下来，再统一处理。 */
function onSelectionEvent(win) {
    selWin = win || null;
    onSelectionChanged();
}

function onSelectionChanged() {
    ensureUi();
    // 正在从胶囊上往外拖的时候，选区每一帧都在变。这期间不跟着挪胶囊：
    // 挪了也只是让它跟着指针乱跑（它这会儿是点穿透的，用户看不见它），
    // 而抬手时 onPillPointerUp 会自己再刷一次位置。
    if (pillPress && pillPress.moved) return;
    const snap = snapshotSelection();
    dbgHist.push(snap ? 'set' : 'null');
    if (!snap) { current = null; hideUi(); return; }
    current = snap;
    // 先亮出来再量位置：按钮是按内容撑开的，藏着的时候量到的宽高不是最终值（量窄了就会算歪，
    // 贴左边时可能刚好压住输入框）。同一个同步块里先加类再量不会闪一下。
    btnEl.classList.add('show');
    raiseToTop();       // 见 raiseToTop：放进 top layer，面板再高也压不住
    placeUi(snap);
}

// 排障用的小镜子（只读，不参与任何逻辑）：
// 控制台敲 __ofaiQuote() 就能看到"现在手里捏着哪段内容、按钮亮没亮"。
// 集成测试也靠 ticks 判断"这一轮选区变化处理完了没有"，所以别删。
const dbgHist = [];
function dbgState() {
    return {
        ticks: dbgHist.length,
        hist: dbgHist.slice(-10),
        hasSelection: !!current,
        text: current ? current.text.slice(0, 40) : '',
        // 定位结果也露出来，方便排障时看"这段被认成哪个区域的"
        region: current ? String(current.region || '') : '',
        path: current ? String(current.path || '') : '',
        // 来源行整条也露出来（①b/⑬b 那些"这块内容 AI 找不找得到"的断言直接看它）
        srcLine: current ? describeSource(current) : '',
        floor: current ? current.floor : null,
        snippet: current ? String(current.snippet || '') : '',
        btnShow: !!(btnEl && btnEl.classList.contains('show')),
        placeSide: lastPlaceSide,
        pillW: lastPillW,
        snapOk: !!snapshotSelection(),
        // 引用清单也露出来：集成测试要断言"文本框里只有指代、清单里有几块、编号是几"
        quoteNumbers: quoteEntriesForUi().map((q) => Number(q.n)),
        quoteKinds: quoteEntriesForUi().map((q) => String(q.kind || '')),
        bodyQuoteNumbers: bodyQuoteNumbers(document.getElementById('ofai-input') ? document.getElementById('ofai-input').value : ''),
        lastInsertText: lastInsertText,
        pendingInserts: pending.length,
    };
}
try { window.__ofaiQuote = dbgState; } catch { /* 没有 window 就算了 */ }

/** 装到页面上。index.js 启动时调一次。
 *
 *  页面本身 + **每一个同源 iframe** 都挂同一套监听（selectionchange / mouseup / keyup /
 *  touchend / pointerup），所以酒馆里嵌的那些面板（酒保自己的 render / run_script 面板、
 *  别的扩展面板）里选中文字也照样冒按钮。跨域 iframe 访问 contentDocument 会抛错，
 *  那就跳过它（不报错、不干扰）；同源 iframe 之后重新 load（换内容）时再补挂一次。
 */
export function installSelectInsert() {
    if (typeof document === 'undefined') return;
    ensureUi();
    wireSelectionEvents(window);
    installDragQuote();   // 拖拽那条链（绿边条 + 输入框落点）跟选区那条一起装上
    scanIframes();
    // 主页面里后来插进来的 iframe（酒馆的面板是随开随建的）也要认出来。
    // ⚠️ 这条观察器以前是"每来一批 mutation 就 document.querySelectorAll('iframe') 一遍"，
    // 而打字本身就会不停改 DOM（输入框自增高、各种扩展重绘）。用户那份打字 trace 里
    // 它被调了 330 次、705ms —— 敲 30 个字就为找 iframe 扫 10 遍全文档。
    // 现在：① 200ms 防抖；② 先看这批 mutation 里有没有"可能是 iframe 的节点"，
    // 没有就直接不扫（纯打字场景永远走这一条）。
    try {
        let scanTimer = 0;
        const obs = new MutationObserver((records) => {
            let maybe = false;
            for (const rec of records) {
                const added = rec.addedNodes;
                if (!added || !added.length) continue;
                for (const n of added) {
                    if (n.nodeType !== 1) continue;
                    if (n.tagName === 'IFRAME' || (n.querySelector && n.querySelector('iframe'))) { maybe = true; break; }
                }
                if (maybe) break;
            }
            if (!maybe) return;
            if (scanTimer) clearTimeout(scanTimer);
            scanTimer = setTimeout(() => { scanTimer = 0; scanIframes(); }, 200);
        });
        obs.observe(document.documentElement || document.body, { childList: true, subtree: true });
    } catch { /* 没有 MutationObserver 就只靠 load 事件兜 */ }
    window.addEventListener('load', () => scanIframes(), true);
}

/** 页面里的每一个 iframe：同源就挂一套监听，跨域就跳过（绝不抛错）。 */
function scanIframes() {
    if (typeof document === 'undefined') return;
    let list = [];
    try { list = Array.prototype.slice.call(document.querySelectorAll('iframe')); } catch { return; }
    list.forEach(wireIframe);
}

function wireIframe(frame) {
    if (!frame) return;
    let doc = null;
    let win = null;
    try {
        doc = frame.contentDocument;            // 跨域这里就是 null（或者下面取属性时抛错）
        win = frame.contentWindow;
        if (!doc || !win) return;               // 跨域 → 跳过，别抛错
        void win.document;                      // 再确认一次真能读，跨域会在这里抛
    } catch {
        return;                                 // 跨域：老老实实不管这个 iframe
    }
    if (wiredFrames.has(doc)) return;           // 同一个文档只挂一次
    wiredFrames.add(doc);
    wireSelectionEvents(win);
    // iframe 重新 load（换了一份文档）→ 新文档再挂一次。
    try { frame.addEventListener('load', () => { try { wiredFrames.delete(doc); } catch { /* ignore */ } wireIframe(frame); }); }
    catch { /* 挂不上就算了 */ }
}

/** 给某个 window（主页面或同源 iframe）挂上"选区可能要变了"的全部触发点。 */
function wireSelectionEvents(win) {
    let doc = null;
    try { doc = win && win.document; } catch { return; }
    if (!doc) return;
    if (wiredDocs.has(doc)) return;
    wiredDocs.add(doc);

    let timer = 0;
    const schedule = () => {
        if (timer) clearTimeout(timer);
        // 60ms 防抖：拖选 / 长按选中时事件一串一串地来，只处理最后那一下。
        timer = setTimeout(() => { timer = 0; onSelectionEvent(win); }, 60);
    };
    // 这几种都要：鼠标拖选（mouseup）、键盘 Shift+方向（keyup）、
    // 程序改选区（selectionchange）、手机长按选中（touchend / pointerup，不发 mouseup）。
    ['mouseup', 'keyup', 'selectionchange', 'touchend', 'pointerup'].forEach((type) => {
        try { doc.addEventListener(type, schedule, true); } catch { /* ignore */ }
    });
    // 拖拽引用那条链的**开场和收场**挂在每个文档上（主页面 + 每个同源 iframe）：
    // 拖拽是从"哪个文档里选中的"发起的，iframe 里选中的文字也要能拖出来；
    // 收场挂在这里是为了 iframe 里结束的那次拖拽也能把主页面的状态清干净。
    try { doc.addEventListener('dragstart', onDragStart, true); } catch { /* ignore */ }
    try { doc.addEventListener('dragend', () => clearDragState(), true); } catch { /* ignore */ }
    // 滚动就收起来（选区跟着内容跑，位置已经不准了）。
    try { doc.addEventListener('scroll', () => hideUi(), true); } catch { /* ignore */ }
    // 点别处 → 收起来。但点进酒保侧栏不收：他多半是在挑插入位置（要把光标挪进输入框）。
    try {
        doc.addEventListener('mousedown', (e) => {
            if (e.target === btnEl) return;                 // 点按钮本身不算"已点击其他位置"
            if (e.target && e.target.closest && e.target.closest('#ofai-sidebar')) return;
            hideUi();
        }, true);
    } catch { /* ignore */ }
    try { doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideUi(); }, true); } catch { /* ignore */ }
    // 按下（不管按在哪儿）就让胶囊穿透、抬起恢复：拖动选区时它会从胶囊上划过去，
    // 压着不许命中就会把那一行的选择"截断"。
    try {
        doc.addEventListener('pointerdown', (e) => {
            if (e.target === btnEl) return;   // 按在胶囊自己身上由它自己的 pointerdown 管
            setPillPassthru(true);
        }, true);
        const release = () => setPillPassthru(false);
        doc.addEventListener('pointerup', release, true);
        doc.addEventListener('pointercancel', release, true);
    } catch { /* ignore */ }
}
