/**
 * EJS 求值支持：把"提示词里能写模板"这件事收成**一个**入口。
 *
 * ── 能力从哪来 ────────────────────────────────────────────────────────────────
 * 模板语法是**第三方扩展**「提示词模板」（ST-Prompt-Template）提供的，不是酒馆自带的。
 * 它没有走 registerExtensionApi，只在 `globalThis.EjsTemplate` 上挂了一组函数，
 * 所以这里只能探测那个全局：
 *   · `await EjsTemplate.prepareContext(env?, end?)` → 约 90 个变量的执行环境
 *   · `await EjsTemplate.evalTemplate(code, ctx?, options?)` → 返回字符串；
 *     code 里没有 `<%` 时原样返回（这一点不能当判据用：那也会把没装扩展的路径掩盖掉）
 *
 * ── 顺序为什么是"先宏、后 EJS" ────────────────────────────────────────────────
 * 那个扩展自己的管线就是：酒馆先做完宏替换，它再处理 `<% %>`。
 * 反过来的话，写在 `<% %>` 里的 JS 拿到的还是 `{{char}}` 这种没展开的原文，
 * 而 `{{getvar::x}}` 这类宏又是用户最常跟 EJS 混着写的 —— 顺着它自己的顺序最不容易出意外。
 *
 * ── 不抛错是刻意的（与 ofai-old 的选择相反）──────────────────────────────────
 * ofai-old 在"文本含 `<%` 但扩展不可用"时直接抛（见 library.js 的 compileRawContent，
 * 那是"预览编译结果"那条路，抛错是对的：它必须如实说"这不是编译结果"）。
 * 这里不行：这些文本是**系统提示词和任务说明**，抛错等于把用户这一整轮生成搞挂，
 * 而缺一个可选扩展只该降级。所以这里返回原文 + 记一条日志。
 * 但**降级必须留痕** —— 静默返回原文会让人以为模板跑过了（"我明明写了 EJS，怎么没生效"），
 * 所以两种情况（不可用 / 求值抛错）都写 addLog，把原始错误原样带进去。
 *
 * ── 这里也管"酒保数据 → EJS" ─────────────────────────────────────────────────
 * installEjsBridge()：挂一次酒馆的 `prompt_template_prepare`，把酒保自己的只读数据塞进
 * 那个扩展准备好的 context 对象里，于是模板里能写 `<%= ofai.workspace.name %>`。
 * 只挂只读/轻量的东西：会写盘、删东西、改设置、发请求的函数一个都不挂（模板是可选扩展执行
 * 页面上下文的入口，不该顺手给出去一个能改工作区的句柄）。读数据的那几个助手也都是只读的，
 * 且一律走 persist.js / ws-policy.js / state.js 现成的口，不自己碰存储。
 *
 * ── 命名：**一种能力只留一个名字**（用户点名的口径）────────────────────────────
 * 上下文里每一个能力只有一个名字：命名空间 `ofai.` + 下划线主名，与本项目给 AI 的工具
 * **同名同词**（`workspace_read_file` / `library_read` / `inspect_env` / `todo_write`…）。
 *
 * 这一版之前每个能力挂过三个名字（下划线主名 + 驼峰兼容别名 + 短别名），现在全拆了。
 * 理由不是"破坏性可接受"，而是**用户点名的口径：这个插件还没有分发过** ——
 * 没有用户手上握着旧写法，也就没有"兼容"要照顾（"什么破坏不破坏的，插件还没分发呢"）。
 * 那三个名字换来的只有"同一个能力该写哪个"的迷惑，以及指南与断言的面积翻倍
 *（一个能力三行文档、三类名字三条断言）。零负担时，多个名字是纯亏。
 *
 * ⚠️ 唯一还会撞名的地方是「提示词模板」那个扩展自己准备的 context —— 我们写进去的就是
 *    它**即将使用**的那一个对象，同名键 = 把它的函数覆盖掉。所以作用域里每个顶层名字都要与
 *    `EJS_EXTENSION_RESERVED_NAMES`（从它的 src/function/ejs.ts 逐行抄的静态快照）比对一遍，
 *    撞名由 `ofaiTemplateNameAudit()` 如实报出来。
 *
 * ── 这里还管"设置面板那一节怎么写" ──────────────────────────────────────────
 * EJS_TEMPLATE_GUIDE_* 是「关于」里那一节「模板（EJS）怎么用」的**唯一**来源。
 * 口径（用户第四次点名的）：这一节写的是"我们多出来的部分"，也就是用户照着它才知道
 * 模板里能写哪些名字 —— 不再用篇幅去讲 EJS 是什么、有什么风险（那是「提示词模板」
 * 这个扩展自己的说明该管的事）。所以它是**用法指南**：每个名字配一段"你想干什么"
 * 加一行可以直接抄的写法，还要写明哪几个要 await。
 * 呈现方式（用户第五次点名的）：那一节画成**两列表格**（"你想干什么" / "写法"），
 * 一行一条、代码单独占一格 —— 以前是"描述 → 代码"挤在一行里的流水文字，用户的原话是
 * "这也太不规整了"。表格的 HTML 由 `ejsTemplateGuideHtml()` 出，观感（等宽字体、底色、
 * 深浅两套）全在 ui/styles.css 里，这一层一个内联颜色都不写。
 *
 * 为什么指南和接口清单是同一份数据：两者分开写的那一版，出现"接口加了、指南没写"的漂移
 * 只是时间问题，而这种漂移对用户是**静默**的 —— 他会以为这个功能不存在。
 * 测试台因此遍历 ofaiTemplateScope() 的每一个键、要求在指南正文里找到它，缺一个就红；
 * 反方向也有一条：指南里写出来的 `ofai.<名字>` 必须都是作用域里真有的名字
 * （写了不存在的名字，用户抄出来的是报错）。两边各钉一条，谁也别想偷偷多一层。
 *
 * ── 这里还管"那个扩展在场时说一次" ────────────────────────────────────────────
 * maybeShowEjsNotice()：两个扩展**同时在场**会多出后果，这个提醒只讲那些后果。
 * 那个扩展自己会在世界书、预设、角色卡、楼层里执行 JavaScript —— 那是**它自己的风险**，
 * 该由它的作者告知，用户装它的时候就已知情并自愿承担，所以这个提醒**不再复述**。
 * 我们要告知的只有联动新增的那两件（多出来的两个求值点 / 反方向的数据流向），
 * 以及"协作偏好是工作区文件、AI 自己能改"这条**由我们自己造成**的后果。
 * 一次性、带文案版本号，只有真的装了才提醒（详见下面那一段注释）。
 */
import { OFAI, snapshotSession } from './state.js';
import { describeWsPolicy } from './ws-policy.js';
import { addLog } from '../ui/log.js';

/** 模板语法的最小判据。有 `<%` 才可能含 EJS；其余一律当普通文本。 */
export const EJS_MARK_RE = /<%/;

/**
 * 那个扩展此刻在不在（每次现问，不吃缓存）。
 *
 * 为什么现问而不是模块加载时问一次：扩展是**异步加载**的，酒馆启动时它可能还没挂上来。
 * 缓存一个 false 会让"用户后来才装/启用它"永远不生效，而缓存 true 会在它被卸载后骗人。
 * 这个判断本身极便宜（两次属性读），不值得为它冒一次缓存过期。
 *
 * 反向控制 `__ofaiNoEjs`（**只有测试台会设置**，生产永不设置）：
 * 恒假，装回"这个扩展不存在"的世界 —— 用来证明"含 <% 但不求值"那条路真的在跑。
 */
export function ejsAvailable() {
    if (globalThis.__ofaiNoEjs === true) return false;
    return typeof globalThis.EjsTemplate?.evalTemplate === 'function';
}

// ── 一次性提醒：那个扩展在场时，**我们**多出来了什么后果 ──────────────────────
//
// 口径变更（用户点名）：只讲"两个扩展联动之后多出来的后果"，**不复述「提示词模板」自己的风险**。
// 「世界书/预设/角色卡里的代码会跑、没有沙箱没有超时」是**那个扩展自己的事**，该由它的作者告知；
// 用户装它的时候就已经知道并自愿承担了 —— 我们再说一遍，等于替别人背锅，还把自己新增的后果淹掉。
//
// 我们要告知的只有两件（都在下面 EJS_NOTICE_BODY 的注释里逐条对应）：
//   · 我们多出来的两个求值点（每个 agent 的角色提示 / 协作偏好），且**协作偏好是工作区文件、
//     AI 自己能改** ⇒ AI 写进去的东西会在用户浏览器里跑；
//   · 反方向：酒保的数据会交给「提示词模板」，它在世界书/预设里写的模板能直接取用。
//
// 为什么是"一次性 + 版本号"：每次都弹会被当成噪音点掉，从此再也不看；一次都不弹等于不存在。
// 版本号（而不是 boolean）是为了让**文案本身**能再发一次：以后多说了一件重要的事，加一版即可。
//
// ⚠️ 下面这批调用点是**核实过的背景资料**（当初用来确认"那个扩展确实到处求值"），
//    现在的文案不再引用它们，留着是为了以后要核对"我们到底多出来哪两个求值点"时有据可查：
//   世界书条目  src/utils/evaluate.ts:116 / src/modules/handler.ts:686
//   提示词预设  src/function/ejs.ts:385（getPresetPrompt）+ 组装后的提示词 handler.ts:264
//   角色卡字段  src/modules/handler.ts:703（description + scenario）
//   聊天楼层    渲染时 handler.ts:540；**发给模型的那一份**被 handler.ts:856 的正则剥掉
//   快捷回复    src/function/ejs.ts:435（模板里取用时才求值）
//   变量值      不被当模板求值（src/function/variables.ts 里没有 evalTemplate）
// 沙箱默认关：那个扩展的 settings 里 `sandbox` 默认 false（src/modules/ui.ts:25），
// 代码直接在这一页的上下文里跑；求值路径上没有任何超时。

/**
 * 提醒文案的版本。**文案有实质改动就 +1** —— 用户会再看到一次新的那一份。
 *
 * 1 → 2：文案从"技术清单"改成给外行的三句话（同一批事实，只是换了说法）。
 * 2 → 3：文案改口径 —— **只讲两个扩展联动之后多出来的后果**，不再复述"提示词模板"自己的风险。
 *        （旧文案讲的是"世界书/预设/角色卡里的代码会跑"，那是**提示词模板作者**自己的事：
 *        用户装它的时候就已知情并自愿承担。我们的弹窗再讲一遍，等于替别人背锅、还冲淡了我们这两条。）
 * 不改版本号的话，已经看过旧文案的人永远看不到新的这一份；而这正是他们最该看到的那一份。
 */
export const EJS_NOTICE_REV = 3;

/**
 * 弹窗标题。**给外行看**，所以不出现扩展名、`JavaScript`、`执行` 这类半术语。
 *
 * 为什么标题只说"被当代码运行"不说"执行提示词里的 JavaScript"：用户不需要知道代码写在哪、
 * 是什么语言，只需要一眼认出"我这边写提示词的地方，也会被当代码读"。
 * 标题里点名「提示词模板」是必须的：只讲后果不讲是谁跟谁联动，用户会以为是酒保自己在跑代码。
 */
export const EJS_NOTICE_TITLE = '安装「提示词模板」后，酒保的提示词也会作为代码执行';

/**
 * **常驻**那一行（设置面板「当前工作区权限」里），也是弹窗正文的第一句。
 *
 * 为什么两处只留这一份常量：两份各写一遍的提醒迟早会有一处过期，而"过期的安全提醒"比没有更糟
 * —— 用户会按旧的那份做决定。测试台也是拿这一行跟弹窗正文做逐字比对（同源是机械保证，不靠自觉）。
 *
 * 为什么必须短：这一行在权限界面里是**一直占地方**的，长了会被跳读；它只负责"让这件事
 * 被看见 + 最坏后果"，细节在弹窗和文档里。
 */
export const EJS_NOTICE_LINE = '安装酒保后，每个子 Agent 的角色提示和协作偏好也会作为代码执行。';

/**
 * 弹窗正文的**后两句**（第一句就是上面那一行，见 EJS_NOTICE_DETAIL）。
 *
 * 为什么把它拆成单独一个常量：测试台要能对"正文有多长"下限（用户点名要求"三句以内、别太长"），
 * 而长度只有对**正文整体**量才有意义 —— 单独导出就不用去字符串里找句子。
 *
 * 为什么是这三句、且只有这三句 —— **口径是"只讲联动后果，不复述提示词模板自己的风险"**：
 *   （1）多出来哪两个地方会被当代码跑（那一行里：角色提示 + 协作偏好）；
 *   （2）其中一个（协作偏好）是工作区文件、**AI 自己能改** ⇒ AI 写进去的东西会在用户浏览器里跑
 *       —— 这是"多出来的后果"里唯一**由我们自己造成**的那一条，也是唯一能做点什么的一条；
 *   （3）反方向：酒保的数据（工作区、酒保对话、工作区文件列表）会交给「提示词模板」，
 *       用户在世界书和预设里写的模板就能直接取用它们。
 * 为什么**不再**提"世界书/预设/角色卡里的代码会跑、没有沙箱、没有超时"：那些是「提示词模板」
 * 这个扩展自己的风险，该由**它的作者**告知；用户装它的时候就已经知道并且自愿承担了。
 * 我们再复述一遍，既替别人背了锅，又把自己真正新增的那两条后果（2）（3）淹没在里面。
 * 术语（内联代码块、扩展配置项名、命令名、出错时的降级顺序）一律不写：
 * 那是给维护者看的，写进来只会让外行整段跳过。
 */
export const EJS_NOTICE_BODY = '协作偏好保存在工作区中，AI 可以编辑它。AI 写入的模板代码会在你的浏览器中执行。'
    + '「提示词模板」也能访问酒保的工作区、对话和工作区文件列表。世界书和预设中的模板可直接使用这些数据。';

/** 弹窗正文：常驻那一行（第一句）+ 后两句，合成给外行看的三句话。 */
export const EJS_NOTICE_DETAIL = EJS_NOTICE_LINE + '\n\n' + EJS_NOTICE_BODY;

/** 已经按哪一版文案提醒过（0 = 从没提醒过）。读不出数就当 0。 */
export function ejsNoticeShownRev() {
    const n = Number(OFAI.settings && OFAI.settings.ejsNoticeShownRev);
    return Number.isFinite(n) ? n : 0;
}

/**
 * 记下"这一版文案已经提醒过"，并落盘。
 *
 * 为什么**先同步改内存**、落盘另开一路（不 await）：弹窗的关闭回调是个普通 onclick，
 * 没有人在等它的返回值；而"关掉之后不再弹"必须立刻成立（下一次开面板就可能在同一个 tick 里发生）。
 * 落盘走动态 import 是为了不在模块加载期就把 persist.js 拉进来 —— ejs-support.js 也会被
 * 单独 import（测试台、工具链），那些环境里没有酒馆的存储层。
 */
export function markEjsNoticeShown() {
    try { OFAI.settings.ejsNoticeShownRev = EJS_NOTICE_REV; } catch { /* 设置袋不可写也不该让弹窗关不掉 */ }
    import('./persist.js')
        .then((m) => { try { m.saveSettings(); } catch { /* 落盘失败下次还会提醒，比静默丢掉强 */ } })
        .catch(() => { /* 同左 */ });
    return EJS_NOTICE_REV;
}

/**
 * 该提醒就提醒一次。**两处触发点（index.js 的 init() 与打开设置面板）都调这一个函数**：
 *   · 先装提示词模板、后装酒保 ⇒ 启动那一次提醒；
 *   · 先装酒保、后装提示词模板 ⇒ 用户第一次打开设置面板时提醒。
 * 只覆盖其中一种顺序，就一定会漏掉一半用户。
 *
 * 三种"什么都不做"的情形，理由各不相同：
 *   · `ejsAvailable()` 为假：没有的东西不用提醒。**而且绝不写标记** —— 写下去，用户以后真装了
 *     就永远看不到这次提醒了（那恰好是最该看到的时机）。
 *   · 已经按这一版提醒过：不再打扰。
 *   · 提醒已经开着一个：重复调用（init 与开面板可能挨得很近）不该叠出两个弹窗。
 *
 * 反向控制 `__ofaiNoEjsNotice`（**只有测试台会设置**，生产永不设置）：直接返回 false，
 * 忠实装回"加这个提醒之前"的世界（什么都不弹、标记也不写），用来自证那几条断言真的在盯它。
 *
 * @returns {Promise<boolean>} 这一次是否真的把提醒弹出来了
 */
let noticeOpening = false;
export async function maybeShowEjsNotice() {
    if (globalThis.__ofaiNoEjsNotice === true) return false;
    if (!ejsAvailable()) return false;
    if (ejsNoticeShownRev() >= EJS_NOTICE_REV) return false;
    if (typeof document === 'undefined') return false;
    if (document.getElementById('ofai-ejs-notice-modal')) return false;
    // 首次启动的酒馆设置还在路上：先等引导入口判定是不是新安装，期间设置面板也不许抢先弹。
    if (globalThis.__ofaiFirstRunDeferred === true) return false;
    // 首次安装引导正在展示时，联动提醒已经嵌在引导最后一页，绝不再另弹一个压上来。
    // 引导完成后才写 ejsNoticeShownRev，所以这里只是抑制同场重复弹窗，不替用户跳过提醒。
    if (document.getElementById('ofai-onboard-modal') || document.querySelector('#ofai-about-modal.ofai-onboarding-about')) return false;
    if (noticeOpening) return false;
    noticeOpening = true;

    try {
        let show;
        // 动态 import：弹窗那套 DOM 归 ui/ 层，这里只决定"该不该弹、弹什么字"（不 await 关闭，
        // 提醒是压在设置面板上面的独立小窗，不该把调用方卡在那儿）。
        try {
            ({ showEjsNoticeModal: show } = await import('../ui/settings.js'));
        } catch { return false; }
        if (typeof show !== 'function') return false;
        // import 期间状态可能已经变了（另一次提醒刚打开、用户已进入引导、标记已写）：
        // 落窗前再核对一次，避免两个异步调用都过了入口检查后各建一个弹窗。
        if (globalThis.__ofaiNoEjsNotice === true || !ejsAvailable() || ejsNoticeShownRev() >= EJS_NOTICE_REV) return false;
        if (document.getElementById('ofai-ejs-notice-modal')) return false;
        if (globalThis.__ofaiFirstRunDeferred === true) return false;
        if (document.getElementById('ofai-onboard-modal') || document.querySelector('#ofai-about-modal.ofai-onboarding-about')) return false;
        show({
            title: EJS_NOTICE_TITLE,
            detail: EJS_NOTICE_DETAIL,
            // 关掉（无论按按钮还是点遮罩）才算提醒过；只把窗口删掉不算。
            onClose: markEjsNoticeShown,
        });
        return true;
    } catch {
        return false;
    } finally {
        noticeOpening = false;
    }
}

// 提示词模板的发行模块会把初始化排进 jQuery ready 的异步函数里，全局 API 往往在
// script.onload 之后一段时间才出现（还要等它的设置模板资源）。只在启动两个时间点采样
// 会漏掉它。这里用低频只读探针，直到 API 出现并成功展示/写入版本，或测试明确要求静默。
let ejsReadinessTimer = 0;
let ejsReadinessChecking = false;

/** 开始等待那个异步全局出现。幂等；有初始化流程负责在模块加载后调用。 */
export function watchEjsNoticeReadiness(intervalMs = 800) {
    if (ejsReadinessTimer || ejsReadinessChecking) return;
    const wait = Math.max(50, Number(intervalMs) || 800);
    const tick = async () => {
        ejsReadinessTimer = 0;
        if (globalThis.__ofaiNoEjsNotice === true || typeof document === 'undefined') return;
        if (ejsNoticeShownRev() >= EJS_NOTICE_REV) return;
        let shown = false;
        if (ejsAvailable()) {
            // 引导开着时这里返回 false（由引导的晚绑定插图负责）；继续低频观察，直到完成
            // 引导后若仍未展示，onDone 的补提醒或下一次 tick 会接手，不靠用户再开设置。
            ejsReadinessChecking = true;
            try { shown = await maybeShowEjsNotice(); } catch { shown = false; }
            finally { ejsReadinessChecking = false; }
        }
        if (shown || globalThis.__ofaiNoEjsNotice === true || ejsNoticeShownRev() >= EJS_NOTICE_REV) return;
        if (typeof document === 'undefined') return;
        ejsReadinessTimer = setTimeout(tick, wait);
    };
    ejsReadinessTimer = setTimeout(tick, wait);
}

/** 这段文本里有没有模板语法的起点。 */
export function containsEjs(text) {
    return EJS_MARK_RE.test(String(text == null ? '' : text));
}

/**
 * 哪些顶层段算"资料库前缀"（worldbooks/、characters/、chats/ …）。
 *
 * 这份快照的**唯一权威**是 library.js 的 `parseLibraryPath()`（41 行起那个 if 链）——
 * 以后它认了新前缀，这里要跟着加一个词，否则那个前缀会被当工作区文件、用户拿到
 * "工作区里没有这个文件"（那条路**行为冻结**：测试台有一张逐前缀实测表钉着它，见下面的分流注释）。
 *
 * 为什么把单数的 `preset` / `worldbook` 也列进来：parseLibraryPath 本来就收它们
 * （62、68 行），不列的话 `read("worldbook/某书/1")` 会掉进工作区那一路 ——
 * 同一个库两种写法得到两种结果，是最难查的那类不一致。
 */
/**
 * 哪些顶层段算"资料库前缀"（worldbooks/、characters/、chats/ …）。
 *
 * 这份快照的**唯一权威**是 library.js 的 `parseLibraryPath()`（41 行起那个 if 链）——
 * 以后它认了新前缀，这里要跟着加一个词，否则那个前缀会被当工作区文件、用户拿到
 * "工作区里没有这个文件"（那条路**行为冻结**：测试台有一张逐前缀实测表钉着它，见下面的分流注释）。
 *
 * ⚠️ 为什么少了 `notes/` 与 `regex/`（库那边认这两个，这里**故意不认**）：
 *   分流只能看前缀，而**裸路径按口径要留给工作区文件** —— `notes/大纲.md` 正是指南里
 *   那个已发布的例子，用户的工作区里真的可能有 `notes/` 目录。库那边的 `notes/` 是
 *   酒馆的作者注释、`regex/` 是正则脚本清单，两处内容都很小，而把它们收进库等于
 *   让上面那种写法某天**静默**改成读另一份东西。想让它们走库那侧，写 `ws/…`？
 *   不行 —— 那是工作区。所以这两个前缀目前取不到库里的那一份；要读它们请把
 *   正文写进工作区文件。这条取舍写在测试台 ⑯ 的注释里（`notes/` 那一格验的就是它）。
 *
 * 单数形式（`preset` / `worldbook` / `chat` …）一起列出：parseLibraryPath 本来就收
 * （62、68 行），不列的话同一个库两种写法会得到两种结果，那是最难查的一类不一致。
 */
const LIBRARY_PATH_PREFIXES = [
    'ws', 'files', 'workspaces', 'conversations',
    'presets', 'preset', 'worldbooks', 'worldbook', 'wi',
    'characters', 'character', 'chats', 'chat',
    'personas', 'persona', 'bindings', 'binding', 'css',
    'extensions', 'extension', 'ofai',
];

/**
 * 工作区文件的前缀（`ws/` / `files/`）：写明了是工作区文件，就**不走库**。
 *
 * 为什么必须和上面那张表分开判：库那边也认得 `ws/`（parseLibraryPath 46 行），
 * 两条路的结果其实一样（都落到 persist 的 readWorkspaceFile）；分开判是为了让
 * "谁是工作区文件"这件事只有一个答案 —— 以后库那边给 `ws/` 加了别的花样（比如列目录、
 * 加正文以外的东西），工作区这一侧不会跟着变。
 */
const WORKSPACE_PATH_PREFIXES = ['ws', 'files'];

/**
 * 不受截断的"行数上限"：给目录型路径（一次抓几个子项那种）用的。
 *
 * 数字取 1e7 而不是 Infinity：`parsePositiveInt` 走的是 parseInt，Infinity 传进去
 * 会变成 NaN，然后被当成"没给 limit"而退回默认值 —— 那就退回截断了。
 * 1e7 行比任何真实资料都大，而它仍是一个普通整数，沿途每个 Math.min 都照常工作。
 */
const LIBRARY_READ_NO_LIMIT = 10000000;

/**
 * 路径的第一段（小写、剥掉开头的斜杠与反斜杠；空串表示"裸路径"）。
 *
 * `.` 不算特殊：`./notes/a.md` 在 parseLibraryPath 里等于 `ws/notes/a.md`，但**裸路径
 * 那一侧**（persist 的 normalizeWsPath）也认它，结果一样 —— 而用户在指南里看到的是
 * `ws/` 与裸路径两种写法，所以这里不额外给 `.` 开一条路，让 `./x` 老老实实走工作区。
 */
function topSegmentOf(path) {
    const p = String(path == null ? '' : path).trim().replace(/\\/g, '/').replace(/^\/+/, '');
    return (p.split('/').filter(Boolean)[0] || '').toLowerCase();
}

/**
 * 是不是"认得的库前缀"写法（相对当前工作区）。
 *
 * 库那边对 `worldbook`（单数）与 `wi` 也照收（parseLibraryPath 68 行），所以这里一并列出：
 * 不列的话同一个库两种写法会得到两种结果（一种读到、一种说"工作区里没有这个文件"），
 * 那是最难查的一类不一致。
 *
 * @param {unknown} path
 * @returns {boolean}
 */
function looksLikeLibraryPath(path) {
    return LIBRARY_PATH_PREFIXES.includes(topSegmentOf(path));
}

/** 写明了是工作区文件的前缀（`ws/` / `files/`）—— 这两个即使库那边也认，也**不走库**。 */
function inWorkspacePath(path) {
    return WORKSPACE_PATH_PREFIXES.includes(topSegmentOf(path));
}

/**
 * `read()` 的分流口：**认得的库前缀**走库那条路，其余（`ws/`、`files/`、以及第一段
 * 不是任何库前缀的裸路径）按工作区文件读。
 *
 * 为什么 `notes/大纲.md` 这种写法的答案只有一个：分流**只看第一段** ——
 * `notes/` 是库那边的作者注释，也是用户工作区里可能真有的目录名。两者不可能都赢，
 * 而**裸路径归工作区**是指南里的口径（指南的例子就是 `notes/大纲.md`，测试台也钉着它），
 * 所以 `notes/` 与 `regex/` 干脆**不当库前缀**（见上面那张表的注释）。
 *
 * 反向控制 `__ofaiNoPrefixRoute`（**只有测试台会设置**，生产永不设置）：
 * 关掉分流、一律当工作区文件，用来证明"逐前缀"那几条断言真的在盯分流这件事。
 * 它自己不抛错：走的就是原来那条（**行为冻结**的）路。
 *
 * @returns {Promise<string>}
 */
async function readFileAnywhere(workspaceId, path) {
    // 先看"是不是写明了工作区文件"（`ws/` / `files/`），再看"是不是认得的库前缀"；
    // 两个都不是（裸路径）⇒ 工作区文件。**裸路径这一支不经过库**，见上面那张表的注释。
    if (globalThis.__ofaiNoPrefixRoute !== true && !inWorkspacePath(path) && looksLikeLibraryPath(path)) {
        return readLibraryScopeText(workspaceId, path);
    }
    // 两条最终都落在 persist 的 readWorkspaceFile(workspaceId, 同一条相对路径) 上，
    // 读出来的字节逐字相同 —— 所以 `ws/notes/a.md` 与 `notes/a.md` 不必是两条路。
    return readScopeFileText(workspaceId, path);
}

/**
 * `read_lines()` 的分流口与取行：库前缀 / 裸路径先各读到**整段正文**，再按同一把尺子切片。
 *
 * 为什么先整段再切、而不是把 from/to 转成库那边的 offset/limit：库的 offset/limit 是
 * **格式化层**的参数，它切完会加上 `path=… lines=…` 表头和带行号的正文（那是给模型看的），
 * 用户拿到的就不是"那几行原文"，而是一段带着装饰的东西。这里要的是原文那几行。
 *
 * 行号口径与 `workspace_read_lines` 完全一致（1 起、含两端、越界抛错）—— 同一套接口里
 * 两个读行函数用两种行号基准，是最容易让用户算错范围的一种不一致。
 */
async function readLinesAnywhere(workspaceId, path, from, to) {
    const text = await readFileAnywhere(workspaceId, path);
    // `\r\n` 也算一次换行（资料里有从 Windows 传上来的文件）；统一成 `\n` 再拼回去。
    const lines = String(text).split(/\r\n|\r|\n/);
    const total = lines.length;
    const f = Number(from);
    const t = Number(to);
    const okInt = (n) => Number.isInteger(n) && n >= 1;
    if (!okInt(f) || !okInt(t)) {
        throw new Error('行号必须是从 1 开始的整数（收到的是 ' + from + ' 到 ' + to + '）。');
    }
    if (f > t) throw new Error('起始行不得大于结束行（收到的是 ' + f + ' 到 ' + t + '）。');
    if (f > total) {
        throw new Error('内容总计 ' + total + ' 行，没有第 ' + f + ' 行：' + String(path));
    }
    if (t > total) {
        throw new Error('行，读不到第 ' + total + ' 行，读不到第 ' + t + ' 行：' + String(path));
    }
    // slice 的结束下标是不含的，所以这里写回 t（两端都含）。
    return lines.slice(f - 1, t).join('\n');
}

/**
 * 把 `libraryRead()` 拿到的结果拆成**正文文本**（只读，不动任何库）。
 *
 * ⚠️ 为什么先试 `JSON.parse` 再拆：library.js 里那些 `kind` 分支返回的是
 * `formatJson({...})` —— **一个 JSON 字符串**（不是对象）。只判 `typeof raw === 'string'`
 * 就原样返回的话，用户拿到的是 `{ "type": "worldbook_entry", … }` 这一整串外壳，
 * 正文被裹在引号里、换行变成 `\n` 字样，拼进提示词就是一份噪声。
 * 所以字符串也过一遍解析：**解析得动才当结构看**，解析不动就是纯正文（ws 文件那种）。
 *
 * 正文类字段的优先级：content > value > text（覆盖 worldbook_entry / character_field /
 * chat_floor / note / persona / css / preset_entry / ofai_key / binding 这一大片）。
 * 一个都没有的（worldbooks/ 这种目录返回）保留整串 JSON —— 那正是它该有的样子：
 * 一条目录清单本来就不是正文，用户要的是那几条 path。
 */
function libraryTextOf(raw) {
    if (raw == null) return '';
    if (typeof raw === 'object') return libraryTextOfObject(raw);
    const s = String(raw);
    // 只认"整个字符串就是一个 JSON 对象"的情形；纯正文（可能带 `{`）解析会抛，照原样返回。
    const t = s.trim();
    if (!t.startsWith('{')) return s;
    let parsed = null;
    try { parsed = JSON.parse(t); } catch { return s; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return s;
    const inner = libraryTextOfObject(parsed);
    // 外壳里一个正文类字段都没有 ⇒ inner 是"整份 JSON"，那就是原来那串，别多绕一圈。
    return inner === null ? s : inner;
}

/**
 * 对象形态的那一半（见 `libraryTextOf`）：取到正文类字段就返回它，
 * 一个都没有就返回 `null`（让调用方决定"要不要保留外层那串 JSON"）。
 */
function libraryTextOfObject(obj) {
    if (Array.isArray(obj)) return JSON.stringify(obj, null, 2);
    if (obj.binary) throw new Error('此路径指向二进制内容，无法读取文本正文。');
    if (typeof obj.content === 'string') return obj.content;
    if (typeof obj.value === 'string') return obj.value;
    if (typeof obj.text === 'string') return obj.text;
    return null;
}

/**
 * 读一个**库路径**（worldbooks/、characters/、presets/、chats/、ws/ …）的正文（只读）。
 *
 * 复用的就是 AI 工具那条路的两个函数：library.js 的 `parseLibraryPath()`（认路径）
 * 与 `libraryRead()`（取数）。**不另写一份路径解析** —— 两份解析一旦分家，
 * "AI 工具读得到的模板读不到"会变成一句没人查得动的现象。
 *
 * ⚠️ **这里刻意绕开工具层，直接调底下的 `libraryRead()`**：截断发生在
 * `formatLibraryReadForModel()`（library.js 709 行）——它在 `opts.limit` 缺省时按
 * `DEFAULT_READ_LINES = 200`（649 行）切行，再加一行 "next: library_read … offset=…"，
 * 再往外还有 tools.js 那套 `truncateToolContent`（api.js 478 行，默认 12000 字）。
 * 那两层对 AI 工具是**对的**（它可以回读下一段）；对 EJS 是**错的**：
 * 模板只在生成前注入一次，用户看不到"后面还有内容"，被切掉的正文会静默消失。
 * 所以这里只取 `libraryRead()` 的原始结果，不经过 `formatLibraryReadForModel()`。
 *
 * `limit: LIBRARY_READ_NO_LIMIT` 是给 `shouldReadMany()`（library.js 943 行）里
 * 那些**目录型** kind 用的（它把 limit 当"一次最多抓几个子项"）：给一个够不到的上限，
 * 目录也不会被截成 15 条（DIR_READ_CAP）。
 */
async function readLibraryScopeText(workspaceId, path) {
    // 反向控制 `__ofaiTruncateLikeTool`（**只有测试台会设置**，生产永不设置）：
    // 把工具层那套"切到 200 行 + 加 next: 尾巴"原样套回来，用来证明"不截断"那几条断言
    // 真的在盯截断这件事，而不是在盯一个恒真的东西。这一支自己不抛错。
    if (globalThis.__ofaiTruncateLikeTool === true) {
        const { libraryRead, formatLibraryReadForModel } = await import('./library.js');
        return formatLibraryReadForModel(await libraryRead(path), path, {});
    }
    const { libraryRead } = await import('./library.js');
    const raw = await libraryRead(path, { limit: LIBRARY_READ_NO_LIMIT });
    void workspaceId;
    return libraryTextOf(raw);
}

/**
 * 读一个工作区文件的**正文**（只读）。
 *
 * 为什么单独抽出来而不是写在 ofaiTemplateScope() 里：现在有两处要读同一个文件
 * —— 读整段、读某几行 —— 让它走同一条路，"路径不存在该抛什么错"就只有一份答案。
 *
 * 为什么**直接复用参数**把 workspaceId 交给 persist：作用域是每次求值现做的，
 * 它闭包住的就是"这一刻"的当前工作区；读的时候再回头现取一次当前工作区，
 * 会在求值过程中被切了工作区（比如 AI 自己换了）时读到另一个文件，那是最难查的一类错。
 *
 * 抛错而不是返回空串：模板里写错了路径、或者工作区还没准备好，返回空串会让用户
 * 以为"模板写对了、只是这个文件是空的"，然后拿着一份缺内容的提示词继续跑下去。
 */
async function readScopeFileText(workspaceId, path) {
    if (!workspaceId) throw new Error('当前没有工作区。先打开工作区，再读取文件。');
    const p = String(path == null ? '' : path).trim();
    if (!p) throw new Error('文件路径为空，请指定要读取的文件路径。');
    const { readWorkspaceFile } = await import('./persist.js');
    const rec = await readWorkspaceFile(workspaceId, p);
    if (!rec) throw new Error('在工作区中找不到文件：' + p);
    if (typeof rec.text !== 'string') {
        // 非文本文件（比如图片）在库里只有二进制正文，没有 text。如实说，不给一个空串。
        throw new Error('此文件不是文本，无法读取正文：' + p);
    }
    return rec.text;
}

// ════════════════════════════════════════════════════════════════════════════
// 【目标必须显式】—— 作用在某个工作区上的接口，**第一个参数就是那个工作区**
// ════════════════════════════════════════════════════════════════════════════
//
// 用户点名的口径（这是**安全**要求，不是风格要求）：
//   1. 「现在是不是就只有工作区，没说**哪个**工作区？这个必须要定义，而不是没写就默认当前的，
//      不过也可以选择当前的（**绝对不能是默认**）。这属于安全范畴。」
//   2. 「照着这个把**其他的**也弄了。」（同一条原则推广到别的作用域接口）
//   3. 「注意要**兼容工作区改名**之类的。」
//   4. 「顺带让用户在设置里还能看到当前工作区 id 之类的。」
//
// 为什么"没写就用当前的"是安全问题：模板会**被 AI 自己写**（协作偏好就是工作区文件、
// AI 能改）。如果省略目标就等于"当前工作区"，那么一段在 A 工作区里写好的模板，被复制到
// B 工作区或者被 AI 换个上下文求值时，会**静默地**去读 B 的文件 —— 用户看到的是一份
// 内容不对但不报错的提示词。写能力更糟：一次 `workspace_delete_file("notes/大纲.md")`
// 到底删的是谁的文件，必须由用户写死，不能由"跑的那一刻你在哪"决定。
//
// 所以这里的解析规则是**全有或全无**：
//   · 不传 ⇒ 抛错，并且错误文本里直接写出"该怎么写"（含此刻的当前工作区 id，用户能直接抄）；
//   · 传了但找不到 ⇒ 抛错，并把**可用的 id + 名字列出来**（用户照着自己改）；
//   · `ofai.current` ⇒ 显式选择"模板跑的那一刻的当前工作区"。**这是唯一允许"当前"的写法**，
//     因为它把"我要当前那个"这件事写在了模板里，读模板的人看得出来。
//
// 兼容改名（用户点名的第 3 条）：用 **id** 定位的调用在改名后**照样有效**（id 不随名字变），
// 所以指南里推荐的写法一律是 id。用**名字**定位的调用按"找不到"处理（名字已经不属于它了），
// 错误里给出可用清单 —— 用户能立刻看到新名字。id 分支里**一个字节都不比名字**，
// 这样"改名兼容"不是靠额外照顾，而是结构上就成立。
//
// 反向控制（**只有测试台会设置**，生产永不设置）：
//   `__ofaiTargetDefault` —— 不传就退回"当前工作区"（装回改动前的世界）⇒ 那一组
//   "不传必抛"的安全不变量断言必须**全红**。它自己不抛错。
//   `__ofaiTargetNameOnly` —— 只按名字解析、**完全不认 id**（装回"用名字定位"的世界）
//   ⇒ 改名兼容那几条必须红。它同样不抛错。

/** `ofai.current` 的值：显式"当前那一刻"的哨兵。是一个普通字符串，能安全穿过 JSON / 模板拼接。 */
export const OFAI_TARGET_CURRENT = 'ofai.current';

/** 万一工作区清单读不出来（存储异常）时用的兜底提示 —— 仍然要求用户写死目标。 */
const TARGET_HELP_TAIL = '（未能读取工作区列表，因此无法列出可用名称。）';

/**
 * 此刻所有工作区的 `id + 名字` 一句话清单（给错误文本用）。
 *
 * 为什么错误里要列这张表：用户写错了名字（或者工作区刚改过名）时，光说"找不到"等于让他
 * 自己去别处翻 id。**把答案放进错误里**，他复制粘贴就改好了 —— 这也是"报告要说清怎么办"
 * 这条口径在错误文本上的落地。
 */
async function describeWorkspaceChoices() {
    try {
        const { listWorkspaces } = await import('./persist.js');
        const list = await listWorkspaces();
        const rows = (Array.isArray(list) ? list : [])
            .filter((w) => w && w.id)
            .map((w) => '  ' + String(w.id) + '（' + String(w.name || '未命名') + '）');
        return rows.length ? '可用的工作区：\n' + rows.join('\n') : '目前没有可用的工作区。';
    } catch {
        return TARGET_HELP_TAIL;
    }
}

/**
 * 把用户写的 target 解析成**真实存在的工作区 id**；解析不出来一律抛错（绝不猜、绝不默认）。
 *
 * 接受的写法（四种，都能出现在模板里）：
 *   `ofai.current`（= OFAI_TARGET_CURRENT 这个字符串，或其字面量）—— 显式要"当前那个"；
 *   字符串 id（推荐：改名后依然有效）；
 *   字符串名字（方便：改名后失效，会按"找不到"抛错并列出可用的 id + 名字）；
 *   `{ id: '…' }` / `{ name: '…' }`（意思与上面的字符串一一对应，只是写得更明白）。
 *
 * 为什么先判 `ofai.current` 再判 id：哨兵的**值**就是那串字面量，而理论上某个工作区的 id
 * 也可能恰好等于它（现实里不可能，但判序决定了答案是唯一的）。哨兵优先是唯一说得通的一侧：
 * 用户写 `ofai.current` 的意图永远是"当前那个"。
 *
 * @param {unknown} target 用户在模板里写的第一个参数
 * @param {string} callAs 调用写法（只用在错误文本里，让用户知道是哪一个函数要的目标）
 * @returns {Promise<string>} 真实的工作区 id
 */
export async function resolveWsTarget(target, callAs) {
    const where = String(callAs || '这个函数');
    // 两个测试台专用的反向控制；正常档下都是 false，所以这一段不影响生产路径。
    const defaultToCurrent = globalThis.__ofaiTargetDefault === true;
    const nameOnly = globalThis.__ofaiTargetNameOnly === true;
    const curId = String(OFAI.currentWorkspaceId || '');

    // `undefined` / `null` 都算"没写"。**空字符串也算没写**：`workspace_read_file("", ...)`
    // 是用户漏填参数，不是"有个叫空名字的工作区" —— 后者不存在，按没写报错才能让他改对。
    const missing = target === undefined || target === null
        || (typeof target === 'string' && target.trim() === '');
    if (missing) {
        if (defaultToCurrent) return curId;   // 反向控制专用：装回"省略时使用当前项"
        throw new Error(
            '要指定**目标工作区**，请在第一个参数中传入工作区 id（推荐，改名后仍有效），'
            + '或者写 ' + OFAI_TARGET_CURRENT + ' 以使用模板执行时的当前工作区。'
            + '此参数**必填**，以免误读其他工作区的文件。'
            + '当前工作区 id 是 ' + (curId ? '"' + curId + '"' : '（当前没有工作区）') + '。'
            + '写法：await ofai.' + where + '(ofai.current' + (curId ? ' /* 或 ' + JSON.stringify(curId) + ' */' : '') + ', …)。'
        );
    }

    const looksCurrent = target === OFAI_TARGET_CURRENT
        || (typeof target === 'string' && target.trim() === OFAI_TARGET_CURRENT);
    if (looksCurrent) {
        if (!curId) throw new Error('模板指定了「当前工作区」，但此时没有打开工作区。');
        return curId;
    }

    // 取 `{ id }` / `{ name }` 两种对象写法；给了别的对象就直说这个形状不认。
    let wantId = '';
    let wantName = '';
    if (typeof target === 'string') {
        // 裸字符串既可能是 id 也可能是名字，两个都试（见下面的判序：id 优先）。
        wantId = target.trim();
        wantName = target.trim();
    } else if (target && typeof target === 'object') {
        if (typeof target.id === 'string' || typeof target.id === 'number') wantId = String(target.id).trim();
        if (typeof target.name === 'string') wantName = target.name.trim();
        if (!wantId && !wantName) {
            throw new Error('工作区参数可使用 ' + OFAI_TARGET_CURRENT + '、工作区 id、工作区名称，'
                + '或 { id: "…" } / { name: "…" }（传入的对象缺少这两个字段）。');
        }
    } else {
        throw new Error('工作区目标要写成 ' + OFAI_TARGET_CURRENT + '、工作区 id、工作区名字，'
            + '或 { id: "…" } / { name: "…" }（收到的是 ' + typeof target + '）。');
    }

    const { getWorkspace, listWorkspaces } = await import('./persist.js');

    // ① id 优先（推荐写法，改名后照样有效）。`nameOnly` 下整支跳过。
    if (wantId && !nameOnly) {
        let byId = null;
        try { byId = await getWorkspace(wantId); } catch { byId = null; }
        if (byId && byId.id) return String(byId.id);
    }

    // ② 名字（方便写法）。⚠️ 这里**刻意不拿 id 去撞名字**：id 分支已经在上面判过了，
    //    混着判会让"改名之后旧名字还能用"这种危险行为悄悄成立。
    if (wantName) {
        let list = [];
        try { list = await listWorkspaces(); } catch { list = []; }
        const hits = (Array.isArray(list) ? list : []).filter((w) => w && String(w.name || '') === wantName);
        if (hits.length === 1) return String(hits[0].id);
        if (hits.length > 1) {
            throw new Error('有 ' + hits.length + ' 个工作区都叫「' + wantName + '」，无法按名称唯一定位。'
                + '请改用工作区 id，改名后仍有效。\\n' + await describeWorkspaceChoices());
        }
    }

    // ③ 什么都没解析出来 ⇒ 抛错 + 把可用的 id 和名字列出来。
    const shown = wantId && wantId === wantName ? JSON.stringify(wantId) : JSON.stringify({ id: wantId, name: wantName });
    throw new Error('找不到工作区 ' + shown + '。'
        + (nameOnly ? '（此方式仅按名称查找。）' : '按 id 和名称查找均无结果。')
        + '如果工作区已改名，**旧名称**将失效。请改用不随改名变化的 id。\\n'
        + await describeWorkspaceChoices());
}

/** 段落里那些 HTML 标记摘掉 —— 给测试台和任何要纯文本的地方用。 */
function guidePlainText(s) {
    return String(s).replace(/<\/?b>/g, '');
}

// ── 写能力用的三个小助手（都只有一份实现，读/写两条路共用同一套口径）────────────

/**
 * 写接口的路径校验：**空路径直接抛**，其余交给 persist 自己的严格校验。
 *
 * 为什么复用 `assertSafeWsFilePath`（而不是 persist 写函数内部那一次 normalize）：
 * 它认 `ws/` / `files/` 前缀、拒绝反斜杠、拒绝 `..`，返回的是**规整后的相对路径**。
 * 自己在这里再写一套折叠规则，迟早会和它分家 —— 而分家的表现是"模板写进去的路径
 * 和界面上看到的不一样"，用户根本对不上。
 *
 * 为什么空路径要单独说一句：persist 抛的是"文件路径为空"，用户不知道是哪个函数要的。
 * 带上调用名，错误文本自己就回答了"我该改哪一行"。
 */
function requireWritePath(path, callAs) {
    const raw = String(path == null ? '' : path).trim();
    if (!raw) {
        throw new Error(String(callAs) + ' 第二个参数为空，请提供文件或目录路径。'
            + '路径示例："ws/notes/大纲.md"。');
    }
    return raw;
}

/** 文本类文件按扩展名推 mime（与 persist 的 guessMime 同一份来源，不自己写映射表）。 */
async function guessTextMime(path) {
    const { guessMime } = await import('./util.js');
    return guessMime(path, 'text/plain');
}

/**
 * 每次写留一条日志 —— 用户口径："写应该行……用户事后要能看出我这段模板动了什么。"
 *
 * 为什么日志文案里必须带**工作区**：模板最常见的用法就是"给当前工作区写一份东西"，
 * 而工作区 id 是 `ws_xxxx` 这种机器名字，光看路径根本不知道写进了哪一个。**两个都写**，
 * 事后查的时候才不用回头推断"那会儿我在哪个工作区"。
 *
 * 为什么日志失败不抛：addLog 是 UI 侧的东西，写盘已经成功了 —— 为一条日志把用户的模板
 * 打挂，是本末倒置。但**写盘失败一律照原样抛**（见各写函数），那一条不在这里兜。
 */
function logScopeWrite(workspaceId, action, path, size) {
    // 反向控制 `__ofaiNoScopeWriteLog`（**只有测试台会设置**，生产永不设置）：
    // 让"每次写都留一条日志"这件事**真的不发生**，用来证明测试台那几条日志断言在盯它，
    // 而不是在盯一个恒真的东西。它自己不抛错：写入照常成功，只是不留痕。
    if (globalThis.__ofaiNoScopeWriteLog === true) return;
    try {
        addLog('模板已写入工作区文件：' + action + '（工作区 ' + workspaceId + '）', {
            workspaceId,
            path: String(path),
            action,
            size,
            说明: '这一条由模板（EJS）里的 ofai.workspace_* 写接口产生。',
        });
    } catch { /* 日志本身失败不影响已经落盘的写入 */ }
}

/**
 * 「提示词模板」那个扩展自己准备的 context 里**已经占用的名字**。
 *
 * 为什么这份清单还留着（作用域里现在一个别名都没有了）：撞名这件事**没有**跟着别名一起消失。
 * 我们写进去的那个对象就是它**即将使用**的那一个（见 installEjsBridge 的注释：
 * `prompt_template_prepare` 给出来的就是它要用的一份），我们往里写同名键 = 把它的函数
 * **覆盖掉** —— 用户在世界书里写的 `<% getvar(...) %>` 会突然变成我们的东西。
 * 所以作用域里每个顶层名字都要与这份清单比对（`ofaiTemplateNameAudit()` 机械做，并把
 * 撞上的名字如实报出来）；这份快照也因此要跟着扩展版本复核。
 *
 * 清单来源：ST-Prompt-Template 的 `src/function/ejs.ts` —— `SHARE_CONTEXT`（30 行起）
 * 与 `prepareContext()` 里 `_.merge(context, {...})` 那一段（268 行起）。下面这份是
 * 逐行抄下来的**静态快照**（换扩展版本后要重新核一遍；抄漏了不会报错，只会少拦一个撞名）。
 */
export const EJS_EXTENSION_RESERVED_NAMES = [
    // SHARE_CONTEXT
    '_', '$', 'z', 'toastr', 'console',
    'getCharaData', 'getCharData', 'getWorldInfoData', 'getQuickReplyData',
    'getWorldInfoActivatedData', 'getEnabledWorldInfoEntries', 'selectActivatedEntries',
    'activewi', 'activateWorldInfo', 'getChatMessage', 'getChatMessages', 'activateRegex',
    'injectPrompt', 'getPromptsInjected', 'activateWorldInfoByKeywords', 'getEnabledLoreBooks',
    'hasPromptsInjected', 'matchChatMessages', 'jsonPatch', 'parseJSON',
    'model', 'setVariableSchema',
    // prepareContext（含 _.merge 进去的那一批短名字）
    'variables', 'execute', 'SillyTavern', 'faker',
    'userName', 'assistantName', 'charName', 'chatId', 'characterId', 'charAvatar', 'userAvatar',
    'groups', 'groupId', 'charLoreBook', 'userLoreBook', 'chatLoreBook',
    'lastUserMessageId', 'lastUserMessage', 'lastCharMessageId', 'lastCharMessage',
    'lastMessageId', 'env',
    'getwi', 'getWorldInfo', 'getchr', 'getchar', 'getChara', 'getprp', 'getpreset',
    'getPresetPrompt', 'define', 'setvar', 'setLocalVar', 'setGlobalVar', 'setMessageVar',
    'getvar', 'getLocalVar', 'getGlobalVar', 'getMessageVar',
    'incvar', 'incLocalVar', 'incGlobalVar', 'incMessageVar',
    'decvar', 'decLocalVar', 'decGlobalVar', 'decMessageVar',
    'patchVariables', 'applyVarYamlAnnotate', 'getqr', 'getQuickReply', 'evalTemplate',
    'findVariables', 'delvar', 'delLocalVar', 'delGlobalVar', 'delMessageVar',
    'insvar', 'insertLocalVar', 'insertGlobalVar', 'insertMessageVar',
    // `SharedDefines`（`define` 定义出来的）是**用户运行期**才进去的名字，
    // 静态期无从枚举；那是用户自己的命名空间，撞上只能算他自找的，这里不强求。
];

/**
 * 名字登记表的字段说明（下面每一条都是这个形状）。
 *
 * `key` 是实现里的内部键（`api` 那个对象上的），`primary` 是**唯一**对外的名字 ——
 * 模板里写 `ofai.<primary>`。这张表只此一层：一个能力一条、一条一个名字，
 * 所以"表里有什么、作用域里就挂什么、指南里就写什么"是同一件事的三种呈现。
 */
const SCOPE_CAPABILITIES = [
    {
        key: 'workspaceFiles',
        primary: 'workspace_files',
    },
    {
        key: 'workspaceReadFile',
        primary: 'workspace_read_file',
    },
    {
        key: 'workspaceReadLines',
        primary: 'workspace_read_lines',
    },
    // ── 资料库读取（worldbooks/ characters/ presets/ chats/ 这些前缀）────────────────
    // 主名字与 AI 工具同名同词（`library_read` / `library_read_lines`）。
    // ⚠️ 这两个能力以前**另有**一个更短的名字（`read` / `read_lines`），已删：
    //    `read_lines` 正好是 `library_read_lines` 的子串，"哪个才是正式写法"在文档里
    //    根本说不清；而 AI 工具那边叫的就是 `library_read` —— 两边同词是唯一说得通的答案。
    {
        key: 'libraryRead',
        primary: 'library_read',
    },
    {
        key: 'libraryReadLines',
        primary: 'library_read_lines',
    },
    {
        key: 'inspectEnv',
        primary: 'inspect_env',
    },
    {
        key: 'inspectEnvObject',
        primary: 'inspect_env_object',
    },
    {
        key: 'workspaceDirs',
        primary: 'workspace_dirs',
    },
    {
        key: 'conversations',
        primary: 'conversations',
    },
    {
        key: 'getConversation',
        primary: 'get_conversation',
    },
    {
        key: 'todos',
        primary: 'todos',
    },
    {
        key: 'wsPolicy',
        primary: 'ws_policy',
    },
    {
        key: 'workspaces',
        primary: 'workspaces',
    },
    // ── 写能力 ────────────────────────────────────────────────────────────────
    // 走的是 persist.js 里 AI 工具**已经在用**的那几个写函数（writeWorkspaceFile /
    // deleteWorkspaceFile / createWorkspaceDir），不另写一套落盘路径 —— 两套写路径必然
    // 有一份漏掉占位记录闸门 / 墓碑 / 体积上限里的某一件。
    //
    // 为什么写能力的 target 比读能力更要紧：读错工作区只是拿到一份内容不对的提示词；
    // **删错文件是不可逆的**。所以这几个的第一个参数同样是 target，规则一个字都不放宽。
    {
        key: 'workspaceWriteFile',
        primary: 'workspace_write_file',
    },
    {
        key: 'workspaceAppendFile',
        primary: 'workspace_append_file',
    },
    {
        key: 'workspaceDeleteFile',
        primary: 'workspace_delete_file',
    },
    {
        key: 'workspaceMkdir',
        primary: 'workspace_mkdir',
    },
    {
        key: 'todoWrite',
        primary: 'todo_write',
    },
];

/**
 * 作用域里的能力名字（**唯一**的一份；`ofaiTemplateScope()` 就是照它挂的）。
 *
 * 为什么要单独导出这一份：测试台要按名字逐个断言（"该在的都在""指南里一个都不能少"），
 * 而名字清单只有产品这一侧知道 —— 让它从实现里现取，测试台就不用自己抄一份
 *（抄的那份迟早和实现分家，而分家那一刻这几条断言就变成摆设）。
 */
export const EJS_SCOPE_PRIMARY_NAMES = SCOPE_CAPABILITIES.map((g) => g.primary);

/**
 * 这套接口**退役过的旧名字**：驼峰兼容别名 + 短别名 + 那两个更短的主名候选。
 *
 * 它们真的存在过一版，但**从未分发出去**（用户口径："什么破坏不破坏的，插件还没分发呢"），
 * 所以拆掉它们不欠任何人的兼容；留着才是欠账 —— 同一个能力有两个写法，用户得先猜该用哪个。
 *
 * 为什么删了还要留这份名单：它是"不许再长回来"这条机器判据的**字面依据**。
 *   · 测试台拿它扫指南正文 —— 谁把旧名字写回文档，用户就会照着抄一个不存在的写法；
 *   · 反向控制 `__ofaiAliasAgain` 也从里面取一对挂回作用域，用来证明那条判据真的在盯
 *     "别名又长出来了"，而不是在盯一个恒真的东西。
 */
export const EJS_TEMPLATE_RETIRED_NAMES = [
    // 驼峰兼容别名（旧名 = 主名字的驼峰写法）
    'workspaceFiles', 'workspaceReadFile', 'workspaceReadLines', 'workspaceDirs',
    'inspectEnv', 'inspectEnvObject',
    'listConversations', 'getConversation', 'getTodos', 'getWsPolicy', 'listWorkspaces',
    'workspaceWriteFile', 'workspaceAppendFile', 'workspaceDeleteFile', 'workspaceMkdir',
    'todoWrite',
    // 更短的那两个主名候选（"读任意前缀"这件事以前既能写 library_read 又能写 read）
    'read', 'read_lines',
    // 短别名（照「提示词模板」的短平习惯给过的那一批，都带 ofai_ 前缀隔开命名空间）
    'ofai_files', 'ofai_read', 'ofai_lines', 'ofai_lib', 'ofai_lib_lines',
    'ofai_env', 'ofai_env_obj', 'ofai_dirs',
    'ofai_convs', 'ofai_conv', 'ofai_todos', 'ofai_policy', 'ofai_ws',
    'ofai_write', 'ofai_append', 'ofai_del', 'ofai_mkdir', 'ofai_todo_write',
];

/**
 * 命名的**机器判据**：一种能力只留一个名字（纯计算，不抛错、不碰存储）。
 *
 * 它盯的是三件会静默坏掉的事：
 *   ① 作用域里冒出**驼峰键** —— 那正是"别名又长回来了"的形状（主名字一律下划线或单词）；
 *   ② **同一个函数对象挂了多个键** —— 别名最本质的特征：换名字不换实现。同一份引用出现
 *      两次就是别名，不管那个名字长什么样（`ofai_files` 这种短名既不驼峰也不下划线，
 *      只有这一条能抓住它）；
 *   ③ 顶层名字与「提示词模板」自己准备的 context 撞名 —— 我们写进去的就是它即将使用的那个
 *      对象，撞名 = 把它的函数覆盖掉，用户那边只会看到"某个函数忽然不干活了"。
 *
 * 为什么不改成抛错：作用域挂在**每一次生成**上，为一个命名问题把用户的模板求值整条打挂，
 * 代价远大于收益（而且它不会导致任何错误行为）。反过来测试台会对这个结果断言，
 * 所以它坏掉时是**红**的，不是没人知道。
 *
 * @param {object} [scope] 要审的作用域；不给就现建一份（`ofaiTemplateScope()`）
 * @returns {{ok:boolean, camel:string[], shared:string[], colliding:string[],
 *            dupRegistry:string[], count:number}}
 *   ok = 没有别名（camel 与 shared 都空）；colliding / dupRegistry 是另两条命名卫生。
 */
export function ofaiTemplateNameAudit(scope) {
    const src = (scope && typeof scope === 'object') ? scope : ofaiTemplateScope();
    const reserved = new Set(EJS_EXTENSION_RESERVED_NAMES);
    const camel = [];
    const shared = [];
    const colliding = [];
    const owner = new Map();
    Object.keys(src).forEach((name) => {
        // 驼峰判据：名字里出现大写字母。主名字全是下划线小写（`workspace_read_file`）
        // 或者单个小写单词（`todos` / `workspaces`），没有一个该有大写。
        if (/[A-Z]/.test(name)) camel.push(name);
        if (reserved.has(name)) colliding.push(name);
        const v = src[name];
        if (typeof v !== 'function') return;
        if (owner.has(v)) shared.push(owner.get(v) + ' ≡ ' + name);
        else owner.set(v, name);
    });
    // 登记表自己也不能重名：两条登记抢一个主名字，后写的那份会静默顶掉前一份，
    // 而"少了一个能力"在作用域上完全看不出来（名字都在，只是不是那个函数）。
    const registry = EJS_SCOPE_PRIMARY_NAMES;
    const dupRegistry = registry.filter((n, i) => registry.indexOf(n) !== i);
    return {
        ok: camel.length === 0 && shared.length === 0,
        camel,
        shared,
        colliding,
        dupRegistry,
        count: Object.keys(src).length,
    };
}

/**
 * 我们把哪些名字挂给了模板（**唯一**的清单：指南文案与 `ofaiTemplateScope()` 都由它生成）。
 *
 * 为什么是数据而不是两处各写一遍：这份清单以前只存在于标题注释里，于是"文档说有一件事、
 * 代码里是另一件"没有任何机械保证 —— 用户照着指南写而写不出来，是这一节最坏的失败模式。
 * 现在 `ofaiTemplateScope()` 照 `SCOPE_CAPABILITIES` 挂名字、指南由这份清单生成，
 * 再加两条测试台断言（"作用域里的名字必须逐个出现在指南正文里" + "指南里写出来的
 * `ofai.<名字>` 必须都是作用域里真有的"），两边就不可能各自漂移。
 *
 * ⚠️ 清单里的 name 用的是**模板里能直接抄的写法**：容器（workspace / conversation）
 *    展开成它下面的键（workspace.id、workspace.name），因为容器名本身抄不出东西来。
 *    测试台遍历作用域时做的是同一件事 —— 两边同名，少一个就对不上。
 * 字段：name=模板里写的名字；what=你想干什么（用户视角，不是接口说明）；example=可以直接抄的那一行。
 */
export const EJS_TEMPLATE_GUIDE_ITEMS = [
    {
        name: 'current',
        what: '要**使用模板执行时的当前工作区**，请将它作为第一个参数传入。'
            + '这是指定「当前工作区」的**唯一**方式。省略目标会报错，不会默认使用当前工作区。'
            + '第一个参数支持以下四种写法：1）ofai.current；'
            + '2）工作区 id，如 "ws_xxxx"（**推荐**，工作区改名后仍有效）；'
            + '3）工作区名称，如 "我的工作区"（**改名后旧名称会失效**，此时会报错'
            + '并列出可用的 id 和名称）；4）对象 { id: "ws_xxxx" } 或 { name: "我的工作区" }。'
            + '可用 ofai.workspaces() 查询每个工作区的 id 和名称；'
            + '也可在设置面板的「当前工作区权限」中查看当前工作区的 id。',
        example: '<% const 文件 = await ofai.workspace_files(ofai.current); %>',
    },
    {
        name: 'workspace.id',
        what: '获取当前工作区的编号，以识别提示词所属的工作区。'
            + '把 id 用作第一个参数：工作区改名后仍有效。',
        example: '<%= ofai.workspace.id %>',
    },
    {
        name: 'workspace.name',
        what: '将当前工作区的名称写入提示词。',
        example: '<%= ofai.workspace.name %>',
    },
    {
        name: 'conversation.id',
        what: '获取当前酒保对话的编号。',
        example: '<%= ofai.conversation.id %>',
    },
    // ── 下面每一条的 `example` 都用**唯一那个名字**（下划线主名），与 AI 工具同名同词； ────
    // 没有"同一行的说明里再点出别名"这回事了：一个能力只有一个写法，指南里也只写这一个。
    //
    // ⚠️ 【本轮口径变更】凡是"作用在某个工作区/某条对话上"的，**第一个参数就是那个目标**。
    //    例子统一写成 `ofai.current`（对照 `ofai.workspace.id` 那种"抄 id"的写法）：
    //    两种都合法，而"抄 id"是推荐写法（见上面 target 那一条）。用户照着这两条就能改对。
    {
        name: 'workspace_files',
        what: '列出指定工作区的文件，每个文件均包含路径、类型和大小。',
        example: '<% const 文件 = await ofai.workspace_files(ofai.current); %>'
            + '<%= 文件.map(f => f.path).join("\\n") %>',
    },
    {
        name: 'workspace_read_file',
        what: '读取指定工作区的文件全文（如 ws/notes/大纲.md）。',
        example: '<% const 大纲 = await ofai.workspace_read_file(ofai.current, "ws/notes/大纲.md"); %><%= 大纲 %>',
    },
    {
        name: 'workspace_read_lines',
        what: '按行读取文件。行号从 1 开始，包含起始行和结束行。',
        example: '<% const 一段 = await ofai.workspace_read_lines(ofai.current, "ws/notes/大纲.md", 3, 12); %><%= 一段 %>',
    },
    // ── 资料库读取：同一件事在 AI 工具那边叫 library_read ────────────────────────────
    // 用户口径："做到和 AI 工具一样的覆盖面" —— AI 工具能按前缀读到的酒馆资料，
    // 模板也要能读。所以名字与工具**同名同词**（就这一个名字，没有更短的候选）。
    //
    // ⚠️ 措辞：这一节的**其它**断言里有一条"指南不许再出现「世界书 / 角色卡」这类词"
    //    （用户点名的旧话术清理，词表见测试台 ⑮ 的 OLD_WORDS15）。那是**散文**的判据，
    //    而这里要说清路径长什么样、就得点出酒馆里的东西 —— 所以正文一律说"资料 / 设定集 /
    //    卡面上的字段 / 预设条目 / 楼层"，路径示例才写前缀本身（那是要用户照抄的字面量）。
    //    这样两条断言不打架：指南里没有那句话术，用户照样知道每个前缀是什么。
    //
    // 提醒只写**一句**、跟着这一行走（不另开免责段）：模板是一次性注入，读进来的东西
    // 整份都会进提示词，可能把上下文撑爆 —— 用户要的是知道这件事 + 知道怎么只取一段。
    {
        name: 'library_read',
        what: '读取酒馆资料，例如世界书条目 worldbooks/<名>/<条目>、角色卡字段 characters/<卡>/<字段>、'
            + '聊天楼层 chats/@current/<第几层> 或 chats/<卡>/<文件>/<第几层>、预设条目 presets/<预设>/<条目>，'
            + '或 ws/ 工作区文件。读取结果保留完整原文，**不会截断**。'
            + '完整原文会进入提示词。过长的世界书或聊天记录可能超出模型的上下文窗口；'
            + '只需部分内容时，请用 library_read_lines。',
        example: '<% const 条目 = await ofai.library_read(ofai.current, "worldbooks/世界观/3"); %><%= 条目 %>',
    },
    {
        name: 'library_read_lines',
        what: '按行读取上述资料。行号从 1 开始，包含起始行和结束行。'
            + '仅读取所需行段，可避免将整份内容加入提示词。',
        example: '<% const 一段 = await ofai.library_read_lines(ofai.current, "characters/@current/personality", 1, 20); %>'
            + '<%= 一段 %>',
    },
    {
        name: 'inspect_env',
        what: '读取酒保当前的环境信息（如模型、配额），以文本形式返回。'
            + '信息来自模板执行时的本机环境，无需指定目标。',
        example: '<% const 体检 = await ofai.inspect_env(); %><%= 体检 %>',
    },
    {
        name: 'inspect_env_object',
        what: '以对象形式读取环境信息，可直接访问所需字段，无需解析文本。',
        example: '<% const 体检 = await ofai.inspect_env_object(); %><%= 体检.current.model %>',
    },
    {
        name: 'workspace_dirs',
        what: '列出指定工作区的目录树，不包含文件。',
        example: '<% const 目录 = await ofai.workspace_dirs(ofai.current); %><%= 目录.dirs.join("\\n") %>',
    },
    {
        name: 'conversations',
        what: '列出指定工作区的酒保对话，每条包含编号和标题。',
        example: '<% const 对话 = await ofai.conversations(ofai.current); %>'
            + '<%= 对话.map(c => c.id + " " + c.title).join("\\n") %>',
    },
    {
        name: 'get_conversation',
        what: '读取一条酒保对话。第一个参数是**所属工作区**，第二个参数是**对话编号**。'
            + '目标为当前工作区时，可省略第二个参数，读取当前对话；'
            + '目标为其他工作区时，**必须提供对话编号**。',
        example: '<% const 这条 = await ofai.get_conversation(ofai.current, ofai.conversation.id); %><%= 这条.title %>',
    },
    {
        name: 'todos',
        what: '读取当前酒保对话的待办清单。',
        example: '<% const 待办 = ofai.todos(); %><%= 待办.length %> 条',
    },
    {
        name: 'ws_policy',
        what: '查看**当前**工作区的权限设置，包括隔离、页面访问和其他扩展。'
            + '查看其他工作区的权限时，请读取该工作区的 ws/.ofai/settings.json。',
        example: '<% const 权限 = ofai.ws_policy(); %><%= 权限.strictSandbox %>',
    },
    {
        name: 'workspaces',
        what: '列出所有工作区。每项都包含 **id 和名称**；指定工作区时把 id 用作第一个参数'
            + '（工作区改名后仍有效）。',
        example: '<% const 全部 = await ofai.workspaces(); %>'
            + '<%= 全部.map(w => w.id + " " + w.name).join("\\n") %>',
    },
    // ── 【本轮新增】写能力（用户口径："都给一下吧"）────────────────────────────────
    // 为什么这些也要给：用户想拿工作区当**暂存变量**（不占用酒馆原生变量、也不占用 MUV 变量），
    // 而"暂存"必须能写。他的判断是"这些东西都是用户自己写的脚本……总体上是大致可信的"。
    //
    // ⚠️ 三条口径写进指南里（用户要的是看得见）：
    //   ① 每一次写都会在**日志**里留一条（写了哪个工作区、哪个路径、什么操作）——
    //      事后能看出"我这段模板动了什么"；
    //   ② 第一个参数同样是目标，规则与读完全一样（**目标写错 = 删错文件，不可逆**）；
    //   ③ 写失败**照实报错**，不会静默当成功。
    {
        name: 'workspace_write_file',
        what: '在指定工作区中**新建文件或用新内容覆盖整个文件**。'
            + '每次写入都会记录工作区、路径和操作；写入失败时会返回错误。',
        example: '<% await ofai.workspace_write_file(ofai.current, "ws/notes/草稿.md", "正文"); %>',
    },
    {
        name: 'workspace_append_file',
        what: '向指定工作区的文件**末尾追加**内容。文件不存在时会新建；每次操作都会记录日志。',
        example: '<% await ofai.workspace_append_file(ofai.current, "ws/notes/草稿.md", "\\n又一行"); %>',
    },
    {
        name: 'workspace_delete_file',
        what: '删除指定工作区的文件（true 表示已删除，false 表示文件原本不存在）。'
            + '第一个参数指定要操作的工作区。**务必核对目标**，以免误删其他工作区的文件；省略目标会报错。',
        example: '<% await ofai.workspace_delete_file(ofai.current, "ws/notes/草稿.md"); %>',
    },
    {
        name: 'workspace_mkdir',
        what: '在指定工作区创建目录。必要时会创建父目录；目标目录已存在时不会报错。',
        example: '<% await ofai.workspace_mkdir(ofai.current, "ws/notes/存档"); %>',
    },
    {
        name: 'todo_write',
        what: '更新**当前酒保对话**的待办（与 AI 的 todo_write 共用实现，status 仅支持 '
            + 'pending / in_progress / completed / cancelled）。**必须**在选项中指定目标：'
            + '省略目标会报错，不会默认使用当前对话。',
        example: '<% await ofai.todo_write([{ id: "t1", content: "先改大纲", status: "pending" }],'
            + ' { target: ofai.current }); %>',
    },
    {
        name: 'ofai_scope_readonly',
        what: '用来确认 ofai 中的读取接口是否为**只读**（始终为真）。'
            + '该标记仅描述读取接口。写入能力由下方的 ofai_scope_can_write 表示。',
        example: '<%= ofai.ofai_scope_readonly %>',
    },
    {
        name: 'ofai_scope_can_write',
        what: '用来确认模板是否具有写入能力（始终为真）。模板可在工作区写文件、创建目录，也可更新待办。',
        example: '<%= ofai.ofai_scope_can_write %>',
    },
];

/**
 * 指南的标题行（一句指路 + 一句"哪些要等"）。
 *
 * 为什么只留一句指路、不再讲"EJS 是什么/有什么风险"（用户第三次返工点名的）：
 * 那些是**提示词模板这个扩展**自己的事，它自己的说明里写着，用户装它的时候就看过并自愿承担了。
 * 这一节要说的是**我们多出来的部分** —— 用户照着这里写，才知道模板里能写什么；
 * 把篇幅花在复述别人的说明上，真正想看的那几个名字反而被淹掉。
 */
export const EJS_TEMPLATE_GUIDE_LINE = '模板语法由「提示词模板」扩展提供，需要先安装该扩展。'
    + '酒保提供以 ofai. 开头的模板接口。下方列出每个接口的用途和示例。'
    + '示例中的 await 用于等待异步接口返回。';

/**
 * 路径口径那一句（用户点名的第一处矛盾：正文写 `ws/notes/大纲.md`、示例却只写 `notes/大纲.md`）。
 *
 * 统一成：**正文、示例、代码注释都写带 `ws/` 前缀的那一种**，同时明说不带前缀也认。
 * 为什么选带前缀的当"正式写法"：
 *   · 界面上引用一个文件时给的就是 `ws/...`（persist.js 的 citeWsPath 做这件事），
 *     用户从界面抄一条路径贴进模板，两边**长得一样**才不会以为是两回事；
 *   · 而不带前缀的那一种照旧能用（persist.js 的 normalizeWsPath 会剥掉 `ws/`、`files/`
 *     和开头的斜杠），所以已经那么写的模板一个字都不用改。
 * 这句话单独抽出来，是为了让它同时出现在**表格版**和**流水文字版**里 ——
 * 只挂在表格上、流水文字那档没有，反向档就会多红一条与结构无关的断言，把结论搅浑。
 */
export const EJS_TEMPLATE_GUIDE_PATH_NOTE = '路径格式与界面一致，可使用 ws/ 前缀'
    + '（如 ws/notes/大纲.md），也可省略前缀（notes/大纲.md 指向同一个文件）。'
    + '只有 ws/ 和 files/ 会被剥离。worldbooks/、characters/ 等前缀不会切换到对应的资料来源。';

/**
 * 「作用在哪个工作区」那一句（本轮最重要的一条口径，用户点名："这属于安全范畴"）。
 *
 * 为什么单独一句、还要加粗"不能省"：这一条不是风格偏好，写错了会**读到/删到别的工作区**。
 * 用户的判断是——模板可能被复制到别的工作区、也可能被 AI 改写，所以"哪个工作区"必须是
 * 模板里写死的一件事，不能让"跑的那一刻我在哪"替用户决定。
 *
 * 三种写法的推荐顺序与 resolveWsTarget 的实现完全一致（id 优先），写在这里是为了让用户
 * 一眼看到"为什么推荐 id"：**工作区改过名之后，写名字的模板就失效了，写 id 的不受影响**。
 */
export const EJS_TEMPLATE_GUIDE_TARGET_NOTE = '读写指定工作区时，'
    + '**第一个参数必须指定目标工作区**。省略时会报错，不会默认使用当前工作区。'
    + '用工作区 id（形如 ws_xxxx，工作区**改名后仍有效**）；'
    + '也可以写 ' + OFAI_TARGET_CURRENT + '（明确使用模板执行时的当前工作区）'
    + '或使用工作区名称（**改名后旧名称将失效**；查找失败时会列出可用的 id 和名称）；'
    + '可用 ofai.workspaces() 查询 id 和名称。在设置面板的「当前工作区权限」中也可查看当前工作区的 id。';

/**
 * 指南正文（**纯文本**，每次现算）：每条 = 一段"你想干什么" + 一行可以直接抄的写法。
 *
 * 为什么返回纯文本而不是 HTML：模板写法里天然带 `<` `>`，一旦在这里就转义，
 * 调用方再转一次（面板确实是拼 innerHTML）就会变成 `&amp;lt;`，用户抄到的是乱码。
 * 转义是**展示层**的事，所以那一份单独叫 ejsTemplateGuideHtml() / ejsTemplateGuideFlatHtml()。
 *
 * 这一份现在只剩两个用处：`ejsTemplateGuideText()` 的正文，以及反向档 guideflat 的流水文字。
 * 设置面板走的是 `ejsTemplateGuideHtml()`（标题行 + 两列表格）—— 用户要的是表格，不是这一串。
 */
export function ejsTemplateGuideParagraphs() {
    return EJS_TEMPLATE_GUIDE_ITEMS.map((it) => guidePlainText(it.what) + ' → ' + String(it.example));
}

/** 指南正文的 HTML 版本（转义后的），只给设置面板拼 innerHTML 用。 */
export function ejsTemplateGuideParagraphsHtml() {
    return ejsTemplateGuideParagraphs().map(guideEsc);
}

/**
 * 指南正文里那几个 **强调** 标记，渲染时换成 <b>；一句一行，避免整段挤成一片。
 * 只在这一节用：数据仍然是纯文本（`**x**`），不在这里引入第二套排版语言。
 */
function guideRichInline(escaped) {
    return String(escaped).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
}
/** 一段话 → 若干行（按句号/分号断），每行一个 .ofai-ejs-guide-say。 */
function guideRichLines(s) {
    return guideRichInline(guideEsc(s))
        .split(/(?<=[。；])/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => '<div class="ofai-ejs-guide-say">' + x + '</div>')
        .join('');
}
/** 一段话 → 单块若干行（<br> 连接），给口径说明那两段用。 */
function guideRich(s) {
    return guideRichInline(guideEsc(s))
        .split(/(?<=[。；])/)
        .map((x) => x.trim())
        .filter(Boolean)
        .join('<br>');
}

/** 一行 HTML 转义：`<` `>` `&` 三样就够（属性值用的是双引号，所以引号也要转）。 */
function guideEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 两列表格的两个表头（第一行）。抽出来是为了让测试台能按同一份字面量核对行数。 */
export const EJS_TEMPLATE_GUIDE_COLUMNS = ['用途', '用法'];

/**
 * 表格**里面的行**：一行表头（"你想干什么" / "写法"）+ 每条接口一行，不含外面那个
 * `.ofai-ejs-guide-table` 壳（壳由调用方 `ejsTemplateGuideHtml()` 拼）。
 *
 * 为什么这里拼 HTML 字符串而不是建 DOM 节点：设置面板这一段本来就是拼 innerHTML 的
 * （见 ui/settings.js），在这里建 DOM 会让"文案的唯一来源"这件事散到两个文件里。
 * 拼字符串的话，节点的**结构**（类名、两个格、data 属性）也由这里一处决定，
 * 于是"表格长什么样"只有一个答案。测试台定位用的 data 属性同样在这里写死。
 *
 * 为什么**不用** `<pre>` / `<code>` / `<blockquote>` 装代码（这一节返工过三次）：
 *   酒馆自己的 CSS 会给这几个标签上主题底色，于是浅色卡片上会压出一块深蓝。
 *   所以代码格是一个 `div` + 我们自己的类名（ofai- 前缀），等宽字体与底色**全部**
 *   由 styles.css 给（深/浅两套），这里一个内联颜色都不写 —— 内联写一份浅色档必漏。
 *
 * 为什么格子里不用 `<b>` 包名字：`what` 那句里本来就已经有 `<b>`（见 guidePlainText
 * 的注释），再包一层只会让"哪些字是加粗的"说不清。
 */
function ejsTemplateGuideRowsHtml() {
    const head = ['<div class="ofai-ejs-guide-row ofai-ejs-guide-head" role="row">']
        .concat(EJS_TEMPLATE_GUIDE_COLUMNS.map((c) => '<div class="ofai-ejs-guide-th" role="columnheader">' + guideEsc(c) + '</div>'))
        .concat(['</div>']);
    const body = EJS_TEMPLATE_GUIDE_ITEMS.map((it) => {
        // data-ofai-* 是**定位用**的，不参与观感：测试台靠它数行数、按格取代码格量底色。
        // 名字与写法各带一份，是为了让"这一行到底对应哪个接口"在 DOM 上就查得到，
        // 不必再拿文字去猜（测试台那几条结构断言正是这么做的）。
        const what = guidePlainText(it.what);
        const code = String(it.example);
        return '<div class="ofai-ejs-guide-row" role="row" data-ofai-guide-name="' + guideEsc(it.name) + '">'
            + '<div class="ofai-ejs-guide-what" role="cell">' + guideRichLines(what) + '</div>'
            // 代码格按分号断行：一整行 `<% const x = await f(...); %>` 在 46% 宽的格子里只剩
            // 十几列，硬折会把 `ofai.current` 这类名字折断在中间，抄的时候容易少一个字符。
            + '<div class="ofai-ejs-guide-code" role="cell" data-ofai-guide-example="' + guideEsc(code) + '">'
            // ⚠️ 断行必须在**转义之后按片段拼**，不能在整串上替换分号：
            // 转义出来的 `&lt;` `&gt;` 自己就带分号，拿 /;/ 去替换会把实体拆开，
            // 屏幕上就成了"&lt; 单独一行"（实测踩过）。
            + code.split(/;\s*/).map(guideEsc).join(';<br>') + '</div>'
            + '</div>';
    });
    return head.concat(body).join('');
}

/**
 * 指南的**流水文字**版本（改动前的观感：每条"描述 → 代码"挤在一行，用一个 <br> 换行）。
 *
 * 为什么这版代码还留着：它是「关于」那一节的反向控制 `?break=guideflat` 的忠实复现
 * —— 反向档要能把这节退回改动前的样子，好证明新加的表格结构断言真的在盯结构
 *（退回流水文字后它们必须红）。生产路径不会走到这里：`__ofaiGuideFlat` **只有测试台会设置**。
 */
export function ejsTemplateGuideFlatHtml() {
    return [guideEsc(EJS_TEMPLATE_GUIDE_LINE)]
        .concat([guideEsc(EJS_TEMPLATE_GUIDE_PATH_NOTE)])
        // 「目标必须显式」那一句也要出现在流水文字版里：它是这一轮最重要的一条口径，
        // 反向档 guideflat 复现的是**观感**（一行挤一段），不是"少一条规则"。
        .concat([guideEsc(EJS_TEMPLATE_GUIDE_TARGET_NOTE)])
        .concat(ejsTemplateGuideParagraphsHtml())
        .join('<br>');
}

/**
 * 「关于」里那一节「模板（EJS）怎么用」的**正文 HTML**（唯一入口）。
 *
 * 这一节只有这一个出口：面板拿它、测试台也拿它读。"表头 + 行"由 `ejsTemplateGuideRowsHtml()`
 * 拼，壳在这里补 —— 分开写是为了让反向档那条路（流水文字）不必拿正则把壳剥掉，
 * 但**只有这里加壳**，所以不存在"有人绕过去拿到没壳的行"。
 *
 * 三段：路径口径那句话（`.ofai-ejs-guide-note`）+ **目标口径那句话**（`.ofai-ejs-guide-target`）
 * + 两列表格（`.ofai-ejs-guide-table`）。分开挂类名是为了让测试台能**分别**判那两条口径
 * 真的画在面板上了 —— 混在一段里的话，"把这一段删掉"和"把那一段改坏"会红成同一条。
 *
 * ⚠️ 这里**再也没有**"别名那一段"（`.ofai-ejs-guide-aliases`）：一个能力只有一个名字，
 *    表格里那一行就是它的全部写法。测试台有一条断言专门盯这段不许长回来。
 *
 * 为什么目标口径要单独一个类名（而不是塞进路径那句话里）：测试台要有一条**只读那一段**
 * 的断言（"目标规则真的画在面板上了"）—— 混在路径口径里的话，"把这一段删掉"和
 * "把路径口径改坏"会红成同一条，说不清坏在哪。
 *
 * @returns {string} 正常档 = 标题行 + 口径 + 表格；`?break=guideflat` 档 = 标题行 + 流水文字
 */
export function ejsTemplateGuideHtml() {
    if (globalThis.__ofaiGuideFlat === true) return ejsTemplateGuideFlatHtml();
    return guideEsc(EJS_TEMPLATE_GUIDE_LINE)
        + '<div class="ofai-ejs-guide-note">' + guideRich(EJS_TEMPLATE_GUIDE_PATH_NOTE) + '</div>'
        + '<div class="ofai-ejs-guide-target">' + guideRich(EJS_TEMPLATE_GUIDE_TARGET_NOTE) + '</div>'
        + '<div class="ofai-ejs-guide-table" role="table">' + ejsTemplateGuideRowsHtml() + '</div>';
}

/** 指南纯文本（标题行 + 路径口径 + 目标口径 + 全部段落）。测试台拿它做"接口名一个都不能少"的断言。 */
export function ejsTemplateGuideText() {
    return [
        EJS_TEMPLATE_GUIDE_LINE,
        EJS_TEMPLATE_GUIDE_PATH_NOTE,
        EJS_TEMPLATE_GUIDE_TARGET_NOTE,
        ...ejsTemplateGuideParagraphs(),
    ].join('\n');
}

/**
 * 先宏、后 EJS 地求值一段文本。**任何失败都返回原文**（理由见文件头），并记日志。
 *
 * @param {string} text 要处理的文本
 * @param {{label?: string}} [opts] label 只用在日志里，说清是哪一处（角色提示 / 协作偏好 / 任务说明）
 * @returns {Promise<string>}
 */
export async function renderEjs(text, opts = {}) {
    const src = String(text == null ? '' : text);
    const label = String(opts.label || '文本');
    // 不含模板语法 ⇒ 直接返回原文，**不调用那个扩展**：省一次 prepareContext 的开销，
    // 也让"没装扩展"的机器上这条最常用的路径一个错误都不产生。
    if (!containsEjs(src)) return src;

    if (!ejsAvailable()) {
        // 不抛（抛错会把整轮生成搞挂，见文件头）；但也绝不当成求过值 —— 原文发送 + 留痕。
        addLog('内容含 EJS，但「提示词模板」扩展不可用，已按原文发送', {
            label, chars: src.length,
            说明: '安装并启用「提示词模板」（ST-Prompt-Template）后，才能处理此处的 EJS。',
        });
        return src;
    }

    let out = src;
    try {
        // 反向控制 `__ofaiMacroAfterEjs`（**只有测试台会设置**，生产永不设置）：
        // 把顺序倒过来（先 EJS、后宏）—— 这不是"旧行为"，而是**故意装错**，
        // 用来证明"先宏后 EJS"那几条断言真的在盯顺序，而不是在盯"有没有求值"。
        // 这一支自己也不抛错：走的是同一套 try/catch，只是两步换个位置。
        const macroAfterEjs = globalThis.__ofaiMacroAfterEjs === true;
        // 第一步：宏（见文件头；反向控制档下这一步被挪到 EJS 之后）。
        const ctx = globalThis.Luker?.getContextSafe?.() || globalThis.Luker?.getContext?.() || null;
        const expandMacros = (s) => ((ctx && typeof ctx.substituteParams === 'function') ? String(ctx.substituteParams(s)) : s);
        if (!macroAfterEjs) out = expandMacros(out);

        // 第二步：EJS。上下文交给扩展自己准备（它会给约 90 个变量），我们只在 **同一个对象**
        // 上补酒保数据 —— 官方文档明确要求就地改，另传一个新对象是错的用法。
        const ejs = globalThis.EjsTemplate;
        const data = typeof ejs.prepareContext === 'function' ? await ejs.prepareContext() : {};
        if (data && typeof data === 'object' && !(data instanceof Map)) {
            try { data.ofai = ofaiTemplateScope(); } catch { /* 桥接失败不该拖垮求值本身 */ }
        }
        out = await ejs.evalTemplate(out, data);

        if (macroAfterEjs) out = expandMacros(String(out));
        return String(out == null ? '' : out);
    } catch (e) {
        // 模板语法错 / JS 抛错都在这里。返回原文 + **原始错误**进日志，不静默。
        addLog('EJS 求值失败，已按原文发送', { label, error: (e && e.message) || String(e) });
        return src;
    }
}

/**
 * 选一条酒保对话的编号 —— **纯函数**（不碰存储），所以"该不该报错"这件事只有一份答案。
 *
 * 规则（用户口径："这个必须要定义，而不是没写就默认当前的，不过也可以选择当前的"）：
 *   · 写了 id ⇒ 用它（目标工作区是不是"当前那个"都不影响，id 本身就说明了一切）；
 *   · 没写 + 目标是**当前工作区** ⇒ 用此刻这条（这是"显式选择了当前"之后才允许的便利）；
 *   · 没写 + 目标是**别的工作区** ⇒ 抛错。"别的工作区里的当前对话"是不存在的概念，
 *     拿当前这条去顶会读到另一个工作区的对话 —— 那正是这一轮要堵掉的那一类静默错读。
 *
 * @param {unknown} id 用户写的第二个参数
 * @param {boolean} isCurrentWs 解析出来的目标是不是此刻的当前工作区
 * @returns {string} 对话 id；空串表示"该抛错了"
 */
function pickConversationId(id, isCurrentWs) {
    const explicit = String(id == null ? '' : id).trim();
    if (explicit) return explicit;
    if (isCurrentWs) return String(OFAI.currentConversationId || '');
    return '';
}

/**
 * 塞进模板上下文的那一份酒保数据。
 *
 * ⚠️ 【本轮口径变更】这里的接口从"只读桥"变成了**带写能力的桥**。
 *    用户的判断是："这些东西都是用户自己写的脚本……总体上是大致可信的"，
 *    所以模板里给出写工作区的能力是他要的。但**目标必须显式**这条一个字都不放宽
 *    （见 resolveWsTarget 的注释：写错目标 = 删错文件，不可逆）。
 *    仍然**不挂**的三类（用户这次没点名，而且风险形状完全不同）：
 *      网络（search / fetch_url / tavern_api）、密钥（secret）、代码执行（run_script）。
 *    `ofai_scope_readonly` 这个哨兵现在**只说读那一半**（写能力有独立哨兵
 *    `ofai_scope_can_write`），测试台两条分开断言 —— 否则"只读"这个名字会开始骗人。
 *
 * 边界（仍然刻意很小）：
 *   · 读数据一律走 persist.js / ws-policy.js / state.js 里现成的口 —— 这里一个字节都不
 *     自己碰 IndexedDB。那条路已经在别处处理了占位记录、按需取正文、工作区归属这些事，
 *     自己再写一遍必然漏掉其中某一件（尤其是"占位记录要如实标注、不许冒充空文件"）。
 *   · 写数据一律走 persist.js 的 writeWorkspaceFile / deleteWorkspaceFile /
 *     createWorkspaceDir（AI 工具用的是同几个），体积上限、墓碑、占位记录闸门都在那边。
 *   · 每一项都是**现取**的函数，不是每次 prepare 都去查一遍库 ——
 *     这个桥会挂在每一次生成上，不该为没人用的字段付一次 IndexedDB 查询。
 *   · 一律 async 的写成 async（用户口径："全 async 的写成 async，别假装同步"）。
 *     `todos()` 与 `ws_policy()` 例外：它们读的是**已经在内存里**的快照/缓存，
 *     写成 Promise 只会逼用户多写一个 await 而没有换到任何东西（真实形状即如此）。
 *
 * ⚠️ 返回对象的键（SCOPE_CAPABILITIES 的主名字）与 EJS_TEMPLATE_GUIDE_ITEMS 里的 name
 *    是同一份清单的两面：加名字时两边一起加（测试台逐项比对这两份，缺一个就红）。
 */
export function ofaiTemplateScope() {
    // 闭包不住当前工作区 —— **故意的**。这一轮以前这里闭包了一个 wsId，于是所有接口都
    // 只能作用于"建作用域的那一刻"那一个工作区（也就是"没写就用当前的"）。现在每个调用
    // 自己带 target，目标由用户写死；"当前"只在显式写 `ofai.current` 时才现取一次
    // （resolveWsTarget 里读 OFAI.currentWorkspaceId）。求值中途被切了工作区也不会读错，
    // 因为读哪个工作区已经不由"此刻在哪"决定了。
    const curWsId = () => String(OFAI.currentWorkspaceId || '');

    /**
     * 每一项能力的**唯一实现**（键名 = SCOPE_CAPABILITIES 里的 key，也是内部键）。
     *
     * 名字只在这里定义一次：下面的作用域照 `SCOPE_CAPABILITIES` 把这些实现逐个挂到主名字上，
     * 所以"表里有几条、作用域里就有几个函数"是机械成立的（没有第二层名字，也没有第二份实现）。
     *
     * 每一个的**第一个参数都是 target**（`workspaces` / `inspect_env` / `todos` / `ws_policy`
     * 除外，它们要么本来就是"全部工作区"，要么是"当前这一刻的环境"）。
     */
    const api = {
        /** (target) => Promise<Array<{path,mime,size,updatedAt,citePath}>>：某个工作区的文件清单。 */
        workspaceFiles: async (target) => {
            const wsId = await resolveWsTarget(target, 'workspace_files');
            const { listWorkspaceFiles, citeWsPath } = await import('./persist.js');
            const list = await listWorkspaceFiles(wsId);
            // ── 路径口径（用户点名的两处矛盾里的一处）──────────────────────────
            // `path` **保持不带 `ws/` 前缀**：这条口径被测试钉着（清单条目里 `path` 与
            // `citePath` 两条都要有、且 `citePath == citeWsPath(path)`），单改一边就会红。
            // 但界面上引用路径一律带前缀（citeWsPath 就是干这个的），用户从界面上抄一条
            // 路径贴进模板时，两边对不上会以为是两回事。所以另加一个带前缀的字段，
            // 两边都不动：要原样用 `path`，要跟界面一致用 `citePath`。
            return (Array.isArray(list) ? list : []).map((f) => ({
                ...f,
                citePath: citeWsPath(f && f.path),
            }));
        },
        /**
         * (target, path) => Promise<string>：读某个工作区文件的**整段**正文。
         *
         * 路径写法与指南里一致：**带 `ws/` 前缀**（`ws/notes/大纲.md`，与界面上引用的写法相同）。
         * 不带前缀也能认（`notes/大纲.md`）—— persist.js 的 normalizeWsPath 会把 `ws/`、
         * `files/`、开头的斜杠都去掉。带**别的前缀**（`worldbooks/` `characters/` `presets/`
         * `chats/` `ofai/` `../`）取不到任何别的东西：它们被原样当成工作区文件库里的一个路径，
         * 库里没有这条就抛"工作区里没有这个文件"（实测表见测试台里那一组前缀断言）。
         */
        workspaceReadFile: async (target, path) => {
            const wsId = await resolveWsTarget(target, 'workspace_read_file');
            return readScopeFileText(wsId, path);
        },
        /**
         * (target, path, from, to) => Promise<string>：读某个工作区文件的**第 from 到 to 行**。
         *
         * 行号按用户的习惯**从 1 开始、头尾都算在内**（不是程序里的从 0 开始、不含尾）——
         * 用户说的是"第 xx 行至 xx 行"，`3, 5` 就该给他第 3、4、5 三行。
         * 越界一律抛错（理由见 readScopeFileText）：静默截断或返回空串，用户会以为
         * "我这么写是对的，只是那几行恰好是空的"，然后拿着缺内容的提示词继续跑。
         */
        workspaceReadLines: async (target, path, from, to) => {
            const wsId = await resolveWsTarget(target, 'workspace_read_lines');
            const text = await readScopeFileText(wsId, path);
            // `\r\n` 也算一次换行（工作区里有从 Windows 传上来的文件）；统一成 `\n` 再拼回去。
            const lines = text.split(/\r\n|\r|\n/);
            const total = lines.length;
            const f = Number(from);
            const t = Number(to);
            const okInt = (n) => Number.isInteger(n) && n >= 1;
            if (!okInt(f) || !okInt(t)) {
                throw new Error('要读第几行必须是从 1 开始的整数（你写的是 ' + from + ' 到 ' + to + '）。');
            }
            if (f > t) throw new Error('起始行不能比结束行靠后（你写的是 ' + f + ' 到 ' + t + '）。');
            if (f > total) {
                throw new Error('此文件总计 ' + total + ' 行，没有第 ' + f + ' 行：' + String(path));
            }
            if (t > total) {
                throw new Error('这个文件一共只有 ' + total + ' 行，读不到第 ' + t + ' 行：' + String(path));
            }
            // slice 的结束下标是不含的，所以这里写回 t（两端都含）。
            return lines.slice(f - 1, t).join('\n');
        },
        /**
         * (target, path) => Promise<string>：读**任何一条能读的路径**的整段正文。
         *
         * 认得的库前缀（`worldbooks/` `characters/` `presets/` `chats/` `ws/` `extensions/`
         * `notes/` `regex/` `personas/` `bindings/` `css/` `ofai/` `workspaces/`
         * `conversations/`）走的是 AI 工具那条路（library.js 的 parseLibraryPath +
         * libraryRead，见上面的分流注释）；**裸路径仍然当工作区文件**，
         * 所以 `notes/大纲.md` 那种写法（指南与测试都钉着）一个字都不用改。
         *
         * 与 `workspace_read_file` 的分工：那个名字的行为**冻结**了（带别的前缀取不到别的
         * 东西，测试台里那张前缀实测表钉着它）；要读酒馆资料用这一个。
         *
         * ⚠️ target 在这里**只用于"必须写死目标"这件事本身**（库那条路按路径取数，不带工作区
         * 归属）。仍然要求它：同一个函数在指南里时而有 target 时而没有，用户记不住，
         * 而"这个参数能省"最后一定会被当成"所有地方都能省"。
         */
        libraryRead: async (target, path) => {
            const wsId = await resolveWsTarget(target, 'library_read');
            return readFileAnywhere(wsId, path);
        },
        /**
         * (target, path, from, to) => Promise<string>：同一条分流，但只取第 from 到 to 行。
         *
         * 与 `workspace_read_lines` 同一套行号口径（1 起、含两端、越界抛错）——
         * 两个读行函数用两种基准，是最容易让用户算错范围的一种不一致。
         */
        libraryReadLines: async (target, path, from, to) => {
            const wsId = await resolveWsTarget(target, 'library_read_lines');
            return readLinesAnywhere(wsId, path, from, to);
        },
        /**
         * () => Promise<string>：环境体检报告（**JSON 字符串**，给模型/人看的那一份）。
         *
         * 【保留无参】用户点名的"当前环境类"三个之一。它读的是"模板跑的那一刻"这一台机器的
         * 状态，没有"别的哪一刻"可选 —— 所以不设 target，但指南里写明它是"当前那一刻的"。
         *
         * 这一段字符串的形状写在指南里、测试台也钉着它（字符串版 == JSON.stringify(对象版)），
         * 所以**保留原样**。
         * 想在模板里取其中某一项（比如当前模型名）用 `inspect_env_object()` —— 那是同一个
         * 函数的对象版，省掉"自己 JSON.parse 一遍"这个没必要的台阶。
         */
        inspectEnv: async () => {
            const { inspectEnv } = await import('./env.js');
            return inspectEnv();
        },
        /** () => Promise<object>：同一份体检报告的**对象**版本（可直接取字段）。 */
        inspectEnvObject: async () => {
            const { inspectEnvObject } = await import('./env.js');
            return inspectEnvObject();
        },
        /**
         * (target) => Promise<{dirs:string[], explicit:string[]}>：某个工作区的**目录树**。
         *
         * 为什么用 persist 的 listWorkspaceDirs 而不是自己从文件清单里切前缀：目录有两类
         * ——用户显式建的空目录（记录在工作区正文的 `dirs` 里、下面一个文件都没有）和由文件
         * 路径反推出来的目录。自己切前缀只能看见后一类，空目录会凭空消失。
         * 所以 `dirs` 是"显式 ∪ 反推"，`explicit` 单独给出"用户真的建过哪些"。
         */
        workspaceDirs: async (target) => {
            const wsId = await resolveWsTarget(target, 'workspace_dirs');
            const { listWorkspaceDirs } = await import('./persist.js');
            return listWorkspaceDirs(wsId);
        },
        /**
         * (target) => Promise<Array<{id,title,updatedAt,...}>>：某个工作区里的酒保对话清单。
         *
         * 为什么也要 target：它是"某个工作区的对话"，与 `get_conversation` 是同一类。
         * 用户的口径是"照着这个把其他的也弄了"，这里属于"其他的"。
         */
        conversations: async (target) => {
            const wsId = await resolveWsTarget(target, 'conversations');
            const { listConversations } = await import('./persist.js');
            return listConversations(wsId);
        },
        /**
         * (target, id?) => Promise<object|null>：某条酒保对话的**正文**（标题、楼层、待办…）。
         *
         * 第一个参数是**工作区**（这条对话属于哪个工作区），第二个是**对话编号**。
         * 不写编号：目标就是当前工作区时用"此刻这条"（`ofai.current` 已经说明了"我要当前的"）；
         * 目标是别的工作区时**抛错** —— "别的工作区里的当前对话"不存在，拿当前这条去顶会
         * 读到另一个工作区的对话。选法见 pickConversationId()（纯函数，一份答案）。
         *
         * 取不到时 persist 会**抛错**（占位记录取正文失败绝不返回一份"看起来是空的"会话），
         * 这里原样让它穿上去。
         */
        getConversation: async (target, id) => {
            const wsId = await resolveWsTarget(target, 'get_conversation');
            const want = pickConversationId(id, wsId === curWsId());
            if (!want) {
                throw new Error('第二个参数必填，请传入**目标酒保对话的编号**。'
                    + '目标为其他工作区时，不会自动选择对话。'
                    + '用 ofai.conversations(工作区 id) 查询对话编号。');
            }
            const { getConversation } = await import('./persist.js');
            return getConversation(want);
        },
        /**
         * () => Array<object>：酒保待办（**只读快照**）。
         *
         * 【保留无参】"当前环境类"的第二个：待办挂在**当前会话**上，没有"别的那一刻"可选。
         *
         * 为什么是快照、不给引用：`readonly` 这三个字要对用户成立 —— 交出去一个活数组，
         * 模板里一句 `ofai.todos().push(...)` 就把酒保的内存状态改了（而且不经过任何
         * 落盘/校验那条路）。这里给的是 state.js 自己的 snapshotSession() 出来的那一份
         * （它本来就为"离屏预览"造了只读副本），并且**深拷一层**，连"改快照里嵌套的对象"
         * 这条路也堵上。
         *
         * 为什么不是 async：待办就在内存里（OFAI.todos 是被 applySession 填好的），
         * 没有任何要等的东西 —— 写成 async 只会逼用户多写一个 await。
         */
        todos: () => {
            let raw = [];
            try { raw = snapshotSession().todos; } catch { raw = []; }
            const list = Array.isArray(raw) ? raw : [];
            // 先过一遍 JSON 再交出去：打印出来的是普通对象、也保证拿不到我们的引用。
            // 快照里的字段都是可序列化的数据；万一以后混进函数，退回浅拷而不是整条抛错。
            try { return JSON.parse(JSON.stringify(list)); } catch { return list.slice(); }
        },
        /**
         * () => object：当前工作区**权限**的只读描述（沙箱、页面访问、其它扩展…）。
         *
         * 【保留无参】"当前环境类"的第三个：权限缓存是**按当前工作区**装在内存里的
         * （loadWsPolicy 填的那一份），没有第二个工作区的缓存可取 —— 真要看别的工作区的
         * 权限，去读它的 ws/.ofai/settings.json（那是这份权限的存档）。
         *
         * 为什么用 ws-policy.js 的 describeWsPolicy()：它给的是**人能读**的那一份
         * （多出 runScript / render 两个"这几条合起来等于什么"的结论字段），
         * 而且和设置面板上显示的是同一个来源 —— 两处各拼一份必然有一天对不上。
         */
        wsPolicy: () => describeWsPolicy(),
        /** () => Promise<Array<{id,name,...}>>：**所有**工作区的清单（本来就不针对某一个，不需要 target）。 */
        workspaces: async () => {
            const { listWorkspaces } = await import('./persist.js');
            const list = await listWorkspaces();
            // 用户点名的第 4 条：「顺带让用户在设置里还能看到当前工作区 id 之类的。」
            // 这张表就是那个用途的数据源，所以**每一条都必须带 id 和名字** ——
            // 少了 id，用户只能拿名字去写模板，而名字一改模板就失效（见 resolveWsTarget）。
            // 记录里本来就有的字段原样保留，只在缺 name 时补一个可读占位，不让字段凭空消失。
            return (Array.isArray(list) ? list : []).map((w) => ({
                ...w,
                id: String((w && w.id) || ''),
                name: String((w && w.name) || '未命名'),
            }));
        },

        // ── 【本轮新增】写能力 ────────────────────────────────────────────────────
        /**
         * (target, path, text) => Promise<{path,size}>：新建或**整份覆盖**某个工作区文件。
         *
         * 走 persist.writeWorkspaceFile（AI 工具的 write / library_write 用的是同一个）：
         * 体积上限、mime 推断、占位记录闸门、`afterMutate()`（触发同步/重画）全都在那边。
         * 这里**不吞错**：写不进去（超上限、路径非法）就把 persist 抛的原始错误穿上去，
         * 用户看到的是"为什么没写进去"，而不是一句"失败了"。
         */
        workspaceWriteFile: async (target, path, text) => {
            const wsId = await resolveWsTarget(target, 'workspace_write_file');
            const p = requireWritePath(path, 'workspace_write_file');
            const { writeWorkspaceFile } = await import('./persist.js');
            const rec = await writeWorkspaceFile(wsId, p, String(text == null ? '' : text), guessTextMime(p));
            // 每一次写都留一条日志（用户口径：事后要能看出"我这段模板动了什么"）。
            logScopeWrite(wsId, '写入（新建或覆盖）', p, String(text == null ? '' : text).length);
            return { path: rec.path, size: rec.size, workspaceId: wsId };
        },
        /**
         * (target, path, text) => Promise<{path,size}>：在文件**末尾追加**一段正文。
         *
         * 为什么是"读回来再整份写"而不是往存储里 append：persist 的文件记录是**整条记录**
         * （正文 + rev + 体积），没有"追加一个字节"这种原语。自己拼一条记录会绕开
         * storePut 的结构闸门，所以这里照 read→concat→write 走，和 AI 工具的
         * `insert at=end` 同一条路。文件不存在 = 当新文件建（追加到空文件）。
         */
        workspaceAppendFile: async (target, path, text) => {
            const wsId = await resolveWsTarget(target, 'workspace_append_file');
            const p = requireWritePath(path, 'workspace_append_file');
            const { readWorkspaceFile, writeWorkspaceFile } = await import('./persist.js');
            const before = await readWorkspaceFile(wsId, p);
            const old = (before && typeof before.text === 'string') ? before.text : '';
            const add = String(text == null ? '' : text);
            const rec = await writeWorkspaceFile(wsId, p, old + add, guessTextMime(p));
            logScopeWrite(wsId, '追加', p, add.length);
            return { path: rec.path, size: rec.size, workspaceId: wsId };
        },
        /**
         * (target, path) => Promise<boolean>：删掉某个工作区文件（true = 真删了，false = 本来就没有）。
         *
         * 为什么"本来就没有"是 false 而不是抛错：删除是幂等的，用户写"确保它不在"时
         * 不该因为文件恰好不存在就整段模板炸掉。**但目标写错一定抛**（resolveWsTarget），
         * 那才是不可逆的那一半。
         */
        workspaceDeleteFile: async (target, path) => {
            const wsId = await resolveWsTarget(target, 'workspace_delete_file');
            const p = requireWritePath(path, 'workspace_delete_file');
            const { deleteWorkspaceFile } = await import('./persist.js');
            const gone = await deleteWorkspaceFile(wsId, p);
            logScopeWrite(wsId, gone ? '删除' : '未删除（文件原本不存在）', p, 0);
            return gone;
        },
        /**
         * (target, path) => Promise<{path,dirs}>：建目录（父目录自动补齐；已存在不报错）。
         *
         * 走 persist.createWorkspaceDir：目录记录挂在工作区正文的 `dirs` 上（跟着账号同步走），
         * 不往 files 表里塞假文件 —— 塞了的话"列文件/读文件/导出"每条路都得加判断，漏一处
         * 就会把目录当文件读。
         */
        workspaceMkdir: async (target, path) => {
            const wsId = await resolveWsTarget(target, 'workspace_mkdir');
            const p = requireWritePath(path, 'workspace_mkdir');
            const { createWorkspaceDir } = await import('./persist.js');
            const r = await createWorkspaceDir(wsId, p);
            logScopeWrite(wsId, '创建目录', p, 0);
            return r;
        },
        /**
         * (todos, { merge, target }) => Promise<Array>：写当前酒保对话的待办（"都给一下吧"）。
         *
         * 与 AI 工具的 `todo_write` 共用 tools.js 里的 applyTodoWrite() —— 不另写一份
         * （merge 语义 / status 白名单 / 内容字段归一只有一份答案）。
         *
         * target 放在**选项里**（不是第一个位置参数），因为待办挂在当前会话上、不是"某个工作区
         * 的文件"；第一个位置参数留给 todos 本身（用户最常写的那一个）。仍然**必须显式写**
         * target（不写就抛）—— 写待办会落到 `OFAI.todos` 这条共享状态上，而它正是当前会话
         * 的，所以"你以为在写 A、其实写了 B"这条风险一样成立。
         */
        todoWrite: async (todos, opts) => {
            const o = (opts && typeof opts === 'object') ? opts : {};
            const wsId = await resolveWsTarget(o.target, 'todo_write');
            if (wsId !== curWsId()) {
                throw new Error('只能更新**当前**酒保对话的待办，不能更新其他工作区的待办。'
                    + '要更新当前待办，请将 target 设为 ' + OFAI_TARGET_CURRENT + '。');
            }
            const { applyTodoWrite } = await import('./tools.js');
            const out = applyTodoWrite(todos, o.merge !== false);
            let n = 0;
            try { n = (JSON.parse(out).todos || []).length; } catch { n = Array.isArray(todos) ? todos.length : 0; }
            logScopeWrite(wsId, '更新待办', '（当前酒保对话）', n);
            // 与 AI 工具那条路的返回形状保持一致：JSON 字符串（模板里可以直接 <%= %> 出来）。
            return out;
        },
    };

    const scope = {
        /**
         * 显式"当前"的哨兵值 —— 模板里写 `ofai.current` 就把它传进去。
         *
         * 为什么它必须是一个**能直接写出来**的成员：如果"当前"只能靠"不写参数"来表达，
         * 那就等于把默认值当成了当前（用户明确否掉的那一条）。给一个写在模板里的名字，
         * 读模板的人一眼就知道这里要的是"跑的那一刻所在的"。
         *
         * ⚠️ 它是 **target 的一种写法**（哨兵值），不是任何能力的别名 —— 别拿它去凑数。
         */
        current: OFAI_TARGET_CURRENT,
        workspace: {
            // 这两个是"这一刻"的值（给用户直接显示/抄 id 用），不是任何接口的默认目标。
            id: curWsId(),
            name: String(OFAI.currentWorkspaceName || ''),
        },
        conversation: {
            id: String(OFAI.currentConversationId || ''),
        },
    };

    // ── 名字只从登记表来：一个能力一个名字 ───────────────────────────────────────
    // 逐个挂上 `SCOPE_CAPABILITIES` 的主名字（表里的顺序 = 作用域里的键序 = 指南里的行序，
    // 测试台有一条断言逐项比对这三者，所以这里**不要**手写第二份名字清单）。
    SCOPE_CAPABILITIES.forEach((g) => { scope[g.primary] = api[g.key]; });

    /**
     * 只读自检的**结果**（不是函数）：作用域里那批**只读**名字没有一个带写/删/改动词。
     *
     * ⚠️ 这个值以前等于"整个作用域都是只读的"。现在写能力挂上来了，
     * 它**只说读那一半**（测试台对"只读名字干净"与"写名字是刻意挂的"分两条断言）。
     *
     * 两个哨兵都放在能力**之后**挂：作用域的键序要与指南的行序逐项一致（见上面那句），
     * 而指南把这两条放在最后（它们是"这套名字现在是什么样"的自述，不是某个能力）。
     */
    scope.ofai_scope_readonly = true;
    /** 写能力是否在场（哨兵）：读它的模板能自己判断该不该走"只读降级"那条路。 */
    scope.ofai_scope_can_write = true;

    // ── 反向控制 `__ofaiAliasAgain`（**只有测试台会设置**，生产永不设置）──────────
    // 把一对已经删掉的旧名字（一个驼峰 + 一个短名）真的挂回作用域，装回"别名还在"那个世界。
    // 它存在的唯一目的：证明 `ofaiTemplateNameAudit()` 那条"不许再长出别名"的判据真的在盯
    // 这件事，而不是在盯一个恒真的东西 —— 两个名字指向同一个函数对象，正是别名最本质的形状。
    // 它不抛错、也不动别的东西；那两个名字没写进指南，所以"名字清单 × 指南行"那几条也会跟着红
    //（那是如实的结果：谁把别名加回来，就必须同时解释为什么指南里没有它）。
    if (globalThis.__ofaiAliasAgain === true) {
        scope.workspaceFiles = api.workspaceFiles;   // 驼峰旧名
        scope.ofai_files = api.workspaceFiles;       // 短旧名（既不驼峰也不下划线，只有"同一引用"能抓）
    }

    // ── 反向控制 `__ofaiGuideDrop`（**只有测试台会设置**，生产永不设置）────────────
    // 把一个名字从这份作用域里**真的藏掉**，用来证明测试台那条核心断言
    //（"实现里有的名字，指南里一个都不能少"）真的在两边比对，而不是在比对一个恒真的东西。
    //
    // 为什么必须藏在**产品这一侧**、不能只在测试台里改：测试台里那一层是"照着清单自己
    // 拼一个假作用域"，那样验的是测试台自己的假清单 —— 产品里真多挂了一个名字，它照样全绿。
    // 要证明这条断言盯得住漂移，就得让**真的** `ofaiTemplateScope()` 少一个键。
    // 这一支只是不往返回值里放那一个键，不抛错、别的键一个不少，所以除那条断言外什么都撬不动。
    const drop = globalThis.__ofaiGuideDrop;
    if (typeof drop === 'string' && drop && Object.prototype.hasOwnProperty.call(scope, drop)) {
        delete scope[drop];
    }

    // ── 反向控制 `__ofaiScopePartial`（**只有测试台会设置**，生产永不设置）────────
    // 与上面那个只藏一个键的开关分开写，理由：`?break=scopepartial` 要装回的是
    // **"这一批新接口从来没挂上去过"**那个世界（上一轮的真实状态）—— 一次藏掉一整批，
    // 用它来证明"新加的那几条断言真的盯着这些名字"，而不是盯着一个恒真的东西。
    // 它同样不抛错：砍掉的只是这一批名字，别的键一个不少。
    if (globalThis.__ofaiScopePartial === true) {
        [
            'workspace_files', 'workspace_read_file', 'workspace_read_lines', 'inspect_env',
            'inspect_env_object', 'workspace_dirs', 'conversations', 'get_conversation',
            'todos', 'ws_policy', 'workspaces',
            // 资料库读取这两个一起砍：这一档要装回的是"这一批只读接口都没挂上"那个世界，
            // 而它们与上面那批是同一轮挂上去的。测试台里对应那条断言按**这一档实际砍掉
            // 哪些**现取（不手抄清单），所以加在这里就等于那条反证也覆盖到它们。
            'library_read', 'library_read_lines',
        ].forEach((k) => { delete scope[k]; });
    }

    // ── 命名自检（运行期那一半）─────────────────────────────────────────────────
    // 反制档会把名字挂回来/砍掉，所以这一步放在最后：审的是**这次真要交出去**的那一份。
    // 真出问题时只记一条日志（理由见 reportScopeNameBreakOnce），绝不抛、绝不影响返回。
    const audit = ofaiTemplateNameAudit(scope);
    if (audit.camel.length || audit.shared.length || audit.colliding.length || audit.dupRegistry.length) {
        reportScopeNameBreakOnce(JSON.stringify(audit));
    }

    return scope;
}

/** 事件名（那个扩展在准备好模板上下文之后发它；它把 context 对象作为参数给出来）。 */
export const EJS_PREPARE_EVENT = 'prompt_template_prepare';

/**
 * 命名坏掉时**说一次**（同一个原因只记一条日志）。
 *
 * 为什么除了测试台断言还要有这一步：这种坏法是**静默**的 —— 名字多挂了一层，用户那边
 * 只会觉得"某个函数忽然不干活了"（撞名顶掉了那个扩展的函数），或者"这两个名字到底哪个算数"；
 * 没有任何报错指回我们。日志是他唯一能查到的线索。
 *
 * 为什么只记一次、且绝不影响返回：作用域挂在**每一次生成**上，每次都写一条会把日志刷满；
 * 而这件事本身不该让任何一次生成失败。
 */
const scopeNameReported = new Set();
function reportScopeNameBreakOnce(reason) {
    if (scopeNameReported.has(reason)) return;
    scopeNameReported.add(reason);
    try {
        addLog('模板接口名称有误：每项功能应对应一个名称，详见 ofaiTemplateNameAudit', { reason });
    } catch { /* 日志本身失败不该影响建作用域 */ }
}

/**
 * installEjsBridge 是否已经成功挂上过。放在模块作用域 = **幂等**的锚点：
 * init() 可能因为刷新恢复、测试台重复调用等原因跑不止一次，重复 on 会让同一次生成里
 * 我们的 handler 被执行多遍（现在只是赋值，但"注册了几次"本身必须是确定的）。
 */
let bridgeInstalled = false;

/**
 * 把酒保数据挂到那个扩展准备出来的 context 上（模板里就能写 `ofai.workspace.name`）。
 *
 * 为什么用事件而不是自己造一份 context：
 *   · 那个扩展每次生成都会重新 prepare 一份对象，我们自己 new 一个不会被它用；
 *   · `prompt_template_prepare` 给出来的就是它**即将使用**的那一个，就地改才生效
 *     （官方文档：要改已准备好的 context 应直接改原对象）。
 *
 * 幂等：重复调用不重复注册；失败（没有 eventSource、酒馆没发这个事件）也不抛 ——
 * 桥接是锦上添花，缺了它模板只是看不到酒保数据，不该影响扩展本身启动。
 *
 * @returns {boolean} 这一次调用是否真的装上了（已经装过也算 true）
 */
export function installEjsBridge() {
    if (bridgeInstalled) return true;
    const src = globalThis.Luker?.getContextSafe?.()?.eventSource
        || globalThis.Luker?.getContext?.()?.eventSource
        || null;
    if (!src || typeof src.on !== 'function') return false;
    try {
        src.on(EJS_PREPARE_EVENT, (context) => {
            try {
                if (!context || typeof context !== 'object') return;
                const scope = ofaiTemplateScope();
                // 不覆盖那个扩展自己可能已经放的同名键：我们的数据是补充，不是接管。
                if (context instanceof Map) {
                    if (!context.has('ofai')) context.set('ofai', scope);
                } else if (context.ofai === undefined) {
                    context.ofai = scope;
                }
            } catch { /* 单次注入失败不该影响这次生成 */ }
        });
    } catch {
        // 有些酒馆版本对未知事件名会抛。装不上就如实返回 false，让调用方（和测试台）看得见。
        return false;
    }
    bridgeInstalled = true;
    return true;
}
