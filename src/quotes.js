// 「本条消息的引用清单」的纯逻辑：指代怎么写、引用段怎么拼、删块怎么收尾。
//
// 为什么单独一个文件：这套约定横跨三个地方 —— 选中插入（select-insert.js）、
// 消息组装（attach.js 的 userMessageContent）、侧栏卡片（select-insert.js）。
// 规则集中放这里，不碰 DOM、不碰酒馆上下文，node 里能直接跑单测。
//
// 三条铁律（动这里之前先读一遍）：
//  1. 输入框里只放一个短指代（［引用1］），原文**一个字都不进输入框**；
//  2. 用户正文逐字原样送达 —— 引用段是"另起一段附在末尾"，绝不在正文中间插东西；
//  3. 来源行（srcLine）就是 describeSource() 的结果：楼层/区域 + AI 能直接读的路径，
//     拿不到就给 library_grep 线索，永远不写网页标题和链接。

export const QUOTE_SECTION_SEP = '\n\n';   // 正文和引用段之间的分隔（正文本身一个字都不动）

/** 那段"给人看的引用说明"的标题行。**构建端和粘贴端共用这一个常量**：
 *  构建端拿它开头，粘贴端靠它把整段说明从"粘回输入框的正文"里摘掉（见 stripReadableSection）。
 *  两边各写一遍字面量的话，哪天改一个错字，粘贴端就会认不出、把整段原文留在输入框里。 */
export const READABLE_HEAD = '【本条消息的引用】';

let seq = 0;
export function quoteId() {
    seq += 1;
    return 'q' + Date.now().toString(36) + '-' + seq;
}

/** 正文里那个短指代：全角方括号，跟用户自己打的 [ ] 好区分。 */
export function quoteMark(n) {
    const v = Number(n);
    const num = Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
    return '［引用' + num + '］';
}

/** 往输入框里放的东西：就是这个短指代，别的什么都没有（原文不进输入框）。 */
export function insertTextForQuote(record) {
    return quoteMark(record && record.n);
}

/** 正文里出现的所有指代编号（按出现顺序）。测试和排障用：卡片和正文对不对得上就看它。 */
export function bodyQuoteNumbers(text) {
    const s = String(text == null ? '' : text);
    const out = [];
    const re = /［引用(\d+)］/g;
    let m = re.exec(s);
    while (m) {
        out.push(Number(m[1]));
        m = re.exec(s);
    }
    return out;
}

/** 卡片上显示的来源摘要：把 describeSource() 的【引用自 …】外壳去掉就是摘要。 */
export function quoteSummary(srcLine) {
    const s = String(srcLine == null ? '' : srcLine).trim();
    if (!s) return '（来源不明）';
    return s.replace(/^【引用自\s*/, '').replace(/】\s*$/, '');
}

/** 下一条该编几号：本条消息内从 1 起，清空之后自然又回到 1。 */
export function nextQuoteNumber(quotes) {
    let max = 0;
    (Array.isArray(quotes) ? quotes : []).forEach((q) => {
        const n = Number(q && q.n);
        if (Number.isFinite(n) && n > max) max = Math.floor(n);
    });
    return max + 1;
}

function normalizeBody(t) {
    return String(t == null ? '' : t).replace(/\r\n?/g, '\n');
}

/** 造一条引用记录。字段兜底做全，探针和侧栏卡片都直接读它。 */
export function makeQuoteRecord(spec) {
    const s = spec || {};
    const kind = s.kind === 'image' || s.kind === 'file' ? s.kind : 'text';
    const n = Number(s.n);
    const text = normalizeBody(s.text);
    const chars = Number(s.chars);
    return {
        id: String(s.id || quoteId()),
        n: Number.isFinite(n) && n > 0 ? Math.floor(n) : 1,
        kind,
        text,
        path: String(s.path || ''),
        cite: String(s.cite || ''),
        srcLine: String(s.srcLine || ''),
        // 原始来源快照留着：长内容要到"发送那一刻"才落盘，那时要靠它写文件头
        src: s.src || null,
        chars: Number.isFinite(chars) && chars >= 0 ? Math.floor(chars) : text.length,
    };
}

/**
 * 删块时把正文里对应的那个指代拿掉。
 * 只认整串"［引用N］"（全角方括号），所以 ［引用1］ 不会误伤 ［引用11］。
 * 剩下的空白原样留着 —— 用户的正文我们一个字都不改，只摘掉自己插进去的那个指代。
 */
export function stripQuoteMark(text, n) {
    const s = String(text == null ? '' : text);
    const mark = quoteMark(n);
    if (!s.includes(mark)) return s;
    return s.split(mark).join('');
}

/** 按编号排好的引用列表（引用段和卡片都按这个顺序）。 */
export function quoteEntries(quotes) {
    return (Array.isArray(quotes) ? quotes : [])
        .filter((q) => q && Number(q.n) > 0)
        .slice()
        .sort((a, b) => Number(a.n) - Number(b.n));
}

function buildQuoteEntry(q) {
    const src = String(q.srcLine || '').trim() || '（未能读取来源）';
    const head = quoteMark(q.n) + '（来源：' + src + '）';
    if (q.kind === 'image') {
        return head + '内容：图片（见本条消息的附件'
            + (q.cite ? '；工作区路径：' + q.cite : '')
            + '）。';
    }
    if (q.kind === 'file' && q.cite) {
        return head + '内容位于工作区文件：' + q.cite;
    }
    return head + '内容：\n' + normalizeBody(q.text);
}

/**
 * 附在用户消息后面的那一段引用说明。
 * 标题之后直接是按编号排列的引用条目：指代、来源、正文或存放路径。
 */
export function buildQuoteSection(quotes) {
    const list = quoteEntries(quotes);
    if (!list.length) return '';
    const lines = [READABLE_HEAD];
    list.forEach((q) => lines.push(buildQuoteEntry(q)));
    return lines.join('\n');
}

/** 正文 + 引用段：正文逐字不动，引用段另起一段接在后面。 */
export function appendQuoteSection(body, section) {
    const text = body == null ? '' : String(body);
    const sec = section == null ? '' : String(section);
    if (!sec) return text;
    if (!text) return sec;
    return text + QUOTE_SECTION_SEP + sec;
}

/** 一步到位：给正文和引用清单，拿到最终发给模型的那段文字。 */
export function quoteSectionFor(body, quotes) {
    return appendQuoteSection(body, buildQuoteSection(quotes));
}

// ── 复制 → 粘回输入框 往返用的"机器块" ──────────────────────────────────────
//
// 为什么非要有它：用户要的是"在某条消息上点「复制」→ 粘回酒保的输入框 → 那排引用芯片
// **重新出现**"。可按上面第 1 条铁律，正文里只有一个短指代（［引用1］），引用的原文、
// 来源行、工作区路径全都不在正文里 —— 只复制正文的话，剪贴板里根本没有重建记录所需的字段，
// 粘回来只剩一个指向空气的 ［引用1］。所以复制时在**给人看的那段说明之后**再附一段机器块。
//
// 三条设计约束：
//  1. **定界极不容易与用户自己的文本撞车**：分隔行是 "===" + 大写英文/版本 + "==="，
//     整行独占一行。万一用户真的手写出一模一样的整行，解析端只会在"只有开头没有结尾"时
//     判定为"没认出块"并**原样保留**（见 parseQuoteBlock），绝不吞字、绝不抛错。
//  2. **带版本号**：以后字段要升级就出 v2，解析端按版本分支；不认识的版本整块当没看见。
//  3. 机器块**只在剪贴板里**：粘贴时第一步就从正文里摘掉，它永远不进输入框、也不会被发出去。
export const QUOTE_BLOCK_START = '=== OFAI QUOTES v1 (JSON) ===';
export const QUOTE_BLOCK_END = '=== OFAI QUOTES v1 END ===';
export const QUOTE_BLOCK_VERSION = 1;

/** 机器块里每条只放"重建一条引用记录最小够用"的字段。
 *  内部快照 src 不带：真需要原文的场景由 text/cite/path 兜着，带上它只会让剪贴板变胖。 */
export function quoteBlockEntry(q) {
    const s = q || {};
    const text = normalizeBody(s.text);
    const chars = Number(s.chars);
    return {
        n: Number(s.n) > 0 ? Math.floor(Number(s.n)) : 1,
        kind: s.kind === 'image' || s.kind === 'file' ? s.kind : 'text',
        text,
        srcLine: String(s.srcLine || ''),
        cite: String(s.cite || ''),
        path: String(s.path || ''),
        chars: Number.isFinite(chars) && chars >= 0 ? Math.floor(chars) : text.length,
    };
}

/** 复制时会写进剪贴板的那段机器块。没有引用就返回空串（普通消息一个字节都不多）。 */
export function buildQuoteBlock(quotes) {
    const list = quoteEntries(quotes).map(quoteBlockEntry);
    if (!list.length) return '';
    return QUOTE_BLOCK_START + '\n'
        + JSON.stringify({ ofaiQuotes: QUOTE_BLOCK_VERSION, quotes: list }, null, 2) + '\n'
        + QUOTE_BLOCK_END;
}

/** 把一串指代按"第几个出现的"逐个换掉（同一次替换里连记录一起改，两边不可能说岔）。 */
export function rewriteQuoteMarksByBody(text, plan) {
    const src = String(text == null ? '' : text);
    const reps = (Array.isArray(plan) ? plan : []).filter((r) => r && Number(r.from) > 0 && Number(r.k) > 0);
    if (!src || !reps.length) return src;
    const byK = new Map();
    reps.forEach((r) => { byK.set(Number(r.k), Number(r.to)); });
    // **一遍扫完，边扫边写**：绝不做"先把 1 换成 2、再回头把 2 换成 3"那种原地多趟替换 ——
    // 一趟一趟改的时候，上一趟刚写下的编号会被下一趟当成"原文里的编号"再改一次（实测踩过：
    // ［引用1］［引用2］ 替换成 ［引用3］［引用2］，第二条没换、第一条还差点被改回去）。
    // 边走边拼也不会有这个问题：已经落进 out 的字符不会再被匹配到。
    const re = /［引用(\d+)］/g;
    let out = '';
    let last = 0;
    let k = 0;
    let m = re.exec(src);
    while (m) {
        k += 1;
        out += src.slice(last, m.index);
        out += byK.has(k) ? quoteMark(byK.get(k)) : m[0];
        last = m.index + m[0].length;
        m = re.exec(src);
    }
    return out + src.slice(last);
}

/**
 * 编号冲突的解法（顺序：先认输入框里原有的引用，再把**粘进来的**整体顺移）。
 *
 * 为什么选这一边：正文里已经写着的 ［引用1］ 是用户此刻正看着、亲手写下的东西，改它等于把
 * 他刚选的那条悄悄换成另一条；而新粘进来这几条本来就是"刚复制回来的"，重新编号用户没有损失。
 * 顺移从 max(输入框里所有指代编号, 现有记录编号) + 1 起 —— 指代编号也算进去，
 * 是为了兜住"剪贴板里那几条在原文里本来没有指代"的情况（它照样会重建出芯片）。
 *
 * 返回：recs（已经写上新编号的记录）+ reps（要施加在**粘进来那段正文**上的替换，k 从 1 起）。
 *
 * ⚠️ `marks` 必须传"输入框里**原有**的那些指代编号"（按出现顺序），**不能**把刚粘进去的正文
 * 一起算进来：那几条新指代本来就带着旧编号（多半是 1、2），算进去的话顺移起点会跳到 3、4，
 * 于是"粘回一个空框"也会被重编号，往返就不再是往返了（实测踩过这一条）。
 */
export function relabelPastedQuotes(existing, pasted, marks) {
    const have = (Array.isArray(existing) ? existing : []).filter((q) => q && q);
    // 被占用的编号 = 现有记录 + 框里原有的那些指代。顺移从这个集合的**最大值 + 1** 起，
    // 而不是"编号个数 + 1"：指代是用户能直接写出来的（也可能是上一轮留下的），
    // 编号完全可能有空洞（比如记录只有 1 条、正文里却写着 ［引用7］），
    // 按个数推就会再发一个已经被占的号（1），那正是"指代指向错的引用"。
    const occupied = new Set();
    have.forEach((q) => { const n = Number(q.n); if (Number.isFinite(n) && n > 0) occupied.add(Math.floor(n)); });
    (Array.isArray(marks) ? marks : []).forEach((m) => {
        const n = Number(m);
        if (Number.isFinite(n) && n > 0) occupied.add(Math.floor(n));
    });
    let next = 1;
    occupied.forEach((n) => { if (n >= next) next = n + 1; });
    const recs = [];
    const reps = [];
    (Array.isArray(pasted) ? pasted : []).forEach((src, i) => {
        const oldN = quoteBlockEntry(src).n;
        while (occupied.has(next)) next += 1;         // 极窄的兜底：撞上就一路往上让
        const rec = makeQuoteRecord(Object.assign({}, src || {}, { n: next }));
        occupied.add(next);
        recs.push(rec);
        reps.push({ from: oldN, to: rec.n, k: i + 1 });
        next += 1;
    });
    return { recs, reps };
}

/** 一串文本里出现的所有指代编号（按出现顺序）。粘贴那条链要靠它拿到"框里原有"的编号。 */
export function quoteNumbersIn(text) {
    const out = [];
    const s = String(text == null ? '' : text);
    const re = /［引用(\d+)］/g;
    let m = re.exec(s);
    while (m) { out.push(Number(m[1])); m = re.exec(s); }
    return out;
}

/** 摘掉**给人看的那段引用说明**（它由构建端写在机器块前面）。
 *
 *  为什么必须摘：用户要的是"输入框里只留用户文本 + ［引用N］ 指代"。那段说明是给**人**看的
 *  （复制到别处时能读懂引的是什么），但它不是用户正文 —— 真粘回输入框后要是留着，
 *  用户一发消息就等于把整份引用原文重复贴进正文，那正是"原文不进正文"这条铁律要挡的事。
 *
 *  判据用它自己那句标题行（构建端就写这一行）。找不到就一个字都不动 —— 宁可留着，
 *  也绝不猜"从哪开始算说明"把用户正文切掉。 */
function stripReadableSection(text) {
    const s = String(text == null ? '' : text);
    const i = s.indexOf(READABLE_HEAD);
    if (i < 0) return s;
    return s.slice(0, i).replace(/\s+$/, '') + (i > 0 ? '\n' : '');
}

/** 清掉正文里自己版本的机器块（物理按行切，不用正则，免得 JSON 里的字符被当模式解释）。 */
function parseQuoteBlockInner(src) {
    const lines = src.split(/\r\n|\n|\r/);
    const keep = [];
    let inside = false;
    let closed = false;
    const inner = [];
    for (const line of lines) {
        const t = String(line).trim();
        if (t === QUOTE_BLOCK_START) { inside = true; continue; }
        if (t === QUOTE_BLOCK_END) { inside = false; closed = true; continue; }
        if (inside) inner.push(line);
        else keep.push(line);
    }
    return { text: keep.join('\n'), inner: inner.join('\n'), closed };
}

/**
 * 认出剪贴板文本里的机器块。
 * 返回 { found, entries, text }：found=false 时 text **逐字等于入参**（普通粘贴那条路必须如此）；
 * found=true 时 text = 用户正文（机器块和那段给人看的说明都已经摘掉）。
 * **绝不抛错**：JSON 坏了、版本不认识、quotes 不是数组 —— 一律当成"这次没认出块"。
 */
export function parseQuoteBlock(text) {
    const src = String(text == null ? '' : text);
    const out = { found: false, entries: [], text: src };
    if (!src || src.indexOf(QUOTE_BLOCK_START) < 0) return out;
    const cut = parseQuoteBlockInner(src);
    // 只有开头没有结尾：认不出块，原样返回（用户可能真的手写了这一行 —— 不许吞他的字）。
    if (!cut.closed) return out;
    let data = null;
    try { data = JSON.parse(cut.inner); } catch { data = null; }
    if (!data || data.ofaiQuotes !== QUOTE_BLOCK_VERSION || !Array.isArray(data.quotes)) return out;
    const entries = [];
    data.quotes.forEach((q) => {
        if (!q || typeof q !== 'object') return;
        const n = Number(q.n);
        if (!Number.isFinite(n) || n <= 0) return;
        entries.push({
            n: Math.floor(n),
            kind: q.kind === 'image' || q.kind === 'file' ? q.kind : 'text',
            text: normalizeBody(q.text),
            srcLine: String(q.srcLine || ''),
            cite: String(q.cite || ''),
            path: String(q.path || ''),
            chars: Number.isFinite(Number(q.chars)) ? Math.max(0, Math.floor(Number(q.chars))) : 0,
        });
    });
    if (!entries.length) return out;
    return { found: true, entries, text: stripReadableSection(cut.text) };
}

/** 只摘机器块、不重建引用（想知道"剪贴板里有没有块"以外的场景用得上）。 */
export function stripQuoteBlock(text) {
    return parseQuoteBlock(text).text;
}
