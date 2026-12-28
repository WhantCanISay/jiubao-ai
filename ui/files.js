import { OFAI, toast } from '../src/state.js';
import { failToast } from './log.js';
import {
    citeWsPath, listWorkspaceDirs, listWorkspaceFiles,
    normalizeDirPath, persistChromePrefs,
} from '../src/persist.js';
import { $, fitSidebarToViewport, isMobileLayout } from './dom.js';
import { closeFilePreview, openFilePreview } from './file-preview.js';
import { iconEl, iconSvg } from './icons.js';
import { 转一圈 } from './spin.js';
import { 装窗口表 } from './vlist.js';

/** 两个列表容器（侧栏一份、抽屉一份）各自的窗口化句柄。 */
const 窗口表 = new WeakMap();

/** 文件行的估高：第一次画出来后换成实测值。
 *  ⚠️ 必须**按容器**各记一份：侧栏那列和抽屉那份的行高不一样（手机 30 / 28），
 *  共用一个变量的话，后画的那份会把前一份的估值改掉，垫片总高跟着错。 */
const 行高估表 = new WeakMap();
const 取行高估 = (list) => 行高估表.get(list) || 28;

// ── 文件面板：可折叠的目录树 ─────────────────────────────────────────────
//
// 之前这里是"一条路径一行"的平铺列表（`notes/archive/todo.md` 整串显示），路径一长就看不
// 出层级。现在按路径拼出树：目录是可折叠的行，文件挂在它下面。
//
// 目录从哪来：`persist.js` 的 `listWorkspaceDirs()`（显式目录 ∪ 从文件路径反推）。
// 显式目录 (`workspace.dirs`) 存在的唯一理由是**空目录**——空目录没法从文件路径反推出来。
//
// 隐藏目录（`.ofai/`、`cache/` 这种）：默认**不显示**，标题栏有个开关。
// 理由：`.ofai/` 里是策略文件（wsPolicy），`cache/` 里是缓存，都是机器写给自己用的，
// 混在用户自己的笔记里只会碍眼；但它们又确实是工作区的一部分（模型可能会引用），
// 所以给个开关让需要的人看得见，而不是直接藏死。
//
// 折叠状态只放内存（`treeCollapsed`），不落盘：这是个"当前看着顺眼"的临时选择，
// 存进 settings 以后换了工作区还会继承上一个工作区的折叠状态，反而奇怪。
//
// ── 三种布局（用户要的"手机覆盖 / 电脑独立列 / 电脑固定挤压"）────────────────
// 手机（宽度 ≤768px，跟 styles.css 里那条媒体查询同一个断点）：
//   文件面板**不再占流**——展开时 `.ofai-file-body` 被绝对定位，从标题栏下面一直铺到
//   输入框上面，把聊天区整块盖住。面板本身在流里只剩标题栏那么高，跟折叠时**一样高**，
//   所以下面的聊天区、预览面板的高度和位置一个像素都不动（这就是用户说的"不挤压、不往下顶"）。
// 电脑（>768px）：文件面板变成侧栏左边的一列独立窄栏（像 VSCode 的资源管理器）。
//   两种子模式，由列内那颗「固定」按钮切换：
//     · 不固定（默认）：这一列是绝对定位的浮列，**盖**在左侧主区域上，主区域尺寸不变；
//     · 固定：额外给 body 加 ofai-filecol-pinned，把 #sheld / #top-bar 的 right 顶开一列宽度，
//       主区域被**从右往左挤**（做法跟原本的侧栏一模一样，见 styles.css 顶部那几条）。
//   两种情况都会把左侧的文件预览一起挤窄（预览的宽度是按"侧栏左边的剩余宽度"算的，
//   见 styles.css 里 body.ofai-filecol-on 那条），所以不会出现"预览压在文件列表底下"。
//   宽度只够"文件列 + 侧栏主区"时（剩给预览的不足 PREVIEW_MIN_W），预览改成铺满屏幕的模态
//   （body.ofai-filecol-narrow + 浮层上挂 ofai-fpv-modal），跟手机端一个观感。
//
// ── 两侧各自只有一个入口（用户明确要的净效果）─────────────────────────────
//   电脑端：文件列开合**只**由侧栏标题栏那颗「文件」按钮管。侧栏里那行「文件」折叠栏已经
//     不存在了（styles.css 里 @media (min-width: 769px) 把它整条 display:none）—— 它原来
//     会让下面的聊天区高度忽大忽小、滚动进度跟着变，用户说"无意义、还会让人困惑"。
//     「固定」按钮因此搬进了列内的工具行（.ofai-file-hdr），只在列真的存在时显示。
//   手机端：反过来，**只**由侧栏里那行「文件」展开/收起（顶部那颗按钮在手机上 display:none，
//     它会换行、多占一行高度）。两个入口都走同一个 toggleFilePanel()，所以行为不可能不一致。
//
// 固定状态**跟其它界面偏好放一起持久化**（OFAI.settings.fileColPinned，走 persistChromePrefs →
// 酒馆账号同步）。跨端同步时的约定：**存的是用户的意愿，显示按当前屏幕算** ——
// 窄屏/手机上那份"固定"不生效（强制走覆盖/模态），但字段原样保留，换回宽屏它自己就回来了。
// 这样"在手机上打开过侧栏"不会把桌面端的布局偏好改掉。

/** 电脑端那一列的**默认**宽度。240 那会儿"文件名 + 类型·字节 + 按钮"一行塞不下，
 *  到处都是省略号（用户截图那条）；300 是"默认就完整可读"实测出来的最小舒适值，
 *  而且还在 FILE_COL_MAX 以内，用户随时可以自己拖。 */
export const FILE_COL_WIDTH = 300;
/** 列宽下限：再窄就不像一张列表了（也放不下"字节数 + 按钮"这一行）。 */
export const FILE_COL_MIN = 180;
/** 列宽上限：再宽就要把左边主区域挤没了（固定态下主区域少的就是这一列宽）。 */
export const FILE_COL_MAX = 360;
/** 列宽到这儿以上才把 mime 也显示出来（更窄只留字节数，完整信息在行的 title 上）。 */
export const FILE_COL_MIME_MIN = 300;
/** 左侧预览至少要这么宽才放得下（跟 overlay-shell.js 的 MIN_POPOUT_LEFT 同一个数）。 */
const PREVIEW_MIN_W = 360;
/** 手机断点。**必须跟 styles.css 里那条 @media (max-width: 768px) 一致**，不然 JS 认为在手机、
 *  CSS 却按电脑排，两边的假设对不上。 */
const MOBILE_MQ = '(max-width: 768px)';
/** 覆盖区底边跟输入框之间留的缝（像素）。 */
const COVER_GAP = 6;

/** 当前该用的列宽（存在 settings 里的用户值是唯一来源；没存过/坏值回默认，越界钳住）。 */
function fileColWidth() {
    const n = Number(OFAI.settings.fileColWidth);
    if (!Number.isFinite(n) || n <= 0) return FILE_COL_WIDTH;
    return Math.round(Math.min(FILE_COL_MAX, Math.max(FILE_COL_MIN, n)));
}

/**
 * 改文件列宽度（拖拽把手走这里，将来别处要改也走这里）。
 *
 * **越界一律在这里钳住**：拖过头、账号同步过来的坏值、settings 里手改的数字，全都经过
 * 这一道，免得每个调用点各写一遍 Math.min/max 还写得不一样。钳完之后同时是
 * `OFAI.settings.fileColWidth`（用户值）与返回值，两边永远一致。
 * 不写 `persistChromePrefs()`：拖拽过程中每帧都会调它，落盘留给 pointerup 那一下。
 */
export function setFileColWidth(px) {
    const n = Number(px);
    const w = Number.isFinite(n)
        ? Math.round(Math.min(FILE_COL_MAX, Math.max(FILE_COL_MIN, n)))
        : FILE_COL_WIDTH;
    OFAI.settings.fileColWidth = w;
    return w;
}

/** 上一次算出来的布局状态（排障/测试用；断言请读真实矩形，别读这个）。 */
let lastFileColState = null;
export function fileColumnState() {
    return lastFileColState ? Object.assign({}, lastFileColState) : null;
}

// ── 用户能对工作区做哪些"直接编辑"：这一层的边界 ──────────────────────────
// 用户的方向：**工作区的内容由 AI 管，用户不直接编辑**。这一轮把用户侧的编辑入口清空了：
//   · 文件行：从前那个「改名」按钮上一轮已经换成「引用」（见 renderFileRow），
//     文件行上现在没有任何写入入口（也没有双击之类的隐藏操作）。
//   · 目录行：「删除」按钮这一轮换成「引用」；**双击改名也一并拿掉了**。
//     用户的原话是"双击这种操作没有给用户说明就不要去做"（界面上没有任何地方
//     提示过"双击可以改名"，属于心照不宣的隐藏操作），再加上"不希望用户直接编辑工作区"。
//   · 工具行：「新建目录」按钮按用户的答复删掉了（createDirFlow 没有调用方了）。
//     于是 renameDirFlow() / deleteDirFlow() / createDirFlow() 和它们那条确认链
//     （askConfirm）一起删干净，files.js 也不再 import persist 的 createWorkspaceDir /
//     renameWorkspaceDir / deleteWorkspaceDir —— 删掉的是**用户侧入口**，persist.js 里
//     那三个函数本身还在（别的调用方/测试台还用得上）。
//   · 还留在界面上的：目录行那颗「引用」（见 renderDirRow）+ 工具行的「显示点目录」
//     「刷新」「固定」（电脑端）。这些都不是"编辑工作区内容"。
// AI 那边的替代路径（工具名照 tools.js / surfaces.js 里的真名写）：
//   看目录 library_ls path="ws/<目录>"、读文件 library_read path="ws/<目录>/<文件名>"、
//   写文件 library_write path="ws/新路径"（父目录会在列表里自动出现，见下面那段核实结论）、
//   删文件 library_write 同一 path 加 delete=true（surfaces.js 的 ws 分支）、
//   改名/移动 = 写新路径 + 删旧路径。
// **用户再也没法创建空目录**（这一点和 AI 侧的边界，见 createDirFlow 原来那个分区里的注释）。

/** 目录树里被折叠的目录（`wsId\u0000dir`）。放内存，见文件头注释。 */
const treeCollapsed = new Set();
const collapseKey = (wsId, dir) => String(wsId) + '\u0000' + dir;

function isHiddenDir(name) {
    return String(name || '').startsWith('.');
}

function showHiddenDirs() {
    return !!OFAI.fileTreeShowHidden;
}

/** 目录行里那个"里面有几个文件/子目录"的角标。 */
function dirCounts(dirPath, files, dirs) {
    const under = (p) => p === dirPath || p.startsWith(dirPath + '/');
    const nf = files.filter((f) => under(f.path)).length;
    const nd = dirs.filter((d) => d !== dirPath && under(d)).length;
    return { files: nf, dirs: nd };
}

// ── 拼树 ────────────────────────────────────────────────────────────────

/**
 * 把"平铺的文件列表 + 目录列表"拼成一棵树。
 * 节点形如 `{ path, name, dirs: Map, files: [] }`，文件是叶子。
 * 中间层目录即使没被显式创建也要补出来（不然 `a/b/c.txt` 的 `a`、`a/b` 就不见了）。
 */
export function buildTree(files, dirs) {
    const root = { path: '', name: '', dirs: new Map(), files: [] };
    const ensure = (dirPath) => {
        if (!dirPath) return root;
        let node = root;
        let acc = '';
        for (const seg of String(dirPath).split('/')) {
            acc = acc ? acc + '/' + seg : seg;
            let next = node.dirs.get(seg);
            if (!next) {
                next = { path: acc, name: seg, dirs: new Map(), files: [] };
                node.dirs.set(seg, next);
            }
            node = next;
        }
        return node;
    };
    (dirs || []).forEach((d) => { ensure(normalizeDirPath(d)); });
    (files || []).forEach((f) => {
        const p = String(f.path || '');
        if (!p) return;
        const i = p.lastIndexOf('/');
        const parent = i < 0 ? '' : p.slice(0, i);
        const name = i < 0 ? p : p.slice(i + 1);
        ensure(parent).files.push({ name, path: p, meta: f });
    });
    // 排序：目录按名字在前，文件在后（和资源管理器的习惯一致）
    const sortNode = (node) => {
        node.dirs = new Map([...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0])));
        node.files.sort((a, b) => a.name.localeCompare(b.name));
        node.dirs.forEach(sortNode);
        return node;
    };
    return sortNode(root);
}

/** 收集树里要画出来的行（折叠的目录不往下列）。 */
function flattenTree(node, depth, out, ctx) {
    node.dirs.forEach((child) => {
        const hidden = isHiddenDir(child.name) && !showHiddenDirs();
        if (hidden) return;
        const collapsed = treeCollapsed.has(collapseKey(ctx.wsId, child.path));
        const counts = dirCounts(child.path, ctx.files, ctx.dirs);
        out.push({ kind: 'dir', depth, node: child, collapsed, counts });
        if (!collapsed) flattenTree(child, depth + 1, out, ctx);
    });
    node.files.forEach((leaf) => {
        out.push({ kind: 'file', depth, leaf });
    });
    return out;
}

// ── 渲染 ────────────────────────────────────────────────────────────────

export async function refreshFileList(opts = {}) {
    // 文件列表的长度会变（多一个文件、少一个文件、空目录提示…），
    // 渲染完重新看一次侧栏够不够高，不够就把上面的面板收紧，别把输入框顶出屏幕。
    try {
        return await refreshFileListInner('ofai-file-list', opts);
    } finally {
        fitSidebarToViewport(true);
        // 面板高度一变，三种布局的几何也跟着变（手机覆盖区的底边是按输入框位置算的）
        syncFileColumnLayout();
    }
}

/**
 * 右滑抽屉用的那份文件列表。
 *
 * 和侧栏里那份是**两棵独立的树**（各自一个容器、各自一个渲染令牌）：
 * 抽屉是从右边推进来的独立层，侧栏可能压根没开，共用一棵树就得来回搬家。
 *
 * 只给手机端的抽屉调。电脑端不经过这里。
 */
export async function refreshDrawerFileList(opts = {}) {
    return await refreshFileListInner('ofai-fd-list', opts);
}

/* ── 列表缓存 ────────────────────────────────────────────────────────────────
 * 抽屉翻开要两次接口（文件 + 目录），回来之前右半屏是空的 —— 而这段时间手指
 * 正好在把它往左拖："一块白板跟着手指走"就是用户说的那个卡。真机上更糟的是
 * 第二次请求回来时列表整棵重建，几百行 DOM 挤在拖拽的那几帧里。
 *
 * 所以按工作区留一份最近的结果：翻开先用它秒铺（同步、分块），网络回来再对一次。
 * 缓存只留最近 8 个工作区，寿命 30 秒 —— 抽屉顶栏那颗刷新按钮会带 force 跳过它。
 */
const 列表缓存 = new Map();          // wsId -> { at, files, dirs }
const 缓存寿命 = 30000;
const 缓存最多 = 8;

function 读缓存(wsId) {
    if (!wsId) return null;
    return 列表缓存.get(String(wsId)) || null;
}

function 写缓存(wsId, files, dirs) {
    if (!wsId) return;
    列表缓存.set(String(wsId), { at: Date.now(), files, dirs });
    if (列表缓存.size > 缓存最多) {
        // 老的先走：Map 按插入顺序迭代，但同一个键重写不会重新排序，所以按 at 取最旧
        let 最旧键 = null;
        let 最旧时刻 = Infinity;
        列表缓存.forEach((v, k) => { if (v.at < 最旧时刻) { 最旧时刻 = v.at; 最旧键 = k; } });
        if (最旧键 !== null) 列表缓存.delete(最旧键);
    }
}

/** 这个列表**现在画着谁**（wsId）。用来避免"同一份内容重画一遍"：
 *  抽屉关掉时不再清空列表，下一次翻开时缓存命中的话这里一比对就知道不用画 ——
 *  拖拽那几帧里省下的就是几十毫秒。 */
const listWs = new WeakMap();
/** 屏上这份列表的内容指纹（见 列表签名）。 */
const listSig = new WeakMap();

/** 列表内容的指纹：路径 + 字节数 + 修改时间。
 *  网络回来时用它判断"和屏上那份是不是同一份" —— 一样就不重画。
 *  抽屉每次打开都会对账一次，而对账本身不该让列表闪一下。 */
function 列表签名(files, dirs) {
    const 段 = [String((files || []).length), String((dirs || []).length)];
    for (const f of files || []) {
        段.push(String(f.path || '') + '@' + (Number(f.size) || 0) + '@' + (Number(f.updatedAt) || 0));
    }
    return 段.join('|');
}

/** 这个工作区的缓存还能不能直接信（抽屉在拖拽开始时用它决定要不要先铺一版）。 */
export function fileListCacheFresh(wsId = OFAI.currentWorkspaceId, ms = 缓存寿命) {
    const c = 读缓存(wsId);
    return !!(c && Date.now() - c.at < ms);
}

/**
 * 用缓存立刻铺一版列表（同步，一次 DOM 都不用等网络）。
 *
 * 返回值表示"这次真的铺了东西"：
 *   · 没缓存 / 没容器 / 没工作区 → false，调用方自己决定要不要等网络；
 *   · 铺了 → true，此时列表里已经有行，网络回来的那一版只是"对账"。
 *
 * 目标容器默认是抽屉那份（'ofai-fd-list'），侧栏用 'ofai-file-list'。
 */
export function paintFileListFromCache(targetId = 'ofai-fd-list') {
    const wsId = OFAI.currentWorkspaceId;
    const c = 读缓存(wsId);
    const list = $(targetId);
    if (!list) return false;
    /* 列表里画的是**别的工作区**、这一份又还没有缓存：
     * 先把旧行撤掉，换成一句"正在读取"。抽屉关掉时不再清列表（见 file-drawer.js），
     * 好处是同一个工作区再翻开零成本，代价就是换了工作区要在这里拦一下 ——
     * 否则翻过去会先看到上一个工作区的文件，几百毫秒后才被替换，看着像"串台"。 */
    if (!c) {
        if (listWs.get(list) && listWs.get(list) !== String(wsId)) {
            list.innerHTML = '';
            listWs.delete(list);
            const 提示 = document.createElement('div');
            提示.className = 'ofai-file-empty';
            提示.textContent = '正在读取这个工作区的文件…';
            list.appendChild(提示);
        }
        return false;
    }
    /* 已经是这个工作区的行、而且有行 → 不重画。
     * 抽屉关掉时不清列表（见 file-drawer.js 的 destroyPanel），所以第二次翻开走到这里
     * 通常是这一支：零成本，拖拽帧里一行 DOM 都不新建。 */
    if (listWs.get(list) === String(wsId) && list.querySelector('.ofai-file-row')) return true;
    const data = {
        wsId,
        files: c.files,
        dirs: c.dirs,
        tree: buildTree(c.files, c.dirs),
    };
    paintTreeInto(list, data);
    return true;
}

/** 文件列表的渲染令牌，**按容器分开记**。
 *  跟工作区那两行同一个道理：先清空再 await 再追加，两次刷新撞上就叠行。
 *  分成两份是因为侧栏和抽屉各自有一棵树，共用计数器的话先刷哪个、另一个就被判成过期整段丢掉。 */
const fileListTokens = Object.create(null);

/** 换成骨架：树是可以折叠的，折叠以后不能再重新拉一次列表（会闪）。这里只重画 DOM。 */

function rerenderTree() {
    /* 电脑侧栏与手机右侧文件页是两棵独立窗口；折叠状态共用 Set，显示必须两棵都重铺。
     * 以前只画 ofai-file-list：手机点目录后状态确实改了，右下文件页却仍用旧行表，看着像点不动。 */
    for (const id of ['ofai-file-list', 'ofai-fd-list']) {
        const list = $(id);
        const st = list && paintState.get(list);
        if (st) paintTreeInto(list, st.data);
    }
}

/* ── 窗口化绘制 ──────────────────────────────────────────────────────────────
 * 以前这里是"分块把所有行画完"：200 行 234ms、1212 行 992ms，画完还常驻两万节点。
 * 现在交给 ui/vlist.js 做窗口化：只画视口那几十行，其余高度用垫片顶出来。
 * 详见下面 paintTreeInto 里的说明。
 */
const paintTokens = new WeakMap();
/** 每个文件容器当前这份行表/数据。窗口句柄随容器只建一次，刷新只换这份状态，量过的高度和滚动坐标才不会被重置。 */
const paintState = new WeakMap();

export function paintTreeInto(list, data, opts = {}) {
    const token = (paintTokens.get(list) || 0) + 1;
    paintTokens.set(list, token);

    const ctx = { wsId: data.wsId, files: data.files, dirs: data.dirs };
    const rows = flattenTree(data.tree, 0, [], ctx);
    listWs.set(list, String(data.wsId || ''));
    listSig.set(list, 列表签名(data.files, data.dirs));
    paintState.set(list, { rows, data });
    if (!rows.length) {
        // 空表没有行可恢复，上一代句柄要连监听一起注销（不能留下仍在监听的旧窗口）。
        const 旧窗 = 窗口表.get(list);
        if (旧窗) { try { 旧窗.销毁(); } catch { /* ignore */ } 窗口表.delete(list); }
        list.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'ofai-file-empty';
        // 注意区分"真的空"和"看着空"：有东西但被折叠/隐藏了，要告诉用户是哪个开关的事
        const nothingAtAll = !data.files.length && !data.dirs.length;
        empty.textContent = nothingAtAll
            ? '暂无文件。模型写入 ws/ 的文件会显示在这里。'
            : '没有可见文件。展开目录，或点击上方「显示隐藏目录」。';
        list.appendChild(empty);
        return Promise.resolve();
    }

    /* ── 窗口化（见 ui/vlist.js）────────────────────────────────────────────
     * 这段以前是"分块把所有行画完"：200 行 234ms、1212 行 992ms，画完 2 万节点常驻。
     * 但任何时刻用户只看得到十几行，剩下的行除了撑长滚动条没有用处 ——
     * 而"撑长滚动条"这件事，上下两块垫片就够了。
     * 所以：只画"视口 + 上下各 8 行"，没画的高度交给垫片；行高画出来就记住，
     * 滚回来直接按记忆落位。折叠/展开只改 rows，重铺一次窗口。 */
    // 同一容器**只建一个几何句柄**。以前每次数据对账重画都新建一个，旧的仍监听同一个 list：
    // 一次正常刷新后出现四块垫片、新旧两套行表互相覆盖，scrollTop 在 1800 ↔ 13973 乱弹。
    // 现在句柄不销毁，只把状态换成新行表并重置键；已量过且仍存在的文件保留真高，监听/RO 只有一份。
    let 窗 = 窗口表.get(list);
    if (!窗) {
        list.innerHTML = '';
        窗 = 装窗口表({
            容器: list,
            行数: () => (paintState.get(list)?.rows.length || 0),
            行键: (i) => {
                const r = paintState.get(list)?.rows[i];
                if (!r) return '';
                // 文件行记录是 {kind:'file', depth, leaf:{name,path,meta}}，路径在 leaf 里。
                // 旧写法只找 r.path/r.node，结果所有文件都退成 f:行号：上面插入/删除一条后，
                // 旧行高会错配给另一份文件（目录则按路径保留），刷新时容易拿错高度。
                const p = r.kind === 'dir'
                    ? (r.node && r.node.path)
                    : (r.leaf && r.leaf.path) || r.path || (r.node && r.node.path) || i;
                return (r.kind === 'dir' ? 'd:' : 'f:') + p;
            },
            估行高: () => 取行高估(list),   // 第一次画出来以后换成实测值（电脑 28、手机 30）
            过扫: 8,
            小表阈值: 60,              // 小工作区就整表画（几十行不值得上窗口）
            铺: (可见) => {
                const st = paintState.get(list);
                if (!st) return;
                const 起 = Math.max(0, 可见[0] | 0);
                const 止 = Math.min(可见[1] | 0, st.rows.length);
                // 句柄只建一次，铺回调不能捕获第一次 paintTreeInto 的 token；每轮读当前值。
                const 代 = String(paintTokens.get(list) || 0);
                /* 滑动换窗时只增删进出视野的那几行，已在窗内的行复用同一个节点。
                 * 以前这里每跨一次边界就把四五十行全删掉重造（虽然行表没变，选中/hover
                 * 状态、样式计算和无障碍树却全部作废）；真实滚轮下这会周期性阻塞主线程，
                 * 积压的滚动事件随后一起兑现，进度就像突然跳过一段。
                 * data-ofai-file-paint 必须匹配本轮 paintTreeInto 的 token：正常滚动
                 * 是同一轮数据，节点能留；数据对账/刷新后 token 变了，旧闭包和旧大小
                 * 不能再用，照旧整窗重建。 */
                const 旧行 = new Map();
                for (const el of [...list.children]) {
                    if (!el.classList || !el.classList.contains('ofai-file-row')) continue;
                    const i = Number(el.dataset.vlistI);
                    if (el.dataset.ofaiFilePaint === 代 && Number.isInteger(i) && i >= 起 && i < 止 && !旧行.has(i)) {
                        旧行.set(i, el);
                    } else {
                        el.remove();
                    }
                }
                const 保留 = new Array(止 - 起);
                for (let k = 起; k < 止; k++) {
                    const row = st.rows[k];
                    if (!row) continue;
                    let el = 旧行.get(k);
                    if (!el) {
                        el = row.kind === 'dir' ? renderDirRow(row, st.data) : renderFileRow(row);
                        el.dataset.ofaiFilePaint = 代;
                    }
                    el.dataset.vlistI = String(k);
                    保留[k - 起] = el;
                }
                // 倒序只动新增/位置不对的行；已在原位的现有节点一次都不搬。
                const 尾 = list.lastElementChild;
                const 下垫 = 尾 && 尾.classList && 尾.classList.contains('ofai-vpad') ? 尾 : null;
                for (let j = 保留.length - 1; j >= 0; j--) {
                    const el = 保留[j];
                    if (!el) continue;
                    const 后继 = 保留[j + 1] || 下垫;
                    if (el.parentNode === list && el.nextElementSibling === 后继) continue;
                    if (后继) list.insertBefore(el, 后继);
                    else list.appendChild(el);
                }
                /* 估高改成实测：`.ofai-file-row` 电脑 28px、手机 30px（内边距 2/3px 之差）。
                 * 差 2px 看着小，乘上 404 行就是 800px 的总高误差。样本必须在 appendChild 之后
                 * 从 list 里取，且优先挑文件行（目录略矮）。 */
                const 样本 = [...list.children].find((el) => el.classList
                    && el.classList.contains('ofai-file-row')
                    && !el.classList.contains('ofai-file-row-dir')) || list.querySelector('.ofai-file-row');
                if (样本) {
                    const h = 样本.offsetHeight;
                    if (h > 6 && h < 200) 行高估表.set(list, h);
                }
            },
        });
        窗口表.set(list, 窗);
        窗.刷新({ 保留进度: false });
    } else {
        窗.重置({ 清缓存: false });
    }
    return Promise.resolve();
}

function indentRow(row, depth) {
    // 树的缩进：直接改 padding-left（12px 是原来的左内边距，每深一层加 14px）。
    // 用 inline style 是因为深度是运行时才知道的，写不进 CSS。
    if (depth > 0) row.style.paddingLeft = (10 + depth * 12) + 'px';
}

// ── 行上的类型图标和元数据 ────────────────────────────────────────────────
// 「一眼看出这是什么文件」比「鼠标悬停才知道字节数」有用得多，所以图标常显、
// 后缀常显（`JSON`、`MD`），完整 MIME 和精确字节数留在 title 里。

/** 后缀 → 图标。同一类只换个记号，形状本身就够区分，不用第五种颜色。 */
const 类型图标 = {
    code: new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'java', 'kt', 'swift', 'php', 'lua', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'vue', 'svelte']),
    json: new Set(['json', 'json5', 'jsonc', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env']),
    sheet: new Set(['csv', 'tsv', 'xls', 'xlsx', 'ods']),
    image: new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif', 'heic']),
    archive: new Set(['zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', '7z', 'rar']),
};

/** 文件名（小写后缀）→ { 图标名, 后缀标签 } */
function 类型信息(name, mime) {
    const 点 = String(name || '').lastIndexOf('.');
    const 后缀 = 点 > 0 ? String(name).slice(点 + 1).toLowerCase() : '';
    const 标签 = 后缀 ? 后缀.toUpperCase().slice(0, 5) : '';
    const 类 = mime || '';
    let 图标 = 'file';
    if (类型图标.code.has(后缀)) 图标 = 'file-code';
    else if (类型图标.json.has(后缀)) 图标 = 'file-json';
    else if (类型图标.sheet.has(后缀)) 图标 = 'file-sheet';
    else if (类型图标.image.has(后缀)) 图标 = 'file-image';
    else if (类型图标.archive.has(后缀)) 图标 = 'file-archive';
    else if (后缀 === 'md' || 后缀 === 'markdown' || 后缀 === 'mdx') 图标 = 'file-text';
    else if (后缀 === 'txt' || 后缀 === 'log' || 后缀 === 'text') 图标 = 'file-text';
    else if (后缀 === 'pdf') 图标 = 'file-text';
    else if (后缀 === 'html' || 后缀 === 'htm' || 后缀 === 'xml' || 后缀 === 'css' || 后缀 === 'scss' || 后缀 === 'less') 图标 = 'file-code';
    else if (!后缀 && /json/.test(类)) 图标 = 'file-json';
    else if (!后缀 && /image\//.test(类)) 图标 = 'file-image';
    else if (!后缀 && /markdown|text\//.test(类)) 图标 = 'file-text';
    return { 图标, 标签 };
}

/** 232.7 KB 这种写法。列表里 `2687 字节` 看着太像日志，也不好比较大小。 */
function 字节文本(n) {    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
}

/** 11-30 14:05 —— 手机上给一眼判断"这是不是刚生成的那份" */
function 时间文本(ms) {
    const t = Number(ms) || 0;
    if (!t) return '';
    const d = new Date(t);
    const p = (x) => String(x).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 行首那颗类型图标（和目录行的 chevron + folder 同一个槽位，名字才对齐） */
function 图标槽(图标名, extraClass) {
    const box = document.createElement('span');
    box.className = 'ofai-file-icon' + (extraClass ? ' ' + extraClass : '');
    box.innerHTML = iconSvg(图标名, 14);
    return box;
}

/** 行尾那颗「引用」按钮：内容是一对双引号。
 *
 * 为什么用字形而不是 SVG 图标：试过 lucide 的 `quote`，16px 下两个实心小蝌蚪
 * 屏幕上看就是「99」，比原来的文字还费解。双引号本来就是一个字形，
 * 用字符最省事、也不会在哪个尺寸上糊掉。 */
function 引号图标(btn) {
    const g = document.createElement('span');
    g.className = 'ofai-cite-glyph';
    g.textContent = '\u201D';
    g.setAttribute('aria-hidden', 'true');
    btn.appendChild(g);
    return btn;
}

function renderDirRow(row, data) {
    const el = document.createElement('div');
    el.className = 'ofai-file-row ofai-file-row-dir';
    indentRow(el, row.depth);
    el.dataset.dir = row.node.path;
    if (isHiddenDir(row.node.name)) el.classList.add('ofai-file-dot');

    const toggle = document.createElement('span');
    toggle.className = 'ofai-file-toggle';
    toggle.innerHTML = iconSvg(row.collapsed ? 'chevron-right' : 'chevron-down', 12);
    toggle.title = row.collapsed ? '展开' : '折叠';

    const name = document.createElement('span');
    name.className = 'ofai-file-path ofai-file-dir-name';
    name.textContent = row.node.name + '/';

    const count = document.createElement('span');
    count.className = 'ofai-file-meta ofai-file-dir-count';
    const bits = [];
    if (row.counts.dirs) bits.push(row.counts.dirs + ' 目录');
    bits.push(row.counts.files + ' 文件');
    count.textContent = bits.join(' · ');

    const acts = document.createElement('span');
    acts.className = 'ofai-file-acts';
    // 这里从前是「删除」（deleteDirFlow）。用户要的是"文件夹的删除按钮也改成引用按钮"，
    // 而且方向很明确：工作区内容归 AI 管，用户侧不留直接编辑入口。所以这个位置改成
    // 「引用」——点一下把这个**目录**引用进输入框，AI 顺着 ws/ 路径用 library_ls 看里面、
    // 用 library_read / str_replace 去改。走的引用通道跟文件行那个「引用」是同一条
    // （见 citeDirFlow）。删除能力本身没丢，只是搬到了 AI 那边（library_write delete=true）。
    const cite = document.createElement('button');
    cite.className = 'ofai-header-btn ofai-file-cite';
    // 图标按钮：一行里有六七个「引用」，字比文件名还响，所以只留一对双引号，
    // 说什么靠 title / aria-label 带。
    引号图标(cite);
    cite.title = '将目录引用插入输入框。AI 会按路径用 library_ls 列出目录内容，用 library_read 读取文件。';
    cite.setAttribute('aria-label', cite.title);
    cite.dataset.ofaiCiteDir = row.node.path;
    cite.onclick = (e) => {
        e.stopPropagation();                 // 别让行上的点击把这一行折叠起来
        citeDirFlow(row.node.path);
    };
    acts.appendChild(cite);

    // 「三角 + 名字」包一层：电脑端窄列里这两样要**整体**换到第一行去，
    // 没有这个单位的话 flex-wrap 会把三角单独留在上一行，缩进就散了。
    const main = document.createElement('span');
    main.className = 'ofai-file-main';
    main.appendChild(toggle);
    const 图标 = 图标槽('folder', 'ofai-file-icon-dir');
    图标.dataset.kind = 'folder';
    main.appendChild(图标);
    main.appendChild(name);
    el.appendChild(main);
    el.appendChild(count);
    el.appendChild(acts);
    el.onclick = () => {
        const key = collapseKey(data.wsId, row.node.path);
        if (treeCollapsed.has(key)) treeCollapsed.delete(key); else treeCollapsed.add(key);
        rerenderTree();
    };
    // **单击留给展开/折叠，双击什么都不做**。
    // 从前这里是 `ondblclick → renameDirFlow`（双击=改名）。用户明确说不要这种操作：
    // "双击这种操作没有给用户说明就不要去做，这又不是什么心照不宣的操作。还有改名本身
    // 我也不希望，我不希望用户直接编辑工作区"。所以改名整个流程已删，这里连监听都不挂
    // —— 挂一个空监听只会让后来的人以为双击还有含义。
    return el;
}

function renderFileRow(row) {
    const el = document.createElement('div');
    el.className = 'ofai-file-row';
    indentRow(el, row.depth);
    el.dataset.path = row.leaf.path;

    const 类型 = 类型信息(row.leaf.name, row.leaf.meta.mime);
    const 图标 = 图标槽(类型.图标, 'ofai-file-icon-type');
    图标.dataset.ext = 类型.标签;
    图标.dataset.kind = 类型.图标;

    const pathEl = document.createElement('span');
    pathEl.className = 'ofai-file-path';
    // 树里只显示**文件名**（层级已经由缩进表达了），完整路径挂在 title 上
    pathEl.textContent = row.leaf.name;
    pathEl.title = row.leaf.path;

    const meta = document.createElement('span');
    meta.className = 'ofai-file-meta';
    // 元数据三块：后缀 · 大小 · 修改时间。
    //   · 后缀用短标签（JSON / MD / PNG），比 `application/json` 好扫；
    //   · 大小用 232.7 KB 这种写法，能一眼比大小；
    //   · 时间默认只给手机整页那份列表（列窄的时候塞不下三块，见 CSS）。
    // 块与块之间的「·」用 CSS 的 ::before 补，不写进 textContent —— 这样冒号/空格不会
    // 拼成 `application/json980 字节` 那种粘在一起的字符串（旧版就是这么粘的）。
    const ext = document.createElement('span');
    ext.className = 'ofai-file-ext';
    ext.textContent = 类型.标签 || String(row.leaf.meta.mime || '').split('/').pop() || '';
    const size = document.createElement('span');
    size.className = 'ofai-file-size';
    size.textContent = 字节文本(row.leaf.meta.size);
    const time = document.createElement('span');
    time.className = 'ofai-file-time';
    time.textContent = 时间文本(row.leaf.meta.updatedAt);
    meta.appendChild(ext);
    meta.appendChild(size);
    if (time.textContent) meta.appendChild(time);

    const acts = document.createElement('span');
    acts.className = 'ofai-file-acts';
    // 这里从前是「改名」。现在文件不归用户管（模型自己有 library_ls / library_read /
    // library_write），所以这一个按钮改成「引用」：点一下把这个文件引用进输入框，
    // 用户接着写"把这份改成…"，AI 顺着引用里的 ws/ 路径就能读能改。
    const cite = document.createElement('button');
    cite.className = 'ofai-header-btn ofai-file-cite';
    // 这里从前是「改名」。现在文件不归用户管（模型自己有 library_ls / library_read /
    // library_write），所以这一个按钮改成「引用」：点一下把这个文件引用进输入框，
    // 用户接着写"把这份改成…"，AI 顺着引用里的 ws/ 路径就能读能改。
    // 图标同上：一对双引号。
    引号图标(cite);
    cite.title = '将文件引用插入输入框。AI 可按路径读取或编辑文件。';
    cite.setAttribute('aria-label', cite.title);
    cite.dataset.ofaiCitePath = row.leaf.path;
    cite.onclick = (e) => {
        e.stopPropagation();                 // 别让行上的点击把预览打开
        citeFileFlow(row.leaf.path);
    };
    acts.appendChild(cite);

    // 「缩进 + 图标 + 名字」包一层（理由同 renderDirRow 里那段）
    const main = document.createElement('span');
    main.className = 'ofai-file-main';
    main.appendChild(图标);
    main.appendChild(pathEl);
    el.appendChild(main);
    el.appendChild(meta);
    el.appendChild(acts);
    // title 里保留完整信息：后缀标签被省略号截掉、或者列窄到只剩大小时，还能从这儿读到原文。
    el.title = (row.leaf.meta.mime || '') + ' · ' + (row.leaf.meta.size || 0) + ' 字节' +
        (time.textContent ? ' · ' + time.textContent : '') + '\n' + row.leaf.path;
    el.onclick = () => { openFilePreviewSynced(row.leaf.path); };
    return el;
}

async function refreshFileListInner(targetId = 'ofai-file-list', opts = {}) {
    const list = $(targetId);
    if (!list) return;
    // 令牌按目标分开记：侧栏里那棵树和右滑抽屉里的那棵树是两份独立的列表，
    // 共用同一个令牌的话，先点抽屉再点侧栏刷新，抽屉那份就会被判成"过期"整段丢掉。
    fileListTokens[targetId] = (fileListTokens[targetId] || 0) + 1;
    const myToken = fileListTokens[targetId];
    const stillMine = () => myToken === fileListTokens[targetId];
    const say = (text) => {
        if (!stillMine()) return;
        const fresh = $(targetId) || list;
        fresh.innerHTML = '';
        const el = document.createElement('div');
        el.className = 'ofai-file-empty';
        el.textContent = text;
        fresh.appendChild(el);
    };
    if (!OFAI.currentWorkspaceId) {
        say('未选择工作区');
        return;
    }
    const wsId = OFAI.currentWorkspaceId;

    /* ① 缓存优先。
     * `force` 来自抽屉/侧栏那颗刷新按钮：用户明确要"现在去读一次"，跳过缓存。
     * 其余情况（翻开、切回来、别处顺手刷一下）先用缓存铺一版 —— 这一版是同步画的，
     * 调用方拿到它时列表里已经有行了，不用等网络。列表里已经有行就不重铺（白画一遍没意义）。
     *
     * ⚠️ 缓存**只管"先铺一版秒看"，不管"可以收工"**。
     * 这里原来还有一句"30 秒内直接 return"，踩了个大坑：工作区刚建好、文件还没写完的
     * 那一瞬间会被拍下一份"只有 1 个 .ofai 目录"的快照，之后 30 秒内每次翻抽屉都拿它收工 ——
     * 400 个文件明明写进去了，抽屉里显示"没有可见文件"，怎么翻都是空白（实测复现）。
     * 时间戳判断不了"这份快照是谁拍的"，所以现在一律走一趟网络对账；
     * 下面那条指纹比对（列表签名）已经保证"内容没变就不重画"，多这一趟只花一个来回。 */
    const 缓存 = 读缓存(wsId);
    if (缓存 && !opts.force) {
        const 屏上有行 = !!list.querySelector('.ofai-file-row');
        const 该重画 = listWs.get(list) !== String(wsId) || !屏上有行;
        if (该重画) {
            const data = { wsId, files: 缓存.files, dirs: 缓存.dirs, tree: buildTree(缓存.files, 缓存.dirs) };
            paintTreeInto($(targetId) || list, data);
        }
    }

    let files = [];
    let dirData = { dirs: [], explicit: [] };
    try {
        // 两个接口互不依赖，并行发：抽屉打开少等一个来回（原本是串行两趟）
        const [f, d] = await Promise.all([
            listWorkspaceFiles(wsId),
            listWorkspaceDirs(wsId),
        ]);
        files = f;
        dirData = d;
    } catch (e) {
        /* 网络挂了但手上有缓存：把缓存留着显示，别把已经画好的列表换成一句错误提示。
         * 这是离线/断线时最容易看见的差别 —— 一片空白会让人以为文件没了。 */
        if (!缓存) say('读取文件列表失败。点击「刷新」重试。');
        return;
    }
    if (!stillMine()) return;      // 有更新的刷新在跑，这次整个丢掉
    写缓存(wsId, files, dirData.dirs);
    /* ② 只预热、不画。
     * 手势那边在右半屏刚露头时就先把请求发出去，但那会儿手指还在拖 ——
     * 这时候画树就是往拖拽帧里塞几十毫秒的 DOM。所以它只要"数据进缓存"，
     * 真正铺出来等抽屉落定后由 paintFileListFromCache() 同步做。 */
    if (opts.prefetch) return;
    /* ②' 对账：网络回来这一版和屏上那份一样（同一个工作区、同一批路径/大小/时间）就不重画。
     * 抽屉每次翻开都会走到这里对一次，而"没变还要重画 160 行"正是第二下翻页的卡顿来源。 */
    const 新指纹 = 列表签名(files, dirData.dirs);
    if (listWs.get(list) === String(wsId) && listSig.get(list) === 新指纹 && list.querySelector('.ofai-file-row')) {
        return;
    }
    const data = {
        wsId,
        files,
        dirs: dirData.dirs,
        tree: buildTree(files, dirData.dirs),
    };
    await paintTreeInto($(targetId) || list, data);
}

// ── 文件列 / 引用按钮 ────────────────────────────────────────────────────

/**
 * 把某个工作区文件"引用"进输入框（文件行上的「引用」按钮走这里）。
 *
 * 走的是 select-insert.js 里那条**引用清单**的路（跟"选中一段文字 → 插入到光标处"同一条）：
 * 输入框里只多一个 ［引用N］ 指代，原文/路径作为随消息走的块。
 * 动态 import 是为了不让 files.js 的加载依赖 select-insert 那一大串（它还要 dom/shield），
 * 侧栏没开、用不到这个按钮的时候就没必要把它们拉起来。
 */
async function citeFileFlow(path) {
    const p = String(path || '');
    if (!p) return null;
    try {
        const m = await import('../src/select-insert.js');
        const rec = await m.quoteWorkspaceFile(p);
        if (rec) toast('success', '已引用 ' + citeWsPath(p) + '；可继续输入编辑要求');
        return rec;
    } catch (e) {
        failToast('未能插入引用。请再次点击「引用」。', e);
        return null;
    }
}

/**
 * 把某个工作区**目录**"引用"进输入框（目录行上的「引用」按钮走这里）。
 *
 * 走的是跟文件引用**同一条通道**（select-insert.js 那套引用清单），没有另造一套：
 * 用它的 `planQuote()` 造规格、它的 `describeSource()` 生成来源行、它的
 * `addQuoteAndMark()` 记进 `OFAI.pendingQuotes` 并把 ［引用N］ 插到光标处；
 * 消息组装（quotes.js 的 buildQuoteSection）一个字都不用改 ——
 * 所以目录引用和文件引用在 AI 那边是同一个格式，只是内容说明不同。
 * **没有改 select-insert.js**：那条路要的三个函数本来就是它导出的。
 *
 * 跟文件引用不同的地方（也都是照着文件那套的字段名来定的）：
 *   · `src.kind = 'wsdir'` + `src.wholeDir = true` —— "这是目录"的结构化标记
 *     （文件那边是 `kind='wsfile'` + `wholeFile=true`）；
 *   · `src.wsPath` / `src.path` 跟文件引用**同一个字段名**，值是目录路径（`ws/<目录>`）；
 *   · 正文一个字都不带（`text` 留空），只给路径 + "里面怎么查看"的说明 ——
 *     **绝不**把目录里所有文件的内容塞进消息，那会直接把上下文炸掉；
 *   · `kind` 记成 `'file'` 是必须的：quotes.js 的 `buildQuoteEntry()` 只有看到
 *     `kind === 'file'` 且 `cite` 非空时，才走"内容见工作区 <path>（需要时读它）"，
 *     否则会退回"内容：\n<正文>"那个分支（目录没有正文可给）。
 */
async function citeDirFlow(dirPath) {
    const p = String(dirPath == null ? '' : dirPath).replace(/^\/+/, '').trim();
    if (!p) return null;
    try {
        const m = await import('../src/select-insert.js');
        const cite = m.asWorkspaceCite(p);              // ws/<目录>
        const src = {
            kind: 'wsdir',
            ofai: true,        // describeSource 靠这个认它是酒保自己的来源，别再套一层「酒馆「…」区域」
            wholeDir: true,
            region: '工作区目录「' + p + '」',
            wsPath: p,
            path: cite,
            snapshot: false,   // 目录本身不是快照：里面有什么随 AI 改动而变，引用只说"去哪个路径看"
            // 工具名是照 tools.js 里的真名写的：library_ls（列目录，参数 path）、
            // library_read（读文件，参数 path）。见 tools.js 里两个工具的 parameters。
            pathNote: '（这是目录，不是文件：看里面有什么就用 library_ls path="' + cite + '"，'
                + '读里面某个文件再用 library_read path="' + cite + '/<文件名>"。'
                + '这条引用只给路径，没有把目录里各个文件的内容搬进消息）',
        };
        const spec = m.planQuote({ path: p, cite, text: '', src, srcLine: m.describeSource(src) });
        // 侧栏没开就先开：跟 select-insert.js 里 pushQuote() 的顺序一致 ——
        // 输入框在屏幕外时插指代会把视口一起滚过去，用户就看不到插到哪儿了。
        // （文件引用那条路是在 quoteWorkspaceFile → pushQuote 里做的，这里得自己做一遍，
        //   因为 pushQuote 没有导出、而我不改那个文件。）
        const silent = isMobileLayout();
        if (!silent && !(OFAI.sidebarOpen && document.getElementById('ofai-input'))) {
            try {
                const { openSidebar } = await import('./sidebar.js');
                openSidebar();
            } catch { /* 开不了就照插；下面那条路本来也不依赖侧栏开没开 */ }
        }
        const rec = m.addQuoteAndMark(spec, { silent });
        if (rec) toast('success', '已引用目录 ' + cite + '/；可继续输入处理要求');
        return rec;
    } catch (e) {
        failToast('引用未插入输入框。请重新点击「引用」', e);
        return null;
    }
}

/** 侧栏标题栏那颗「文件」按钮用它开合文件列表（电脑端收起来 = 这一列整个不占地方）。 */
export function toggleFilePanel() {
    OFAI.filePanelCollapsed = !OFAI.filePanelCollapsed;
    syncFilePanelCollapsed();
    persistChromePrefs();
    return !OFAI.filePanelCollapsed;
}

/* 桌面文件列显隐只用 transform，不再做 clip-path/遮罩。
 * CSS 把列放在侧栏自己的层叠上下文里 z-index:-1：整块仍属于侧栏这层，但排在侧栏背景与内容下面。
 * 列从 translateX(100%)（全在侧栏背后）滑到 0（贴在侧栏左边）时，伸进侧栏的那部分由浏览器直接按
 * 侧栏不透明背景遮掉；可见宽度随位移自然变宽。只改合成层位移，不裁切、不遮罩、不重排。 */
const FILE_COL_MOTION_MS = 300;
// 「打开」与「收起」各自保留最合适的正向曲线，不再一刀切，也不靠 reverse() 倒放：
//   · 打开沿用 v2.5.31 及以前用户认可的急起缓停（快响应、轻贴边）；
//   · 收起沿用 v2.5.32 起认可的缓入（慢起步、后段加速滑进侧栏背后）。
// v2.5.32 为修正关闭而把打开也改成缓入，结果打开前段几乎不动，丢掉了原先的手感。
const FILE_COL_OPEN_EASE = 'cubic-bezier(0.22,1,0.36,1)';
const FILE_COL_CLOSE_EASE = 'cubic-bezier(0.42,0,1,1)';
// 侧栏收起用 styles 里的 transition: transform .3s ease；列相对左边缘同步向右让出，必须与父级同一曲线。
const SIDEBAR_COL_EASE = 'ease';
let fileColMotion = 'hidden';      // hidden（期望隐藏）| shown（期望显示）
let fileColAnimation = null;

function cancelFileColAnimation() {
    if (fileColAnimation) { try { fileColAnimation.cancel(); } catch { /* ignore */ } }
    fileColAnimation = null;
}

function takeFileColOffStage(panel) {
    cancelFileColAnimation();
    panel.classList.remove('ofai-filecol-leaving');
    panel.classList.remove('ofai-filecol');
}

function attachFileColFinish(panel, anim, mode) {
    anim.onfinish = () => {
        if (fileColAnimation !== anim) return;
        // 文件按钮关闭、随侧栏收起都用正向离场动画到终点；只有打开动画不能在隐藏态收尾。
        if (fileColMotion === 'hidden' && mode !== 'opening') {
            takeFileColOffStage(panel);
        }
    };
}

function currentTranslateX(panel) {
    try {
        const tr = getComputedStyle(panel).transform;
        if (!tr || tr === 'none') return 0;
        return new DOMMatrixReadOnly(tr).m41 || 0;
    } catch { return 0; }
}

/** 从当前实际位移正向滑到目标位置；被打断的折返按剩余路程缩短时间，方向各自的曲线不变。 */
function runFileColMotion(panel, fromX, toX, mode, duration = FILE_COL_MOTION_MS, easing = FILE_COL_CLOSE_EASE) {
    cancelFileColAnimation();
    const anim = panel.animate([
        { transform: `translateX(${fromX}px)` },
        { transform: `translateX(${toX}px)` },
    ], { duration: Math.max(1, Math.round(duration)), easing, fill: 'both' });
    fileColAnimation = anim;
    attachFileColFinish(panel, anim, mode);
    return anim;
}

/**
 * @param wantShown 当前布局是否要独立列
 * @param panel 文件面板
 * @param {boolean} dismissWithSidebar 是“侧栏正在收起”触发的退出，不是关闭文件列按钮
 */
function applyFileColMotion(wantShown, panel, dismissWithSidebar = false) {
    if (!panel) return;
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const canAnimate = !reduce && typeof panel.animate === 'function';
    if (wantShown) {
        const wasHidden = fileColMotion === 'hidden';
        // 关闭途中再打开：先量此刻的真实位移，再把旧动画取消、从当前位置正向缓入到 0，不能倒放。
        const inFlight = !!(fileColAnimation && fileColAnimation.playState !== 'idle');
        const resumeX = wasHidden && inFlight ? currentTranslateX(panel) : null;
        fileColMotion = 'shown';
        panel.classList.add('ofai-filecol');
        panel.classList.remove('ofai-filecol-leaving');
        if (!canAnimate) { cancelFileColAnimation(); return; }
        if (wasHidden) {
            const width = panel.getBoundingClientRect().width || fileColWidth();
            const fromX = resumeX == null ? width : resumeX;
            const distance = Math.min(width, Math.abs(fromX));
            const ms = Math.max(1, FILE_COL_MOTION_MS * (distance / Math.max(1, width)));
            runFileColMotion(panel, fromX, 0, 'opening', ms, FILE_COL_OPEN_EASE);
        }
        return;
    }
    // 同一轮退出里的重复布局通知（例如侧栏动画期间的 resize/RO）不能取消动画或提前摘掉类。
    if (fileColMotion === 'hidden' && fileColAnimation && fileColAnimation.playState !== 'idle') return;
    const wasShown = fileColMotion === 'shown';
    fileColMotion = 'hidden';
    if (!canAnimate || !wasShown || !fileColAnimation || fileColAnimation.playState === 'idle') {
        takeFileColOffStage(panel);
        return;
    }
    panel.classList.add('ofai-filecol-leaving');
    if (dismissWithSidebar) {
        // 侧栏左缘向右跑 p 个自身宽度；列在父级内也向右让 p 个自身宽度。
        // 合成后列左缘多走一倍行程，越过移动的左缘进入侧栏背后；相对左缘从 [-w,0] 滑到 [0,+w]。
        // 两条都是等时 300ms/ease，所以可见宽度随收起进度缩小，左缘滑到中途时各露一半。
        const width = panel.getBoundingClientRect().width || fileColWidth();
        const fromX = currentTranslateX(panel);
        runFileColMotion(panel, fromX, width, 'sidebar-closing', FILE_COL_MOTION_MS, SIDEBAR_COL_EASE);
        return;
    }
    // 文件「收起」按钮：另起正向离场缓入动画，保留 v2.5.32 的好关闭手感；
    // 不回放/倒放打开动画，两个方向不再互相绑死。
    const width = panel.getBoundingClientRect().width || fileColWidth();
    const fromX = currentTranslateX(panel);
    const distance = Math.min(width, Math.abs(width - fromX));
    const ms = Math.max(1, FILE_COL_MOTION_MS * (distance / Math.max(1, width)));
    runFileColMotion(panel, fromX, width, 'closing', ms);
}

/**
 * 按当前窗口算一次三种布局里该用哪一种，并把结果落到 DOM 上（类 + 几个内联几何）。
 *
 * **只做布局，不碰内容**：树的渲染、折叠、刷新、隐藏目录开关全在别处，这里只是把
 * 「这块面板现在该待在哪儿、多宽、占不占流」算出来。所有几何都从**真实矩形**读，
 * 不猜（侧栏被拖宽、键盘弹出、地址栏收放都会变）。
 */
export function syncFileColumnLayout(force, knownSbW) {
    if (typeof document === 'undefined' || !document.body) return null;
    const body = document.body;
    const sb = $('ofai-sidebar');
    const panel = $('ofai-file-panel');
    if (!sb || !panel) return null;
    watchCoverTarget(sb);      // 侧栏被重挂过的话，观察目标要跟着换（声明在下面，函数声明会提升）

    const isMobile = !!(window.matchMedia && window.matchMedia(MOBILE_MQ).matches);
    // knownSbW：拖宽度时上层已经知道新宽度了。拿着它就别再读矩形 ——
    // 拖动帧里刚写过 --ofai-w，这时候读矩形等于强制同步一次布局（富内容上一次 95ms 量级）。
    const sbW = Math.round(knownSbW || 0)
        || Math.round(sb.getBoundingClientRect().width)
        || Number(OFAI.sidebarWidth) || 440;
    const colW = fileColWidth();
    const vw = Math.round(window.innerWidth || sbW || 0);
    const open = !!OFAI.sidebarOpen;
    const collapsed = !!OFAI.filePanelCollapsed;
    const inputArea = sb.querySelector(':scope > .ofai-input-area');
    const titleEl = panel.querySelector(':scope > .ofai-panel-title');

    // ── 手机端：侧栏那条宽度把手直接关掉 ──
    // 手机上侧栏宽度被 CSS 钉成 100%（styles.css 里那条媒体查询），拖它**什么都不会变**，
    // 只会在屏幕最左边冒出一条绿色的宽度指示条（用户截图里那条）。既然拖了没用，
    // 就不该让它在全屏（含文件面板铺满）状态下出现 —— 用户的判断是"这个状态下不该出现宽度调整"。
    const dragH = $('ofai-drag-handle');
    if (dragH) dragH.classList.toggle('ofai-nodrag', isMobile);

    // 电脑端独立列：侧栏开着、不是手机、左边还放得下一列（放不下就老实待回侧栏里）
    const roomLeft = vw - sbW;
    const wantCol = !isMobile && open && !collapsed && roomLeft > FILE_COL_MIN;
    // "只够放文件列 + 侧栏主区"：预览在左边站不住了 → 改成铺满屏幕的模态
    const narrow = wantCol && (roomLeft - colW) < PREVIEW_MIN_W;
    // 「固定」按钮已废弃：桌面文件列始终是浮层，不再顶开左侧主区域。
    const pinned = false;
    // 手机：展开时把列表铺成盖住聊天区的一层（不占流，所以不挤压下面的东西）
    const cover = isMobile && open && !collapsed;

    const panelRect = panel.getBoundingClientRect();
    const titleH = titleEl ? Math.round(titleEl.getBoundingClientRect().height) : 0;
    const inputTop = inputArea ? inputArea.getBoundingClientRect().top : 0;
    const coverH = cover
        ? Math.max(80, Math.round(inputTop - panelRect.top - titleH - COVER_GAP))
        : 0;

    // 所有输入都进签名：一样就什么都不做（ResizeObserver 会反复叫，别抖）
    const sig = [isMobile, vw, sbW, colW, open, collapsed, wantCol, narrow, pinned, cover,
        Math.round(panelRect.top), titleH, Math.round(inputTop), coverH].join('|');
    if (!force && sig === lastLayoutSig) return lastFileColState;
    lastLayoutSig = sig;

    body.style.setProperty('--ofai-file-w', colW + 'px');
    body.classList.toggle('ofai-filecol-on', wantCol);
    body.classList.toggle('ofai-filecol-pinned', pinned);
    body.classList.toggle('ofai-filecol-narrow', narrow);
    // 列窄到装不下"类型"时只留字节数（样式见 styles.css 里 body.ofai-filecol-tight 那条）。
    // 按**实测列宽**算，不看窗口：列宽是用户拖出来的，跟窗口没有固定换算关系。
    body.classList.toggle('ofai-filecol-tight', colW < FILE_COL_MIME_MIN);
    // 只有侧栏自己收回时走“跟随左缘向右让入”的专用退出；关闭文件列按钮走独立的缓入正向收起。
    const dismissWithSidebar = !wantCol && open === false && !isMobile;
    applyFileColMotion(wantCol, panel, dismissWithSidebar);
    panel.classList.toggle('ofai-filecover', cover);

    // 手机覆盖层的几何：从标题下面铺到输入框上面（**不碰流**，所以聊天区一动不动）。
    // 收起来/切回电脑端时把这几条内联样式清干净，别让它们跟着面板漂到别的布局里。
    const fbody = panel.querySelector(':scope > .ofai-file-body');
    if (fbody) {
        if (cover) {
            fbody.style.position = 'absolute';
            fbody.style.left = '0';
            fbody.style.right = '0';
            fbody.style.top = titleH + 'px';
            fbody.style.height = coverH + 'px';
            fbody.style.maxHeight = coverH + 'px';
        } else {
            fbody.style.removeProperty('position');
            fbody.style.removeProperty('left');
            fbody.style.removeProperty('right');
            fbody.style.removeProperty('top');
            fbody.style.removeProperty('height');
            fbody.style.removeProperty('max-height');
        }
    }
    // 文件预览那个浮层：窄窗口下让它铺满屏幕（跟手机端一样当模态用）。
    // 只在"确实没地方站"时挂这个类 —— 有地方站的时候它是被文件列挤窄，不是变模态。
    const fpv = $('ofai-file-overlay');
    if (fpv) fpv.classList.toggle('ofai-fpv-modal', narrow);

    lastFileColState = {
        mode: cover ? 'mobile-cover' : (wantCol ? 'desktop-col' : 'inline'),
        pinned, narrow, colWidth: colW, sidebarWidth: sbW, coverHeight: coverH,
    };
    return lastFileColState;
}
let lastLayoutSig = '';

/** 窗口/可见区一变就要重算（侧栏拖宽、键盘弹出、地址栏收放、换设备同步偏好都要跟上）。 */
let fileColWatchBound = false;
let fileColRaf = 0;
let coverRO = null;
let coverROTarget = null;
function bindFileColWatch() {
    if (fileColWatchBound) return;
    fileColWatchBound = true;
    const schedule = () => {
        if (fileColRaf) return;
        fileColRaf = requestAnimationFrame(() => { fileColRaf = 0; syncFileColumnLayout(); });
    };
    window.addEventListener('resize', schedule);
    try {
        const vv = window.visualViewport;
        if (vv) { vv.addEventListener('resize', schedule); vv.addEventListener('scroll', schedule); }
    } catch { /* 没有 visualViewport 就算了 */ }
    const mq = window.matchMedia ? window.matchMedia(MOBILE_MQ) : null;
    if (mq) {
        if (mq.addEventListener) mq.addEventListener('change', schedule);
        else if (mq.addListener) mq.addListener(schedule);
    }
    // 输入框长高（用户打了多行）会把"覆盖区的底边"往上顶，所以输入区本身也要盯。
    // 观察目标挂到哪个元素上会变（侧栏重挂），所以每次 sync 之后对一遍。
    if (typeof ResizeObserver === 'function') {
        coverRO = new ResizeObserver(() => schedule());
    }
}

function watchCoverTarget(sb) {
    if (!coverRO) return;
    const target = sb ? sb.querySelector(':scope > .ofai-input-area') : null;
    if (target === coverROTarget) return;
    if (coverROTarget) { try { coverRO.disconnect(); } catch { /* ignore */ } }
    coverROTarget = target;
    if (target) { try { coverRO.observe(target); } catch { /* ignore */ } }
}

// ── 目录操作（整个分区空了）──────────────────────────────────────────────
//
// 建 / 改名 / 删三条目录操作这一轮**全部**从用户侧拿掉：
//   · 「删除」（目录行右边那颗按钮）→ 改成「引用」（用户要的），deleteDirFlow 没有调用方了；
//   · 双击改名 → 用户明确不要（"双击这种操作没有给用户说明就不要去做，这又不是什么
//     心照不宣的操作"，而且"不希望用户直接编辑工作区"），renameDirFlow 没有调用方了；
//   · 「新建目录」（工具行那颗按钮）→ 用户答复"新建目录按钮也去掉"，createDirFlow 没有调用方了。
// 删函数的同时把随之变成死代码的东西一起清掉：askConfirm()、以及 files.js 里
// dom.js 的 showConfirm / file-preview.js 的 refreshFilePreviewAfterRename /
// persist.js 的 createWorkspaceDir、renameWorkspaceDir、deleteWorkspaceDir 这几个 import。
// （那些**被导出方**本身没动：persist.js 的 createWorkspaceDir / renameWorkspaceDir /
//   deleteWorkspaceDir、file-preview.js 的 refreshFilePreviewAfterRename 都还在，
//   只是 files.js 不再用它们 —— 别的调用方和测试台还用得上。）
//
// **用户失去的能力 & AI 那边的替代路径**（工具名照 tools.js / surfaces.js 里的真名写，
//  下面每条都去代码里核实过，不是照着上一轮的说明抄的）：
//   · 建目录：AI 写文件到新路径（library_write path="ws/新目录/新文件" → surfaces.js 的
//     ws 分支 → persist.writeWorkspaceFile()）之后，**新目录会在列表/树里自己出现** ——
//     原因是 listWorkspaceDirs() = 显式目录 ∪ 从文件路径反推（persist.js 的 inferDirs()），
//     library_ls 走的 listWorkspaceFiles(wsId, prefix) 也是按路径前缀过滤的。
//     ⚠️ 但要说准：writeWorkspaceFile() **并不会**把父目录写进 workspace.dirs
//     （它只 put 一条文件记录），所以那是"反推出来的目录"，不是"记录里的目录"。
//   · **只建一个空目录**：用户侧和 AI 侧现在**都做不到** —— 没有任何工具只创建一个空目录，
//     而空目录也没法从文件路径反推。这是"去掉新建目录按钮"的真实代价。
//   · 改名 / 移动：写新路径 + 删旧路径（library_write 新 path 写一份、旧 path 带 delete=true）。
//   · 删文件：library_write 同一 path 加 delete=true（surfaces.js 的 ws 分支）。
//   · 删目录本身（把 workspace.dirs 里那条记录抹掉）：**AI 侧没有对应工具** ——
//     library_* 那一族只按文件路径操作；删显式目录只有 persist.deleteWorkspaceDir()，
//     而它在 files.js 里已经没有调用方了。所以"删掉一个空目录"这件事，用户和 AI 都做不到
//     （只能先把里面的文件删空，目录行会留下"0 文件"的可折叠空目录）。

/** 标题栏那个「显示隐藏目录」开关。 */
export function toggleHiddenDirsFlow() {
    OFAI.fileTreeShowHidden = !OFAI.fileTreeShowHidden;
    OFAI.settings.fileTreeShowHidden = !!OFAI.fileTreeShowHidden;
    persistChromePrefs();
    syncFilePanelHiddenToggle();
    rerenderTree();
    void refreshFileList();
    /* 右滑的文件页是**第二棵树**（容器 ofai-fd-list），开关一改那边也得重画，
     * 否则翻过去看到的还是切换之前那份结果 —— 明明点了「显示隐藏目录」，
     * 翻过去还是"没有可见文件"。 */
    void refreshDrawerFileList();
}

function syncFilePanelHiddenToggle() {
    const btn = $('ofai-file-hidden-toggle');
    if (!btn) return;
    const on = showHiddenDirs();
    // aria-pressed 是"开关"这个语义本身：光靠文字变化，读屏软件和测试都只能靠猜。
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.innerHTML = iconSvg(on ? 'eye' : 'eye-off', 14);
    btn.title = on ? '隐藏 .ofai/ 等隐藏目录' : '显示 .ofai/、cache/ 等隐藏目录';
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('ofai-switch-on', on);
}

// ── 对外接口 ────────────────────────────────────────────────────────────

/**
 * 打开预览 + 顺手重算一次文件列布局。
 *
 * 为什么必须成对：预览那个浮层在"窄档"下要靠 body.ofai-filecol-narrow + 浮层上的
 * ofai-fpv-modal 才能铺成模态，而那个类是 syncFileColumnLayout() 挂的 —— 浮层是**懒创建**的
 * （第一次打开预览才建出来），建出来之前那一轮 sync 根本看不到它。所以"打开预览"这件事
 * 本身要带一次 sync，否则模态样式要等到下一次窗口变化才生效。
 */
async function openFilePreviewSynced(path) {
    await openFilePreview(path);
    syncFileColumnLayout(true);
}

/** 打开一个文件的预览。**走悬浮窗**（`ui/file-preview.js`）——它和子 agent 面板共用一套壳。
 * 这里保留这个名字是因为 attach.js 等处按名字调它。 */
export async function previewWorkspaceFile(path) {
    await openFilePreviewSynced(path);
}

export function closeWorkspaceFilePreview() {
    closeFilePreview();
}

export function syncFilePanelCollapsed() {
    const wrap = $('ofai-file-panel');
    if (wrap) wrap.classList.toggle('ofai-collapsed', !!OFAI.filePanelCollapsed);
    // 折叠状态也可能是从别处改的（换设备同步过来的 chrome 偏好），标题上的 aria 跟着一起对齐
    const title = wrap && wrap.querySelector(':scope > .ofai-panel-title');
    if (title) {
        title.setAttribute('aria-pressed', OFAI.filePanelCollapsed ? 'true' : 'false');
        title.setAttribute('aria-expanded', OFAI.filePanelCollapsed ? 'false' : 'true');
    }
    // 侧栏标题栏那颗「文件」按钮也跟着亮/灭（它和面板标题是同一个开关的两个入口）
    const headBtn = $('ofai-file-toggle-btn');
    if (headBtn) {
        const shown = !OFAI.filePanelCollapsed;
        headBtn.setAttribute('aria-pressed', shown ? 'true' : 'false');
        headBtn.classList.toggle('ofai-switch-on', shown);
    }
    // 电脑端"收起 = 这一列整个不占地方"，所以收起/展开必须重算布局
    syncFileColumnLayout(true);
}

export function mountFilePanel(parent) {
    const wrap = document.createElement('div');
    wrap.className = 'ofai-file-panel';
    wrap.id = 'ofai-file-panel';
    wrap.classList.toggle('ofai-collapsed', !!OFAI.filePanelCollapsed);

    const title = document.createElement('div');
    title.className = 'ofai-panel-title';
    title.setAttribute('role', 'button');
    title.setAttribute('aria-pressed', OFAI.filePanelCollapsed ? 'true' : 'false');
    title.setAttribute('aria-expanded', OFAI.filePanelCollapsed ? 'false' : 'true');
    const lab = document.createElement('span');
    lab.className = 'ofai-panel-title-text';
    lab.textContent = '文件';
    const chev = document.createElement('span');
    chev.className = 'ofai-panel-chevron';
    title.appendChild(lab);
    title.appendChild(chev);
    // 这行「文件」在**电脑端是不存在的**（styles.css 里 @media (min-width: 769px) 整条 display:none）：
    // 电脑端开合文件列只有顶部那颗「文件」按钮一个入口。手机端反过来，这行是**唯一**入口。
    //
    // 点它的分支必须跟顶部那颗按钮**走同一条路**（toggleFilePanel），不能只切个类名 ——
    // 只切类名的话手机端拿不到 syncFileColumnLayout 算出来的覆盖几何，展开就只有
    // "面板自己 220px 高"那半截（用户图四红框），下面还顶着聊天区。
    title.onclick = (e) => {
        if (e.target.closest('button')) return;
        toggleFilePanel();
    };

    const body = document.createElement('div');
    body.className = 'ofai-file-body';
    const hdr = document.createElement('div');
    hdr.className = 'ofai-file-hdr';
    hdr.innerHTML = '<span>工作区文件</span>';
    // 这里从前还有一颗「新建目录」（createDirFlow）。用户把用户侧的编辑入口全清掉了：
    // "我希望用户直接编辑工作区（不要）" —— 建空目录也是往工作区里添东西，所以这一颗也删了。
    // 代价（用户再也建不了**空**目录）与 AI 侧的替代路径写在文件头那段注释里。
    const hiddenBtn = document.createElement('button');
    hiddenBtn.className = 'ofai-header-btn';
    hiddenBtn.id = 'ofai-file-hidden-toggle';
    // 文字 / title / aria-label 在建的时候就写死一份：
    // 状态同步（syncFilePanelHiddenToggle）要等挂进 DOM 之后才跑得到，中间那一拍按钮是全空的
    // —— 真机上就变成"标题栏上有个不知道干什么的空胶囊"。
    hiddenBtn.innerHTML = iconSvg('eye-off', 14);
    hiddenBtn.title = '显示 .ofai/、cache/ 等隐藏目录';
    hiddenBtn.setAttribute('aria-label', hiddenBtn.title);
    hiddenBtn.setAttribute('aria-pressed', 'false');
    hiddenBtn.onclick = (e) => { e.stopPropagation(); toggleHiddenDirsFlow(); };
    const tog = document.createElement('button');
    tog.className = 'ofai-header-btn';
    tog.innerHTML = iconSvg('refresh-cw', 14);
    tog.title = '刷新文件列表';
    tog.setAttribute('aria-label', tog.title);
    /* 和手机端那颗同一个反馈：转一圈 + 震一下（桌面上基本没有振动马达，静默跳过） */
    tog.onclick = (e) => {
        e.stopPropagation();
        转一圈(tog.querySelector('svg') || tog);
        refreshFileList();
    };
    hdr.appendChild(hiddenBtn);
    hdr.appendChild(tog);
    const list = document.createElement('div');
    list.className = 'ofai-file-list';
    list.id = 'ofai-file-list';
    body.appendChild(hdr);
    body.appendChild(list);

    // ── 列宽拖拽把手（只在电脑端那一列真的存在时显示，见 styles.css）──
    // 做法**照抄侧栏那条 #ofai-drag-handle**：绝对定位在左边界外沿、pointerdown 起拖、
    // rAF 合帧、拖的时候给 body 挂 ofai-resizing（关掉 right 的过渡，不然会追着鼠标漂）、
    // 松手才 persistChromePrefs() 落盘。不另造一套手势。
    const colH = document.createElement('div');
    colH.id = 'ofai-file-resize';
    colH.title = '拖动调整文件面板宽度（' + FILE_COL_MIN + '–' + FILE_COL_MAX + ' 像素）';
    colH.setAttribute('aria-label', colH.title);
    let colResizing = false;
    let colRaf = 0;
    let colLastX = 0;
    const stopColResize = () => {
        if (!colResizing) return;
        colResizing = false;
        if (colRaf) { cancelAnimationFrame(colRaf); colRaf = 0; }
        colH.classList.remove('active');
        document.body.classList.remove('ofai-resizing');
        syncFileColumnLayout(true);
        persistChromePrefs();          // 松手才落盘：跟侧栏宽度那套同一时机
    };
    colH.addEventListener('pointerdown', (e) => {
        // 这一列不存在（手机端 / 收起来了）时不该有任何拖拽行为，哪怕有合成事件打上来
        if (!document.body.classList.contains('ofai-filecol-on')) return;
        colResizing = true;
        colLastX = e.clientX;
        colH.classList.add('active');
        document.body.classList.add('ofai-resizing');
        try { colH.setPointerCapture(e.pointerId); } catch { /* 合成事件没有真指针，忽略 */ }
        e.preventDefault();
    });
    colH.addEventListener('pointermove', (e) => {
        if (!colResizing) return;
        colLastX = e.clientX;
        if (colRaf) return;
        colRaf = requestAnimationFrame(() => {
            colRaf = 0;
            const sideEl = $('ofai-sidebar');
            // 这一列的右边界就是侧栏的左边界（styles.css 里 right: var(--ofai-w)），
            // 所以宽度 = 那条边到鼠标的距离。从真实矩形读，不猜侧栏有多宽。
            const rightEdge = sideEl ? sideEl.getBoundingClientRect().left : (window.innerWidth - (Number(OFAI.sidebarWidth) || 440));
            const w = setFileColWidth(rightEdge - colLastX);
            document.body.style.setProperty('--ofai-file-w', w + 'px');
            syncFileColumnLayout(true);
        });
    });
    colH.addEventListener('pointerup', stopColResize);
    colH.addEventListener('pointercancel', stopColResize);
    colH.addEventListener('lostpointercapture', stopColResize);
    // 双击把手 = 复位到默认宽度（dockview 的 sash 双击也是复位：不用记着默认值去手拖）
    colH.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!document.body.classList.contains('ofai-filecol-on')) return;
        const w = setFileColWidth(FILE_COL_WIDTH);
        document.body.style.setProperty('--ofai-file-w', w + 'px');
        syncFileColumnLayout(true);
        persistChromePrefs();
    });

    wrap.appendChild(title);
    wrap.appendChild(colH);
    wrap.appendChild(body);
    parent.appendChild(wrap);
    syncFilePanelHiddenToggle();
    // 布局这几条必须在 refreshFileList() 之前挂好：refresh 结束时会 sync 一次几何，
    // 监听器晚挂的话"拖窗口 / 键盘弹出"那一档就没人管了。
    bindFileColWatch();
    watchCoverTarget(parent);
    syncFileColumnLayout(true);
    refreshFileList();
    return wrap;
}
