import { OFAI, toast } from '../src/state.js';
import { iconSvg } from './icons.js';
import { readWorkspaceFile } from '../src/persist.js';
import { $, isMobileLayout } from './dom.js';
import { mdToSafeHtml } from './render.js';
import { ensureOverlayHost, mountOverlayShell, registerOverlayLayout, syncOverlayLayouts } from './overlay-shell.js';
import { attachFloatWindow } from './float-window.js';
import { createMdWindow } from './md-window.js';
import {
    acquireInstance,
    activateInstance,
    afterShowRestore,
    aliveInstanceIds,
    closeAllInstances,
    collapseOtherKinds,
    destroyInstance,
    isInstanceAlive,
    openTab,
    overlayTabActiveId,
    overlayTabsPinned,
    overlayViewIsShown,
    planTabOpen,
    registerOverlayTab,
    requestOverlayClose,
    setOverlayTabsPinned,
    setTabTitle,
    showOverlayTabs,
    syncTabBar,
} from './overlay-tabs.js';
import { mountInputShield, restoreTavernFocusIfDesktop } from './shield.js';
import {
    closePreviewPage,
    ensurePreviewPage,
    onPreviewPage,
    openPreviewPage,
    setPreviewBackHandler,
} from './file-drawer.js';

// ── 文件预览（悬浮窗）────────────────────────────────────────────────────
//
// 壳复用子 agent 那套（见 overlay-shell.js）：scrim / panel / head / actions / conv + popout。
// 这里只负责"按类型把内容画进去"。
//
// ── 大文件策略（改之前先读这段）──────────────────────────────────────────
// 虚拟化：DOM 里只保留"当前视口所在的块"，滚动时整块替换，DOM 行元素数量与文件总行数无关。
// 切行按 CHUNK_CHARS 分片、片间 await 一帧，所以「加载中…」能先上屏。
//
// ── v3 修的三件事（都是实测出来的，别再改回去）────────────────────────────
// ① **滚动时每帧的工作量必须与"可见行数"成正比，而不是与"块大小"成正比。**
//    旧写法每帧 render() 都重建整个 300 行块、并且对"200 行回看 + 300 行"重新高亮一次；
//    实测（同一台机器、同一份 624KB/9000 行文件、真解析管线的 hljs 桩）：
//      旧写法 60 次 900px 滚动：高亮 14 次 / 7000 行 / 40.2ms，最长帧 49.9ms
//      新写法同一序列：见 previewHighlightStats() 与测试台量到的数字
// ② **绝不允许"视口里一行渲染行都没有"。** 旧写法的窗口是 [first-12, first-12+300)：
//    窗口末端只要还压着视口，render() 里的 `last <= winEnd` 就直接 return ——
//    于是"一次跳得比 300 行还多"的时候，会整整一帧看到**全屏空白**。
//    实测（20 次 × 2000px 跳步，1280×800 视口）：20 次里有 6 次出现 727px 全屏空白，
//    每次持续 1 帧（再往后采样就是 0）。新写法的窗口永远**跨住**视口
//    （上方留 OUCH 行、下方留 OUCH 行），且改了窗口就重算垫片，
//    所以"视口里必须有渲染行"是恒等式，不是巧合。
// ③ **高亮结果要缓存复用。** 滚回去、小步来回滚都不该重算。
//    缓存按 [cacheFrom, cacheTo) 区间保存"逐行 HTML"，只在视口逼近缓存边界时才往前/后追加一段。
//
// ── 折行（自动换行）的取舍 ──────────────────────────────────────────────
// 不折行 = 固定行高的真虚拟化（垫片高度精确，滚动条长度等于整份文件）。
// 折行打开 = 行高不再相等，垫片只能用实测平均行高估算，滚动条绝对位置是近似的；
// 换来的好处是折行下也不会把整份文件塞进 DOM。为什么不做"折行也精确"：
// 那必须先把每一行的高度都量出来（等于全渲染一遍），正好是这次要消灭的长任务。
// 折行时每次重画后会用实测高度复核一遍"窗口是否还盖得住视口"，盖不住就立刻再画一次。
//
// 界面上**没有**"只显示了前 N 行"这类字样，也不截断内容。

/** 行高（px）。CSS 用 var(--ofai-fpv-row-h) 读它，只有这一个真值来源。 */
const ROW_H = 18;
/**
 * 渲染块在视口**上下各**多铺多少行。
 * 这个值直接决定"一次滚多少 px 才可能看到空白"：滚动过程中 scroll 事件到 rAF 之间
 * 若视口移出窗口，就会有一帧没内容。48 行 = 864px。
 */
const OVERSCAN_ROWS = 48;
/**
 * 渲染块的行数：**两种模式都按视口算**（视口行 + 上下各 OVERSCAN_ROWS + 8）。
 *
 * 这里曾经是"不折行时固定 700 行（≈12600px）"，理由是不让快滚出现空白帧。但那个 700 是
 * 按"每帧跳 1500px"这个极端场景定的，代价是**任何一次改窗口都要为 700 行重排样式**：
 * 610px 的视口里只看得见 34 行，DOM 里却挂着 700 行 —— 21 倍。真机 trace 里那段卡顿
 * （改窗口时单次 Commit 500~600ms、`UpdateLayoutTree` 200ms 级）就是这 700 行在每次宽度
 * 变化时被整块重算；用户那句"渲染的文本太多"就是这个数字。
 *
 * 现在改成按视口算（610px 视口 ≈ 138 行，比原来少 5 倍），"快滚不出空白"改由**滚动时同步补画**
 * 保证：scroll 事件里一旦发现视口贴近窗口边缘，就当场 render（不等 rAF），滚动事件发生在
 * 绘制之前，所以同一帧里就能补上。见 `scroll` 监听里那段 `视口快跑出窗口`。
 * 折行模式本来就是这个算法（每行高度不等，块越大垫片误差越大），两条路现在统一。
 */

/** 块行数的下限：视口再矮也别缩到几十行（上下余量不够，快滚一下就出窗口）。 */
const BLOCK_ROWS_MIN = 120;
/** 折行时的块行数（= 视口行数 + 上下各这一份余量）。 */
const BLOCK_ROWS_WRAP_MIN = 200;
/** 单块渲染行数的上限（DOM 元素数量上限）。 */
const BLOCK_ROWS_MAX = 900;
/**
 * 折行模式下"干脆全部渲染"的行数上限（超过就走虚拟化 + 后台精算几何）。
 *
 * 为什么折行要特殊对待：折行时每行高度不等，垫片只能拿**实测平均行高**去估 →
 * `scrollHeight` 不是真值，而它每重画一次就变一点，于是用户会看到
 * "拖滚动条时抽搐 / 进度跟不上鼠标 / 只拖一点就到底 / 松手了还在动"（实测四条症状全中）。
 * 全部渲染之后总高就是真值，滚动条完全交回浏览器，四条症状一次性消失。
 *
 * ⚠️ 这个阈值曾经是 6000（当年用户那份 4600 行 / 1.04MB 的文件被整篇渲染）。
 * 现在总高不再靠 DOM 撑：折行几何在后台切片算完，`前缀和 × 单行高` 就是真值，
 * 滚动条一样准，而 DOM 里只挂视口那一百多行。全渲染于是退化成"小文件的便宜路"——
 * 几百行以内直接画完最省事（连几何都不用算），再往上就交给精算。
 * 见 createCodeView 里"折行几何：估算 → 后台切片精算 → 校准"那一整段。
 */
const WRAP_FULL_MAX_ROWS = 300;
/** 用户"正在驱动滚动"之后，这段时间内一律不许程序化写 scrollTop。 */
const DRAG_GUARD_MS = 250;
/** 超过这个字符数就不在同步流程里画，改走"加载中…" + 分片。 */
const SYNC_MAX_CHARS = 128 * 1024;
/** 分片切行的粒度（字符）。*/
const CHUNK_CHARS = 384 * 1024;
/**
 * 高亮回看行数：只高亮"当前块"时，块首可能落在一个跨行构造（块注释、模板字符串）中间，
 * hljs 看不到开头就会把那几行当普通代码上色。往回多吃几行再掐掉前面，就能把绝大多数
 * 跨行构造的颜色接上。
 * ⚠️ 这个值是**用真 hljs 实测调出来的，不是拍的**：回看行本身也要钱，而且是一笔固定开销。
 * 实测（真 highlight.js 11.11.1 / 192 语言，301 字符/行的 JS）：
 *   8KB 块 + 回看 48 行 = 11.1ms（不带回看只要 3.5ms）→ 回看 48 行约 7.5ms
 *   16KB 块 + 回看 48 行 = 14.1ms；32KB 块 + 回看 48 行 = 17.6ms
 * 所以块大小必须按**源码字符数**控制（见 HL_CHUNK_CHARS），回看行数取 48 行这个量级。
 * 旧的 200 行回看是"整块 300 行"时代的配置，配上 400 行块光回看就 200 行，直接翻车。
 */
const HL_LOOKBACK = 48;
/**
 * 一次高亮调用最多吃多少**源码字符**。这是"单块成本上限"的总闸门。
 *
 * 为什么按字符而不按行：真正的成本是喂给正则引擎的字符数。实测（同一台机器、真 hljs 11.11.1）：
 *   41 字符/行：32KB→10.2ms、65KB→29.8ms
 *   301 字符/行：8KB→3.5ms、16KB→5.6ms、32KB→14.9ms —— 但**均摊值会骗人**：
 *     同一批实测里 16KB 单次最长到过 37ms（后面的内容更复杂），所以不能按均值定预算。
 * 取 8KB 的理由：单块实测 3.5ms、最坏也在 10ms 量级，一帧补两格仍然贴着 16ms 预算；
 * 配合下面的自适应条数，帧内成本才真的收敛。
 */
const HL_CHUNK_CHARS = 8 * 1024;
/**
 * 同步高亮的切片上限（打开文件时只付一次；之后滚动路径上不再跑同步高亮）。
 * 这一刀 16KB 是照 16KB→5.6ms（301 字符/行）定的。
 */
const HL_SYNC_CHARS = 8 * 1024;
/** 后台高亮一帧最多花多少毫秒（超过就先让帧，下一帧接着干）。 */
const HL_FRAME_BUDGET_MS = 8;
/** "提前补满整个渲染窗口"要等滚动停下来多久才做（毫秒）。
 *  为什么是 180：实测这个值配 12ms 帧预算是"零 100ms 帧 + ~37fps"的那组；
 *  调到 60ms 会让闲时补色更早开始，反而把长帧数顶上去（同一素材 0 → 6 个超 100ms 帧）。 */
const PREFETCH_IDLE_MS = 180;
/** 高亮缓存保留的字节上限（按 HTML 长度算）。 */
const HL_CACHE_MAX_CHARS = 3 * 1024 * 1024;
/**
 * Markdown 默认就渲染的上限。showdown 是超线性的（ui/render.js 里记着实测：
 * 6 万字 586ms），所以大 md 一上来就 makeHtml 会把标签页按住好几秒。
 */
const MD_RENDER_MAX_CHARS = 150 * 1024;

const CODE_EXT = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    json: 'json', json5: 'json', jsonc: 'json',
    html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml',
    css: 'css', scss: 'scss', less: 'less',
    md: 'markdown', markdown: 'markdown',
    py: 'python', rb: 'ruby', php: 'php', java: 'java', kt: 'kotlin', kts: 'kotlin',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
    go: 'go', rs: 'rust', swift: 'swift', m: 'objectivec', mm: 'objectivec',
    sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell', bat: 'dos', cmd: 'dos',
    sql: 'sql', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', conf: 'ini', env: 'ini',
    lua: 'lua', r: 'r', pl: 'perl', dart: 'dart', scala: 'scala', groovy: 'groovy',
    txt: '', log: '', csv: '',
};

const TEXTUAL_EXT = new Set([
    'txt', 'log', 'csv', 'tsv', 'ini', 'conf', 'cfg', 'env', 'jsonc', 'json5', 'lock', 'gitignore', 'ofai',
]);

function extOf(path) {
    const name = String(path || '').split('/').pop() || '';
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/**
 * 后缀 → hljs 语言名。**必须先过后缀**（用户要求）。
 *
 * ⚠️ 这里**不许**用 hasLang() 过滤（踩过一次，是回归）：
 * "这个文件算什么类型"和"高亮器此刻认不认这门语言"是两件事。用 hasLang 过滤之后，
 * 只要页面上的 hljs 没注册这门语言（精简构建 / 换版本 / 加载失败 / 测试台没装），
 * .js 就会被判成**纯文本**（连行号栏、代码视图都没有），而不是"代码但没颜色"。
 * 所以这里只返回**静态候选**；认不认这件事放到真正上色的地方判（见 kickDetect / highlightRange），
 * 那边的降级是"如实 plaintext"。
 * 下面那个 __ofaiBreakCoupleLang 是**只给测试台破坏实验用**的开关（把旧的耦合装回去），
 * 生产路径上没有任何地方会设置它。
 */
function extLang(path) {
    const ext = extOf(path);
    const cand = (ext in CODE_EXT) ? CODE_EXT[ext] : '';
    if (!cand) return '';
    if (globalThis.__ofaiBreakCoupleLang && !hasLang(cand)) return '';
    return cand;
}

/**
 * MIME → hljs 语言名（**后缀认不出时的第二道**）。
 * 为什么必须有这一步：用户截图里那份文件叫 `cache_mu47mzcw_3ghqji.txt`、后缀是 .txt，
 * 但记录里的 MIME 是 `application/javascript` —— 只认后缀就会退到 highlightAuto，
 * 而 auto 要把 192 种语言挨个试（实测 8192 字符一次 86~140ms），大文件上反复触发
 * 会把性能打回去。MIME 这一步能直接命中，一次都不用试。
 */
function mimeLang(mime) {
    const m = String(mime || '').toLowerCase();
    if (!m) return '';
    let cand = '';
    if (m.includes('json')) cand = 'json';
    else if (m.includes('html') || m.includes('xml') || m.includes('svg')) cand = 'xml';
    else if (m.includes('javascript') || m.includes('ecmascript')) cand = 'javascript';
    else if (m.includes('typescript')) cand = 'typescript';
    else if (m.includes('css')) cand = 'css';
    else if (m.includes('yaml')) cand = 'yaml';
    else if (m.includes('python')) cand = 'python';
    else if (m.includes('markdown')) cand = 'markdown';
    else if (m.includes('sql')) cand = 'sql';
    else if (m.includes('shellscript') || m.includes('x-sh')) cand = 'bash';
    else if (m.includes('rust')) cand = 'rust';
    else if (m.includes('go')) cand = 'go';
    // 注意：**故意不把 text/plain 映射成任何语言** —— 'plaintext' 在 hljs 里是个真语言，
    // 但把它当"语言"返回会让 previewKindOf 把 .txt 判成 code（改变"文本/ 代码"分类语义）。
    // "没有语法"这件事由 highlightRange 统一按 plain 处理。
    // 同样**不许**用 hasLang 过滤（理由见 extLang 的注释）：这里只给静态候选。
    if (!cand) return '';
    if (globalThis.__ofaiBreakCoupleLang && !hasLang(cand)) return '';
    return cand;
}

/** 最近一次语言判定的结果（给测试台/排障看；界面不读）。 */
let lastLangDecision = null;
export function previewLangDecision() { return lastLangDecision ? Object.assign({}, lastLangDecision) : null; }

/**
 * 判定顺序（用户要求，也是性能要求）：**后缀 → 记录里的 MIME → ''（交给受保护的 auto）**。
 * 返回的每一个名字都保证是 hljs 真注册的（否则返回 ''）。
 */
function langOf(path, mime) {
    const ext = extOf(path);
    let lang = extLang(path);
    let via = lang ? 'ext' : '';
    if (!lang) { lang = mimeLang(mime); via = lang ? 'mime' : ''; }
    lastLangDecision = { path: String(path || ''), ext, mime: String(mime || ''), lang, via };
    return lang;
}

function isImageRec(rec, path) {
    const mime = String(rec.mime || '');
    if (mime.startsWith('image/')) return true;
    return /^(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(extOf(path));
}

function isMarkdown(path, mime) {
    const ext = extOf(path);
    if (ext === 'md' || ext === 'markdown') return true;
    return String(mime || '').toLowerCase().includes('markdown');
}

function isCodeLike(path, mime) {
    return !!langOf(path, mime) && !isMarkdown(path, mime);
}

function isTextual(rec, path, mime) {
    if (typeof rec.text === 'string') return true;
    if (String(mime || '').startsWith('text/')) return true;
    const ext = extOf(path);
    if (ext in CODE_EXT || TEXTUAL_EXT.has(ext)) return true;
    const m = String(mime || '').toLowerCase();
    return m.includes('json') || m.includes('xml') || m.includes('javascript');
}

function byteSizeOf(rec) {
    if (rec && rec.blob && typeof rec.blob.size === 'number') return rec.blob.size;
    if (rec && typeof rec.text === 'string') return rec.text.length;
    return Number(rec && rec.size) || 0;
}

function humanSize(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(2) + ' MB';
}

// ── 小工具 ────────────────────────────────────────────────────────────

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
}

/**
 * 让出主线程，并且**让浏览器一定有机会把「加载中…」画出来**。
 * 为什么不是 setTimeout(0)：一串 0ms 定时器会把渲染机会饿死 —— 实测过 2MB 文件
 * 分片切行整段 108ms 里，浏览器只捞到 1 次 rAF 回调，也就是"文字在 DOM 里但没画到屏幕上"。
 * 但后台标签页里 rAF 根本不触发，所以配一个 100ms 的定时器兜底。
 */
function yieldToPaint() {
    return new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fin());
        setTimeout(fin, 100);
    });
}

/**
 * 分片把文本切成行。
 * 语义必须和 text.split('\n') **完全一致**（空行、末尾空串、行数都要一样），
 * 否则行号会和真实文件错位。做法是带着"上一片末尾还没结束的那一行"过去。
 */
async function splitLinesChunked(text) {
    if (text.length <= CHUNK_CHARS) return text.split('\n');
    const out = [];
    let carry = '';
    let i = 0;
    while (i < text.length) {
        let end = Math.min(text.length, i + CHUNK_CHARS);
        const nl = text.indexOf('\n', end);
        end = nl === -1 ? text.length : nl + 1;
        const parts = (carry + text.slice(i, end)).split('\n');
        carry = parts.pop();
        for (let k = 0; k < parts.length; k++) out.push(parts[k]);
        i = end;
        await yieldToPaint();
    }
    out.push(carry);
    return out;
}

/**
 * 把"逐行 span"做到位。hljs 的高亮结果里 span 是**允许跨行**的（多行注释、模板字符串），
 * 光按 \n 硬切会切坏嵌套；"每行末尾补闭合"又会让跨行注释第 2 行之后掉色。
 * 所以维护一个标签栈：把上一行仍然开着的标签复制到这一行开头，行末补足闭合 ——
 * 每一行都是自洽的 HTML，颜色一行不丢。
 */
function splitHighlightedLines(html) {
    const lines = String(html == null ? '' : html).split('\n');
    const stack = [];          // 进入当前行时仍然开着的 span（{cls}）
    const out = [];
    lines.forEach((line) => {
        const openers = [];
        let closers = 0;
        String(line).replace(/<span\b[^>]*>|<\/span>/g, (m) => {
            if (m.startsWith('</')) closers++;
            else openers.push((m.match(/class="([^"]*)"/) || [, ''])[1]);
            return m;
        });
        const prefix = stack.map((cls) => '<span class="' + cls + '">').join('');
        const remaining = stack.concat(openers);
        for (let i = 0; i < closers; i++) remaining.pop();
        out.push(prefix + line + '</span>'.repeat(Math.max(0, remaining.length)));
        stack.length = 0;
        remaining.forEach((cls) => stack.push(cls));
    });
    return out;
}

/**
 * 纯文本兜底：**如实不着色**（只做 & < > 转义，让浏览器按纯文本渲染）。
 *
 * ⚠️ 这里以前有一套**手写的轻量兜底着色器**（自己造了一套 syn-* 类名，前缀挂在 ofai-fpv- 后面）。它本身就是
 * 用户那个 bug 的一半原因：真正的 hljs 算出了 `<span class="hljs-keyword">`，但样式表里
 * **一条 hljs 配色规则都没有** → 画出来一片同色；而手写那套自带配色 → 一眼看得见颜色。
 * 结果就是「假的看得见、真的看不见」，和想要的正好相反。
 * 现在按用户要求：**一行配色规则都不自己写**（颜色全部来自抄来的 hljs 官方主题），
 * 认不出语言就如实 plaintext —— 不假装。
 */
function escHtml(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function plainLines(lines, from, to) {
    const out = [];
    for (let i = from; i < to; i++) out.push(escHtml(lines[i]));
    return out;
}

// ── 语法高亮的取用方式 ────────────────────────────────────────────────
//
// 高亮**不引任何新库** —— 用页面上的 hljs（酒馆自己就加载了它）。
// 不再对整份文件跑一次，而是"渲染哪一块就高亮哪一块"，并且把结果缓存下来复用。

function hljsRef() {
    return globalThis.hljs || null;
}

/** hljs 里已注册的语言名（给"手选语言"用；拿不到就返回空表）。 */
function registeredLangs() {
    const hl = hljsRef();
    if (!hl) return [];
    try {
        if (typeof hl.listLanguages === 'function') return hl.listLanguages().slice(0, 300);
    } catch { /* 有些版本会抛 */ }
    try {
        if (hl.LANGUAGES && typeof hl.LANGUAGES === 'object') return Object.keys(hl.LANGUAGES).slice(0, 300);
    } catch { /* ignore */ }
    return [];
}

/**
 * 这个语言名 hljs 认不认。
 * ⚠️ 必须容忍"页面上的 hljs 没有 getLanguage"：酒馆用的是完整版（有），
 * 但测试台/精简版可能只有 highlight + highlightAuto。拿不到 getLanguage 时**实际探一次**，
 * 而不是直接返回 false —— 直接 false 的后果是"有 hljs 却整份文件没有高亮"
 *（那正是用户报的那条症状），这种降级必须避免。
 */
let langProbeOk = null;
function hasLang(name) {
    const hl = hljsRef();
    if (!hl || !name) return false;
    if (typeof hl.getLanguage === 'function') {
        try { return !!hl.getLanguage(name); } catch { return false; }
    }
    if (langProbeOk === null) {
        try {
            const out = hl.highlight('a', { language: name, ignoreIllegals: true });
            langProbeOk = !!(out && typeof out.value === 'string');
        } catch { langProbeOk = false; }
    }
    return langProbeOk;
}

/**
 * 自动识别的取样参数。
 *
 * ⚠️ 这里是**实测调出来的**（真 highlight.js 11.11.1 / 192 语言，同一台机器）：
 *   301 字符/行的 JS：2048 字符 → 54ms；4096 → 70ms；8192 → 151ms
 *   41 字符/行的 JS ：2048 字符 → 8ms；4096 → 21ms；8192 → 54ms
 * 旧写法每次都喂 8192 字符，我上一版还做了"首/中/尾三次取样" ——
 * 那在长行文件上是 419~510ms 的同步块（实测），比它想修的 90ms 还差 5 倍。
 * 现在：**只取开头一次、2048 字符**，而且**不在同步路径上跑**（见 detectLangCached）。
 */
const DETECT_SAMPLE_CHARS = 2048;
const DETECT_SAMPLE_LINES = 12;
/**
 * auto 的**兜底闸门**：文件大到这个程度就不再猜了，直接 plaintext。
 *
 * 为什么是 8MB 而不是更小（我一开始写的 512KB，被测试台自己的 564KB big.log 打回来了：
 * 那份 .log 内容是 JS、MIME 是 text/plain，512KB 闸门让它一行颜色都没有 —— 这正是用户
 * "高亮还是不显示"的同一类症状）。真正的保护不是"按文件大小禁掉 auto"，而是：
 *   ① **后缀 / MIME 命中就一次都不跑 auto**（用户那份 .txt + application/javascript 走的就是这条）；
 *   ② auto 的结果按"文件指纹"记忆（detectMemo）→ **同一个文件只跑一次**，滚动期间一次都不跑
 *      （previewDetectRuns 在滚动前后必须不变，测试台有断言）；
 *   ③ 每次会话给 auto 一个总预算 AUTO_MAX_RUNS，防止"逐个打开一堆认不出的文件"把时间堆起来。
 * 至于"auto 很贵"这件事量级是可控的：它的开销只与**取样长度**有关（我们固定喂 2048 字符），
 * 真 hljs 11.11.1 实测约 8~20ms（41 字符/行）~ 20~55ms（301 字符/行），与文件是 1MB 还是 100MB 无关。
 * 所以 8MB 只是"大得离谱就别猜了"的兜底，正常代码文件都能拿到颜色。
 */
const AUTO_MAX_CHARS = 8 * 1024 * 1024;
/** 每次会话最多跑多少次 auto（防止"逐个打开一堆认不出的文件"把时间堆起来）。 */
const AUTO_MAX_RUNS = 40;

/** auto 被闸门/预算挡掉的次数（给测试台断言用）。 */
let autoSkipped = 0;
export function previewAutoSkipped() { return autoSkipped; }

/** 语言识别的记忆（按"扩展名 + 内容指纹"）。跨文件、跨视图复用，避免同一份内容反复识别。 */
const detectMemo = new Map();
/** 真正跑了几次 highlightAuto（给测试台断言用：滚动期间必须一次都不跑）。 */
let detectRuns = 0;
export function previewDetectRuns() { return detectRuns; }
/** 指纹只取文件开头/中间/结尾各 64 字符，够区分文件又几乎不花钱。 */
function fingerprintOf(lines) {
    if (!lines.length) return '0';
    const mid = lines[Math.floor(lines.length / 2)] || '';
    const last = lines[lines.length - 1] || '';
    return lines.length + ':' + String(lines[0]).slice(0, 64) + '|' + String(mid).slice(0, 64) + '|' + String(last).slice(0, 64);
}

/**
 * 第二次（更宽的）识别：只喂 4096 字符，**异步**跑。
 * 什么时候用：第一次 2048 字符的同步取样没认出语言（highlightAuto 返回 null）。
 * 为什么不在打开路径上做：这一步在长行文件上要 50~150ms（实测），
 * 放在打开路径上就等于把顿卡从"滚动时"搬到了"打开时"，那只是换了个地方难受。
 */
const DETECT_WIDE_CHARS = 4096;
async function detectLangWide(lines, memoKey) {
    const key = memoKey + '|wide#' + fingerprintOf(lines);
    if (detectMemo.has(key)) return detectMemo.get(key);
    await new Promise((r) => setTimeout(r, 0));
    const hl = hljsRef();
    let lang = null;
    if (hl && typeof hl.highlightAuto === 'function' && lines.length) {
        const sample = lines.slice(0, 40).join('\n').slice(0, DETECT_WIDE_CHARS);
        if (sample.trim()) {
            detectRuns++;
            try {
                const out = hl.highlightAuto(sample);
                lang = (out && out.language) || null;
            } catch { lang = null; }
        }
    }
    detectMemo.set(key, lang);
    if (detectMemo.size > 24) detectMemo.delete(detectMemo.keys().next().value);
    return lang;
}

/**
 * 第一次语言识别（2048 字符，**同步**跑）。
 *
 * 为什么同步：打开文件那一帧就该带 hljs 颜色，而不是"先纯文本再补色"。
 * 实测这一刀 2048 字符 ≈ 8ms（41 字符/行）~36ms（301 字符/行），打开时付一次可以接受。
 * 为什么不放在滚动路径上：只有打开/换语言/换文件会走到这里（见 kickDetect 的调用点），
 * 滚动期间一次都不会跑 —— 这一点测试台有断言（previewDetectRuns 在滚动前后必须不变）。
 * 为什么带记忆：同一个文件反复打开、切走再切回来，都不该重复付这笔钱。
 */
async function detectLangCached(lines, memoKey) {
    const fp = memoKey + '#' + fingerprintOf(lines);
    if (detectMemo.has(fp)) return detectMemo.get(fp);
    const hl = hljsRef();
    let lang = null;
    let ranSync = false;
    if (hl && typeof hl.highlightAuto === 'function' && lines.length) {
        const sample = lines.slice(0, DETECT_SAMPLE_LINES).join('\n').slice(0, DETECT_SAMPLE_CHARS);
        if (sample.trim()) {
            // 第一次取样**同步**做：这样"打开文件"那一帧就是带 hljs 颜色的，
            // 而不是先纯文本再补色。实测这一刀 2048 字符 ≈ 8ms（41 字符/行）~36ms（301 字符/行）。
            try {
                const out = hl.highlightAuto(sample);
                lang = (out && out.language) || null;
            } catch { lang = null; }
            detectRuns++;
            ranSync = true;
        }
    }
    if (!ranSync) await new Promise((r) => setTimeout(r, 0));   // 没跑成识别时也让一次，别和"打开"抢同一个任务
    detectMemo.set(fp, lang);
    if (detectMemo.size > 24) detectMemo.delete(detectMemo.keys().next().value);
    return lang;
}

/** 给测试台/排障用：这个视图实际用的是哪个高亮器。 */
function highlighterName(lang) {
    if (lang && lang !== 'plaintext' && hasLang(lang)) return 'hljs';
    return 'plain';
}

/**
 * 高亮 [from, to) 这些行，返回 { head, parts, kind }；parts[i - head] 是第 i 行的 HTML。
 * kind = 'hljs' | 'plain'，用来告诉调用方"槽位里到底有没有 span"。
 * 从不返回 null：拿不到高亮就退回纯文本 —— 调用方永远有东西可画。
 *
 * ⚠️ 'plaintext' 是 hljs 真注册的语言，但它的效果就是"不着色"。明确把它当成"没有语言"处理，
 * 免得画出一堆没有 span 的文本却报 kind='hljs'（测试台是按 kind 判断"到底有没有上色"的）。
 */
function highlightRange(lines, from, to, lang) {
    const hl = hljsRef();
    const useLang = lang && lang !== 'plaintext' && hasLang(lang) ? lang : null;
    if (hl && typeof hl.highlight === 'function' && useLang) {
        const head = Math.max(0, from - HL_LOOKBACK);
        const src = (head === from && to === from + 1) ? [lines[from]].join('\n') : lines.slice(head, to).join('\n');
        let html = null;
        try {
            const out = hl.highlight(src, { language: useLang, ignoreIllegals: true });
            html = out && typeof out.value === 'string' ? out.value : null;
        } catch { html = null; }
        if (html != null) return { head, parts: splitHighlightedLines(html), kind: 'hljs' };
    }
    // 没有可用语言（或 hljs 不在）：如实纯文本，不做任何自己发明的着色。
    return { head: from, parts: plainLines(lines, from, to), kind: 'plain' };
}

// ── 代码 / 纯文本视图（虚拟化）────────────────────────────────────────

/** 这一次会话里用户选的折行偏好。默认**关**（VS Code 的 editor.wordWrap 默认也是 off）。 */
let codeWrapPreferred = false;

// 给测试台/排障看的"上一次绘制到底画了什么"（断言可以读它，但它不是真值来源）
let lastPaintStats = null;
let lastPaintView = null;

/**
 * 造一个"像文本编辑器"的只读代码视图。
 *
 * DOM 形状（类名沿用老的，老测试台还在认它们）：
 *   .ofai-fpv-code                 ← 相对定位的容器，--ofai-fpv-row-h 挂这儿
 *     .ofai-fpv-scroll             ← 唯一的滚动容器
 *       pre.ofai-fpv-lines         ← 宽度 = max-content（比视口宽时才有横向滚动）
 *         .ofai-fpv-pad (上垫片)    ← 撑出"还没渲染的行"的高度
 *         code.ofai-fpv-rows        ← 当前块的行元素
 *         .ofai-fpv-pad (下垫片)
 */
function createCodeView(lines, lang, memoKey = '', 初始进度 = null) {
    const total = lines.length;
    // 字符总数：只给"要不要跑 highlightAuto"的规模闸门用（auto 太贵，大文件不猜）。
    // 建视图时算一次，几万行也就几毫秒以内。
    let totalChars = 0;
    for (let i = 0; i < total; i++) totalChars += (lines[i] ? lines[i].length : 0) + 1;
    const root = el('div', 'ofai-fpv-code');
    root.style.setProperty('--ofai-fpv-row-h', ROW_H + 'px');
    // 行号栏宽度 = "最大行号的位数"×1ch（+一点内边距），最少 2 位。
    root.style.setProperty('--ofai-fpv-gutter-digits', String(Math.max(2, String(Math.max(1, total)).length)));
    const scroll = el('div', 'ofai-fpv-scroll');
    const pre = el('pre', 'ofai-fpv-lines');
    const padTop = el('div', 'ofai-fpv-pad');
    const rows = el('code', 'ofai-fpv-rows');
    const padBot = el('div', 'ofai-fpv-pad');
    pre.append(padTop, rows, padBot);
    scroll.appendChild(pre);
    root.appendChild(scroll);

    let winStart = -1;
    let winEnd = -1;
    let wrapOn = !!codeWrapPreferred;
    let avgRowH = ROW_H;
    // ── 折行几何：估算先顶上，精算在后台切片跑，算完只校准总长与滚动进度 ──
    // 为什么不在同步路径上算：整篇扫一遍 20 万行要 50~180ms，一次就顶穿 16ms 的响应预算，
    // 用户看到的就是"一开折行就卡一下、拖窗口宽度时整个人僵住"。
    // 为什么还得算：折行时每行不等高，拿"平均行高"乘总行数出来的总高是假的 ——
    // 表现就是"拖到一半位置自己跳一下""只拖一点就到底""进度条追不上鼠标"。
    // 精算完总高是真值；校准只动两样东西：滚动条总长，以及按**当前进度比例**换算的位置。
    const GEOM_SLICE_MS = 4;      // 单片预算：干满 4ms 立刻让出主线程，一帧 16ms 还剩 12ms
    const GEOM_TOTAL_MS = 3000;   // 总预算：超了就停手留估算，绝不无限吃 CPU
    const GEOM_SAMPLE = 240;      // 估算抽样行数（同步路径，成本亚毫秒）
    let geo = null;               // { exact, rows, prefix, counts, spent, aborted, gen }
    let geoGen = 0;               // 代数：新一次计算开始就作废旧的那次
    let geoTask = 0;              // 排片句柄（idle / timeout 共用）
    let geoSpent = 0;             // 本代数已花的计算时间
    let 单行高 = ROW_H;           // 实测的"一个显示行"高度（折行时垫片拿它做乘法）
    /**
     * "重画前读到哪儿了"的进度比例（0..1，null = 没有要接的位置）。
     *
     * 为什么要有它：切折行 / 换宽度都会重建视图或重算几何，总长会从 108 万 px 变成 216 万 px。
     * 像素坐标跨不过去，能跨过去的只有比例。这个值一直挂到**精算落地**才清 ——
     * 中间任何一次几何变化（估算 → 估算 → 精确）都按它把用户放回同一个进度上，
     * 而不是"先按老总长套一次、然后就不管了"（那样最终会漂到别处，实测漂到 39%）。
     * 用户一按住滚动条就作废（那是他自己接管方向盘了）。
     */
    let 待落进度 = (typeof 初始进度 === 'number' && 初始进度 >= 0 && 初始进度 <= 1) ? 初始进度 : null;
    /** 当前这批行是"按多宽"画出来的（见 paintRows）。宽度只差一点点时不用整窗重画。 */
    let 画布可容 = 0;
    /** 拨开关那一刻各步花了多少（排障用；只在开折行/换宽度时写，成本可忽略）。 */
    const 接口计时 = { 开关: 0, 估算: 0, 重画: 0, 排片: 0 };
    /**
     * 折行 + 文件不大 → **全渲染**（没有垫片）。此时 DOM 里是全部行，
     * `winStart/winEnd` 固定成 [0,total)，render 只负责补高亮，绝不改结构、绝不写 scrollTop。
     */
    let fullRender = false;
    let rafId = 0;
    let dead = false;
    // 高亮缓存：parts[i - cacheFrom] = 第 i 行 HTML。**按块对齐**地增量填充，不整块重建。
    let cacheFrom = 0;
    let cacheTo = 0;
    let cacheParts = [];
    let cacheChars = 0;        // 增量维护：**不能**在绘制路径上遍历缓存求和（那是 O(缓存)）
    let cacheLang = '';        // 缓存是按某个语言算出来的；语言一变必须整块作废
    let currentLang = '';      // 这个视图最终决定用的语言（'' / 'plaintext' = 如实不着色）
    let currentKind = 'plain';
    // 高亮流：后台分块补色的作业队列 + 一帧一个块的时间预算
    let hlQueue = [];
    let hlRaf = 0;
    let hlFirstPending = false;
    let hlJobCursor = -1;      // 上一次后台作业铺到哪一行（视口退回去时用来取消作业）
    let hlDidInitial = false;  // 首次绘制有没有同步补过一格（只有打开时才付这一次钱）
    let hlStepsPerFrame = 2;   // 一帧补几格（自适应：见 hlRunJob）
    let prefetchFrom = -1;     // 滚动停下来之后要提前补的窗口范围
    let prefetchTo = -1;
    let prefetchTimer = 0;
    let idlePrefetch = false;  // 滚动是否已经停下来（停下来就允许用大格快速补齐）
    let detectState = 'idle';  // idle | running | done
    const cache = new Map();   // 已高亮的源码块（key = 起始行号，追加式）
    // 语言识别只在"有扩展名线索"时同步拿到；没有线索就先按纯文本着色画出来，
    // 等 kickDetect() 异步识别回来再重画（识别要 8~54ms，不能放在"打开"的同步路径上）。
    currentLang = lang || '';
    detectState = currentLang ? 'done' : 'idle';
    // 测试台/排障用：上一次绘制到底重画了几行、高亮了几行
    const stats = { paints: 0, paintedRows: 0, highlightedRows: 0, highlightCalls: 0,
        highlightMs: 0, addedRows: 0, hlJobCalls: 0,
        paintMs: 0, paintMax: 0, patchMs: 0, patchMax: 0, syncMs: 0, syncMax: 0 };
    lastPaintStats = stats;
    lastPaintView = stats;

    const rowHNow = () => (wrapOn ? avgRowH : ROW_H);
    /**
     * 视口高度缓存。为什么要缓存：读 `scroll.clientHeight` 会**强制同步布局**，
     * 一旦刚改过垫片高度（精算收尾那一下），这一读就是 100ms 级的一整条长任务。
     * 只在布局本来就干净的时候刷新它（ResizeObserver 回调里、挂进文档后第一帧）。
     */
    let 视高缓存 = 0;
    function 刷新视高() { 视高缓存 = scroll.clientHeight || 0; return 视高缓存; }
    const 视高Now = () => 视高缓存 || 刷新视高();
    /**
     * 视口里大约压着多少个**文档行**。
     * 精度未被精算接管时按"每文档行占 rowHNow() 像素"估；接管之后按显示行前缀反查 ——
     * 折行时一个文档行能占十几行，拿平均行高估窗口会出现"画了 138 行，视口其实只看到 30 行"。
     */
    const viewRowsNow = () => {
        const 视高 = 视高Now();
        if (wrapOn && geo && geo.exact && 单行高 > 0) {
            const 首显示 = Math.floor(scroll.scrollTop / 单行高);
            const 末显示 = 首显示 + Math.ceil(视高 / 单行高);
            return Math.max(1, Math.min(Math.max(1, total), 文档行For(末显示) - 文档行For(首显示) + 1));
        }
        return Math.max(1, Math.ceil(视高 / rowHNow()));
    };
    // 不折行 / 折行都用同一套算法：视口行 + 上下各 OVERSCAN_ROWS + 8，钳在 [下限, 上限]。
    // 不折行时有固定行高，本来可以算得更准，但没有必要为"极端快滚"多挂 500 行 —— 那样
    // 每次改窗口都要为它们重排样式，见上面 BLOCK_ROWS 那段注释。
    const blockRowsNow = () => {
        // 诊断开关：<html data-ofai-block-rows="700"> 可以强行指定块行数，给 A/B 量尺用
        // （同一份文档、同一个页面里只改这个数，量"改窗口要重排多少行"才不受 trace 噪声影响）。
        const 强行 = Number(document.documentElement.dataset.ofaiBlockRows || 0);
        if (强行 > 0) return Math.min(BLOCK_ROWS_MAX, 强行);
        return Math.min(BLOCK_ROWS_MAX, Math.max(BLOCK_ROWS_MIN, viewRowsNow() + OVERSCAN_ROWS * 2 + 8));
    };

    /** 算出窗口起点：视口落在块的**上三分之一**处（下方留的余量最大，抵消向前快滚）。 */
    function windowStartFor(first, block) {
        const vh = viewRowsNow();
        const ahead = Math.round((block - vh) * 0.66);
        return Math.max(0, Math.min(Math.max(0, total - block), first - (block - vh - ahead)));
    }

    // ── 按"源码字符数"找块边界 ────────────────────────────────────────
    /**
     * 把一段切片对齐到"基础格子"（LINES_PER_CHUNK 的整数倍行号）。
     *
     * 为什么要对齐：后台作业是**顺序一格一格往前铺**的，如果每格的边界都跟着
     * 视口位置漂，相邻两格之间就会留下"谁都没高亮"的缝（缝里的行会显示成纯文本，
     * 表现为"滚着滚着有一段没颜色"）。对齐之后：格子从 0 开始按 48 行切，
     * 铺过的格子严丝合缝，缓存里也就不会出现洞。
     * maxChars 只是"一次调用别超过多少字符"的上限 —— 超了就把这一格拆成多次调用，
     * 但边界仍然落在格子上。
     */
    function alignedSlice(from, to, maxChars) {
        const n = Math.max(1, Math.ceil((to - from) / LINES_PER_CHUNK));
        const cap = Math.max(LINES_PER_CHUNK, Math.floor(maxChars / n));
        const s = sliceFrom(from, cap, LINES_PER_CHUNK);
        return { from: s.from, to: Math.min(to, s.to) };
    }
        /** 从 start 行起，取不超过 maxChars 字符、不超过 maxLines 行的整行切片。 */
    function sliceFrom(start, maxChars, maxLines) {
        let chars = 0;
        let i = start;
        const lim = Math.min(total, start + maxLines);
        while (i < lim) {
            const len = lines[i].length + 1;
            if (chars > 0 && chars + len > maxChars) break;
            chars += len;
            i++;
        }
        if (i <= start) i = Math.min(total, start + 1);
        return { from: start, to: i, chars };
    }

    function resetCache() {
        cacheFrom = 0; cacheTo = 0; cacheParts = []; cacheChars = 0; cacheLang = ''; currentKind = 'plain';
    }

    /** 当前有没有"能真正上色"的语言（'plaintext' 与空串都不算 —— 它们只走兜底着色）。 */
    function runnableLang() {
        const use = currentLang;
        return !!use && use !== 'plaintext' && hasLang(use);
    }

    /** 取消后台补色作业（destroy / 换语言 / 主动重开时用）。 */
    function abortWork() {
        hlQueue = [];
        hlJobCursor = -1;
        hlFirstPending = false;
        prefetchFrom = -1;
        prefetchTo = -1;
        if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = 0; }
        if (hlRaf) { cancelAnimationFrame(hlRaf); hlRaf = 0; }
    }

    /**
     * 语言识别（异步）。有扩展名线索时同步就有；没有时先按"纯文本着色"画出来，
     * 识别完再重画一次。识别期间后台补色要停住（它按语言算，语言还没定就别烧 CPU）。
     */
    async function kickDetect() {
        if (dead) return;
        // 后缀 / MIME 已经定了语言：一次 auto 都不跑（用户那份 .txt + application/javascript
        // 就是走这条路 —— 这是"不许因为按后缀自动而把性能打回去"的关键）。
        // ⚠️ 但"后缀定了语言"不等于"hljs 认这门语言"：不认时**如实退到 plaintext**
        //（没有颜色），文件仍然是 code 视图（行号栏照旧）—— 分类与高亮可用性解耦就在这一行。
        if (lang) {
            currentLang = hasLang(lang) ? lang : 'plaintext';
            detectState = 'done';
            delete root.dataset.hlDetect;
            return;
        }
        if (detectState === 'running') return;
        detectState = 'running';
        if (root.isConnected) root.dataset.hlDetect = 'running';
        let got = null;
        // 规模闸门：文件太大就**不猜**（auto 要把 192 种语言挨个试），直接如实 plaintext。
        if (totalChars > AUTO_MAX_CHARS || detectRuns >= AUTO_MAX_RUNS) {
            autoSkipped++;
            if (root.isConnected) root.dataset.autoSkip = totalChars > AUTO_MAX_CHARS ? String(totalChars) : 'runs';
        } else {
            try { got = await detectLangCached(lines, memoKey); } catch { got = null; }
            if (dead) return;
            // 第一次取样没认出来：再用更大的样本**异步**试一次（长行文件上一次要 50~150ms，
            // 所以绝不能放在打开路径上）。这一步专门救"日志 / 报告"这种开头看不出语言的文件。
            // 注意 detectState 要**等到这一步也做完**才置 done —— 否则补色作业会在识别期间
            // 抢着用旧语言去补，补完识别又把它整块作废，白烧 CPU。
            if (!got) {
                try { got = await detectLangWide(lines, memoKey); } catch { got = null; }
                if (dead) return;
            }
        }
        detectState = 'done';
        delete root.dataset.hlDetect;
        // 认不出来 → 'plaintext'：hljs 自己注册的语言之一，效果就是**如实不着色**。
        const next = got || 'plaintext';
        if (next !== currentLang) {
            currentLang = next;
            abortWork();
            resetCache();
            render(true);
        }
    }

    /* ══════════════════════════════════════════════════════════════════
     * 折行几何：估算 → 后台切片精算 → 校准
     *
     * 三段职责分得很清：
     *   ① 估算（同步、亚毫秒）：抽 240 行真算折行数，得出"每个文档行平均占几个显示行"。
     *      交互永远吃这一份，所以开关折行、拖宽度、滚动都不会停一下等计算。
     *   ② 精算（切片、后台）：逐行算出真实折行数 + 前缀和。每片只干 4ms，
     *      干完立刻让出主线程；requestIdleCallback 有闲才跑，忙的时候一帧都不占。
     *      总预算 3 秒，超了就停手，留着估算（绝不无限吃 CPU）。
     *   ③ 校准（一次）：精算完只做两件事 —— 把滚动条总长换成真值，
     *      再按**当前滚动进度比例**换算 scrollTop。不重排内容、不重建 DOM、不追用户。
     * ══════════════════════════════════════════════════════════════════ */

    /** 实测字形宽度（单位 1/8 px）。不假设"汉字 = 2 列"：实测这套字体里汉字是 1.82 列。 */
    let 字宽 = { 窄: 8, 宽: 16, 等宽: true };
    let 上次字体 = '';
    function 量字宽(强制) {
        const cs = getComputedStyle(pre);
        const 字体 = cs.font || ((cs.fontSize || '14px') + ' ' + (cs.fontFamily || 'monospace'));
        if (!强制 && 字体 === 上次字体 && 字宽.窄 > 1) return;   // 字体没变就别重测
        上次字体 = 字体;
        const cx = document.createElement('canvas').getContext('2d');
        if (!cx) return;
        try { cx.font = 字体; } catch { return; }
        const 零 = cx.measureText('0').width;
        const 双 = cx.measureText('W').width;
        const 汉 = cx.measureText('中').width;
        if (!(零 > 0) || !(汉 > 0)) return;
        字宽 = {
            窄: Math.max(1, Math.round(零 * 8)),
            宽: Math.max(1, Math.round(汉 * 8)),
            等宽: Math.abs(零 - 双) < 0.2,
        };
    }

    /** 一个 UTF-16 码元的宽度（单位同上）。代理对/宽字符交给调用方按"宽"记一次。 */
    function 单字宽(c) {
        if (c === 9) return 字宽.窄 * 8;          // tab：8 列（浏览器默认 tab-size）
        if (c < 0x80) return 字宽.窄;
        return (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
            (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) ||
            (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
            ? 字宽.宽 : 字宽.窄;
    }

    /**
     * 一行的可用宽度（单位 1/8 px）：行元素的**内容盒**，扣掉行号栏占的 padding。
     * 还没有行元素（刚建视图 / 面板还藏着）时按公式算：
     * 视口宽 − 行号栏(位数 × 1ch + 1.5em + 1px)，1ch 取实测的窄字形宽。
     */
    function 可用宽单位() {
        const 样本 = rows.lastElementChild;
        let 宽 = 0;
        if (样本) {
            const cs = getComputedStyle(样本);
            宽 = (样本.clientWidth || 0) - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
        }
        if (!(宽 > 20)) {
            const 位数 = Number(root.style.getPropertyValue('--ofai-fpv-gutter-digits')) || 3;
            const 字号 = parseFloat(getComputedStyle(pre).fontSize) || 14;
            宽 = (scroll.clientWidth || 320) - 位数 * (字宽.窄 / 8) - 1.5 * 字号 - 1;
        }
        return Math.max(8, Math.round(宽 * 8));
    }

    /**
     * 这一行会占几个显示行。仿浏览器：优先在**最后一个空格**处断，
     * 单词本身比一行还宽才硬断（对应 CSS 的 pre-wrap + overflow-wrap:anywhere）。
     * 只算不算画，纯整数累加，20 万行 ~50ms，所以必须切片跑。
     */
    function 折行数(s, 可容) {
        let 段 = 1, 当前 = 0, 段首 = 0, 最后空格 = -1;
        for (let j = 0; j < s.length; j++) {
            const c = s.charCodeAt(j);
            let w = 单字宽(c);
            if (c >= 0xd800 && c <= 0xdbff) { w = 字宽.宽; j++; }
            if (当前 + w > 可容) {
                const 回 = (最后空格 >= 段首) ? 最后空格 + 1 : j;
                if (回 <= 段首) { 段++; 段首 = j + 1; 当前 = 0; 最后空格 = -1; continue; }
                段++; 段首 = 回; 当前 = 0; 最后空格 = -1; j = 回 - 1; continue;
            }
            if (c === 32) 最后空格 = j;
            当前 += w;
        }
        return 段;
    }

    /** 显示行号 → 文档行号（精算后二分；没有精算时退回平均行高估算）。 */
    function 文档行For(显示行) {
        const p = (wrapOn && geo && geo.exact) ? geo.prefix : null;
        if (!p || !total) return Math.max(0, Math.floor(显示行 / Math.max(1, avgRowH)));
        let lo = 0, hi = total;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (p[mid + 1] <= 显示行) lo = mid + 1; else hi = mid;
        }
        return Math.max(0, Math.min(total - 1, lo));
    }

    /** 滚动位置 → 视口顶部那个文档行。 */
    function 顶部文档行(top) {
        if (wrapOn && geo && geo.exact && 单行高 > 0) return 文档行For(Math.floor(top / 单行高));
        return Math.max(0, Math.floor(top / rowHNow()));
    }

    /**
     * 读一个"显示行"多高：折行时一个显示行就是一档 line-height，
     * 所以直接问 CSS（亚微秒），不用"先画一遍再拿高度除显示行数"——
     * 那个做法要多一次整窗重画（实测 40ms，正好破掉 16ms 的框）。
     */
    function 读单行高() {
        const row = rows.firstElementChild || rows.lastElementChild;
        if (row) {
            const lh = parseFloat(getComputedStyle(row).lineHeight);
            if (lh > 4) { 单行高 = lh; return; }
        }
        const lh2 = parseFloat(getComputedStyle(pre).lineHeight);
        if (lh2 > 4) { 单行高 = lh2; return; }
        if (!(单行高 > 4)) 单行高 = ROW_H;
    }

    /** ① 估算：抽 GEOM_SAMPLE 行真算，同步路径，别在这里做任何 O(行数) 的事。 */
    function 估算几何() {
        if (!wrapOn || !total) { geo = null; return; }
        量字宽();
        const 可容 = 可用宽单位();
        const 步 = Math.max(1, Math.floor(total / GEOM_SAMPLE));
        let 和 = 0, 数 = 0;
        for (let i = 0; i < total; i += 步) { 和 += 折行数(lines[i], 可容); 数++; }
        const 平均 = 数 ? 和 / 数 : 1;
        geo = {
            exact: false, rows: Math.max(total, Math.round(total * 平均)),
            prefix: null, counts: null, spent: 0, aborted: false, gen: ++geoGen,
        };
        root.dataset.fpvGeo = '估算';
    }

    function 取消精算() {
        geoGen++;
        排片中 = false;
        if (!geoTask) return;
        if (typeof cancelIdleCallback === 'function') { try { cancelIdleCallback(geoTask); } catch { } }
        try { clearTimeout(geoTask); } catch { }
        geoTask = 0;
    }

    /** 排下一片：有闲就趁闲跑（requestIdleCallback），没闲到 120ms 也要跑一次。 */
    function 再排一片(fn) {
        if (dead) return;
        if (typeof requestIdleCallback === 'function') {
            geoTask = requestIdleCallback(() => { geoTask = 0; fn(); }, { timeout: 120 });
        } else {
            geoTask = setTimeout(() => { geoTask = 0; fn(); }, 0);
        }
    }

    /** ② 精算：切片跑完整篇。算完把总长与位置校准一次，别的一概不动。 */
    function 排精算() {
        if (dead || !wrapOn || !total || fullRender) return;
        const 可容 = 可用宽单位();
        // 同一个宽度算过一遍就不再算：ResizeObserver 会连着来好几次（垫片高度变化也会触发），
        // 每次重启一遍等于把已经算好的几百毫秒白扔掉，收尾自然被推后。
        if (geo && geo.exact && geo.宽 === 可容) return;
        取消精算();
        const gen = geoGen;
        const prefix = new Uint32Array(total + 1);
        const counts = new Uint32Array(Math.max(1, total));
        let i = 0;
        geoSpent = 0;
        let 最久一片 = 0, 片数 = 0;
        排片中 = true;
        const 排片时最后滚 = 用户滚过;   // 计算期间用户真的动手滚过没有，拿这个当基准

        const 一片 = () => {
            if (dead || gen !== geoGen) return;
            const t0 = performance.now();
            while (i < total) {
                const v = 折行数(lines[i], 可容);
                counts[i] = v > 65535 ? 65535 : v;
                prefix[i + 1] = prefix[i] + counts[i];
                i++;
                // 每 256 行瞄一次表：单片绝不超过 GEOM_SLICE_MS，别把一帧吃满
                if ((i & 255) === 0 && performance.now() - t0 >= GEOM_SLICE_MS) break;
            }
            const 本片 = performance.now() - t0;
            geoSpent += 本片;
            片数++;
            if (本片 > 最久一片) 最久一片 = 本片;
            if (i < total) {
                if (geoSpent > GEOM_TOTAL_MS) {
                    // 超预算：停手，留着估算。宁可不精确，也不许拖垮页面。
                    if (geo) geo.aborted = true;
                    排片中 = false;
                    root.dataset.fpvGeo = '估算-超预算';
                    return;
                }
                再排一片(一片);
                return;
            }
            // ── 算完：只校准"总长"和"进度"，内容一概不重排 ──
            // 基准在这里现取（不是排片开始时取）：这几百毫秒里可能会发生"重画后把进度接回去"，
            // 那时 scrollTop 已经变了，拿老值去换算等于把用户拽回旧位置。
            const 起始top = scroll.scrollTop;
            const 视高 = 刷新视高();                 // 布局还干净的时候读，顺手更新缓存
            const 旧总高 = scroll.scrollHeight;
            const 用户动过 = 用户滚过 > 排片时最后滚;
            geo = { exact: true, rows: prefix[total], prefix, counts, spent: geoSpent, aborted: false, gen, 宽: 可容 };
            root.dataset.fpvGeo = '精确';
            const t1 = performance.now();
            // 单行高直接从 CSS 读（折行时一个显示行 = 一行 line-height），不靠"先画一遍再量"，
            // 于是收尾只需要**一次**重画：省掉的那一次实测 40ms，正好是一整条长任务。
            读单行高();
            const 新总高 = setPads();        // 两端垫片换成"前缀和 × 单行高" → 总高变真值
            const t2 = performance.now();
            if (用户动过) {
                // 计算这几百毫秒里用户自己滚过：他的位置说了算，一个像素都不许动
                待落进度 = null;
            } else if (待落进度 != null) {
                校准(待落进度, 新总高, 视高); 待落进度 = null;   // 重画前的位置：按比例接回来
            } else {
                校准(起始top / Math.max(1, 旧总高 - 视高), 新总高, 视高);
            }
            render(false);                   // 位置变了，把窗口挪到新位置（一次）
            排片中 = false;
            geo.明细 = {
                切片: Math.round(geoSpent), 最久一片: Math.round(最久一片 * 100) / 100, 片数,
                量高垫片: Math.round(t2 - t1),
                校准重画: Math.round(performance.now() - t2),
                跳过校准: 用户动过 ? 1 : 0,
            };
        };
        再排一片(一片);
    }

    /**
     * ③ 校准：只动两样 —— 滚动条总长（setPads 已经换成真值）和 scrollTop。
     * 传进来的是**进度比例**（0..1），不是像素：两套几何的像素互相没有意义。
     *
     * 只写一次，不搞"等用户松手再写"的重试：那种重试会在 250ms 后把用户
     * 刚甩到的位置再拽回计算前的百分比，正是"松手了滚动条还在自己动"。
     * 现在的规矩是 —— 计算期间用户动过，就不校准（他的位置说了算）；
     * 正按着滚动条也不校准。见 排精算 里的 用户动过 / 这里的 dragging 判断。
     *
     * `总高 / 视高` 能给就给（setPads 的返回值 + 提前读好的 clientHeight）：
     * 读 scrollHeight 会**强制同步布局**，2 百万 px 的滚动内容 + 一百多行带高亮的 span
     * 实测要 50ms 一整条长任务。算术能算出来的东西，就别去问浏览器。
     */
    function 校准(进度, 总高, 视高) {
        if (!(进度 >= 0)) return;
        if (dragging) return;
        const 可滚 = Math.max(1, (总高 > 0 ? 总高 : scroll.scrollHeight) - (视高 != null ? 视高 : (scroll.clientHeight || 0)));
        写scroll(Math.round(Math.min(1, 进度) * 可滚));
    }

    /**
     * 两端垫片高度。
     * 精算过 → `前缀和 × 单行高`，总高是**真值**（滚动条长度、拖拽比例都准）。
     * 没精算 → 老办法：`行数 × 平均行高`，估算（开关刚拨的那几百毫秒里用）。
     */
    /**
     * 两端垫片高度。返回**算出来的总高**（省掉一次强制布局，见 校准 的注释）。
     * 精算过 → `前缀和 × 单行高`，总高是**真值**（滚动条长度、拖拽比例都准）。
     * 没精算 → 老办法：`行数 × 平均行高`，估算（开关刚拨的那几百毫秒里用）。
     */
    function setPads(只改底) {
        if (wrapOn && geo && geo.exact && geo.prefix) {
            const 总显示行 = geo.prefix[total];
            const 上 = winStart <= 0 ? 0 : geo.prefix[Math.max(0, Math.min(winStart, total))];
            const 下 = winEnd >= total ? 0 : (总显示行 - geo.prefix[Math.max(0, Math.min(winEnd, total))]);
            const 上px = Math.round(上 * 单行高);
            const 下px = Math.round(Math.max(0, 下) * 单行高);
            padTop.style.height = 上px + 'px';
            padBot.style.height = 下px + 'px';
            // 已画那一段的高度就是"显示行数 × 单行高"（一个显示行 = 一档 line-height）
            const 块 = (geo.prefix[Math.min(winEnd, total)] - geo.prefix[Math.max(0, Math.min(winStart, total))]) * 单行高;
            return 上px + 下px + 块;
        }
        const h = rowHNow();
        // 只改底垫片 = 已画的内容一个像素都不许动，只有"滚动条总长"跟着估算走。
        // 拉侧栏 / 转屏会连着来好几轮估算，每一轮都动上垫片就是"内容在原地跳"。
        const 上px = 只改底 ? (parseFloat(padTop.style.height) || 0) : (winStart <= 0 ? 0 : Math.round(winStart * h));
        const 下px = winEnd >= total ? 0 : Math.round((total - winEnd) * h);
        if (!只改底) padTop.style.height = 上px + 'px';
        padBot.style.height = 下px + 'px';
        return 上px + 下px + Math.max(0, (Math.min(winEnd, total) - Math.max(0, winStart))) * h;
    }

    /** 缓存太长时，砍掉离当前**渲染窗口**最远的那一头（绝不砍进视口附近）。 */
    function trimCache(start, end) {
        if (cacheChars <= HL_CACHE_MAX_CHARS) return;
        const target = HL_CACHE_MAX_CHARS * 0.6;
        const KEEP = 120;
        // 保护的是"渲染窗口 + 两侧各 120 行"，而不是整个窗口：
        // 窗口固定 700 行，保护整个窗口的话缓存稍微长一点就再也砍不动了（实测踩过）。
        const guardStart = Math.max(cacheFrom, start - KEEP);
        const guardEnd = Math.min(cacheTo, end + KEEP);
        let guard = 0;
        while (cacheChars > target && guard++ < 500) {
            const headDrop = guardStart - cacheFrom;
            const tailDrop = cacheTo - guardEnd;
            if (headDrop <= 0 && tailDrop <= 0) break;
            if (headDrop >= tailDrop) {
                let cut = 0;
                for (let i = 0; i < headDrop; i++) cut += cacheParts[i].length;
                cacheParts = cacheParts.slice(headDrop);
                cacheFrom += headDrop;
                cacheChars -= cut;
            } else {
                let cut = 0;
                for (let i = 0; i < tailDrop; i++) cut += cacheParts[cacheParts.length - 1 - i].length;
                cacheParts.length = cacheParts.length - tailDrop;
                cacheTo -= tailDrop;
                cacheChars -= cut;
            }
        }
    }

    /**
     * 基础切片：0..48 行固定小块。
     * 为什么小块**不必**对齐：它只填"视口所在的那一格"，下一格从下一行的整数倍开始，
     * 中间不会留洞（起点 = floor(line / LINES_PER_CHUNK) × LINES_PER_CHUNK，
     * 而这一块正好填满到下一格的起点）。
     */
    const LINES_PER_CHUNK = 48;
    /** 高亮一小格（[from-回看, to+回看]），返回可直接进缓存的结果。 */
    function basePiece(from, to) {
        const start = Math.max(0, from - HL_LOOKBACK);
        const end = Math.min(total, to + HL_LOOKBACK);
        const res = highlightRange(lines, start, end, currentLang);
        let head = res.head;
        let parts = res.parts;
        if (head < start) { parts = parts.slice(start - head); head = start; }
        if (head + parts.length > end) parts = parts.slice(0, end - head);
        const chunkStart = Math.floor(head / LINES_PER_CHUNK) * LINES_PER_CHUNK;
        if (chunkStart < head) {
            const pad = plainLines(lines, chunkStart, head);
            parts = pad.concat(parts);
            head = chunkStart;
        }
        return { head, parts, kind: res.kind };
    }

    /** 把一个高亮结果并进缓存（只做"挨着"的合并；中间有洞就不记，免得把洞当已缓存）。 */
    function putCache(res) {
        const from = res.head;
        const to = res.head + res.parts.length;
        if (to <= from) return;
        if (cacheTo <= cacheFrom) {
            cacheFrom = from; cacheTo = to; cacheParts = res.parts;
            cacheChars = sumChars(cacheParts);
        } else if (from <= cacheTo && to >= cacheFrom) {
            // 增量维护字符数：只加上**新进来的那些行**。
            // 曾经在这里写"每次重新累加整个缓存"，缓存长到几 MB 之后每补一格就要扫上千万字符
            // —— 实测单帧被顶到 200ms。这条注释是给下一个改这里的人看的。
            if (from < cacheFrom) {
                const prepend = res.parts.slice(0, cacheFrom - from);
                cacheParts = prepend.concat(cacheParts);
                cacheFrom = from;
                cacheChars += sumChars(prepend);
            }
            if (to > cacheTo) {
                const startAt = Math.max(0, cacheTo - res.head);
                let add = 0;
                for (let i = startAt; i < res.parts.length; i++) { cacheParts.push(res.parts[i]); add += res.parts[i].length; }
                cacheTo = to;
                cacheChars += add;
            }
        } else {
            cacheFrom = from; cacheTo = to; cacheParts = res.parts;
            cacheChars = sumChars(cacheParts);
        }
        currentKind = res.kind || currentKind;
    }

    function sumChars(arr) {
        let s = 0;
        for (let i = 0; i < arr.length; i++) s += arr[i].length;
        return s;
    }

    function cacheCovers(from, to) {
        return cacheTo > cacheFrom && from >= cacheFrom && to <= cacheTo;
    }

    /** 同步高亮"视口所在的那一格"（视口必须立刻有颜色）。 */
    function syncGetBase(from, to) {
        const s = alignedSlice(Math.max(0, from - HL_LOOKBACK), Math.min(total, Math.max(to + HL_LOOKBACK, from + 1)), HL_SYNC_CHARS);
        const t0 = performance.now();
        const res = basePiece(s.from, s.to);
        stats.highlightCalls++;
        stats.highlightMs += performance.now() - t0;
        putCache(res);
        return true;
    }

    /** 补一格：从未缓存处开始，按字符上限切片，进缓存。返回"铺到哪一行"。 */
    function hlStep(from, to, maxChars) {
        const start = Math.max(0, from);
        const end = Math.min(to, total);
        if (start >= end) return null;
        const s = alignedSlice(start, end, maxChars || HL_CHUNK_CHARS);
        if (s.to <= s.from) return null;
        const t0 = performance.now();
        const res = basePiece(s.from, s.to);
        stats.hlJobCalls++;
        stats.highlightCalls++;
        stats.highlightMs += performance.now() - t0;
        putCache(res);
        return s.to;
    }

    function scheduleRepaint() {
        if (rafId) return;
        rafId = requestAnimationFrame(() => { rafId = 0; render(false); });
    }

    /**
     * 闲时预热：滚动停下来 180ms 之后，把**窗口 + 前方一屏**整段补上（用大格、不管帧预算）。
     *
     * 为什么需要它：快滚时一次只补一小格（8KB）是为了守住单帧成本，代价是"被滚过去、
     * 但还在窗口里的那些行"会长时间停在纯文本 —— 实测滚到底之后最后一行等 3.6 秒还没上色。
     * 停下来之后没有帧率压力，这时候用大格一次多补几段，几十毫秒就补齐。
     */
    function schedulePrefetch() {
        if (prefetchTimer) clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(() => {
            prefetchTimer = 0;
            if (dead || !runnableLang() || winStart < 0) return;
            if (cacheCovers(winStart, winEnd)) return;
            hlRequest(winStart, Math.min(total, winEnd + blockRowsNow()), winStart);
        }, PREFETCH_IDLE_MS);
    }

    /**
     * 只把"新补上颜色的那几行"从纯文本换成 HTML，**不重建整个窗口**。
     *
     * 为什么必须这么做：窗口是 400 行，长行素材下一行的高亮 HTML 有好几 KB，
     * 一次重建就是 1MB 级别的 innerHTML 解析 —— 实测背景补色每完成一格就重建一次窗口时，
     * 单帧能冲到 170ms。只补"真的变了的那几行"之后，一帧就只解析几十行。
     * 返回真表示 DOM 被改过。
     */
    function patchRows(from, to) {
        if (winStart < 0) return false;
        const tPatch = performance.now();
        const a = Math.max(winStart, from);
        const b = Math.min(winEnd, to);
        if (a >= b) return false;
        const kids = rows.children;
        let touched = 0;
        let stillMissing = false;
        for (let i = a; i < b; i++) {
            const node = kids[i - winStart];
            if (!node) continue;
            const html = (i >= cacheFrom && i < cacheTo) ? cacheParts[i - cacheFrom] : undefined;
            if (typeof html !== 'string') { stillMissing = true; continue; }
            if (node.dataset.hl === '1') continue;         // 已经是 HTML 了，不重复解析
            node.innerHTML = html;
            node.dataset.hl = '1';
            分段长行(node);
            touched++;
        }
        if (touched) {
            stats.paintedRows += touched;
            stats.highlightedRows += touched;
        }
        const used = performance.now() - tPatch;
        stats.patchMs += used;
        if (used > stats.patchMax) stats.patchMax = used;
        return touched > 0 || stillMissing;
    }

    /**
     * 后台补色：按"源码字符块"逐格补，**一帧最多 HL_FRAME_BUDGET_MS**，超了就
     * requestAnimationFrame 让帧、下一帧接着干。
     *
     * 为什么必须这样：真 hljs 在 301 字符/行的文件上，400 行一次要 36~48ms（实测），
     * 而这个块每滚动一屏就要重来一次 —— 那就是"每帧 300ms、帧率掉到 3"的来源。
     * 按 16KB 切块之后单次调用 5~15ms，一帧补一两格，帧预算就守住了。
     *
     * 为什么要分成"快扫"和"补窗"两轮：
     *   快扫（只补视口前后 1 格）保证**用户眼睛看到的地方**最先有颜色，几十毫秒就完成；
     *   补窗（把整个渲染窗口补满）是为了让紧接着的滚动都能命中缓存。分两轮之后，
     *   "滚动中"这一帧只需要补 1 格（而不是整个 400 行窗口），单帧成本直接降到 1/8。
     */
    function hlRequest(from, to, priorityFrom) {
        // 没有可用语言时**不要**排作业：排了也只会一直空转（每帧重新请求、什么都不产出）。
        // 实测踩过：没有扩展名线索的 .log 打开后，旧写法在 120 次滚动里跑了 3885 次高亮调用。
        // 'plaintext' 也不行 —— 那是"用户主动要求不着色"，不是"还没识别出来"。
        if (!runnableLang()) return;
        const p = Math.max(0, Math.min(total, priorityFrom == null ? from : priorityFrom));
        // 只把"缓存还没盖住"的区间排进去，而且**并进现有队列**（不清空）。
        // 清空会让正在补的那一段每次从头再来 —— 实测那样会把调用数从 34 顶到 590。
        hlAddRange(Math.max(0, Math.floor(p / LINES_PER_CHUNK) * LINES_PER_CHUNK - LINES_PER_CHUNK * 2),
            Math.min(total, Math.floor(p / LINES_PER_CHUNK) * LINES_PER_CHUNK + LINES_PER_CHUNK * 3));
        // 窗口里其余的部分属于"提前补"，**等滚动停下来再做** ——
        // 滚动过程中只伺候视口附近，帧预算才守得住。
        prefetchFrom = Math.min(prefetchFrom < 0 ? from : prefetchFrom, from);
        prefetchTo = Math.max(prefetchTo, to);
        schedulePrefetch();
        if (!hlRaf && hlQueue.length) hlRaf = requestAnimationFrame(hlRunJob);
    }

    /** 把 [from,to) 里"缓存没盖住"的连续段并进作业队列（重叠/相邻的段合并）。 */
    function hlAddRange(from, to) {
        for (const seg of uncoveredSegments(from, to)) hlMergeSeg(seg);
    }

    function hlMergeSeg(seg) {
        for (const q of hlQueue) {
            if (seg.from <= q.to && seg.to >= q.from) {         // 重叠或相邻：合并
                q.from = Math.min(q.from, seg.from);
                q.to = Math.max(q.to, seg.to);
                return;
            }
        }
        hlQueue.push(seg);
        hlQueue.sort((a, b) => a.from - b.from);
    }

    /** 当前行是不是已经在缓存里（以及缓存连到哪一行）。 */
    function coveredTo(row) {
        return (row >= cacheFrom && row < cacheTo) ? cacheTo : -1;
    }

    /** 滚动停下来（60ms 没新滚动）之后，才把整个渲染窗口提前补满。 */
    function schedulePrefetch() {
        if (prefetchTimer) clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(() => {
            prefetchTimer = 0;
            idlePrefetch = true;                 // 放行"用大格补"的开关
            if (dead || !runnableLang()) { idlePrefetch = false; return; }
            if (prefetchFrom >= 0) hlAddRange(prefetchFrom, prefetchTo);
            prefetchFrom = -1; prefetchTo = -1;
            if (!hlRaf && hlQueue.length) hlRaf = requestAnimationFrame(hlRunJob);
        }, PREFETCH_IDLE_MS);
    }

    /** 把 [from,to) 里"缓存没盖住"的连续段挑出来（段之间是已缓存的部分，不用重算）。 */
    function uncoveredSegments(from, to) {
        const out = [];
        let i = Math.max(0, from);
        const end = Math.min(total, to);
        let guard = 0;
        while (i < end && guard++ < 40) {
            if (i >= cacheFrom && i < cacheTo) {
                let j = i;
                while (j < end && j >= cacheFrom && j < cacheTo) j++;
                i = j;
                continue;
            }
            let j = i;
            while (j < end && !(j >= cacheFrom && j < cacheTo)) j++;
            if (j > i) out.push({ from: i, to: j });
            i = j;
        }
        return out;
    }

    /**
     * 一帧几个块。视口**退回去**（换了方向）时把上一轮的补色作业整个取消 ——
     * 不然用户往回滚，后台还在给他已经离开的地方上色，纯属浪费帧。
     */
    function hlRunJob() {
        try {
            hlRaf = 0;
            if (dead || detectState === 'running') return;
            if (!runnableLang()) return;                     // 没语言就别烧 CPU
            // 精算正在跑的那几百毫秒里先让路：补色是"看得见就能补"的活，早晚都行，
            // 而精算是"必须在 3 秒预算内算完"的活。两边抢主线程的结果实测是
            // 精算段里塞满 5~15ms 的补色任务，收尾被顶到 2 秒（这里让路后回到 0.6 秒）。
            if (排片中) { hlRaf = requestAnimationFrame(hlRunJob); return; }
            while (hlQueue.length) {
                const s = hlQueue[0];
                const sc = scroll.scrollTop;
                const first = Math.max(0, Math.floor(sc / rowHNow()));
                if (hlQueue.length > 1 && first + viewRowsNow() + 1 < hlJobCursor - LINES_PER_CHUNK) {
                    return;                                   // 方向反了：丢掉这一轮
                }
                const t0 = performance.now();
                let cursor = hlJobCursor >= 0 && hlJobCursor >= s.from && hlJobCursor < s.to ? hlJobCursor : s.from;
                let did = false;
                let guard = 0;
                // 一帧最多补这么多格，而且**自适应**：上一帧花超了就减、很轻松就加。
                // 为什么光有时间预算不够：高亮器很快时（桩、小文件）时间预算永远不触发，
                // 一帧能跑几十次调用（实测踩过：129 帧 3807 次调用）。
                // 为什么光有固定条数也不够：一格可能比预算贵（实测单格最长 37ms），
                // 固定 4 格就能把一帧推到 150ms。两个一起用才收敛。
                while (cursor < s.to && guard++ < hlStepsPerFrame) {
                    if (dead) return;
                    if (did && performance.now() - t0 > HL_FRAME_BUDGET_MS) break;
                    const cov = coveredTo(cursor);
                    if (cov > cursor) { cursor = cov; continue; }   // 这一段已经缓存了，跳过去
                    // 格子大小恒定（8KB）—— 只有它恒定，"单帧成本上限"才成立。
                    // 滚动停下来之后想更快补齐，靠的是**多补几格**（见下面的 steps 预算），
                    // 不是把格子放大：实测把闲时格子放大到 32KB，单帧立刻回到 187ms。
                    const next = hlStep(cursor, s.to, HL_CHUNK_CHARS);
                    did = true;
                    if (next == null || next <= cursor) { cursor = s.to; break; }
                    cursor = next;
                }
                const spent = performance.now() - t0;
                // 自适应：这一帧超了就减到 1 格，很轻松才加回去。
                if (spent > 14) hlStepsPerFrame = 1;
                else if (spent < 7 && hlStepsPerFrame < 3) hlStepsPerFrame++;
                hlJobCursor = cursor;
                if (cursor >= s.to) { hlQueue.shift(); hlJobCursor = -1; continue; }
                if (did) {
                    // 优先只"打补丁"：把刚补上颜色的行换成 HTML，而不是重建整个窗口。
                    // 补丁盖不到的地方（窗口刚换过）才退回整窗重画。
                    if (hlFirstPending) {
                        hlFirstPending = false;
                        // 全渲染模式下 DOM 里是**全部行**（几千个折行行元素），一次 innerHTML 就会让
                        // 整个滚动内容重新排版 —— 所以这里只把"视口那一带"打进去，
                        // 队列里其余部分等高亮缓存填好了再按需补（缓存是共享的，不会白算）。
                        let pf = s.from;
                        let pt = s.to;
                        if (fullRender) {
                            const g = 顶部文档行(scroll.scrollTop);
                            pf = Math.max(s.from, g - 6);
                            pt = Math.min(s.to, g + viewRowsNow() + 6);
                        }
                        const patched = patchRows(pf, pt);
                        if (!patched) scheduleRepaint();
                    } else if (!patchRows(s.from, s.to)) {
                        if (winStart >= 0 && cacheFrom <= winStart && cacheTo >= winEnd) scheduleRepaint();
                    }
                }
                hlRaf = requestAnimationFrame(hlRunJob);
                return;
            }
        } catch (err) {
            // 背景补色出错绝不能把预览搞崩：把这一轮丢掉，界面保持纯文本
            hlQueue = [];
            hlJobCursor = -1;
        }
    }

    /**
     * 试着"滑动窗口"：只把滚出去的行删掉、把滚进来的行补上。
     * 返回 false 表示这次滑不动（窗口没重叠 / 行高的块大小变了），调用方退回整窗重画。
     *
     * 代价与"滑动的距离"成正比，而不是与窗口大小成正比 —— 这是滚动路径上最重要的一条性质。
     */
    function slideWindow(start, end) {
        if (winStart < 0 || winEnd < winStart) return false;
        if (end - start !== winEnd - winStart) return false;      // 窗口大小变了（比如折行开关）
        if (start >= winEnd || end <= winStart) return false;     // 完全不重叠：老实重画
        const removeHead = Math.max(0, start - winStart);
        const removeTail = Math.max(0, winEnd - end);
        const addHead = Math.max(0, winStart - start);
        const addTail = Math.max(0, end - winEnd);
        const kids = rows.children;
        for (let i = 0; i < removeHead && kids.length; i++) rows.removeChild(kids[0]);
        for (let i = 0; i < removeTail && kids.length; i++) rows.removeChild(kids[kids.length - 1]);
        // ⚠️ 前置补行**必须整体按升序落到最前面**，这里踩过两个坑叠在一起：
        //   ① `insertBefore(node, rows.firstChild)` 每次把新行插到"当前第一个元素"之前，
        //      所以**后插的那一行总会排到更前面**（后来者居前）；
        //   ② 如果 i 还是升序循环，两者相乘的结果就是 winStart-1, winStart-2, …, start ——
        //      **整块倒序**。用户实测截图里那段"35、34、33…1"就是它：向上滚 / 拽滚动条时
        //      新窗口起点比旧窗口更靠前，这一批前置行被倒着插在了窗口最前面。
        // 做法：先把前置那批按升序 appendChild 进 DocumentFragment（fragment 内部保持插入顺序），
        // 再一次性 insertBefore(frag, rows.firstChild) —— 顺序天然正确，也少走 N 次 DOM 插入。
        // （只加一个"倒着循环"的写法也能对，但那样每行都要单独插一次 DOM；fragment 更省。）
        if (addHead > 0) {
            const fragHead = document.createDocumentFragment();
            for (let i = start; i < winStart && i < end; i++) fragHead.appendChild(makeRow(i));
            rows.insertBefore(fragHead, rows.firstChild);
        }
        if (addTail > 0) {
            const fragTail = document.createDocumentFragment();
            for (let i = Math.max(winEnd, start); i < end; i++) fragTail.appendChild(makeRow(i));
            rows.appendChild(fragTail);
        }
        const added = addHead + addTail;
        winStart = start;
        winEnd = end;
        setPads();
        stats.paints++;
        stats.paintedRows += (removeHead + removeTail + addHead + addTail);
        const jobLang2 = currentLang;
        if (added && jobLang2 && hasLang(jobLang2)) {
            if (!cacheCovers(start, end)) {
                if (start < cacheFrom || end > cacheTo) {
                    hlRequest(start, end, Math.max(start, winStart));
                }
            }
        }
        return true;
    }

    /** 造一行（有缓存就带 HTML，没有就纯文本）。 */
    function makeRow(i) {
        const line = el('span', 'ofai-fpv-line');
        line.dataset.line = String(i + 1);
        // CSS 计数器必须每行自带起点：虚拟化之后 DOM 顺序不再等于行号顺序，
        // 不写的话滚到第 500 行会显示成"第 1 行"。counter-reset 在同一元素上先于
        // counter-increment 生效，所以这样写出来第一行的号正好是 i+1。
        line.style.counterReset = 'ofai-line ' + i;
        const html = (i >= cacheFrom && i < cacheTo) ? cacheParts[i - cacheFrom] : undefined;
        if (typeof html === 'string') {
            line.innerHTML = html;
            line.dataset.hl = '1';
            stats.highlightedRows++;
        } else {
            line.textContent = lines[i];
        }
        分段长行(line);          // 单行几万字符时切成 2000 字符一段，见 SEG_CHARS
        return line;
    }

    /**
     * 把一行里**过长的文本**切成多段 `<span>`。
     *
     * 为什么：一个 text run 上千字符时，浏览器量字形/换行的开销随长度爆炸，而这份文件里
     * 恰恰是"行数不多、每行几万字符"（用户那份 232.7KB 的预设快照，单行 4 万字符）。
     * 实测同一个页面、同一份素材，折行模式下改一次宽度的同步耗时：
     *   44,180 字符的行，一个 run  →  **274.6ms**
     *   同样内容切成 2000 字符一段 →  **43.1ms**（6.4 倍）
     * 内容一个字都不改，只是不再让单个 run 承载整行。
     */
    const SEG_CHARS = 2000;
    function 分段长行(row) {
        if (!row || row.textContent.length <= SEG_CHARS) return;
        const 切 = (父) => {
            for (let n = 父.firstChild; n;) {
                const 下一个 = n.nextSibling;
                if (n.nodeType === 3) {
                    const d = n.data;
                    if (d.length > SEG_CHARS) {
                        n.data = d.slice(0, SEG_CHARS);
                        let 插到 = n;
                        for (let i = SEG_CHARS; i < d.length; i += SEG_CHARS) {
                            const sp = document.createElement('span');
                            sp.textContent = d.slice(i, i + SEG_CHARS);
                            插到.after(sp);
                            插到 = sp;
                        }
                    }
                } else if (n.nodeType === 1) {
                    切(n);
                }
                n = 下一个;
            }
        };
        切(row);
    }


    function paintRows(start, end) {
        const tPaint = performance.now();
        // 记下"这一批行是按多宽的排版画出来的"：以后窄一点点只要改底垫片就行，
        // 不用整窗重画（见 ResizeObserver 里的小改/大改分支）。
        画布可容 = 可用宽单位();
        const first = 顶部文档行(scroll.scrollTop);
        const tSync = performance.now();
        let visTo = first;
        for (let i = first; i < total && i < first + 4000; i++) {
            visTo = i + 1;
            if (i >= first + viewRowsNow() + 4) break;
        }
        const canSync = currentLang && currentLang !== 'plaintext' && hasLang(currentLang);
        if (canSync) {
            if (!hlDidInitial && !cacheCovers(first, visTo)) syncGetBase(first, visTo);
        } else if (!hlDidInitial) {
            // 还没有可用语言（没扩展名线索 + 识别没回来，或者用户选了"纯文本"）：
            // 视口先用**轻量兜底着色**补上，保证"一打开就能看见结构"，别让用户对着纯白文字。
            const s = basePiece(first, Math.min(total, Math.max(visTo, first + 1)));
            putCache(s);
        }
        hlDidInitial = true;
        stats.syncMs += performance.now() - tSync;
        stats.syncMax = Math.max(stats.syncMax, performance.now() - tSync);
        stats.addedRows += (end - start);
        trimCache(start, end);

        const frag = document.createDocumentFragment();
        let highlighted = 0;
        let needs = false;
        for (let i = start; i < end; i++) {
            const line = el('span', 'ofai-fpv-line');
            line.dataset.line = String(i + 1);
            // 虚拟化之后 DOM 顺序不再等于行号顺序，CSS 计数器必须每行自带起点，
            // 否则滚到第 500 行会显示成"第 1 行"。counter-reset 在同一元素上先于
            // counter-increment 生效，所以这样写出来第一行的号正好是 i+1。
            line.style.counterReset = 'ofai-line ' + i;
            const html = (i >= cacheFrom && i < cacheTo) ? cacheParts[i - cacheFrom] : undefined;
            if (typeof html === 'string') {
                line.innerHTML = html;
                line.dataset.hl = '1';                       // 给 patchRows 当"已经是 HTML"的标记
                if (html.indexOf('<span') >= 0) highlighted++;
            } else {
                line.textContent = lines[i];
                needs = true;
            }
            分段长行(line);
            frag.appendChild(line);
        }
        rows.textContent = '';
        rows.appendChild(frag);
        winStart = start;
        winEnd = end;
        setPads();
        stats.paints++;
        stats.paintedRows += (end - start);
        stats.highlightedRows += highlighted;
        // 视口那一格如果没上色，把窗口剩下的部分排进后台作业，并记住"补完要重画"。
        // 只有"确实有可上色的语言"时才排队 —— 否则排了也是空转（见 hlRequest 的注释）。
        // 请求范围是**整个渲染窗口**：只请求视口的话，窗口里"视口之外、但用户马上会看到"
        // 的那部分会一直不补色 —— 实测滚到底时最后一行等 9 秒都不上色。
        // 补色本身按块 + 帧预算走，所以"请求得宽"不会让单帧变贵，只是排队更长。
        if (needs && runnableLang()) {
            hlFirstPending = true;
            hlRequest(start, end, first);
        }
        const usedPaint = performance.now() - tPaint;
        stats.paintMs += usedPaint;
        if (usedPaint > stats.paintMax) stats.paintMax = usedPaint;
    }

    /**
     * dataset 只作为"排障可读"的标签；真正的真值来源是这些闭包变量。
     * hlKind 报的是**上一次真正用上的着色器**（currentKind 由 highlightRange 给出），
     * 不是"当前语言名能不能查得到" —— hljs 抛错时它会老实变成 plain。
     * ⚠️ 必须在 **render() 结尾**也调一次，不能只写在 paintRows 里：
     * 语言识别完成后的那次重画走的是 slideWindow（只增删差额行），根本不进 paintRows，
     * 于是 dataset.lang 会一直停在旧值（测试台实测读到 undefined）。
     */
    function paintLangLabels() {
        if (currentLang) root.dataset.lang = currentLang; else delete root.dataset.lang;
        root.dataset.hlKind = cacheKindName(currentKind);
        root.dataset.hl = cacheKindName(currentKind);
    }

    function cacheKindName(k) {
        return k === 'hljs' ? 'hljs' : 'plain';
    }

    /** 折行模式下量一下刚渲染的块的真实高度，把平均行高往实测值上拉。 */
    let dragging = false;
    let lastScrollAt = 0;

    function measureAvgRowH() {
        if (!wrapOn) return;
        // 精算接管之后垫片用的是"前缀和 × 单行高"，平均行高已经不参与任何计算；
        // 而这一量是 getBoundingClientRect = 强制同步布局（2 百万 px 滚动内容实测 100ms 级），
        // 精算收尾那次重画正好是最不该付这笔钱的时候。
        if (geo && geo.exact) return;
        const n = winEnd - winStart;
        if (n <= 0) return;
        const h = rows.getBoundingClientRect().height;
        if (!h) return;   // 隐藏状态（display:none）量不到，等下一次
        const real = h / n;
        if (real > 4) avgRowH = avgRowH * 0.5 + real * 0.5;
    }

    /**
     * 画一次。返回 true 表示 DOM 被改过。
     * **不变量**：返回之后 [first, last)（当前视口所在的行）必须落在 [winStart, winEnd) 里。
     * 这条是"滚动时永远不出现空白"的全部依据，改动这里必须重新验证。
     *
     * 重画的时机只有两个：窗口没包住视口、或者窗口不再"跨住"视口（旧窗口整体滑到视口上方，
     * 那时留着它反而会让滚动方向上只剩一小截可画）。**高亮绝不在重画时整块重算** ——
     * 它由 paintRows 的"视口那一格同步 + 其余后台分块"负责。
     */
    function render(force) {
        if (dead) return false;
        // 全渲染模式：结构不动（总高是真值），只把视口那一带的高亮补上、把缓存打进行里。
        if (fullRender) return renderFull();
        const h = rowHNow();
        const first = 顶部文档行(scroll.scrollTop);
        const viewRows = viewRowsNow();
        const last = Math.min(total, first + viewRows + 1);
        const block = blockRowsNow();
        if (!force && winStart >= 0) {
            const spans = first >= winStart + Math.min(OVERSCAN_ROWS, 8)
                && last <= winEnd - Math.min(OVERSCAN_ROWS, 8);
            if (spans) return false;
        }
        const start = windowStartFor(first, block);
        const end = Math.min(total, start + block);
        // 窗口要移动时**只换掉滚出去的那几行**，而不是把整窗 700 行重建一遍。
        // 为什么：整窗重建的代价是 700 次 innerHTML 解析（长行素材下行均 3KB，合计 2MB），
        // 实测单次 15~22ms，而且每滚 8 帧左右就要来一次 —— 那是"每帧 14ms JS"的主要来源。
        // 缓存里已经有 HTML 的行直接搬过去，只有新进来的那些行才需要解析。
        const prevStart = winStart;
        const prevEnd = winEnd;
        const slid = slideWindow(start, end);
        if (!slid) paintRows(start, end);
        // 估算的平均行高**只在渲染窗口真的变了时**才更新。
        // 为什么：窗口没变却改了估算值 = 垫片高度变了 = scrollHeight 变了 = 用户看到滚动条"抽搐"。
        // 这条是"窗口不变 ⇒ scrollHeight 不变"那个不变式的实现依据。
        if (winStart !== prevStart || winEnd !== prevEnd) measureAvgRowH();
        // 折行时垫片是"平均行高"估出来的，块的真实高度可能与估的不一样 ——
        // 画完立刻用实测值复核一次，盖不住视口就立刻再画一次（不等到下一帧）。
        if (wrapOn && winEnd - winStart > 0) {
            const realRows = Math.max(1, Math.ceil(视高Now() / Math.max(1, avgRowH)));
            if (first < winStart || first + realRows > winEnd) {
                const s2 = windowStartFor(first, block);
                paintRows(s2, Math.min(total, s2 + block));
                measureAvgRowH();
            }
        }
        // 折行时重画会让内容位移：把"重画前视口顶部那一行"重新钉回顶部。
        // 注意锚点必须重新用**当前 scrollTop** 算（旧写法把 render 开头算好的 anchorLine
        // 直接传进来，而那个值在重画之后已经过期了）。
        paintLangLabels();
        // 重锚（写 scrollTop）只在三个条件同时成立时才做：
        //   ① 只能用估算（全渲染模式总高是真值，不需要重锚，也不许动 scrollTop）；
        //   ② 这一次是**整窗重画**（slid=false，说明视口被甩出旧窗口 = 真的跳转了）；
        //   ③ 用户此刻**没有**在驱动滚动（没按着、也没刚滚过）。
        // 为什么必须这么严：重锚 = 程序化写 scrollTop = 和用户抢方向盘，
        // 表现出来就是用户实测的"松手了滚动条还在动"。
        if (wrapOn && !slid && !userDriving()) {
            const anchorLine = 顶部文档行(scroll.scrollTop);
            const node = rows.querySelector('.ofai-fpv-line[data-line="' + (anchorLine + 1) + '"]');
            if (node) {
                const delta = node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
                if (Math.abs(delta) > 0.5) 写scroll(scroll.scrollTop + delta);
            }
        }
        return true;
    }

    /**
     * 全渲染模式下的"画一次"：只补高亮 / 打补丁，不碰 DOM 结构、不碰 scrollTop、不碰垫片。
     * 折行下行高不等，scrollTop ÷ avgRowH 只是个估算 → 上下各多要 60 行，
     * 保证视口那一带一定落在请求范围内（多补几行不亏，缓存是共享的）。
     */
    function renderFull() {
        const vh = viewRowsNow();
        const guess = 顶部文档行(scroll.scrollTop);
        const from = Math.max(0, guess - 60);
        const to = Math.min(total, guess + vh + 60);
        hlRequest(from, to, from);
        // 只打"视口那一带"的补丁：全渲染下 DOM 有几千个折行行元素，每次 innerHTML 都会让
        // 整个滚动内容重新排版一次 —— 实测一次多打 90 行就能把某一帧顶到 295ms。
        // 这里只补视口 ±6 行（多出来的部分由后台补色作业按帧预算继续补，见 hlRunJob 的 patchRows）。
        patchRows(Math.max(0, guess - 6), Math.min(total, guess + vh + 6));
        paintLangLabels();
        return true;
    }

    /**
     * 我们自己写 scrollTop（校准 / 重锚 / 切折行回位）时会引出一个 scroll 事件，
     * 那**不是**用户在驱动滚动。打个时间戳，让紧跟着的那个事件不算数。
     * 不然"程序化写一次 → 被当作用户在动 → 250ms 内不许再写"会自己把自己锁死。
     */
    let 自滚 = 0;
    /** 用户**真的动手**滚过的时间戳：只认输入事件（滚轮/触摸/翻页键/按滚动条）。 */
    let 用户滚过 = 0;
    /**
     * 最近一次"可信"的进度比例。只在**布局稳定**时更新（精算没在跑、也不是刚变宽的那 400ms）：
     * 变宽/换几何的那几百毫秒里浏览器会顺手夹一下 scrollTop，那时现算出来的比例是假的。
     * 用途：变宽那一刻按它把用户放回原位（拿 scrollTop 现算会被夹出偏差，实测漂到 41%）。
     */
    let 最近比例 = 0.5;
    let 排片中 = false;
    let 变宽后 = 0;
    function 写scroll(top) {
        自滚 = performance.now();
        scroll.scrollTop = top;
    }

    function scheduleRender() {
        lastScrollAt = performance.now();     // 记"用户刚驱动过滚动"（滚轮/触摸/键盘/拖滚动条都会来）
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            render(false);
        });
    }

    // ── "用户正在驱动滚动"的识别 ─────────────────────────────────────────
    // 判据一：指针按在滚动容器上（滚动条区域也算容器的一部分）→ dragging；
    // 判据二：最近 DRAG_GUARD_MS 内发生过 scroll 事件（滚轮 / 触摸 / 键盘也会滚）。
    // 两条任一成立，就**绝对不许程序化写 scrollTop** —— 那是"和用户抢方向盘"。
    const userDriving = () => dragging || (performance.now() - lastScrollAt < DRAG_GUARD_MS);
    scroll.addEventListener('pointerdown', () => {
        dragging = true;
        // 用户一按住滚动条 = 他自己接管位置了，挂着的"重画前进度"立刻作废，
        // 否则精算落地时还会把他拽回重画前那个百分比。
        待落进度 = null;
    }, { passive: true });
    window.addEventListener('pointerup', () => { dragging = false; }, { passive: true });
    window.addEventListener('pointercancel', () => { dragging = false; }, { passive: true });
    // 用户是不是**自己动手**滚了：只认输入事件。布局变化/垫片改高度也会引出一个 scroll 事件，
    // 那不是用户在动 —— 用它当判据会误判成"用户接管了"，于是该做的校准被跳过（实测漂到 43%）。
    const 记用户滚 = () => { 用户滚过 = performance.now(); };
    scroll.addEventListener('wheel', 记用户滚, { passive: true });
    scroll.addEventListener('touchmove', 记用户滚, { passive: true });
    window.addEventListener('keydown', (e) => {
        if (/^(PageDown|PageUp|ArrowDown|ArrowUp|Home|End| |Spacebar)$/.test(e.key || '')) 记用户滚();
    }, { passive: true });
    scroll.addEventListener('scroll', () => {
        // 我们自己刚写过 → 这个事件不算用户驱动（但要照常补画）
        const 是我们写的 = 自滚 && performance.now() - 自滚 < 120;
        if (是我们写的) 自滚 = 0;
        // 布局稳定时记下可信进度（精算在跑 / 刚变宽的那 400ms 里读到的都是假数）
        if (!排片中 && performance.now() - 变宽后 > 400) {
            const 可滚 = scroll.scrollHeight - 视高Now();
            if (可滚 > 8) 最近比例 = Math.min(1, Math.max(0, scroll.scrollTop / 可滚));
        }
        /* 视口快跑出窗口就**当场**补画，不等 rAF —— 这是把窗口从 700 行缩到"视口 + 余量"之后
         * 必须配套的那一半：拖滚动条 / PageDown / 程序跳转一帧能跳 1500px，等下一帧就有一帧空白。
         * scroll 事件发生在绘制之前，同步 render 出来的行同一帧就能画上，所以看不见空白，
         * 同时也不必再为了"极端快滚"在 DOM 里常驻 500 多行看不见的东西。 */
        if (winStart >= 0) {
            const 首 = 顶部文档行(scroll.scrollTop);
            const 末 = 首 + viewRowsNow();
            if (首 < winStart + 2 || 末 > winEnd - 2) {
                if (!是我们写的) lastScrollAt = performance.now();
                if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
                render(false);
                return;
            }
        }
        if (是我们写的) {
            // 自己写出来的滚动：照常补画，但不算"用户刚动过"
            if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; render(false); });
            return;
        }
        scheduleRender();
    }, { passive: true });
    // 面板大小会变（切弹出态、拉侧栏宽度、手机转屏）：视口高度一变，要渲染的行数也变。
    // 另外 overlay 第一次是 display:none（量到的高度是 0），也要靠它在显示后补一次。
    let ro = null;
    // 宽度变了才重算折行几何（高度变只影响画几行，不动几何）。
    // 这是全文里两处触发精算的地方之一，另一处是 applyWrap（首次开折行）。
    let 上次宽 = 0;
    let 重估定时 = 0;
    if (typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(() => {
            const w = scroll.clientWidth || 0;
            刷新视高();          // ResizeObserver 回调跑在布局之后，这时候读是免费的
            if (w > 0 && Math.abs(w - 上次宽) > 1) {
                上次宽 = w;
                if (wrapOn && !fullRender) {
                    // 换宽度 = 折行位置全变 = 总长变。这里的活分两段：
                    // ① 立刻用估算把垫片顶上（同步、亚毫秒）并按比例把进度接住 —— 用户看不到卡顿；
                    // ② 精算推到 90ms 后再起（转屏/拉侧栏会连着来好几下，一句一来等于把
                    //    刚算好的几百毫秒反复扔掉，收尾被推后到一秒半）。
                    const 旧top = scroll.scrollTop;
                    const 视高 = 刷新视高();
                    const 旧总高 = scroll.scrollHeight;
                    const 可容 = 可用宽单位();
                    const 已画 = winStart >= 0 && winEnd > winStart && 画布可容 > 0;
                    const 变宽比 = 已画 && 画布可容 > 0 ? Math.abs(可容 / 画布可容 - 1) : 1;
                    const 大改 = !已画 || 变宽比 > 0.08;
                    变宽后 = performance.now();
                    估算几何();
                    const 新总高 = setPads(!大改);   // 小改只动底垫片：已画的内容不许位移
                    if (大改) {
                        // 宽度真的变了：把视口顶部那一行重新钉住，并整窗重画一次。
                        // 比例只抓一次（后续几轮沿用），而且用布局稳定时记下的 最近比例 ——
                        // 拿此刻的 scrollTop 现算会被浏览器夹过的值带偏，几轮下来越漂越远。
                        if (待落进度 == null) 待落进度 = 最近比例;
                        校准(待落进度, 新总高, 视高);
                        render(true);
                    }
                    if (重估定时) clearTimeout(重估定时);
                    重估定时 = setTimeout(() => { 重估定时 = 0; if (!dead) 排精算(); }, 90);
                }
            }
            scheduleRender();
        });
        ro.observe(scroll);
    }

    function applyWrap(on) {
        const 钟 = performance.now();
        接口计时.开关 = 0; 接口计时.估算 = 0; 接口计时.重画 = 0; 接口计时.排片 = 0;
        wrapOn = !!on;
        root.classList.toggle('ofai-fpv-wrap', wrapOn);
        // 小文件（几百行）照旧全渲染：成本可忽略，总高天然是真值，也省掉一整套几何。
        // 大文件一律走"虚拟化 + 后台精算几何"，见上面折行几何那段。
        fullRender = wrapOn && total <= WRAP_FULL_MAX_ROWS;
        const anchorLine = Math.max(0, Math.round(scroll.scrollTop / rowHNow()));
        winStart = -1;
        winEnd = -1;
        avgRowH = ROW_H;
        取消精算();
        abortWork();
        resetCache();
        if (fullRender) {
            geo = null;
            paintAll();
            measureFullRowH();
        } else {
            const t估算 = performance.now();
            if (wrapOn) {
                估算几何();     // 同步：拨开关这一刻就有几何可用，不等精算
            } else {
                geo = null;
                root.dataset.fpvGeo = '不折行';
            }
            const t重画 = performance.now();
            接口计时.估算 = Math.round(t重画 - t估算);
            render(true);
            接口计时.重画 = Math.round(performance.now() - t重画);
            if (wrapOn && root.isConnected) {
                // 只在**已经挂进文档**时才起精算：没挂进文档量不到宽度（clientWidth=0），
                // 算出来的折行数是按 320px 猜的，白跑一遍。挂进去之后由 refresh() 起第一片。
                const t排 = performance.now();
                排精算();   // 后台切片，算完自己校准
                接口计时.排片 = Math.round(performance.now() - t排);
            }
        }
        if (待落进度 != null && root.isConnected) {
            // 有挂着的进度：按它落（这时总高可能还是估算，等精算完会再落一次）
            校准(待落进度);
        } else if (wrapOn) {
            const node = rows.querySelector('.ofai-fpv-line[data-line="' + (anchorLine + 1) + '"]');
            if (node) {
                const delta = node.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
                if (Math.abs(delta) > 0.5) 写scroll(scroll.scrollTop + delta);
            }
        } else {
            写scroll(Math.round(anchorLine * ROW_H));
        }
        接口计时.开关 = Math.round(performance.now() - 钟);
    }

    /** 全渲染：一次性把**所有**行画出来，两端垫片都是 0 → scrollHeight 是真值。 */
    function paintAll() {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < total; i++) frag.appendChild(makeRow(i));
        rows.textContent = '';
        rows.appendChild(frag);
        winStart = 0;
        winEnd = total;
        setPads();
        stats.paints++;
        stats.paintedRows += total;
    }

    /**
     * 全渲染下把 scrollTop 换算成行号需要一个平均行高：**量一次就定住**，
     * 不再随重画抖动（抖动就是用户看到的"抽搐"）。
     */
    function measureFullRowH() {
        const h = rows.getBoundingClientRect().height;
        if (h > 4 && total > 0) avgRowH = h / total;
    }

    applyWrap(wrapOn);
    // 没有扩展名线索时，识别异步跑，跑完自己重画一次
    kickDetect();
    // 排障/量尺专用：让探针能读'第 i 行算出来的折行数''整篇总显示行''花了多少毫秒'。
    // 只是挂在元素上的 expando，不产生任何 DOM 变更，界面本身不读它。
    root.__ofaiGeo = {
        折数: (i) => (geo && geo.counts && i >= 0 && i < total) ? geo.counts[i] : -1,
        总显示行: () => (geo && geo.exact ? geo.rows : -1),
        精确: () => !!(geo && geo.exact),
        花时: () => Math.round(geoSpent),
        单行高: () => 单行高,
        明细: () => (geo && geo.明细 ? geo.明细 : null),
        接口: () => 接口计时,
        统计: () => stats,
    };

    return {
        el: root,
        /** 视口尺寸/可见性变了以后重新算窗口（overlay 从 display:none 变可见时必须调一次）。 */
        refresh: () => {
            // 挂着的进度在这里也落一次：刚 append 时量不到可滚高度，第一帧 refresh 才量得到
            if (待落进度 != null) 校准(待落进度);
            // 挂进文档了才量得到真实宽度 —— 第一片精算在这里起（见 applyWrap 里的注释）
            if (wrapOn && !fullRender && (!geo || !geo.exact) && root.isConnected) 排精算();
            return render(false);
        },
        /** 换语言之后重画（高亮缓存必须清掉）。 */
        relang: () => {
            abortWork();
            resetCache();
            winStart = -1; winEnd = -1;
            render(true);
            kickDetect();
        },
        /** 当前实际用的语言（测试台/排障用）。 */
        lang: () => currentLang,
        kind: () => currentKind,
        /**
         * 滚到第 n 行（1-based）并把它标出来。
         *
         * 为什么要有它：跳转芯片带 `#L37` 进来时，以前 openFilePreview 收下 line 却**什么都没做**
         * ——用户点"说明书第 37 行"，打开的是文件第 1 行，屏幕上根本没有正文说的那句。
         * 窗口化之下不能只写 scrollTop：那一窗之外的行还没建出来，得先写、再让 render 建窗、
         * 再按真元素位置补一次位移（垫片高度是量出来的，不是猜的）。
         */
        滚到行(n) {
            const idx = Math.max(0, Math.min(total - 1, (Number(n) || 1) - 1));
            写scroll(idx * (wrapOn ? (avgRowH || ROW_H) : ROW_H));
            render(false);
            const 顶 = scroll.getBoundingClientRect().top;
            const row = rows.querySelector('.ofai-fpv-line[data-line="' + (idx + 1) + '"]');
            if (row) {
                const delta = row.getBoundingClientRect().top - 顶 - 36;
                if (Math.abs(delta) > 1) 写scroll(scroll.scrollTop + delta);
            }
            const 到位 = rows.querySelector('.ofai-fpv-line[data-line="' + (idx + 1) + '"]');
            if (到位) {
                到位.classList.add('ofai-fpv-hit');
                setTimeout(() => 到位.classList.remove('ofai-fpv-hit'), 2600);
             }
            return { 行: idx + 1, 找到: !!到位 };
        },
        /** 滚到"第一处包含这段文字"的行（引文跳转用）。 */
        滚到文字(文字) {
            const 要找 = String(文字 || '').trim();
            if (!要找) return { 行: 0, 找到: false };
            for (let i = 0; i < total; i++) {
                const 原文 = lines[i] == null ? '' : String(lines[i]);
                if (原文.indexOf(要找) >= 0) return this.滚到行(i + 1);
            }
            return { 行: 0, 找到: false };
        },
        /**
         * 渲染窗口 / 模式 / 估算行高（测试台断言用）。
         * "窗口没变时 scrollHeight 必须不变"这条要靠 start/end 判断窗口到底变没变。
         */
        range: () => ({ start: winStart, end: winEnd, full: fullRender, wrap: wrapOn,
            avgRowH: wrapOn ? avgRowH : ROW_H, total,
            // 折行几何的状态：给测试台断言"精算完了""总高是真值"用
            geo: geo ? { exact: !!geo.exact, rows: geo.rows, spent: Math.round(geo.spent), aborted: !!geo.aborted } : null,
            单行高: wrapOn ? 单行高 : ROW_H,
            总高: geo && geo.exact ? geo.rows * 单行高 : null }),
        stats,
        /** 这个视图被换掉时必须调：不然 ResizeObserver 会一直守着已经游离的元素。 */
        destroy: () => {
            dead = true;
            取消精算();
            abortWork();
            if (ro) { ro.disconnect(); ro = null; }
            if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        },
    };
}

function makeNote(text, title) {
    const note = el('div', 'ofai-fpv-note', text);
    if (title) note.title = title;
    return note;
}

/** 分片里放多少个顶层块。小一点更省绘制，但接缝会多；24 是"看不出接缝又够省"的折中。 */
const MD_CHUNK_BLOCKS = 24;

/**
 * 把 markdown 渲染结果的顶层块切成若干分片，每片挂 content-visibility: auto。
 *
 * 为什么要分片见 styles/system.css 里 .ofai-md-chunk 那段注释，一句话：
 * 长文档缩放/滚动时，绘制成本与"可见块数"成正比而不是与"总块数"成正比。
 *
 * ⚠️ 分片是**包一层**，不是重排内容：块还是那些块，顺序、样式、锚点都不变。
 *    只有一件事会变——片与片接缝处的外边距不再合并（每 24 个块一处），肉眼看不出来。
 */
function buildMarkdownBody(html) {
    const box = el('div', 'ofai-fpv-md ofai-md');
    box.innerHTML = html;
    const 块们 = [...box.childNodes];
    if (块们.length > MD_CHUNK_BLOCKS * 1.5) {
        let 片 = null;
        for (const [i, 块] of 块们.entries()) {
            if (i % MD_CHUNK_BLOCKS === 0) {
                片 = el('div', 'ofai-md-chunk');
                box.insertBefore(片, 块);
            }
            片.appendChild(块);
        }
    }
    return box;
}

/** 去掉排版/空白后比较“原文一行”和“渲染后的文字”；不改变任何显示内容。 */
function mdTextKey(s) {
    return String(s == null ? '' : s).replace(/[\s\u200b\ufeff]+/gu, '');
}

/**
 * 把 Markdown 源文件的一行变成可在渲染结果里找的纯文字线索。
 * 只去标记（标题井号、引用箭头、列表序号、粗斜体/删除线、链接外壳、行内代码、表格竖线），
 * 不把一段源码重新解释成另一套 Markdown 渲染器。对不上时调用方会退回 ?hl= 引文。
 */
function mdSourceLineNeedle(raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    if (/^(```|~~~)/.test(s)) return '';
    if (/^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(s)) return '';
    if (/^([-*_])(?:\s*\1){2,}$/.test(s)) return '';
    s = s.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
    s = s.replace(/^\s*(?:>\s*)+/, '');
    s = s.replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
    s = s.replace(/<(https?:\/\/[^>]+|mailto:[^>]+)>/g, '$1').replace(/<[^>]*>/g, '');
    s = s.replace(/`+([^`]+)`+/g, '$1');
    s = s.replace(/\\([\\`*{}\[\]()#+\-.!_>|])/g, '$1');
    s = s.replace(/(\*\*|__|~~)(.*?)\1/g, '$2');
    s = s.replace(/(^|[^\w*])\*([^*]+)\*(?![\w*])/g, '$1$2');
    s = s.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");
    if (/^\|.*\|$/.test(s)) s = s.slice(1, -1).split('|').map((x) => x.trim()).join('');
    return mdTextKey(s);
}

/**
 * 渲染刚完成、md-window 还没摘片之前，按文档顺序把源行映射到实际渲染块。
 * 同一段落被源码折成多行会映射到同一个 <p>；重复的列表项按出现顺序消耗，不会全指第一项。
 * 返回的是元素引用：长文窗口之后把元素搬到 DocumentFragment，引用仍然有效。
 */
function buildMarkdownLineIndex(box, src) {
    const blocks = [...box.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,tr')];
    const texts = blocks.map((e) => mdTextKey(e.textContent));
    const lines = String(src || '').split(/\r?\n/);
    const map = new Map();
    const lineOf = new Map();
    const usedOnBlock = new Map();
    let from = 0;
    for (let i = 0; i < lines.length; i++) {
        const key = mdSourceLineNeedle(lines[i]);
        if (!key) continue;
        let best = -1;
        let bestLen = Infinity;
        for (let j = from; j < blocks.length; j++) {
            const text = texts[j];
            if (!text || !text.includes(key)) continue;
            if (usedOnBlock.get(j) === key) continue;
            // 嵌套列表的父 <li> 也包含子项文字；取包含线索的最短块，落点才会是具体那一项。
            if (text.length < bestLen) { best = j; bestLen = text.length; }
        }
        if (best < 0) continue;
        map.set(i + 1, blocks[best]);
        if (!lineOf.has(blocks[best])) lineOf.set(blocks[best], i + 1);
        usedOnBlock.set(best, key);
        from = best;
    }
    return { blocks, texts, lines, map, lineOf };
}

function buildImageBody(rec, path, size) {
    const wrap = el('div', 'ofai-fpv-img-wrap');
    if (!rec.blob) {
        wrap.appendChild(makeNote('这个文件的字节不在本机（本机只有索引和元数据），所以预览不了；下载按钮也取不到。让文件重新上传一次，或用 library_read 读文本类文件。'));
        return wrap;
    }
    const url = URL.createObjectURL(rec.blob);
    const scroll = el('div', 'ofai-fpv-img-scroll');
    const img = el('img', 'ofai-fpv-img-fit');
    img.alt = path;
    img.src = url;
    img.onload = () => {
        const nat = img.naturalWidth || 0;
        const fit = img.naturalHeight || 0;
        const boxH = 600;
        let full = false;
        if (nat > 0 && (nat > 1200 || fit > boxH)) {
            const btn = el('button', 'ofai-header-btn', '原尺寸');
            btn.title = '按 1:1 显示（' + nat + '×' + fit + '），拖动查看';
            btn.onclick = (e) => {
                e.stopPropagation();
                full = !full;
                img.className = full ? 'ofai-fpv-img-full' : 'ofai-fpv-img-fit';
                // 外框也要跟着放开高度（见 styles.css 里那条注释：没用 :has()，靠这个类）
                scroll.classList.toggle('ofai-fpv-img-full', full);
                btn.textContent = full ? '适应窗口' : '原尺寸';
            };
            wrap.insertBefore(btn, scroll);
        }
        wrap.dataset.natural = nat + 'x' + fit;
    };
    img.onerror = () => {
        wrap.appendChild(makeNote('浏览器无法预览此图片格式。点击下载按钮查看原图。'));
    };
    scroll.appendChild(img);
    wrap.appendChild(scroll);
    wrap.appendChild(makeNote((rec.mime || '图片') + ' · ' + humanSize(size)));
    return wrap;
}

function buildBinaryBody(rec, path, size) {
    return makeNote('此文件无法预览（二进制文件 / ' + (rec.mime || '未知类型') + ' / ' + humanSize(size) + '）。'
        + '点击上方的下载按钮获取原文件。', path);
}

let built = false;
let currentPath = '';
/** 当前活着的代码视图（换内容 / 关窗时要 destroy 掉）。 */
let liveView = null;
/** 每次开预览 +1，用来作废"上一次还没画完"的异步流程。 */
let paintToken = 0;

// ── 多实例：一个文件一个实例 ────────────────────────────────────────────────
// 每个实例一份**自己的 DOM**（一层 .ofai-tab-pane，里面是它自己的 head + 内容区），
// 一次只让当前那一个显示，其余 hidden 但不销毁 —— "保活"那件事就落在这里。
// 面板本身仍然是每类一个（#ofai-file-overlay）。
//
// ⚠️ 为什么实例挂在**共用的 #ofai-file-overlay-conv 里面**，而不是每个实例一个 overlay：
//   ① 面板的定位 / 弹出 / 停靠 / 标签栏"挂在活动面板里"那一套几何只该有一份；
//   ② `select-insert.js` 读的就是 #ofai-file-overlay-conv 上那份 dataset.ofaiPath
//      （"引用预览里的内容"要指到具体文件），`#ofai-file-overlay-conv` 必须还是那个滚动容器；
//   ③ 现成的测试台也在按这两个 id 找内容区。
//   于是这一层实例包在 conv 里、`.ofai-tab-pane` 自己是滚动容器：既满足 ①②③，
//   又让每个实例各自保 scrollTop（见 overlay-tabs.js 的 restoreScrollOfActive 按实例 id 记）。
const fileInstances = new Map();   // **实例键（= 标签 id）** -> { path, key, tabId, node, head, body, doc, close }
/** 文件实例内容区的 id 序号（老 id 归"正在显示的那一份"，其余用序号）。 */
let fileBodySeq = 0;

/**
 * 文件动作现在挂在哪：电脑端挂标签栏固定槽（压在最大化/隐藏左边），
 * 手机端标签栏本来就不出现，仍挂回文件预览自己的 head。
 * 返回首选宿主；head 的动作区在电脑端视觉上已隐藏，只作为旧布局兜底。
 */
function fileActionHost() {
    if (!isMobileLayout()) {
        const bar = document.getElementById('ofai-overlay-tabbar');
        const slot = bar ? bar.querySelector('.ofai-tabbar-file-actions') : null;
        if (slot) return slot;
    }
    const overlay = document.getElementById('ofai-file-overlay');
    return overlay
        ? overlay.querySelector(':scope > .ofai-agent-overlay-panel > .ofai-agent-overlay-head > .ofai-agent-overlay-actions')
        : null;
}

/**
 * 每个文件实例自己保有一组按钮（闭包绑着它自己的下载记录、原文/预览状态、折行开关）。
 * 宿主只展示当前活动实例那一组：换文件/切标签时整组换回，不能共用“最后一次打开”的闭包。
 */
function mountFileActions(inst, host = fileActionHost()) {
    if (!host) return null;
    if (inst && inst.fileActions) host.replaceChildren(inst.fileActions);
    else host.replaceChildren();
    return host;
}

/** 跨过桌面/手机断点时，把当前文件那一组按钮搬到新宿主；同档位重复 layout 通知不搬。 */
let fileActionsOnDesktop = null;
function syncFileActionPlacement() {
    const desktop = !isMobileLayout();
    if (desktop === fileActionsOnDesktop) return;
    fileActionsOnDesktop = desktop;
    mountFileActions(instanceByPath(currentPath), fileActionHost());
}
window.addEventListener('resize', syncFileActionPlacement, { passive: true });

/** 按实例键（= 标签 id）拿实例。 */
function instanceByKey(key) {
    return fileInstances.get(String(key || '')) || null;
}

/**
 * 按**文件路径**找实例。
 * 为什么还要这一路：预览态下"替换"是"同一条标签换内容"，那条标签的 id 是**旧路径**的，
 * 所以 path→实例 不是一一对应。这里按实例自己记的 `path` 字段找，供产品侧
 * "打开同一个文件不要重画"那条路使用（同一时刻最多一条标签指向某个路径）。
 */
function instanceByPath(path) {
    const p = String(path || '');
    let hit = null;
    fileInstances.forEach((inst) => { if (!hit && inst.path === p) hit = inst; });
    return hit;
}

/** 卸掉一个实例（按实例键）：视图这一侧只删记录，DOM 与代码视图由实例仓库收。 */
function dropFileInstanceKey(key) {
    const k = String(key || '');
    const inst = fileInstances.get(k);
    if (!inst) return;
    fileInstances.delete(k);
    if (inst.doc) { try { inst.doc.destroy(); } catch { /* 忽略 */ } }
    inst.doc = null;
    if (liveView === inst.doc) liveView = null;
    if (inst.fileActions && inst.fileActions.parentNode) inst.fileActions.remove();
}

/** 卸掉一个实例（按文件路径找它那一个；找不到就当没有）。 */
function dropFileInstance(path) {
    const inst = instanceByPath(path);
    if (inst) dropFileInstanceKey(inst.key);
}

/** 把每一份还活着的代码视图收掉（手机端互斥整块关掉时走它；DOM 由仓库随后摘）。 */
function dropAllViews() {
    dropView();
    fileInstances.forEach((inst) => {
        if (inst.doc) { try { inst.doc.destroy(); } catch { /* 忽略 */ } }
        inst.doc = null;
    });
}

/** 把这个实例的内容区找出来（节点自己身上找，绝不按 id 找 —— 后续实例的 id 是序号生成的）。 */
function bodyOfFileInstance(node) {
    return node ? node.querySelector('.ofai-file-preview-body') : null;
}

/**
 * 把老 id `ofai-file-overlay-conv` **挪到正在显示的那一个实例**的内容区上。
 *
 * 为什么不是"只有第一个实例拿老 id"：标签是可以被替换/关闭的，第一个实例可能早就被卸载了，
 * 那时老 id 跟着它一起消失 —— 而 `select-insert.js` 是**按这个 id** 去读
 * `dataset.ofaiPath`（"引用预览里的内容"要指到哪个文件）的。让老 id **始终落在可见的那一份**
 * 上，读到的才是用户正看着的那个文件；同一时刻也永远只有一个元素带这个 id
 *（同 id 出现两次时 `getElementById` 会认错那一个）。
 *
 * 只挂在 layout-sync 的出口上：那是"谁该显示"刚刚被算完的唯一时刻，
 * 切换标签 / 打开文件 / 关掉面板都会走到它 —— 老 id 因此永远不会落在隐藏的那一份上。
 */
function claimLegacyBodyId() {
    const overlay = document.getElementById('ofai-file-overlay');
    if (!overlay) return;
    const pane = overlay.querySelector('.ofai-tab-pane:not([hidden])');
    if (!pane) return;
    const inst = instanceByKey(pane.dataset.ofaiPaneId);
    if (!inst || !inst.body) return;
    // dataset.ofaiPath 也要跟着走：`select-insert.js` 是按**老 id** 找到这个元素、
    // 再读它身上那份路径的（"引用预览里的内容"要指到哪个文件全靠它）。
    inst.body.dataset.ofaiPath = inst.path;
    if (inst.body.id === 'ofai-file-overlay-conv') return;
    // ⚠️ 这里**不许**先去动别的实例的 id：那一步会在"把老 id 从旧的那一份身上摘掉"的瞬间
    // 撞上 `getElementById` 仍然返回**第一个**带该 id 的元素这件事（实测就踩到了：
    // 摘掉旧的那一份时，`document.getElementById('ofai-file-overlay-conv')` 读到的还是它，
    // 于是 dataset 写串、同一时刻五个内容区都挂着老 id）。
    // 做法改成：给目标一个**全局唯一**的临时 id，再按"谁现在挂着老 id 且不是我"扫一遍摘掉。
    const mine = 'ofai-fp-claim-' + (++fileBodySeq);
    inst.body.id = mine;
    document.querySelectorAll('[id="ofai-file-overlay-conv"]').forEach((el) => {
        if (el === inst.body) return;
        el.id = 'ofai-file-overlay-conv-' + (++fileBodySeq);
    });
    inst.body.id = 'ofai-file-overlay-conv';
}

/**
 * 造一个文件实例（只造一次；之后由实例仓库按 LRU 保活 / 卸载）。
 *
 * DOM 形状：一层 `.ofai-tab-pane`（**它就是这一实例的滚动容器**，见 styles.css），
 * 里面是完整的一块：head（标题 / 元信息 / 动作区）+ 内容区。
 * 为什么 head 也放进实例里：标题、mime、以及那一排按钮（原文/预览、自动换行、下载、叉）
 * 全是**跟着这一份内容**的；共用一条 head 的话，两个实例会互相改对方的按钮和标题。
 *
 * 返回节点交给实例仓库挂；`onClose` 由调用方回填（仓库卸载时调它收视图资源）。
 */
function buildFileInstance(conv, path, instKey) {
    const node = document.createElement('div');
    node.className = 'ofai-tab-pane';
    // paneId = **实例键（标签 id）**：claimLegacyBodyId 与"谁在显示"都按它认门。
    node.dataset.ofaiPaneId = String(instKey);
    node.dataset.ofaiPaneKind = 'file';
    // ⚠️ 文件实例**只有内容区这一层、不带自己的 head** —— 这是**故意的**：
    //   · 标题 / mime / 那一排按钮（原文·预览、自动换行、下载、叉）仍然放在面板**共用**的
    //     那条 head 里（mountOverlayShell 造出来的），切换文件时把那条 head 刷成当前这一份；
    //   · 实例里再放一条 head 会把内容区从面板顶边往下挤一截 —— 标签栏"把内容区挤下去
    //     整整一行"那条几何判据（测试台 ㉔A8b，量的是 内容区 top == 标签栏 bottom）当场就红，
    //     而且那截距离不是固定的（它随按钮换行/字号变），根本稳不住。
    // 为什么子 agent 那一侧反而必须每实例一条 head：它同时保活多个 handle，切到谁就得看谁的
    // 标题与动作区。文件这一侧同一刻只有一个是当前的，共用一条就够。
    const body = document.createElement('div');
    // 老 id 不在这里发：它归"**正在显示**的那一份"（见 claimLegacyBodyId），
    // 因为标签会被替换/关闭，第一个实例未必还在。这里先给一个序号 id。
    body.id = 'ofai-file-overlay-conv-' + (++fileBodySeq);
    body.className = 'ofai-conv ofai-file-preview-body';
    body.dataset.ofaiPath = path;
    node.appendChild(body);
    conv.appendChild(node);
    const inst = {
        path: String(path || ''), key: String(instKey), tabId: String(instKey),
        node, head: null, body,
        doc: null, close: null,
    };
    fileInstances.set(String(instKey), inst);
    // ⚠️ 返回的是**视图自己表里那一份实例对象**（不是裸节点）：仓库和视图必须拿着
    // 同一个引用，否则"谁还活着"两边会对不上（见 overlay-tabs.js 里 acquireInstance 的注释）。
    return inst;
}

function dropView() {
    if (!liveView) return;
    try { liveView.destroy(); } catch { /* 忽略 */ }
    liveView = null;
}

// ── 手机/模态下"预览窗必须铺到输入框上面"────────────────────────────────
//
// ── 为什么需要这段（用户报的"预览窗高度不完全，下面漏出一条文件列表"）──
// 预览浮层的包含块是 `.ofai-conv-host`（overlay-shell 停靠时把它挂进那个 host），
// 而 host 的高度是 flex 算出来的：文件面板一在流里占高（手机端展开时它比折叠状态高
// 一条标题栏），host 就矮一截，浮层的下边界于是**停在文件列表中间上方**，
// 底下那条文件列表行就露出来了。屏幕上看到的就是"预览窗没铺满"。
// 修法：模态/铺满档下，把浮层的下边界**直接钉到输入区的上边**（实测矩形，不是猜的）。
// 这样"预览窗矩形 ⊇ 文件面板矩形"是算出来的，而不是碰巧成立 ——
// 文件面板那边的几何（谁高、谁全屏）由 files.js 负责，这里只对齐自己的下边界，互不干涉。
function inputAreaEl() {
    const sb = $('ofai-sidebar');
    if (!sb) return null;
    return sb.querySelector(':scope > .ofai-input-area');
}

/**
 * 把预览浮层的下边界对齐到输入区顶边。
 *
 * 为什么只在"模态/铺满"档这么干：
 *   · 挺开态（电脑端弹出到侧栏左边）下浮层是 fixed 定位的独立窗，不该被这条改；
 *   · 手机端（body.ofai-filecol-narrow 或窄屏）浮层是铺满屏幕的模态，
 *     这时它必须盖住文件列表、且不压住输入框 —— 正是这条要保证的。
 * 为什么用 max(host.top + 80)：万一拿不到输入区（测试台/别的布局），
 * 也不能把浮层压成负高或 0 高 —— 宁可保持原样。
 * 不写 style.right/bottom：overlay-shell 的弹出态用的是 left/width，两边不打架。
 */
let lastCoverSig = '';
function alignPreviewHeight() {
    const overlay = $('ofai-file-overlay');
    if (!overlay || !overlay.isConnected) return;
    if (overlay.classList.contains('ofai-agent-overlay-popout')) return;   // 挺开态不归这里管
    /* 停靠在翻页容器第三页时不归这里管：那一页是 100vw×100dvh 的整屏，
     * 壳是 inset:0 铺满的，"对准输入区上边"这套算法是给"盖在对话流上"的模态写的，
     * 在这一页上算出来的高度只会比页矮一截（下面漏出 pager 的底色）。 */
    if (overlay.parentElement && overlay.parentElement.id === 'ofai-fd-pv') {
        if (overlay.style.height) overlay.style.height = '';
        lastCoverSig = '';
        return;
    }
    const host = overlay.parentElement;
    const input = inputAreaEl();
    if (!host || !input) return;
    const narrow = document.body.classList.contains('ofai-filecol-narrow')
        || overlay.classList.contains('ofai-fpv-modal')
        || (window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
    if (!narrow) { overlay.style.height = ''; lastCoverSig = ''; return; }
    const overlayRect = overlay.getBoundingClientRect();
    const inRect = input.getBoundingClientRect();
    // 输入区可能被隐藏（display:none → 高度 0 且 top 落在 0）
    if (!inRect.height || !overlayRect.height) { overlay.style.height = ''; lastCoverSig = ''; return; }
    // 下边界 = 输入区上边 - 一点缝（跟文件覆盖层的 COVER_GAP 一个观感）。
    // ⚠️ 必须以**浮层自己的矩形**为基准算高度，不能用它的父容器（.ofai-conv-host）：
    // 浮层在停靠态是 absolute + inset:0 贴在 host 上，但 host 的底边和输入区的顶边之间
    // 还可能有别的东西（日志面板那一类的兄弟），实测差 14px；用 host 算出来的高度会短一截，
    // 手机截图里"下面漏出一条"就是这么来的。
    const coverH = Math.max(80, Math.round(inRect.top - overlayRect.top - 4));
    const sig = coverH + '|' + Math.round(overlayRect.width) + '|' + Math.round(inRect.top);
    if (sig === lastCoverSig) return;
    lastCoverSig = sig;
    overlay.style.height = coverH + 'px';
}

/** 监听"输入区/会话区被挪动"这件事，重新对齐一次。 */
let coverRO = null;
function bindCoverWatch() {
    if (typeof ResizeObserver !== 'function') return;
    if (!coverRO) coverRO = new ResizeObserver(() => scheduleAlign());
    const sb = $('ofai-sidebar');
    const input = inputAreaEl();
    const host = $('ofai-conv-host');
    try {
        coverRO.disconnect();
        if (input) coverRO.observe(input);
        if (host) coverRO.observe(host);
        if (sb) coverRO.observe(sb);
    } catch { /* ignore */ }
}
let alignRaf = 0;
function scheduleAlign() {
    if (alignRaf) return;
    alignRaf = requestAnimationFrame(() => { alignRaf = 0; alignPreviewHeight(); });
}
if (typeof window !== 'undefined') {
    window.addEventListener('resize', scheduleAlign);
    try {
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', scheduleAlign);
            window.visualViewport.addEventListener('scroll', scheduleAlign);
        }
    } catch { /* ignore */ }
}

/**
 * 手机端预览壳停靠在哪。
 *
 * 电脑端是 `.ofai-conv-host`（跟子 agent 面板同一个挂载点，浮窗/停靠那套几何都认它）；
 * 手机端改停到翻页容器的**第三页**（`#ofai-fd-pv`，在文件列表右边）——
 * 用户口径：「把文件预览页整个放在文件列表的右面」，不是盖在对话流上面的模态框。
 *
 * 为什么要做成函数（overlay-shell 的 hostId 支持函数）：转屏、改窗口宽度会改变
 * "现在算不算手机布局"，停靠点得跟着变，不能在注册那一刻定死。
 */
function previewHost() {
    if (isMobileLayout()) {
        const pv = ensurePreviewPage();
        if (pv) return pv;
    }
    return ensureOverlayHost('ofai-conv-host');
}

function ensureShell() {
    if (built && $('ofai-file-overlay')) return;
    /* 手机端先建第三页：建壳的**那一刻**停靠点就得是它，否则第一帧会在
     * .ofai-conv-host 里画一遍（那一遍是白的，闪一下才挪过来）。 */
    if (isMobileLayout()) { try { ensurePreviewPage(); } catch { /* 建不出来就退回 conv-host */ } }
    const host = isMobileLayout()
        ? (document.getElementById('ofai-fd-pv') || ensureOverlayHost('ofai-conv-host'))
        : ensureOverlayHost('ofai-conv-host');
    if (!host) return;
    const shell = mountOverlayShell({
        id: 'ofai-file-overlay',
        kind: 'file',
        host,
        // 点遮罩 = 关掉整块面板（跟面板右上那个叉同一个语义）。
        // 这里只分发；"关整个面板"这件事只有标签层一份实现（标签自己的叉才只关一个）。
        onScrim: () => requestOverlayClose('file'),
        // Esc 回调：关掉文件预览这一块。
        // "是不是当前那一个"的判断**不在这里** —— Esc 收成标签层那一处监听之后，
        // 只有"当前视图"的回调会被调到；再挂一个 isTabActive('file', fileTabId(currentPath))
        // 的守卫，在标签 id 对不上时会把它变成空操作（面板显示着却关不掉）。
        onEscape: () => {
            if (!OFAI.filePreviewOpen) return;
            closeFilePreview();
        },
    });
    // 电脑端浮起时接「非模态浮动窗」：可拖组头移动 / 八向缩放 / 双击最大化，不铺遮罩、不拦窗外点击。
    // 几何存 OFAI.settings.floatGeom.file。窄屏与 popout / dock 态由 float-window 自己摘干净。
    attachFloatWindow(shell.overlay, 'file');
    // 共用壳里那个 conv 就是**所有实例的容器**：给它一个稳定的 id，实例都按这个 id 找挂载点。
    // ⚠️ 不能按类名 `.ofai-file-preview-body` 找：那个类打在每个**实例**的内容区上（只有一份
    // 排版语义），共用容器再带一份的话"按类名找内容区"会一下子找到两个 ——
    // 实测就是这样：`conv` 拿到了别的元素、新实例根本没被造出来，文件标签都开不出来。
    shell.body.id = 'ofai-file-common-conv';
    // 同 agent-panel：护盾挂 overlay 自己，弹到侧栏左边（变成 body 的子节点）时也盖得住。
    mountInputShield(shell.overlay);
    registerOverlayLayout({
        overlay: shell.overlay,
        // "这一块现在该不该显示"：选中了文件那一条标签、且没被减号藏起来
        isOpen: () => overlayViewIsShown('file'),
        // 手机端停到翻页容器第三页，电脑端照旧停进会话区（见 previewHost）
        hostId: previewHost,
        // ⚠️ 不传 scrollSel：滚动位置归每个实例自己的 bodyEl（按实例 id 记，
        // 见 overlay-tabs.js 的 restoreScrollOfActive）。传一个全局选择器会在
        // 弹出/停靠搬动时把**别的**实例的 scrollTop 读出来写回去。
        //
        // 能不能浮起来是"活的"：默认停靠（挨着文件列那一列最自然），拖标签出栏或组操作
        // 可把它浮成可移动窗口；与子 agent 的模态浮窗不同，文件是阅读辅助窗，必须非模态。
        modelessWhen: () => OFAI.floatGroups?.file === true,
    });
    // 文件预览注册成"一个视图"。⚠️ 多实例：allowMultiTab() 恒真 ⇒ 一个文件一条标签，
    // 预览态下"打开别的文件"仍然是**替换标签**（那是 planTabOpen 的语义），
    // 但被替换掉的那个文件**内容仍然活着**（实例仓库按 LRU 保活，见 KEEP_ALIVE_MAX）。
    registerOverlayTab({
        kind: 'file',
        label: '文件',
        isOpen: () => !!OFAI.filePreviewOpen,
        openRequested: () => !!OFAI.filePreviewOpen,
        // ref 是标签层传回来的文件路径；实例还在 ⇒ 走 openFilePreview 里那条"直接显示"的快路
        open: (ref) => { if (ref) openFilePreview(ref, { reuse: true }); },
        // 实例已经被卸载之后再点它那条标签 ⇒ 重新加载（用户口径："点了就重新加载"）
        reopen: (ref) => { if (ref) openFilePreview(ref); },
        bodyEl: (id) => {
            const inst = instanceByKey(id);
            // ⚠️ 给的是**实例的内容区**（不是外层 .ofai-tab-pane）："选中预览里的第几行"
            // 那条链（select-insert.js 的 lineRangeOf）是从这个元素往下找 .ofai-fpv-line 的，
            // 而带行号的那个容器是内容区的孩子。给外层的 pane 也能找到，但那是多一层壳；
            // 更要紧的是**滚动容器语义**：内容区与 pane 两层都是 .ofai-conv（overflow-y:auto），
            // 拿内容区记账就等于拿老单例时代那个元素记账（行为一个字没变）。
            return inst ? inst.body : null;
        },
        // 标签自己的叉：卸掉**这一个**实例（代码视图 / 监听 / DOM 全清），别的不受影响
        closeInstance: (id) => destroyInstance('file', id),
        close: () => closeFilePreview(),
        // 手机端"同时只开一个"：被别的面板挤掉时走这里
        forceStop: () => { OFAI.filePreviewOpen = false; dropAllViews(); closeAllInstances('file'); },
        // 标签层判"这条标签要不要画成快捷方式"就靠它
        hasInstance: (id) => isInstanceAlive('file', id),
        // 每次"谁该显示"定下来之后，把老 id 挪到**现在可见的那一份**内容区上
        //（见 claimLegacyBodyId；标签层只管在对的时刻叫一声，不知道这个 id 是干什么用的）
        syncRefs: () => claimLegacyBodyId(),
        allowMultiTab: () => true,
        extraAliveIds: () => aliveInstanceIds('file'),
    });
    bindCoverWatch();
    /* 预览页往右划的"返回"由 file-drawer 的手势调回来（它不认识预览壳怎么收）。
     * 注册在壳建好之后：这时壳已经登记成标签层的一个视图，"关这一块"的整条链都在了。 */
    /* 注意：这里必须走 requestOverlayClose，不能直接 closeFilePreview()。
     * 面板"显示不显示"的判据在标签层（activeTabId === 这一块的那条标签），
     * 直接关内容只是把内容关了，标签还挂着 → 壳照样亮着（实测就是这样：
     * 页面翻回列表了，壳还盖在第三页上）。面板的叉 / 点遮罩走的就是这条。 */
    setPreviewBackHandler(() => { if (OFAI.filePreviewOpen) requestOverlayClose('file'); });
    built = true;
}

/** 文件那一类标签的 id 口径（只有这一处拼）。 */
function fileTabId(path) {
    return 'file:' + String(path || '');
}

/**
 * 标签上写什么：**文件名**（第二行给完整路径）。
 * 只写文件名是有意的 —— 标签栏一条就那么宽，路径会把有用的那截挤掉；
 * 完整路径放在 title 里，悬停能看到，也不会出现两个同名标签分不清（点一下就知道）。
 */
function tabLabelOf(path) {
    const full = String(path || '');
    return full.split('/').pop() || full;
}

/** 属性选择器里要用的转义（路径里可能有引号 / 反斜杠）。 */
function cssEscapeAttr(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}

/**
 * 把当前文件**下载到本机**（预览工具条那颗下载按钮）。
 *
 * 行为一直是"点一下直接存盘"—— 名字原本叫 openFileInTab，看着像"开新标签页"，
 * 但 <a download> 一旦成立，target 就不参与导航（实测见 一次性/验download覆盖target.mjs：
 * 带不带 target="_blank" 都是直接下载、都不开新标签页）。改名只是让名字和行为对上。
 *
 * 真正补上的是收尾（原来这几件事都没做）：
 *   · 锚点挂进文档再点 —— 游离节点的合成 click 在部分浏览器上会被忽略；
 *   · 点完 remove()，不在 DOM 里留一堆隐形 <a>；
 *   · 10 秒后 revokeObjectURL —— 不撤的话每点一次就在内存里留一份完整文件的副本。
 * 文件名取原路径最后一段，扩展名跟着原名走，不会被改成 .txt。
 */
function downloadFileToDisk(rec, path) {
    let blob = rec && rec.blob;
    if (!blob && rec && typeof rec.text === 'string') blob = new Blob([rec.text], { type: rec.mime || 'text/plain' });
    if (!blob) {
        toast('error', '这个文件的字节不在本机（只有索引），下载不了。');
        return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = String(path).split('/').pop() || 'file';
    a.dataset.ofaiLocal = '1';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * 关掉整块文件预览面板（面板右上那个叉 / 点遮罩 / Esc / 标签被关光时都走它）。
 * ⚠️ 它**不**动标签：标签的增删由标签层管（标签自己的叉只关那一个）。
 * 这里做的是"把这一块内容收起来"，DOM 留着不销毁 —— 下次打开立刻能显示。
 */
/**
 * 把一个实例认成"当前那一份"。
 * `currentPath` 是模块级的产品状态（别的入口靠它知道现在看的是哪个文件），
 * 每个实例自己那份 `dataset.ofaiPath` 写在**它自己**的内容区上。
 * ⚠️ 老 id `#ofai-file-overlay-conv` 上那份 dataset 由 claimLegacyBodyId 负责跟着可见实例走，
 * 这里**绝不**去写它 —— 那会让"老 id 到底指向哪一份"和多实例的可见性对不上
 *（实测：每一次打开文件都把 dataset 写到一个固定的老 id 元素上，越开越乱）。
 */
function markActiveFileInstance(inst) {
    if (!inst) return;
    currentPath = inst.path;
    if (inst.body) inst.body.dataset.ofaiPath = inst.path;
    // 从另一条标签切回来时，落点 API 也要跟着当前实例走；否则跳转仍会命令上一个文件的视图滚动。
    if (inst.doc) liveView = inst.doc;
}

/**
 * 打一枪之后看它还是不是"当前有效的那一枪"。
 * 为什么不是直接比 paintToken：切到别的文件时 token 会 +1，那是**正常**的
 * （上一次还没画完的流程该作废），但 token 变了不代表这一次也该放弃。
 * 所以判据是"捕获的 token 还在不在有效集合里" + "这个实例还在不在"。
 */
function invalidatePaint() {
    paintToken++;                 // 让还没画完的大文件流程作废
    livePaintTokens.add(paintToken);
    if (livePaintTokens.size > 8) {
        const first = livePaintTokens.values().next().value;
        livePaintTokens.delete(first);
    }
}
function paintIsLive(token) {
    return livePaintTokens.has(token) && !!instanceByPath(currentPath);
}
const livePaintTokens = new Set();

/**
 * 关掉整块文件预览面板（面板右上那个叉 / 点遮罩 / Esc / 标签被关光时都走它）。
 * ⚠️ 它**不**动标签：标签的增删由标签层管（标签自己的叉只关那一个）。
 * 多实例之后它的语义是"把这一块面板收起来" + 让还没画完的流程作废；
 * **实例**要不要卸载由标签层决定（标签关光 / LRU 超限 / 手机端互斥那几条路）——
 * 面板的叉本身不删实例，"下次打开立刻能显示"这件事就是靠实例还在。
 */
export function closeFilePreview() {
    OFAI.filePreviewOpen = false;
    invalidatePaint();            // 让还没画完的大文件流程作废
    // ⚠️ 这里**不再** dropView()：那会把**所有**活着的实例的代码视图一起销毁，
    // 于是"关掉面板再打开"变成重新渲染一遍（用户要的"不卸载"就没了）。
    // 面板只是收起来；实例的销毁只有三条路：标签自己的叉 / LRU 超限 / 手机端互斥。
    const overlay = $('ofai-file-overlay');
    if (overlay) overlay.style.height = '';
    lastCoverSig = '';
    const hide = () => {
        syncOverlayLayouts();
        // 关掉预览窗 = 关掉一块酒保面板：光标还给酒馆那边（手机不还，免得软键盘弹出来）
        restoreTavernFocusIfDesktop();
    };
    /* 手机端：预览是翻页容器第三页，"关掉"= 往右翻回文件列表。
     * ⚠️ 必须先翻、翻完再收壳。反过来（先 sync 隐藏）会在 240ms 的滑动过程里
     * 给用户看一页空白 —— 手机上那看起来像"页面闪没了"。 */
    if (isMobileLayout() && onPreviewPage()) {
        closePreviewPage({ onDone: hide });
        return;
    }
    hide();
}

/**
 * 手机端：预览一开/一换就翻到第三页（用户口径：预览页整个在文件列表右边）。
 *
 * 放在每次 `syncOverlayLayouts()` 之后调：那一步才把壳标成可见、并把它停靠进第三页，
 * 早一拍翻过去会翻到一页还没长出壳的空白。已经在第三页时它是空跑（goPage 从当前位置算，
 * 目标相同就直接摆位，不放动画）—— 所以"在列表里连点两个文件"不会来回闪。
 */
function flipToPreviewPage() {
    if (!isMobileLayout() || !OFAI.filePreviewOpen) return;
    try {
        openPreviewPage();
    } catch { /* 翻页失败不该让预览开不出来 */ }
}

/**
 * 打开文件预览（悬浮窗）。
 * opts.forceMode: 'preview' | 'source' —— 给 .md 的"预览 / 原文"开关用。
 *
 * 标签语义（用户口径）：
 *   · 当前标签是预览态（标题斜体、没固定）时打开**另一个**文件 ⇒ **替换**当前标签（标签数不变）；
 *   · 当前标签点了「固定」之后再打开别的文件 ⇒ **新开**一个未固定的预览标签（标签数 +1）；
 *     固定只保护那一条旧标签，新开的标签有自己的固定状态，不会继承；
 *   · 打开的就是当前这个文件 ⇒ 什么都不重做，直接把它切回当前（滚动位置还在）。
 *
 * 多实例语义（本轮）：**标签被替换掉的那个文件，它的内容仍然活着**（实例仓库按 LRU 保活，
 * 最多 KEEP_ALIVE_MAX 个）；已经活着的实例切回来时**一行都不重画**。
 */
export async function openFilePreview(path, opts = {}) {
    ensureShell();
    const overlay = $('ofai-file-overlay');
    if (!overlay) return;
    // 共用容器（所有实例都挂在它里面）——按 id 找，别按类名找（那个类归实例的内容区）
    const conv = document.getElementById('ofai-file-common-conv');
    if (!conv) return;

    // ① 先定"这一枪打在哪个标签上"，再动 DOM —— 顺序反了的话，
    //    "切回同一个文件的标签"会被当成新打开，内容白白重画一遍。
    const instId = fileTabId(path);
    // 老路径（替换时要把它的实例收掉 —— 那条标签已经改指新文件了，再留着它没人能用）
    const oldPath = currentPath;
    // 预览态的**替换**：这一枪不新开标签，而是把**当前那一条**标签接手过来
    //（标签 id 不变，只是 ref 与内容换成新文件）。"实例键 == 标签 id"是恒等式，
    // 所以实例自然就挂在**接手过来的那条标签 id** 上。
    // 把这次要打开的标签 id 一起交给规划：目标在后台已经开着（可能还固定着）时只切回它，
    // 不能把当前未固定预览当作替换目标、误收它的实例。只有当前预览位上的文件才可被替换。
    const wasReplacing = planTabOpen('file', instId).replace;
    const prevTabId = wasReplacing ? String(overlayTabActiveId() || '') : '';
    const isReopen = !!$('ofai-overlay-tabbar')
        && !!document.querySelector('#ofai-overlay-tabbar .ofai-tab[data-ofai-tab-id="'
            + cssEscapeAttr(prevTabId || instId) + '"]');
    // 打这一枪之前，文件那一块**本来就是当前显示的**吗？（= 点的是同一个文件、没换标签）
    const wasCurrent = OFAI.filePreviewOpen && overlayViewIsShown('file')
        && currentPath === path;
    // 这一枪落在哪条标签上：替换 ⇒ **那一条标签的 id 不变**（它只是换了内容与 ref），
    // 否则就是新路径自己的那一条。id 一律给 instId，剩下的交给 openTab 的 replace 语义。
    // ⚠️ plan.id 已经是**完整的标签 id**（形如 file:<path>），别再套一次 fileTabId。
    const tabId = openTab('file', {
        id: instId,
        label: tabLabelOf(path),
        replace: wasReplacing,
        setRef: path,
    });
    // 实例键 == 标签 id（恒等式）
    const instKey = tabId;
    // ⚠️ 替换时那条标签的 id 没变（还叫旧路径），但 ref 指向新文件；老路径那份实例
    // 再也不会被这条标签用到（用户口径：预览态替换就是"这一条标签换了内容"），收掉它，
    // 不然它会一直占着保活名额、而且"文件路径 → 实例"那张表里留着一条对不上的记录。
    if (wasReplacing && prevTabId && prevTabId !== instId) dropFileInstance(oldPath);
    // 手机端：打开文件就收起子 agent 面板（用户口径"同时只开一个"）。
    // ⚠️ 必须排在 openTab 之后：openTab 会清掉"隐藏"标志，而它的 syncTabBar 顺带
    //    会把当前视图（文件）显示出来；挪到前面就会被后面那次同步又压回去。
    collapseOtherKinds('file');
    showOverlayTabs('file');

    OFAI.filePreviewOpen = true;

    // ── 跳转带进来的行号 / 引文：把"正文说的那一行"送到眼前 ──────────────────
    // 以前 line / hl 收下就丢了（用户点"第 37 行"，看到的是第 1 行）。
    // 定义成闭包，**两条路都要调**：新画一份、以及"这个文件本来就开着"的快路 ——
    // 快路一行都不重画，退回去之前不落点的话，用户看到的是上一次的位置（实测：
    // 连点"第 37 行"→"写着 XX 的那处"，第二下屏幕上还是第 37 行那一带）。
    const 落点行号 = async () => {
        if (!opts || (!opts.line && !opts.hl)) return false;
        const 行号 = Number(opts.line) || 0;
        const 试 = () => {
            const v = liveView;
            if (!v) return false;
            if (行号 && typeof v.滚到行 === 'function') {
                const r = v.滚到行(行号);
                if (r && r.找到) return true;
            }
            if (opts.hl && typeof v.滚到文字 === 'function') return !!v.滚到文字(opts.hl).找到;
            return false;
        };
        if (试()) return true;
        await new Promise((r) => requestAnimationFrame(r));
        return 试();
    };

    // ② 实例：活着就复用（一行都不重画，只把它显示出来 + 还原滚动位置）；
    //    没有就现造一个（挂进共用的 conv，`.ofai-tab-pane` 就是它自己的滚动容器）。
    // ⚠️ 实例键就是**标签 id**（file:<path>）：替换语义下改的正是这一条标签的 id，
    // 两边必须用同一个键，否则"点标签切回来"会找不到自己那一份实例。
    const existedInst = instanceByKey(instKey);
    const inst = acquireInstance('file', instKey, {
        create: () => buildFileInstance(conv, path, instKey),
        bodyEl: () => { const i = instanceByKey(instKey); return i ? i.node : null; },
        close: () => dropFileInstanceKey(instKey),
    });
    // acquireInstance 复用一个已死的实例不可能（死了就从表里删了），但 create 有可能失败
    if (!inst || !inst.node) return;
    // 实例自己不带 head（理由见 buildFileInstance）。标题/副标题仍在共用 head 里同步，手机端也显示它；
    // 电脑端那条 head 隐藏，下载/原文·预览/自动换行改挂标签栏固定槽，按钮组按实例保活、只展示活动那组。
    const head = overlay.querySelector(':scope > .ofai-agent-overlay-panel > .ofai-agent-overlay-head');
    const title = head ? head.querySelector('.ofai-agent-overlay-title') : null;
    const meta = head ? head.querySelector('.ofai-agent-overlay-meta') : null;
    const headActions = head ? head.querySelector('.ofai-agent-overlay-actions') : null;
    const actions = fileActionHost();
    if (!headActions || !actions) return;
    fileActionsOnDesktop = !isMobileLayout();

    // ③ "点标签切回来"（opts.reuse）⇒ 一行都不重画。这就是这一轮"不卸载"的落点：
    //    内容、滚动位置、代码视图全都原样在，切回来立刻就有。
    //    ⚠️ 判据为什么是这三条：
    //      · `opts.reuse` —— **只有标签层点标签那一路会传它**（view.open(ref)）。
    //        产品自己再调一次 openFilePreview("同一个文件…") 是"刷新这一份预览"，
    //        不带它，所以照旧整块重画 —— harness_files ② 那条"再打开同一个 app.js、
    //        高亮结果变了"整段依赖这件事，漏了就红。
    //      · 实例还在（existedInst）而且**内容已经画出来了**（body 里有东西）。
    //        只有"加载中…"占位符的时候不算 —— 那说明上一次还没画完，该继续画。
    //      · 不再看"打开之前它是不是当前显示的那一块"：点标签切回来时它本来就不是当前的
    //        （当前是另一条标签），拿它当判据会把每次切换都判成"要重画"，
    //        用户要的"切回来立刻就有"就没了。
    const hasContent = !!(existedInst && inst.body && inst.body.childElementCount > 0);
    if (hasContent && isReopen && opts && opts.reuse && !globalThis.__ofaiTabNoReuse) {
        const body = inst.body;
        // ⚠️ 快路也要把**头**刷一次：这条标签换了内容时（预览态替换），标题与按钮必须跟着换，
        // 否则切回来看到的是上一个文件的标题（按钮倒是对的，因为它们是这一份实例自己建的）。
        // 这里**只刷文字**，不碰 dataset（dataset 归 claimLegacyBodyId，见那里的注释）。
        const t = String(path).split('/').pop() || path;
        if (title) title.textContent = t;
        if (meta && inst.metaText) meta.textContent = inst.metaText;
        markActiveFileInstance(inst);
        mountFileActions(inst, actions);
        syncOverlayLayouts();
        flipToPreviewPage();
        claimLegacyBodyId();     // 老 id 跟着"当前显示的版本"走（layout sync 已经算完了）
        syncTabBar();
        // 有定位目标时不让“切回标签的旧滚动位置”在下一拍盖掉刚落好的行。
        if (!(opts && (opts.line || opts.hl))) afterShowRestore();
        scheduleAlign();
        // 快路也要落点：这条标签本来就开着，但这一次是"跳到第 37 行"进来的
        await 落点行号();
        return;
    }

    invalidatePaint();
    const myToken = paintToken;
    markActiveFileInstance(inst);
    inst.doc = null;
    // 先把上一份内容清掉，并且**在读文件之前**就把「加载中…」摆到窗口中央：
    // MB 级文件光从 IndexedDB 读出来就要一会儿，读的期间窗口不该是空的。
    inst.body.innerHTML = '';
    mountFileActions(null, actions);
    inst.body.appendChild(el('div', 'ofai-fpv-loading', '加载中…'));
    // 换了文件（新标签或替换掉的旧标签）⇒ 滚动回顶部，别停在上一份的位置
    inst.node.scrollTop = 0;
    inst.node.dataset.ofaiTabScroll = '0';
    syncOverlayLayouts();
    flipToPreviewPage();
    // 上一步的 syncOverlayLayouts 才把这一个实例标成"该显示"（其余 hidden），
    // 所以老 id 的交接放在它后面 —— 放前面会交给上一个还可见的实例。
    claimLegacyBodyId();
    syncTabBar();
    scheduleAlign();

    const rec = await readWorkspaceFile(OFAI.currentWorkspaceId, path);
    if (!paintIsLive(myToken)) return;

    const size = byteSizeOf(rec);
    // 记下这一份的副标题文字，供"点标签切回来"那条快路重刷头用（它不重读文件）
    inst.sizeText = humanSize(size);
    const metaText = (rec && rec.mime ? rec.mime + ' · ' : '') + inst.sizeText + (rec ? '' : ' · 未找到');
    inst.metaText = metaText;
    if (title) title.textContent = String(path).split('/').pop() || path;
    if (meta) meta.textContent = metaText;
    setTabTitle('file', tabId, tabLabelOf(path));

    // 这一组只属于当前文件实例：桌面挂标签栏、手机挂回 head；切标签时整组换回，
    // 下载拿到的仍是这份文件的记录，原文/预览与折行闭包也只作用于这份视图。
    const fileActionsGroup = el('div', 'ofai-file-actions');
    inst.fileActions = fileActionsGroup;
    // 图标按钮：这一颗是**下载**（不是"在新标签页打开"—— 那对 text/* 只会内联开一个标签页）
    const openBtn = el('button', 'ofai-header-btn ofai-icon-btn ofai-tabbar-btn');
    openBtn.innerHTML = iconSvg('download', 15);
    openBtn.title = '下载到本机';
    openBtn.setAttribute('aria-label', '下载这个文件到本机');
    openBtn.onclick = (e) => { e.stopPropagation(); if (rec) downloadFileToDisk(rec, path); };
    fileActionsGroup.appendChild(openBtn);

    // 整个面板的叉仍保留在手机端（手机没有标签栏可关）；电脑端只留标签上的叉，
    // 不再在下面重复一整行文件名/类型/大小和叉号。桌面样式把这一颗也会藏掉。
    const closeBtn = el('button', 'ofai-agent-overlay-close ofai-icon-btn');
    closeBtn.innerHTML = iconSvg('x', 15);
    closeBtn.title = '关闭预览面板（Esc）';
    closeBtn.onclick = (e) => { e.stopPropagation(); requestOverlayClose('file'); };
    fileActionsGroup.appendChild(closeBtn);
    mountFileActions(inst, actions);

    if (!rec) {
        inst.body.innerHTML = '';
        inst.body.appendChild(makeNote('找不到文件，可能已被删除或重命名。'));
        OFAI.filePreviewOpen = true;
        syncOverlayLayouts();
        flipToPreviewPage();
        scheduleAlign();
        return;
    }

    const mime = rec.mime || '';
    const isMd = isMarkdown(path, mime);
    const textOf = () => (typeof rec.text === 'string' ? rec.text : '');

    // .md：右上角一个「预览 / 原文」开关。
    let mode = isMd ? (opts.forceMode === 'source' ? 'source' : 'preview') : 'source';
    // 太大的 md 不能一上来就 makeHtml（showdown 超线性，会按住标签页好几秒）
    const mdBig = isMd && textOf().length > MD_RENDER_MAX_CHARS;
    if (mdBig) mode = 'source';

    const toggle = isMd ? el('button', 'ofai-header-btn ofai-icon-btn ofai-tabbar-btn') : null;
    const paintToggle = () => {
        if (!toggle) return;
        // 图标表达"要切到哪一边"：现在是渲染态就给「代码」图标（切到原文），反之给「文档」图标
        toggle.innerHTML = iconSvg(mode === 'preview' ? 'code' : 'file-text', 15);
        toggle.setAttribute('aria-label', mode === 'preview' ? '切到原文（带行号）' : '切回渲染预览');
        toggle.title = mdBig
            ? '此 Markdown 文件有 ' + humanSize(size) + '，直接渲染可能导致卡顿，已显示原文。如需渲染，点击「预览」。'
            : '在「预览」与「原文（带行号）」之间切换';
    };
    if (toggle) {
        paintToggle();
        toggle.onclick = (e) => {
            e.stopPropagation();
            mode = mode === 'preview' ? 'source' : 'preview';
            paintToggle();
            paint();
        };
        fileActionsGroup.insertBefore(toggle, closeBtn);
    }

    // 折行开关：只在"带行号的文本视图"里才有意义，所以 paint() 按内容决定显不显示
    const wrapBtn = el('button', 'ofai-header-btn ofai-icon-btn ofai-tabbar-btn');
    const paintWrapBtn = () => {
        wrapBtn.innerHTML = iconSvg('wrap-text', 15);
        wrapBtn.setAttribute('aria-label', '自动换行');
        wrapBtn.classList.toggle('ofai-switch-on', codeWrapPreferred);
        wrapBtn.setAttribute('aria-pressed', codeWrapPreferred ? 'true' : 'false');
        wrapBtn.title = codeWrapPreferred
            ? '已开启：长行自动换行，不改变原始行号'
            : '已关闭：横向滚动查看长行（与 VS Code 的默认行为一致）';
    };
    paintWrapBtn();
    fileActionsGroup.insertBefore(wrapBtn, closeBtn);

    // 这里曾经有一颗「高亮：xxx」手选按钮。用户要求去掉：**按后缀/MIME 自动判定**，
    // 不再让用户手动切（手动切还会让人以为"没颜色是我没选对语言"，而真正的病因是样式表里
    // 一条 hljs 配色规则都没有）。语言判定顺序见 langOf() / kickDetect()。
    let view = null;

    function renderMarkdown(src) {
        let html = '';
        try { html = mdToSafeHtml(src); } catch { html = ''; }
        if (!html) {
            inst.body.appendChild(makeNote('Markdown 未渲染出内容。点击「原文（带行号）」查看源文本。'));
            return;
        }
        const box = buildMarkdownBody(html);
        inst.body.appendChild(box);
        // 必须在 createMdWindow 摘片之前建索引：此时全部渲染块都还在 box 里。
        const mdIndex = buildMarkdownLineIndex(box, src);
        /* 长文：块级窗口化 —— 只把"看得见的那几片"挂进 DOM，其余用高度占位顶着。
         * 为什么非做不可：分片只省绘制，浏览器照样要为整篇建布局树、每改一档宽度就整篇重提交；
         * 真机 trace 里改窗口那段主线程被 Commit 吃掉 6.8 秒，就是这么来的。
         * 短文档（片数不到 8）它自己会放弃，返回的是空壳，行为与以前完全一致。 */
        const win = createMdWindow(box);   // 滚动容器由它自己找（这个视图里就是 .ofai-fpv-md 自身）
        const scrollMdNode = (node) => {
            if (!node) return false;
            if (typeof win.scrollToNode === 'function') return win.scrollToNode(node);
            // 短文档未启用块窗口：node 一直在 box 里，按滚动容器的局部坐标直接移。
            if (!node.isConnected) return false;
            const vr = box.getBoundingClientRect();
            const nr = node.getBoundingClientRect();
            box.scrollTop += (nr.top - vr.top) - Math.min(36, (box.clientHeight || 600) * 0.12);
            const after = node.getBoundingClientRect();
            return node.isConnected && after.bottom > vr.top && after.top < vr.bottom;
        };
        const flashMdNode = (node) => {
            if (!node || !node.classList) return;
            node.classList.add('ofai-fpv-hit');
            setTimeout(() => { try { node.classList.remove('ofai-fpv-hit'); } catch { /* 已卸载 */ } }, 2600);
        };
        /** Markdown 渲染视图的落点 API，与源码视图 createCodeView 的 滚到行/滚到文字 同契约。 */
        win.滚到行 = (n) => {
            const total = mdIndex.lines.length;
            const want = Math.max(1, Math.min(total, Number(n) || 1));
            let line = want;
            let node = mdIndex.map.get(want);
            if (!node) {
                // 空行 / 纯标记行渲染后无字：落到最近的已映射源行，而不是假装成功却停在页首。
                let bestDist = Infinity;
                for (const [ln, candidate] of mdIndex.map) {
                    const d = Math.abs(ln - want);
                    if (d < bestDist) { bestDist = d; line = ln; node = candidate; }
                }
                if (bestDist > 64) return { 行: want, 找到: false };
            }
            const ok = scrollMdNode(node);
            if (ok) flashMdNode(node);
            return { 行: line, 找到: ok, 目标行: want, 近似: line !== want };
        };
        win.滚到文字 = (文字) => {
            let needle = mdTextKey(文字);
            if (!needle) return { 行: 0, 找到: false };
            const find = (key) => {
                let best = -1;
                let bestLen = Infinity;
                for (let i = 0; i < mdIndex.blocks.length; i++) {
                    const text = mdIndex.texts[i];
                    if (text && text.includes(key) && text.length < bestLen) { best = i; bestLen = text.length; }
                }
                return best;
            };
            let hit = find(needle);
            if (hit < 0) {
                const alt = mdSourceLineNeedle(文字);
                if (alt && alt !== needle) { needle = alt; hit = find(alt); }
            }
            if (hit < 0) return { 行: 0, 找到: false };
            const node = mdIndex.blocks[hit];
            const ok = scrollMdNode(node);
            if (ok) flashMdNode(node);
            return { 行: mdIndex.lineOf.get(node) || 0, 找到: ok };
        };
        inst.doc = win;
        liveView = win;
        // overlay 刚显示出来才量得到视口高度；这一帧补一次窗口计算
        requestAnimationFrame(() => { if (paintIsLive(myToken)) win.refresh(); });
    }

    // ── 重画（切折行、换语言…）要把"读到哪儿了"接上 ────────────────────────
    // 以前切一次折行 = 重建视图 = scrollTop 归零 = 用户直接被打回文件开头。
    // 这里只记**进度比例**（不记像素）：重建后几何整体变了（不折行 108 万 px，折行 216 万 px），
    // 能跨这两种坐标活下来的量只有比例 —— 精算完成时的校准用的也是同一个量。
    // 比例直接交给新视图（createCodeView 的第 4 个参数），由它挂到自己精算落地为止。
    let 重画前进度 = null;
    function 读滚动比例() {
        try {
            const 容器 = inst.doc && inst.doc.el ? inst.doc.el.querySelector('.ofai-fpv-scroll') : null;
            if (!容器) return null;
            const 可滚 = 容器.scrollHeight - 容器.clientHeight;
            return 可滚 > 8 ? Math.min(1, Math.max(0, 容器.scrollTop / 可滚)) : null;
        } catch { return null; }
    }
    // 同一份源码只切一次行：切折行会整块重画，但源码一个字都没变，
    // 3.8MB 重切一遍 = 几十万次字符串操作，白白占主线程（实测那是切换时最长的那一枪）。
    let 上次源码 = null;
    let 上次行数组 = null;

    /** 代码 / 纯文本（含大 md 的"原文"路线）：全走虚拟化视图。返回还没画完时的 Promise。 */
    function paintText(src, lang) {
        wrapBtn.style.display = '';
        // 语言识别的记忆键：扩展名 + 文件名（不含路径）。同一个文件再次打开就命中记忆。
        const memoKey = (extOf(path) || '') + '|' + (String(path).split('/').pop() || '');
        if (src.length <= SYNC_MAX_CHARS) {
            if (src !== 上次源码) { 上次源码 = src; 上次行数组 = src.split('\n'); }
            const v = createCodeView(上次行数组, lang, memoKey, 重画前进度);
            重画前进度 = null;
            view = v;
            inst.doc = v;
            liveView = v;
            inst.body.appendChild(v.el);
            // overlay 刚显示出来时才量得到视口高度，补算一次窗口
            requestAnimationFrame(() => { if (paintIsLive(myToken)) v.refresh(); });
            return null;
        }
        // 大文件：分片切行，中间让出主线程。
        // 这里必须**重新挂一次**「加载中…」—— paint() 开头把 body 清空了。
        inst.body.appendChild(el('div', 'ofai-fpv-loading', '加载中…'));
        return (async () => {
            // 同一份源码（切折行）别再切一遍：3.8MB 切一次是主线程上最长的一枪，白白浪费
            let lines;
            if (src === 上次源码 && 上次行数组) lines = 上次行数组;
            else {
                lines = await splitLinesChunked(src);
                上次源码 = src;
                上次行数组 = lines;
            }
            if (!paintIsLive(myToken)) return;
            const v = createCodeView(lines, lang, memoKey, 重画前进度);
            重画前进度 = null;
            view = v;
            inst.doc = v;
            liveView = v;
            inst.body.innerHTML = '';
            inst.body.appendChild(v.el);
            v.refresh();
            requestAnimationFrame(() => { if (paintIsLive(myToken)) v.refresh(); });
        })();
    }

    function paint() {
        inst.body.innerHTML = '';
        if (inst.doc) { try { inst.doc.destroy(); } catch { /* 忽略 */ } }
        if (liveView === inst.doc) liveView = null;
        inst.doc = null;
        view = null;
        wrapBtn.style.display = 'none';
        if (isImageRec(rec, path)) {
            inst.body.appendChild(buildImageBody(rec, path, size));
            return null;
        }
        if (!isTextual(rec, path, mime)) {
            inst.body.appendChild(buildBinaryBody(rec, path, size));
            return null;
        }
        if (rec.blob && typeof rec.text !== 'string') {
            inst.body.appendChild(makeNote('这个文件的字节不在本机（只有索引），正文读不出来。'));
            return null;
        }
        const src = textOf();
        if (mode === 'preview' && isMd) {
            if (src.length <= SYNC_MAX_CHARS) { renderMarkdown(src); return null; }
            inst.body.appendChild(el('div', 'ofai-fpv-loading', '加载中…'));
            return (async () => {
                await yieldToPaint();
                if (!paintIsLive(myToken)) return;
                inst.body.innerHTML = '';
                renderMarkdown(src);
            })();
        }
        return paintText(src, langOf(path, mime));
    }

    wrapBtn.onclick = (e) => {
        e.stopPropagation();
        // 切折行会整块重画（几何全变），先把"读到哪儿"记成比例，重画完接回去
        重画前进度 = 读滚动比例();
        codeWrapPreferred = !codeWrapPreferred;
        paintWrapBtn();
        paint();
    };

    const pending = paint();
    // 窗口在上面（读文件之前）就已经打开了，这里再同步一次只是为了几何跟着最新尺寸走
    syncOverlayLayouts();
    scheduleAlign();
    if (pending) await pending;
    if (!paintIsLive(myToken)) return;
    scheduleAlign();

    // ── 画完了：把"正文说的那一行"送到眼前（函数在 ① 那里定义，快路也调它）──────
    await 落点行号();

    // 内容画完了：把这一条标签的可见性/选中态和滚动记录对齐一次
    // （刷新标签栏 + 记下这一刻的滚动位置，切走再切回来才接得上）
    if (!(opts && (opts.line || opts.hl))) afterShowRestore();
    syncTabBar();
}

/** 当前预览的文件路径（给测试台/刷新用）。 */
export function previewingPath() {
    return currentPath;
}

/**
 * 上一次绘制的实测统计（给测试台断言用；界面不读它）。
 * 字段：paints 重画次数 / paintedRows 重画了多少行 / highlightedRows 其中带高亮的行数 /
 *       highlightCalls 真正跑了多少次高亮 / highlightMs 高亮总耗时 / addedRows 新增高亮的行数。
 */
export function previewHighlightStats() {
    return lastPaintView ? Object.assign({}, lastPaintView) : null;
}

/** 文件被改名/删除后，预览跟着走。 */
export async function refreshFilePreviewAfterRename(fromPath, toPath) {
    if (!OFAI.filePreviewOpen) return;
    if (currentPath !== fromPath) return;
    if (!toPath) { closeFilePreview(); return; }
    await openFilePreview(toPath);
}

/**
 * 把某一行的语言标签念出来（测试台用来核对"按扩展名/mime 分类"）。
 */
export function previewKindOf(path, mime) {
    if (isImageRec({ mime }, path)) return 'image';
    if (isMarkdown(path, mime)) return 'markdown';
    if (isCodeLike(path, mime)) return 'code';
    if (isTextual({ mime }, path, mime)) return 'text';
    return 'binary';
}

export function previewLangOf(path, mime) {
    return langOf(path, mime);
}

/** 当前预览视图的渲染窗口/模式（测试台断言"窗口没变时 scrollHeight 不变"要用）。 */
export function previewViewRange() {
    return liveView && typeof liveView.range === 'function' ? liveView.range() : null;
}

/** 语言清单（测试台/排障用）。 */
export function previewKnownLangs() {
    return registeredLangs();
}

/**
 * 后缀 → 语言名的**映射表本身**（测试台用它把表也测一遍：每个名字都必须被 hljs 认）。
 * valid=false 的那几条是"表里有、但 hljs 不认"——出现这种就说明表写错了，测试台会直接报红。
 */
export function previewLangMap() {
    return Object.keys(CODE_EXT).map((ext) => ({
        ext, lang: CODE_EXT[ext], valid: !CODE_EXT[ext] || hasLang(CODE_EXT[ext]),
    }));
}

/** MIME → 语言名的第二道（测试台用同一张表验证 .txt + application/javascript 这种情形）。 */
export function previewMimeLang(mime) {
    return mimeLang(mime);
}
