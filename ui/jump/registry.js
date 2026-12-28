// 语法解析 / 点击 / 去处登记 / 通用跳转注册
//
// 从 ui/jump.js 整段搬出来的（原样搬运，没有改逻辑）。

import { OFAI } from '../../src/state.js';
import { getCtx } from '../../src/state.js';
import { iconSvg } from '.././icons.js';
import { askConfirm, isMobileLayout, guardPageScroll } from '.././dom.js';
import { copyPlainText } from '.././log.js';

import { 落点实元素, jumpToPanelByName, onScreen, waitUntil, landOn, expandAncestors, switchTabIn, semanticFind, jumpToCharacter, jumpToWorldbook, jumpToPreset, jumpToExtensionPanel, jumpToPersona, jumpToChatFloor, sleep, currentChatFile, floorTextIndex, squashText, matchSpots, spotSquashRange, contextBefore, contextAfter, wrapIndexRange, paintHit, announcement, 清落点, 记落点, 取落点 } from './deep.js';
import { 验收落地 } from './land.js';
import { 展开引用 } from './declare.js';
import { loadRough, shortLabel, highlightEl, jumpToSettings, openJumpPreview } from './highlight.js';

/**
 * 对话流里的「跳转链接」。
 *
 * 用户口径：AI 在正文里应该能给出"点一下就到那儿"的东西 —— 不止工作区文件，整个界面
 * 都要能指过去，能细到某一行、某个条目、某层楼。所以这里做三件事：
 *
 *   ① 认语法：正文里写 `[标签](ofai://路径)`（可带 `#L12` 行号 / `?hl=关键词`）。
 *      render.js 会把它换成一颗可点的芯片，而不是一条被净化器剥掉 href 的死链。
 *   ② 有点击：一个委托监听器统一接管，任何带 data-ofai-jump 的元素都能跳
 *      （改动卡片标签、折叠行标题以后都可以顺手挂上去）。
 *   ③ 有去处：能落到酒馆原生位置的就落过去（聊天楼层、角色卡、世界书面板）；
 *      落不过去或本来就没有面板的（预设条目、正则、note、卡字段……）就开一个
 *      **带行号的预览窗**，把那一行滚到眼前并高亮 —— 保证"点了总能看到东西"，
 *      而不是弹一句"暂不支持"。
 */


// ── 语法 ────────────────────────────────────────────────────────────────

/**
 * `ofai://worldbooks/书/12#L30?hl=一段原文&before=前面几个字&after=后面几个字`
 *
 * 引文撞车怎么办？照浏览器 Text Fragment（`#:~:text=prefix-,start,end,-suffix`）
 * 和 W3C 标注模型 TextQuoteSelector 的办法：给**前后各几个字**去认路，
 * 而不是给一个"第几处"的序号。数序号是把认字的活儿推给写链接的一方，
 * 而它数不准（渲染后的文字跟原文本来就不一样），错了还没法自证。
 */
export function parseJumpHref(href) {
    const raw = String(href || '').trim().replace(/^ofai:\/\//i, '').replace(/^ofai:/i, '');
    if (!raw) return null;    let rest = raw;
    let hl = '';
    let before = '';
    let after = '';
    let occ = 0;
    // ── 落到"哪一层界面"的参数 ──────────────────────────────────────────
    // 光说"打开世界书面板"是不够的：用户真正想去的是**那本书的第 7 页、那个条目、那一行**。
    // 所以除了行号/引文，还要能指定：翻到第几页、展开、切哪个选项卡、用哪个面板。
    // 这些词都是"导航动作"，不是内容，所以放在查询串里而不是路径里。
    let page = 0;        // page=7  翻到第 7 页（分页器）
    let tab = '';        // tab=高级  切到这个选项卡
    let panel = '';      // panel=世界信息  打开这个面板/抽屉
    let expand = '';     // expand=1|0  强制展开目标所在的折叠容器（默认自动展开）
    let mode = '';       // mode=flash  只标一下，不滚（给"看到了但别动我的屏幕"用）
    // ── 按"人话"定位控件（不要求 AI 认识 DOM）──────────────────────────
    // 以前只有 ui/<CSS 选择器>，可 AI 看不到页面结构，写不出 #world_info 这种东西。
    // 这几个参数让它能直接说"那个写着'世界信息'的按钮"。
    let text = '';       // text=世界信息   控件上显示的字
    let label = '';      // label=世界信息  无障碍名（aria-label / title / placeholder）
    let within = '';     // in=#left-nav-panel  限定在这个容器里找
    let tag = '';        // tag=button      限定标签
    let role = '';       // role=tab        限定 role
    let near = '';       // near=角色卡     附近有这段文字（用来区分同名控件）
    // ── 脚本运行胶囊的参数（script/<文件>?…）──────────────────────────
    // 全部由 AI 填：它写了那个脚本，只有它知道跑起来会怎样、要不要先问一声。
    let confirm = '';    // confirm=1|0  跑之前弹框问一下（默认不问）
    let title = '';      // title=…      确认框的标题
    let detail = '';     // detail=…     确认框里的详细说明（会告诉用户后果）
let wake = '';       // wake=…       跑完要不要叫醒写脚本的那一方，以及什么条件才叫
let wakeHint = '';   // wake_hint=…  叫醒时附带的一句提示（让醒来的 AI 知道该接着干什么）
    let timeout = '';    // timeout=秒    多久算超时（默认 120）
    let lang = '';       // lang=js       语言
    let input = '';      // input=…      传给脚本的 input
    let 展示 = '';       // 展示=直达编辑弹窗  要落到哪一层（声明式带过来的）
    const pick = (qs, key) => {
        const m = new RegExp('(?:^|&)' + key + '=([^&]*)').exec(qs);
        if (!m) return '';
        try { return decodeURIComponent(m[1]); } catch { return m[1]; }
    };
    const q = rest.indexOf('?');
    if (q >= 0) {
        const qs = rest.slice(q + 1);
        rest = rest.slice(0, q);
        hl = pick(qs, 'hl');
        before = pick(qs, 'before');
        after = pick(qs, 'after');
        tab = pick(qs, 'tab');
        panel = pick(qs, 'panel');
        expand = pick(qs, 'expand');
        mode = pick(qs, 'mode');
        text = pick(qs, 'text');
        label = pick(qs, 'label') || pick(qs, 'aria');
        within = pick(qs, 'in') || pick(qs, 'within');
        tag = pick(qs, 'tag');
        role = pick(qs, 'role');
        near = pick(qs, 'near');
        confirm = pick(qs, 'confirm');
        title = pick(qs, 'title');
        detail = pick(qs, 'detail');
    wake = pick(qs, 'wake');
    wakeHint = pick(qs, 'wake_hint') || pick(qs, 'wakeHint');
    展示 = pick(qs, '展示') || pick(qs, 'show');
        timeout = pick(qs, 'timeout');
        lang = pick(qs, 'lang');
        input = pick(qs, 'input');
        const pg = pick(qs, 'page') || pick(qs, 'p');
        if (pg) page = Math.max(0, parseInt(pg, 10) || 0);
        // 老写法 ?n=3（第几处）还认，但不再对外推荐：这个位置应该由引文和前后文决定
        const n = /(?:^|&)(?:n|occ)=(\d+)/.exec(qs);
        if (n) occ = Math.max(0, parseInt(n[1], 10) || 0);
    }
    let line = 0;
    const lm = /#L?(\d+)(?:-(\d+))?$/i.exec(rest);
    if (lm) {
        line = Number(lm[1]) || 0;
        rest = rest.slice(0, rest.length - lm[0].length);
    }
    const path = rest.replace(/^\/+/, '');
    if (!path) return null;
    return { path, line, hl, before, after, occ, page, tab, panel, expand, mode, text, label, within, tag, role, near, 展示,
        confirm, title, detail, timeout, lang, input, wake, wakeHint };
}

/**
 * 裸锚点：`[上一轮](#L1?hl=Do%20you%20know%20why%20I%20stopped%20you)`。
 *
 * 这是实测踩到的写法：模型想指"上一轮（也就是当前聊天第 1 层）说了这句话"，
 * 但它只写了锚点、没写路径。`ofai:` 前缀没有 → 不认成跳转芯片 → 交给 markdown
 * 转换器 → 酒馆给所有链接都加 `target="_blank"` → **点一下开一个新标签页**，
 * 地址是 `http://host:8000/#L1?hl=…`，页面还停在酒馆首页，什么都不高亮。
 * 用户看到的就是"点「上一轮」跳到一个新网页，什么意思？"——什么都不意思，是坏链。
 *
 * 既然没有路径，唯一说得通的解释就是**当前聊天的第 N 层**（`#L1` / `#1` 都认）。
 * 楼层没有行号概念，所以 `#L1` 里的 L 在这里不当"行"用，只取数字。
 * 只有 `?hl=` 没有楼层号的不猜（猜哪层都是错的），交给点击兜底说清楚。
 */
export function parseAnchorHref(href) {
    const raw = String(href || '').trim();
    if (!/^#/.test(raw)) return null;
    const body = raw.slice(1);
    const q = body.indexOf('?');
    const loc = q >= 0 ? body.slice(0, q) : body;
    const qs = q >= 0 ? body.slice(q + 1) : '';
    const m = /^L?(\d+)$/i.exec(loc.trim());
    if (!m) return null;
    const floor = Number(m[1]);
    if (!Number.isFinite(floor) || floor < 0) return null;
    const pick = (key) => {
        const mm = new RegExp('(?:^|&)' + key + '=([^&]*)').exec(qs);
        if (!mm) return '';
        try { return decodeURIComponent(mm[1]); } catch { return mm[1]; }
    };
    const n = /(?:^|&)(?:n|occ)=(\d+)/.exec(qs);
    return {
        path: 'chats/@current/' + floor,
        line: 0,
        hl: pick('hl'),
        before: pick('before'),
        after: pick('after'),
        occ: n ? Math.max(0, parseInt(n[1], 10) || 0) : 0,
    };
}

export const KIND_LABEL = {
    worldbooks: '书',
    presets: '预',
    characters: '卡',
    chats: '楼',
    regex: '正则',
    personas: '人设',
    notes: '注',
    ws: '文件',
    files: '文件',
    settings: '设置',
    ui: '界面',
    extensions: '扩展',
    script: '▶',
};

export function jumpKind(path) {
    const segs = String(path || '').split('/');
    const top = String(segs[0] || '').toLowerCase();
    if (top === '@current' || (top === '.' && segs[1])) return '楼';   // 简写的楼层链接
    return KIND_LABEL[top] || '跳';
}

export function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * 把 markdown 源码里的 `[标签](ofai://…)` 换成一个占位记号，等 markdown 转完再塞回芯片。
 * 为什么不直接留成链接：DOMPurify 会把不认识的协议从 href 上剥掉，芯片就变成死文字了。
 *
 * 为什么不用一条正则搞定：**路径里本来就可能出现括号**。世界书叫「战争进行曲 (默认-全开)」，
 * 链接就是 `[那句话](ofai://worldbooks/战争进行曲%20(默认-全开)/31#L44?hl=…)`。
 * 以前的正则是 `ofai:[^)\s]+` —— 见到第一个 `)` 就收尾，于是
 *   ① 路径被截成 `worldbooks/战争进行曲%20(默认-全开`（书名对不上，读不到书，退回一份 entryCount 0 的书设置）；
 *   ② 剩下的 `/31#L44?hl=…` 当普通文字留在正文里，用户看到半截 URL。
 * 规则很简单：`](` 后面紧跟 `ofai:` 就是链接，从左往右**数括号**，配平之后的那个 `)` 才是结尾。
 */
export const TOKEN_RE = /\u0001OFAI_JUMP_(\d+)\u0001/g;

export function prepareJumps(src) {
    // 先展开「先声明、后引用」的引用（[[跳转:a1]]），再走原来的 inline 识别：
    // 声明可能来自工具 jump_declare，也可能来自消息内声明块，最后都收敛成同一条语法。
    const source = 展开引用(String(src || ''));
    const list = [];
    let out = '';
    let cursor = 0;
    for (;;) {
        const open = source.indexOf('[', cursor);
        if (open < 0) { out += source.slice(cursor); break; }
        const labelEnd = source.indexOf('](', open);
        if (labelEnd < 0) { out += source.slice(cursor); break; }
        const label = source.slice(open + 1, labelEnd);
        const hrefStart = labelEnd + 2;
        const head = source.slice(hrefStart, hrefStart + 6);
        // `ofai://…` 是规范写法；`#L12?hl=…` 是实测里模型真写出来的裸锚点（见 parseAnchorHref）。
        // 两种都要在 markdown 之前拦下来，否则裸锚点会变成"开新标签页去酒馆首页"的坏链。
        const looksJump = /^ofai:/i.test(head) || /^#[L0-9]/i.test(head);
        let end = -1;
        if (looksJump && label.length >= 1 && label.length <= 120 && !/[\n\]]/.test(label)) {
            let depth = 0;
            for (let p = hrefStart; p < source.length && p - hrefStart <= 2000; p++) {
                const ch = source[p];
                if (ch === '\n') break;
                if (ch === '(') depth += 1;
                else if (ch === ')') {
                    if (depth === 0) { end = p; break; }
                    depth -= 1;
                }
            }
        }
        const spec = end > 0 ? (parseJumpHref(source.slice(hrefStart, end)) || parseAnchorHref(source.slice(hrefStart, end))) : null;
        if (!spec) {
            // 不是这条语法（或者没闭合）：原样留着，只把光标挪过这个 `[`，别把正文吃掉
            out += source.slice(cursor, open + 1);
            cursor = open + 1;
            continue;
        }
        list.push({ ...spec, label: label || spec.path });
        out += source.slice(cursor, open) + '\u0001OFAI_JUMP_' + (list.length - 1) + '\u0001';
        cursor = end + 1;
    }
    return { text: out, list };
}

/** 把占位记号换成芯片 HTML（此时还没过净化器，芯片会被一起净化）。 */
export function applyJumps(html, list) {
    if (!list || !list.length) return html;
    // 渲染这一刻是哪条聊天：楼层芯片要把它记下来。
    // 用户之后换了聊天文件，再点这条芯片才知道"它原本说的不是当前这条"，
    // 而不是闷头跳到当前聊天里同一个楼层号上。
    const chatAtRender = currentChatFile();
    return String(html || '').replace(TOKEN_RE, (all, idx) => {
        const it = list[Number(idx)];
        if (!it) return '';
        const kind = jumpKind(it.path);
        const line = it.line ? ' data-ofai-jump-line="' + it.line + '"' : '';
        const hl = it.hl ? ' data-ofai-jump-hl="' + esc(it.hl) + '"' : '';
        // 声明里写的「展示：直达编辑弹窗」跟着芯片走：有些目标还要再往里走一层
        const 展示属性 = it.展示 ? ' data-ofai-jump-show="' + esc(it.展示) + '"' : '';
        const beforeA = it.before ? ' data-ofai-jump-before="' + esc(it.before) + '"' : '';
        const afterA = it.after ? ' data-ofai-jump-after="' + esc(it.after) + '"' : '';
        const isFloor = /^chats?\/(@current|\.)\//i.test(it.path);
        const chatAttr = isFloor && chatAtRender ? ' data-ofai-jump-chat="' + esc(chatAtRender) + '"' : '';
        // 导航参数也跟着芯片走：翻页/展开/选项卡/面板，是"落到界面的哪一层"的一部分。
        const navAttr = (it.page ? ' data-ofai-jump-page="' + it.page + '"' : '')
            + (it.tab ? ' data-ofai-jump-tab="' + esc(it.tab) + '"' : '')
            + (it.panel ? ' data-ofai-jump-panel="' + esc(it.panel) + '"' : '')
            + (it.expand ? ' data-ofai-jump-expand="' + esc(it.expand) + '"' : '')
            + (it.mode ? ' data-ofai-jump-mode="' + esc(it.mode) + '"' : '')
            // 「按名字找」的线索也得跟芯片走：`?text=`/`?label=` 是点开"点了才存在"那种
            // 弹窗时唯一能用的钥匙，丢了就只能干看着。
            + (it.text ? ' data-ofai-jump-text="' + esc(it.text) + '"' : '');
        // 注意：芯片**自己的标题**（链接文字）也会落进 it.label，那是给人看的字，
        // 不是"按无障碍名去找控件"的提示。把它写进 attribute 再读回来，等于让
        // `ui/#bg_chat_hint` 这种精确选择器跑去按标题乱搜 —— 实测就是这样按出两个
        // 无关按钮、然后宣布"找不到此控件"。所以 label 只走 `?label=` 语义分支，
        // 不跟着芯片回放。
        // 脚本胶囊：把执行参数一起写进属性，点的时候不用再回头解析链接。
        // 这些参数全是 AI 填的：它写了那个脚本，只有它知道跑起来会怎样、要不要先问一声。
        const isScript = /^script\//i.test(it.path);
        const scriptAttr = isScript
            ? ' data-ofai-script-key="' + esc(it.path) + '"'
                + (it.confirm ? ' data-ofai-script-confirm="' + esc(it.confirm) + '"' : '')
                + (it.title ? ' data-ofai-script-title="' + esc(it.title) + '"' : '')
                + (it.detail ? ' data-ofai-script-detail="' + esc(it.detail) + '"' : '')
                + (it.wake ? ' data-ofai-script-wake="' + esc(it.wake) + '"' : '')
                + (it.wakeHint ? ' data-ofai-script-wake-hint="' + esc(it.wakeHint) + '"' : '')
                + (it.timeout ? ' data-ofai-script-timeout="' + esc(it.timeout) + '"' : '')
                + (it.lang ? ' data-ofai-script-lang="' + esc(it.lang) + '"' : '')
                + (it.input ? ' data-ofai-script-input="' + esc(it.input) + '"' : '')
            : '';
        const tip = it.path + (it.line ? ' 第 ' + it.line + ' 行' : '')
            + (it.page ? ' 第 ' + it.page + ' 页' : '')
            + (it.tab ? ' 标签「' + it.tab + '」' : '')
            + (it.hl ? '（含「' + it.hl.slice(0, 24) + '」' + (it.before || it.after ? '，含前后文' : '') + '）' : '');
        // 定位信息直接写在芯片上：「第 120 行」/「按原文定位」。
        // 之前只在 title 里，用户看不出这条链接是"到行"的还是"到文件"的，
        // 于是模型也只肯写文件级链接（写了也看不出好处）。摆在明面上两件事一起解决。
        const where = it.line
            ? '<span class="ofai-jump-where">第 ' + it.line + ' 行</span>'
            : (it.hl ? '<span class="ofai-jump-where">按原文定位</span>'
                : (it.page ? '<span class="ofai-jump-where">第 ' + it.page + ' 页</span>'
                    : (it.tab ? '<span class="ofai-jump-where">' + esc(it.tab.slice(0, 8)) + '</span>' : '')));
        return '<button type="button" class="ofai-jump' + (isScript ? ' ofai-jump-script' : '') + '" data-ofai-jump="' + esc(it.path) + '"' + line + hl + 展示属性 + beforeA + afterA + chatAttr + navAttr + scriptAttr
            + ' title="跳转：' + esc(tip) + '">'
            + '<span class="ofai-jump-kind">' + esc(kind) + '</span>'
            + '<span class="ofai-jump-text">' + esc(it.label) + '</span>'
            + where
            + '</button>';
    });
}

// ── 点击 ────────────────────────────────────────────────────────────────

export let installed = false;

export function installJumpClicks() {
    if (installed) return;
    installed = true;
    // 预热：手绘标注那个库有 10KB 左右，等用户第一次点跳转才去下载的话，
    // 那一下会先空 100~300ms 什么都不出现（实测），看起来像没生效。
    loadRough().catch(() => { /* 加载不上就退成纯 CSS 高亮 */ });
    document.addEventListener('click', (ev) => {
        const el = ev.target && ev.target.closest ? ev.target.closest('[data-ofai-jump]') : null;
        if (!el) {
            // 兜底：正文里已经渲染成 `<a href="#…">` 的死链（旧消息、或者模型写了
            // 我们没认出来的形状）。酒馆给所有链接都加了 target="_blank"，点一下就是
            // 开新标签页停在酒馆首页 —— 用户看不出这是坏链，只会问"这是什么意思"。
            // 所以这里统一截住：能翻译成楼层就跳，翻不了就明说，绝不放它去导航。
            const a = ev.target && ev.target.closest ? ev.target.closest('.ofai-msg a[href]') : null;
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (!/^#/.test(href)) return;          // 真外链按原样走
            ev.preventDefault();
            ev.stopPropagation();
            const anchorSpec = parseAnchorHref(href);
            if (anchorSpec) {
                jumpTo(anchorSpec).catch(() => { /* 跳不过去就算了，别把点击变成异常 */ });
                return;
            }
            announcement('链接缺少目标路径',
                '它只是本页锚点（' + href + '），无法打开资料。请让 AI 将链接改成 [标签](ofai://路径)，再点击链接。');
            return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        const path = el.getAttribute('data-ofai-jump') || '';
        // 脚本胶囊不走"跳到哪"，走"跑不跑"。
        // 再点一次 = 中断，所以这里必须先问运行器"现在有没有在跑"。
        if (/^script\//i.test(path)) {
            const file = String(path).replace(/^script\//i, '');
            import('../script-runner.js')
                .then((M) => M.togglePillScript({
                    file,
                    confirm: el.getAttribute('data-ofai-script-confirm') || '',
                    title: el.getAttribute('data-ofai-script-title') || '',
                    detail: el.getAttribute('data-ofai-script-detail') || '',
        wake: el.getAttribute('data-ofai-script-wake') || '',
        wakeHint: el.getAttribute('data-ofai-script-wake-hint') || '',
                    timeout: el.getAttribute('data-ofai-script-timeout') || '',
                    lang: el.getAttribute('data-ofai-script-lang') || '',
                    input: el.getAttribute('data-ofai-script-input') || '',
                }))
                .catch((e) => { try { window.toast?.('error', String(e && e.message || e)); } catch { /* 没 toast 就算了 */ } });
            return;
        }
        const line = Number(el.getAttribute('data-ofai-jump-line')) || 0;
        const hl = el.getAttribute('data-ofai-jump-hl') || '';
        const before = el.getAttribute('data-ofai-jump-before') || '';
        const after = el.getAttribute('data-ofai-jump-after') || '';
        const chat = el.getAttribute('data-ofai-jump-chat') || '';
        // 导航参数（翻页 / 展开 / 选项卡 / 面板 / 只闪）
        const page = Number(el.getAttribute('data-ofai-jump-page')) || 0;
        const tab = el.getAttribute('data-ofai-jump-tab') || '';
        const panel = el.getAttribute('data-ofai-jump-panel') || '';
        const expand = el.getAttribute('data-ofai-jump-expand') || '';
        const mode = el.getAttribute('data-ofai-jump-mode') || '';
        // 声明里写的「展示：直达编辑弹窗」跟着芯片走：有些目标还要**再往里走一层**
        const 展示 = el.getAttribute('data-ofai-jump-show') || '';
        const text = el.getAttribute('data-ofai-jump-text') || '';
        // "让路"在 jumpTo 里面做（见 clearTheWayOnMobile）：不管从芯片点、
        // 还是别处代码直接调 jumpTo，手机上的行为都一致。
        jumpTo({ path, line, hl, before, after, chat, page, tab, panel, expand, mode, 展示, text, label: '' })
            .catch(() => { /* 跳不过去就算了，别把点击变成异常 */ });
    }, true);
}

/**
 * 手机端点跳转之前，先把挡路的东西让开。
 *
 * 两个实测出来的坑：
 *   ① 侧栏在手机上是**整屏**的。用户点「第 55 楼」，我们确实把酒馆聊天滚过去了 ——
 *      但侧栏还盖在上面，屏幕上一个像素都没变，看起来就是"点了没反应"（实测侧栏 top=0，
 *      整屏覆盖；收起来之后 top=视口高，聊天区才露出来）。
 *      所以离开侧栏类目标（聊天楼层、角色卡、设置…）之前先把它收起来；
 *      `ui/…` 指的是酒保自己的控件，落点就在侧栏里，收起来等于把目标藏了，不能收。
 *   ② 输入框聚焦时软键盘占掉半屏，滚动计算按的是整屏高度，跳完目标在键盘后面。
 *      点芯片时先 blur（用户接下来也不是要打字）。
 */
export async function clearTheWayOnMobile(path) {
    if (!isMobileLayout()) return;
    try { document.activeElement?.blur?.(); } catch { /* 没焦点就算了 */ }
    const top = String(path || '').split('/')[0].toLowerCase();
    // 落在**酒保自己的界面里**的目标，收侧栏等于把落点一起收掉 —— 用户点完看到的是
    // 面板没了、东西也没出来（手机上实测就是这样）：
    //   ws / files → 文件预览页挂在侧栏的对话区里（file-preview.js 的 ensureOverlayHost('ofai-conv-host')），
    //                侧栏一收它就没地方挂
    //   script     → 只是在页面里跑脚本，界面本来就不用让人看见
    //   settings   → 设置面板是挂在 body 上的 <dialog>，跟侧栏开关无关
    // ui/ 反过来：那是酒馆自己的控件（发送键、世界信息抽屉…），侧栏挡着就必须先收。
    const staysInSidebar = top === 'ws' || top === 'files' || top === 'script' || top === 'settings';
    if (staysInSidebar || !OFAI.sidebarOpen) return;
    try {
        const SB = await import('../sidebar.js');
        if (OFAI.sidebarOpen) SB.toggleSidebar();
        // 收侧栏会改布局（聊天区变宽），等它落定再滚，否则滚完又被挤走
        await new Promise((r) => setTimeout(r, 140));
    } catch { /* 收不起来也照样跳 */ }
}

// ── 去处 ────────────────────────────────────────────────────────────────

/**
 * 点一颗跳转芯片的总入口 —— **外层只管验收，不负责找路**。
 *
 * 用户的两条硬要求都落在这一层：
 *   ① 不许"点了个寂寞"：分发器说它跳成功了也没用，得回头看一眼屏幕上到底有没有东西；
 *   ② 屏幕上必须是正文说的那个东西：所以验收带上了承诺内容（引文 `hl`），
 *      找不到就以预览窗把**原文**铺出来，而不是安静地把父面板留在那儿。
 *
 * 分发器（跳转分发）自己该怎么落还怎么落，这里只在它说完之后追问一句
 * "人呢？"——见 land.js 的验收落地。
 */
export async function jumpTo(spec) {
    const it = typeof spec === 'string' ? parseJumpHref(spec) : (spec || null);
    if (!it || !it.path) return false;
    清落点();
    let ok = false;
    try {
        ok = await 跳转分发(it);
    } catch (e) {
        // 以前这里是空 catch：跳转里任何异常都表现为"点了没反应"。
        console.warn('[ofai] 跳转过程出错：' + it.path, e);
        ok = false;
    }
    if (!ok) return openJumpPreview(it);
    // 分发器自己就退了预览窗（"这里没面板可开，给你看原文"）：那已经是落地结果，不用再验
    if (document.querySelector('.ofai-jump-modal')) return true;
    const 验收 = await 验收落地(it);
    if (验收.ok) return true;
    // 界面里确实到不了 / 被挡住：把正文承诺的那段原文铺到预览窗里，并说清楚
    try { announcement('没能定位到页面上的位置', 验收.为什么 || ''); } catch { /* ignore */ }
    return openJumpPreview(it);
}

async function 跳转分发(spec) {
    const it = typeof spec === 'string' ? parseJumpHref(spec) : (spec || null);
    if (!it || !it.path) return false;
    // 整个跳转过程都钉住页面滚动（症状与原因见 dom.js 的 guardPageScroll）：
    // 跳转这条链路上有三种东西会滚文档 —— scrollIntoView、酒馆自己切聊天后的滚动、
    // 老弹窗打开时的滚动。挨个改不如在这儿守一段，跳完自己过期。
    // 1.5 秒不是拍脑袋：实测切聊天 + 展开折叠 + 等楼层站稳的尾段都在这之内。
    guardPageScroll(1500);
    // 先让路再跳：手机上的侧栏会挡住落点、软键盘会吃掉半屏（说明见 clearTheWayOnMobile）
    await clearTheWayOnMobile(it.path);
    const top = it.path.split('/')[0].toLowerCase();
    // 楼层链接的简写：`ofai://@current/55`。规范写法是 `chats/@current/55`，
    // 但模型经常写成简写，用户手打也会是这样 —— 认下来，别把它当文件路径去读，
    // 然后对着一条楼层链接讲"未知路径，请先 library_ls 看目录结构"（实测发生过）。
    if (top === '@current' || top === '.') {
        return jumpToChatFloor({ ...it, path: 'chats/' + it.path });
    }
    try {
        if (top === 'script') {
            // 直接调 jumpTo 的路径（不是点胶囊）：同样交给运行器
            const M = await import('../script-runner.js');
            await M.togglePillScript({
                file: it.path.slice(7),
                confirm: it.confirm, title: it.title, detail: it.detail,
        wake: it.wake, wakeHint: it.wakeHint,
                timeout: it.timeout, lang: it.lang, input: it.input,
            });
            return true;
        }
        if (top === 'ui') {
            // `ui/` 后面可以三种写法，按 AI 知道的信息多少自动挑：
            //   1) ui/?text=世界信息&tag=button   按人话找（AI 不需要认识 DOM）
            //   2) ui/#world_info                 按 CSS 选择器找（AI 摸过页面时最准）
            //   3) ui/世界信息                     直接写名字，当文字找
            // 以前只有第 2 种，而 AI 看不到页面结构，等于只有它猜对 id 才能跳。
            let sel = it.path.slice(3).trim();
            // 路径段是 URL 编码的（中文尤其），不 decode 就永远匹配不上
            try { sel = decodeURIComponent(sel); } catch { /* 已经是明文就算了 */ }

            const reveal = async (el) => {
                try { console.log('[查] ui reveal ' + (el.id || el.tagName)); } catch { }
                await revealTarget(el, { root: el.closest('.drawer, dialog, [role=dialog]') || document.body,
                    tab: it.tab, line: it.line, hl: it.hl, before: it.before, after: it.after, mode: it.mode });
                return true;
            };

            // 1) 显式语义参数
            if (it.text || it.label || it.tag || it.role || it.near) {
                const hit = semanticFind({
                    text: it.text, label: it.label, within: it.within,
                    tag: it.tag, role: it.role, near: it.near,
                });
                if (hit) return await reveal(hit.el);
                if (flashSelector(sel)) return true;
                return openJumpPreview(it);
            }

            // 2) CSS 选择器
            let el = null;
            if (sel) { try { el = document.querySelector(sel); } catch { el = null; } }
            if (el) return await reveal(el);

            // 3) 直接写了名字（中文最常见）：先当选择器试过了，不成就当文字
            if (sel) {
                // 像选择器却查不到，就别再拿它当文字找，免得"#world_info"被当成字面量
                const looksLikeSelector = /^[#.\[]/.test(sel) || /^[a-z][a-z0-9-]*$/i.test(sel);
                const hit = semanticFind(looksLikeSelector ? { label: sel } : { text: sel });
                if (hit) return await reveal(hit.el);
            }
            if (flashSelector(sel)) return true;
            return openJumpPreview(it);
        }
        // `panel/<名字或 id>`：通用抽屉落点，不依赖 AI 记住某个具体 selector
        if (top === 'panel') {
            if (await jumpToPanelByName(it)) return true;
        }
        if (top === 'chats') return jumpToChatFloor(it);
        if (top === 'settings') return jumpToSettings(it);
        // 下面这几类都要求"落到真实页面"：抽屉 / 卡片 / 下拉框。
        // 打不开界面（版本对不上、面板没挂）才退到预览窗；打开了的，落点自己会亮。
        if (top === 'characters') { if (await jumpToCharacter(it)) return true; }
        if (top === 'worldbooks') { if (await jumpToWorldbook(it)) return true; }
        if (top === 'presets') { if (await jumpToPreset(it)) return true; }
        if (top === 'extensions') { if (await jumpToExtensionPanel(it)) return true; }
        if (top === 'personas') { if (await jumpToPersona(it)) return true; }
        // 工作区文件有自己的预览页（侧栏里的「文件」，带标签栏和编辑器）：
        // 那才是"真实页面"，不该先弹一段纯文本。
        //
        // 路径口径踩过一次：`ws/<工作区>/<相对路径>` 交给预览页会得到"找不到文件"——
        // 预览页认的是**当前工作区里的相对路径**（`说明书.txt`、`批00/文件1.txt`）。
        // 所以先剥掉 `ws/` 这个类型前缀；剥完还找不到，再试一次"把第一段当工作区名去掉"。
        if (top === 'ws' || top === 'files') {
            const 原始 = String(it.path).replace(/^(ws|files)\/+/, '');
            const 候选 = [原始];
            const 第一刀 = 原始.indexOf('/');
            if (第一刀 > 0) 候选.push(原始.slice(第一刀 + 1));
            // 先问"到底有没有这个文件"，别再靠"打开 → 看它说找不到 → 再试下一种写法"：
            // 那样会先闪一版"找不到文件"，而且第二版是在同一块浮层上重开的，
            // 行号/引文的定位经常落在第一版留下的状态上（实测：引文跳转看起来没落地）。
            let 用哪份 = '';
            try {
                const P = await import('../../src/persist.js');
                const 名单 = await P.listWorkspaceFiles((typeof OFAI !== 'undefined' && OFAI.currentWorkspaceId) || undefined);
                const 有 = (rel) => (Array.isArray(名单) ? 名单 : []).some((f) => {
                    const p = typeof f === 'string' ? f : (f.path || f.name || '');
                    return p === rel;
                });
                用哪份 = 候选.find(有) || '';
            } catch { /* 列不出来就按原样试 */ }
            const 真用 = 用哪份 || 候选[候选.length - 1];
            let 打开 = false;
            try {
                const m = await import('../file-preview.js');
                // 跳转只是把已有预览带到目标行：实例还在就复用当前模式/滚动状态，绝不重开初始化。
                // 文件本来没打开时这个 reuse 标记自然不命中快路，仍按正常打开渲染。
                await m.openFilePreview(真用, { line: it.line, hl: it.hl, reuse: true });
                打开 = !!document.getElementById('ofai-file-overlay');
            } catch { /* 预览页打不开就退到文本预览 */ }
            if (打开) {
                // 落点交给验收层：它会去看"第 37 行"到底有没有出现在屏幕上
                记落点(document.getElementById('ofai-file-overlay'));
                return true;
            }
        }
        // 别人注册的前缀（第三方插件、以后新加的模块）。**放在内置分支之后**：
        // 内置认识的东西优先走内置，免得第三方随手注册个 `chats` 就把原生楼层跳转抢走。
        // 要覆盖内置行为，直接改这里的分支，而不是靠注册表"抢"。
        const custom = jumpTargets.get(top);
        if (custom) {
            try {
                if (await custom(it)) return true;
            } catch (e) {
                console.warn('[ofai] 自定义跳转处理失败：' + top, e);
            }
        }
    } catch (e) {
        // 以前这里是个空 catch。`jumpToCharacter` 根本没定义（ReferenceError），
        // 每点一次角色卡链接都静默落到预览窗，代码里也看不出来——留一条 warn 防止再犯。
        console.warn('[ofai] 跳转失败：', e);
    }
    return openJumpPreview(it);
}

/** 界面上某个元素：滚到眼前 + 标一下。 */
export function flashSelector(sel) {
    const s = String(sel || '').trim();
    if (!s) return false;
    let el = null;
    try { el = document.querySelector(s); } catch { el = null; }
    if (!el) return false;
    highlightEl(el, { label: shortLabel(el), anchor: 'control' });
    return true;
}

// ── 通用跳转：让别人也能挂自己的"去处" ───────────────────────────────────
//
// 内置的 worldbooks / chats / presets 这些是"酒保认识的界面"。但界面上还有别的
// 插件、别的面板、以后才加的东西 —— 那些不可能都写进 jumpTo 的 if 链里。
// 所以留一个注册口：任何模块（包括第三方插件）都能说"`xxx/...` 这种路径我负责"。
//
//   registerJumpTarget('myext', async (it) => {
//       const el = document.querySelector('#myext-panel .row[data-k="' + it.path.split('/')[1] + '"]');
//       if (!el) return false;          // 返回 false = 我接不了，交给下一家
//       await revealTarget(el, { tab: it.tab, line: it.line, hl: it.hl });
//       return true;
//   });
//
// 返回值 true 表示"我去处处理了"，false 表示"不归我"。别抛异常：抛了会被当成失败兜到预览窗。
export const jumpTargets = new Map();

/** 注册一个路径前缀的处理函数。返回"注销"函数（插件卸载时调）。 */
export function registerJumpTarget(prefix, handler) {
    const key = String(prefix || '').toLowerCase().replace(/[^a-z0-9_@.-]/g, '');
    if (!key || typeof handler !== 'function') return () => {};
    jumpTargets.set(key, handler);
    return () => { if (jumpTargets.get(key) === handler) jumpTargets.delete(key); };
}

/** 现在登记了哪些前缀（排查用）。 */
export function listJumpTargets() {
    return [...jumpTargets.keys()];
}

/**
 * 把任意一个元素变成"看得见的那一行"：展开祖先 → 切选项卡 → 滚到 → 标出来 → 可选按引文高亮。
 *
 * 这是深跳的公共出口。内置的几类跳转（世界书条目、扩展卡片、设置分节）都能改用它，
 * 第三方注册的也能直接用，不必各自重写一遍"展开 + 滚动 + 高亮"。
 *
 * @returns {Promise<boolean>} 元素最终是不是真的在视口里
 */
export async function revealTarget(el, opts = {}) {
    if (!el || !el.isConnected) return false;
    el = 落点实元素(el);
    记落点(el);
    const root = (opts.root && opts.root.isConnected) ? opts.root : document.body;
    if (opts.tab) await switchTabIn(root, opts.tab);
    const opened = await expandAncestors(el);
    // 展开会改布局。展开过就等它**真的有尺寸**再滚，别用固定 sleep 猜：
    // 抽屉的展开是有动画的（实测 ~220ms），120ms 时元素还是 0×0，
    // 这时候滚过去等于滚了个空气 —— 用户看到的就是"点了没反应"。
    if (opened) {
        await waitUntil(() => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.height > 0;
        }, 900, 25);
    }
    // 没展开也留一拍，让 switchTab 换出来的内容先排版
    await sleep(80);
    const line = Number(opts.line) || 0;
    const hl = String(opts.hl || '').trim();
    if (hl || line) {
        const hit = focusTextIn(el, { line, hl, before: opts.before, after: opts.after });
        if (hit) return true;
    }
    if (opts.mode === 'flash') {
        highlightEl(el, { label: opts.label || shortLabel(el), anchor: 'control', scroll: false });
        return onScreen(el);
    }
    landOn(el, opts.label || '');
    return onScreen(el);
}

/**
 * 在一个**任意元素**里按行号 / 引文定位并高亮（世界书条目、设置分节、别人的面板都能用）。
 * 优先走 textarea（可编辑的内容），否则在渲染出来的文字节点里找。
 */
export function focusTextIn(host, { line, hl, before = '', after = '' }) {
    if (!host) return false;
    const box = host.querySelector('textarea');
    if (box && typeof box.setSelectionRange === 'function') {
        const text = String(box.value || '');
        const lines = text.split('\n');
        let targetLine = 0;
        if (line > 0 && line <= lines.length) targetLine = line;
        else if (hl) {
            const want = squashText(hl).toLowerCase();
            for (let i = 0; i < lines.length; i++) {
                if (squashText(lines[i]).toLowerCase().includes(want)) { targetLine = i + 1; break; }
            }
        }
        if (targetLine > 0) {
            let start = 0;
            for (let i = 0; i < targetLine - 1; i++) start += lines[i].length + 1;
            const end = start + (lines[targetLine - 1] || '').length;
            try {
                box.focus({ preventScroll: true });
                box.setSelectionRange(start, end);
                const lh = parseFloat(getComputedStyle(box).lineHeight) || 18;
                box.scrollTop = Math.max(0, (targetLine - 1) * lh - box.clientHeight / 2 + lh);
            } catch { /* 选不中就只高亮整块 */ }
            landOn(host, '第 ' + targetLine + ' 行');
            return true;
        }
    }
    if (hl) {
        try {
            const idx = floorTextIndex(host);
            const spots = matchSpots(idx, hl.replace(/\s+/g, ''));
            if (spots.length) {
                let pick = 0;
                if (spots.length > 1 && (before || after)) {
                    let best = 0;
                    for (let i = 0; i < spots.length; i++) {
                        const range = spotSquashRange(idx, spots[i]);
                        let score = 0;
                        if (before && contextBefore(idx, range, before)) score += 2;
                        if (after && contextAfter(idx, range, after)) score += 2;
                        if (score > best) { best = score; pick = i; }
                    }
                }
                const at = spots[pick];
                const spans = wrapIndexRange(host, idx, at.at, at.len);
                if (spans.length) {
                    landOn(host, '「' + hl.slice(0, 12) + '」');
                    paintHit(spans);
                    return true;
                }
            }
        } catch { /* 找不到就退到整块高亮 */ }
    }
    return false;
}
