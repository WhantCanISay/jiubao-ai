import { getCtx } from './env.js';
import { emptyRetractState, normalizeRetractState } from './merge-session.js';
import { normalizeCompactions } from './compact-surface.js';
import { deriveMessageId, messageNeedsId, uid } from './util.js';

export { getCtx };
export const MODULE_NAME = 'outfield-ai';
export const CHAT_STATE_NS = 'outfield-ai';
/** 首次安装引导的文案版本；完成后写入 onboardingShownRev，之后不再自动弹出。 */
export const ONBOARDING_REV = 1;

export const DEFAULT_SETTINGS = {
    // 主题三档：'light' | 'dark' | 'system'。空字符串 = 还没选过（按老字段 darkMode 迁移）。
    themeMode: '',
    // ⚠️ 老字段，只为了旧数据/旧读法还能用；新写入一律以 themeMode 为准（见 ui/dom.js）。
    darkMode: false,
    streaming: true,
    // AI 不再自动工作时的提示音：主轮全部结束、挂起提问/等用户确认写入时响。
    // 默认开；旧存档没有这个键时 loadSettings 合并默认值也为 true。设置页可关并试听。
    completionSoundEnabled: true,
    // 第一版抢答（各写一次各读一次，实测同时发 20 轮有 6 轮两边都赢）。已停用，只留字段兼容。
    claimBeforeSend: false,
    // 第二版「两台设备同时发送」的会话级租约（带心跳续约）。**默认开启**：
    // 多端同步开着时，同一会话同一时刻只让一台设备真的发出去；只有多端同步开着才走。
    // 设置里可以关（ui/settings.js 的开关直接绑这个键）。
    claimLeaseV2: true,
    historyDepth: 0, // 只把最近 N 个回合发给模型（一个回合 = 用户发一次 + AI 干完）；0 = 全部（默认）
    autoApplyRegions: {
        ws: true,
        chats: true,
        worldbooks: false,
        characters: false,
        presets: false,
        other: false,
    },
    usePlainTextFuncCall: false,
    maxConcurrentWorkers: 4,
    maxDispatchPerTurn: 8,
    workerLlmPreset: '', // 代理：对话补全预设名；'' = 当前补全槽
    mainApiPreset: '', // 扩展内全局 API 预设：连接配置 id；子 Agent 没被推荐配置指定时用它；'' = 跟随酒馆当前 api
    // 推荐子agent（用户挑好的代理配置，见 recommended-agents.js）。**默认空**。
    // 为什么默认空很重要：名单非空时 task 的 recommended_agent 会变成必填（那是一道硬门）。
    // 空名单 = 那道门整体不存在 = 与加这个功能之前逐字节一致，老用户和测试台都不受影响。
    recommendedAgents: [],
    // 协作偏好：用户想怎么跟酒保合作（改稿前先给 diff、一次别改太多之类）。
    // **源是工作区文件**，不是这个字符串 —— 这里只存文件名，正文由 AI 和用户一起维护。
    collabPreferenceFile: '.ofai/collab.md',
    // ⚠️ 这里曾经有 autoFollowupOnWorkerDone（「完成后让主对话接着说」的开关），已删除。
    // DeepSeek harness 里「子 agent 交活 → 完成通知回到父级 → 父级继续」是恒定行为，不提供开关；
    // 我们现在抄同一套（见 generate.js 的 notifyMainAgent）。老数据残留这个键也不会再被读。
    imageSendPathOnly: false, // true = 图片只把工作区路径发给模型（纯文本 API 用）；插件探测到模型不支持图片时会自动打开
    subagentUxV1: false, // 历史迁移标记（当年用来把上面那个开关翻成开），只留兼容
    searchProviders: [],
    // DeepSeek 应用 API（Search / Fetch / OCR / ASR / TTS / Files）。
    // key 单独存一份：酒馆把渠道 key 放在服务端密钥库里，前端拿不到明文，
    // 而这几条接口是浏览器直连 api.deepseek.com 的，必须有一个可读的 key。
    dsApiKey: '',
    scriptRuntimes: [
        { id: 'iframe-js', language: 'javascript', kind: 'iframe-js', aliases: ['js'] },
    ],
    fetchProxyTemplate: '',
    fetchRoutes: [],
    // 直连被跨站策略挡下时，允许改用酒馆服务器去抓网页 / 搜索（酒馆自带接口，含内网守卫）。
    // 默认开：关掉的话，"访问网页"在绝大多数网站上都会失败，因为浏览器不允许别的网页读别人的内容。
    allowServerFetch: true,
    wsPolicyTemplate: {
        strictSandbox: true,
        pageAccess: false,
        otherExtensions: false,
        aiCanEditPolicy: false,
        allowNativeScripts: false,
        allowGlobals: [],
    },
    // ── 上下文瘦身（**默认关**，要用户在设置里自己开）────────────────────
    // 背景：实测一条真实长会话（128 条消息 / 763 个工具块）发出去 **186 万字**，
    // 按用户实测的 80 万 token 校准（2.33 字/token），是 20 万上限的 **4.04 倍**。
    // 构成里**工具结果 139 万字 + 工具参数 37 万字 = 94%**；用户消息总共只有 1422 字。
    // 所以能省的只有工具过程，而"省多少"是用户的取舍，不该由插件替他决定，默认关。
    //
    // 做法：最近 keepTurns 个回合完整发；更早的回合只发「AI 那段汇报正文 +
    // 一行工具概览」，参数和结果原文都不发（实测 4.04 倍 → 0.37 倍）。
    ctxTrimToolResults: false,   // 开关
    ctxTrimKeepTurns: 2,         // 最近几个回合保留完整工具过程
    // 每 X 个已完成回合才检查一次、更新一次「哪些旧回合改成概览」。每轮都改会让提示词前缀每轮变化，
    // 上下文缓存命中率大幅下降；两次检查之间保持旧边界，临时多留一些完整明细，X=1 才是旧版每轮检查。
    ctxTrimEveryTurns: 5,
    // ── 会话自动命名（**默认关**，要用户在设置里自己开）────────────────────────
    // 照 DeepSeek harness 的做法（dsh-session-title + session-title-first-prompt-llm）：
    // 会话第一次收到人类消息时，先拿这句话的开头（前 5 词 / ≤40 字节）顶成名字，
    // 再让模型把它改成一个短标题（5 词 / 10 汉字 / ≤80 字节）。
    // 关着的时候：一条模型请求都不发、会话名字段一个字节都不动 —— 与加这个功能之前完全一致。
    // 详见 conv-title.js 顶部那三条不变量。
    autoConvTitle: false,
    // 上下文压缩（照 DeepSeek harness 的 compaction）：按 token 预算而不是按条数。
    // 1000000 = DSH 的 DEFAULT_CONTEXT_WINDOW；每份接口可以在「接口与预设」里单独改。
    maxContextTokens: 1000000,
    maxContextByPreset: {},      // { '<连接配置 id 或名字>': tokens }，空 = 用上面那个
    compactionEnabled: true,     // 自动压缩总开关
    maxWorkspaceBytes: 52428800,
    lastWorkspaceId: '',
    lastConversationId: '',
    // ── 最近用过的对话（带名字），只给"跟用户说话"用 ────────────────────
    // 形状 [{ id, name, at }]，最多 10 条（见 persist.js 的 RECENT_CONV_MAX），超出丢最旧的。
    //
    // 为什么要把名字也存下来：`lastConversationId` 在本机找不到时（对话被删了、或者这台机器
    // 是新设备/清过站点数据），光有一个 id 是没法跟用户交代的 —— 用户只知道自己刚才在聊
    // 「那个写爬虫的对话」。有了名字，提示和日志才能说"正在从服务器找「写爬虫」"。
    //
    // ⚠️ 名字只是给人看的提示：它可能重复（两条对话第一句一样），也可能随时被改。
    // **判定"找不找得到这条对话"只能看 id**，任何按名字匹配的写法都是错的（会找错/找丢）。
    recentConversations: [],
    // ── 对话区滚动进度**不在设置里**（刻意不在这里开字段）──────────────────
    // 形状曾经是 { [conversationId]: { bottom, height, at } }，走 settings 这条通道。
    // 2026-10-03 之后它搬进了**插件自己的库**（persist.js 的 SCROLL_WS_ID / SCROLL_PATH）。
    // 为什么必须搬：这不是"偏好"，而是一张**按对话数增长**的表，而滚动每 500ms 就会改它一次；
    // 放在设置里 = 每滚一下就触发酒馆把整个 settings.json（真机实测 77.89MB）重新序列化写盘，
    // 服务器堆就是这么爆的（`Allocation failed - JavaScript heap out of memory`）。
    // ⚠️ 所以**不要**在这里再加回 convScroll：默认值里只要出现这个键，
    //    第一次 saveSettings() 就会把它写进设置袋（实测被 harness_resume_pos 的断言抓住）。
    // 老存档里那份由 persist.js 的 takeOverLegacyScrollFromSettings() 在 loadSettings 时接管。
    lastSidebarOpen: false,
    sidebarWidth: 440,
    chromeCollapsed: false,
    filePanelCollapsed: false,
    fileTreeShowHidden: false,
    // 浮动窗（文件预览 / 子 agent 两块面板）在电脑端模态态下的几何：{ [key]: {x,y,w,h,max} }。
    // 存的是**视口坐标**（面板是 position:absolute + fixed 的 overlay 里），读回来时会先夹进可视区
    // （换显示器 / 缩窗口之后不会出现"窗口跑到屏幕外抓不回来"）。见 ui/float-window.js。
    floatGeom: {},
    migratedFromChatState: false,
    accountSyncEnabled: true,
    // 本机库超过自动档上限（96 MB）时，是否仍然自动备份。
    // 默认 false：整库一次处理在真机上把渲染进程撑爆过（见 account-sync.js 那道闸的注释）。
    // 置 true = 用户明确接受那次内存峰值，优先保证"本地改动最终一定到服务器"（服务器权威模型的前提）。
    autoSyncAllowHuge: false,
    accountSyncRevision: 0,
    accountSyncUpdatedAt: 0,
    accountSyncUrl: '',
    // 这台设备上的同步代码**实际在用哪种布局**。刻意显式记下来，不靠"有没有条目数"这种隐含信号：
    // 用户要能一眼看到"我这台设备到底是一个大文件还是多个小文件"。
    // 'entities' = 新版（一个条目一个文件）；'' = 还没成功同步过，不知道。
    // （旧版是写死的单一大文件，从来不记这个字段，所以空值在老设置里就是"旧版"的旁证。）
    accountSyncLocalLayout: '',
    // ── 发件箱（计划 §7）──────────────────────────────────────────────────
    // 本机还有几条没传上去。形状刻意做成"固定几个数字 + 一句已经写好的文案"：
    // 判据只有 account-sync.js 一处（pendingUploadSnapshot），界面只是把它显示出来。
    //   known=false 是**必须能表达**的一种状态：远端清单读不到 / 没配同步地址时
    //   算不出待传条数，这时要如实说"算不出来"，**不许**写成 0 冒充"都备份好了"。
    // 体积：只有几个数字 + 一句话（几十到几百字节），远低于设置体积闸的单字段上限。
    pendingSync: { known: false, count: -1, total: -1, text: '', invariant: 'unknown', unreachableReason: '', checkedAt: 0 },
    // ── 通路层（见 channels.js）────────────────────────────────────
    // 后端接口有没有，按「分支名@提交号」这个指纹缓存；指纹没变就不重算，也不发探测请求。
    // 前端函数那边不缓存 —— 每次启动静态查一遍，零请求。
    backendFingerprint: '',
    backendFork: '',
    backendRoutes: {},
    backendCheckedAt: 0,
    // 新建/删除世界书之后，要不要在后台让酒馆刷新它的书单。
    // 开着：新书立刻出现在世界里板里。代价：酒馆这个刷新动作会把整个设置连带全部预设读一遍 ——
    // 实测预设多的时候是几十 MB、十几秒到两分多钟（它在后台跑，不挡操作，但费流量）。
    // 关掉：刷新一下酒馆页面（F5）也能看到，同样是这个代价，只不过由用户自己决定什么时候付。
    refreshWorldInfoListAfterChange: true,
    // ── 「提示词模板」的一次性提醒（见 ejs-support.js 的 maybeShowEjsNotice）────────
    // 第三方扩展「提示词模板」（ST-Prompt-Template）一旦在场，它就会在世界书条目、提示词预设、
    // 角色卡字段、聊天楼层渲染、快捷回复这些地方执行提示词里的 JavaScript ——
    // 也就是说"提示词里写什么就只做什么"这个前提在那些地方不成立，用户必须在第一次遇上它时就知道。
    //
    // 为什么存**版本号**而不是 boolean：以后文案有实质改动（多说了或少说了一件事）时把
    // EJS_NOTICE_REV 加一，用户就还能再看到一次新的那份；纯 boolean 会让改过的文案永远发不出去。
    // 0 = 从没提醒过。
    //
    // ⚠️ **没装那个扩展时绝不许写这个字段**（判据在 ejs-support.js，只有关掉弹窗才写）：
    // 写下去等于替用户把"以后装了也不再提醒"这个决定先做了 —— 那正好是最该提醒的那种用户
    // （先装酒保、后来才装提示词模板）。
    ejsNoticeShownRev: 0,
    // 首次安装引导：0 = 从未完成；完成后写 ONBOARDING_REV。
    // 老用户升级时设置里先天没有这个键，loadSettings 会直接记为已完成，不把新手指引强塞给老用户。
    onboardingShownRev: 0,
};

// ── 用户确认令牌（confirm token）生命周期 ─────────────────────────────
// 旧实现是裸 Set 且只增不减：令牌永久有效、可跨对齐复用、Set 无上限。
// 现在改为 Map<token, {at:number, askId:string}>，统一读写。
//
// TTL = 10 分钟：一次对齐（问卷 → 模型拿到令牌 → 带令牌写入）是秒级操作，
// 但模型的思考 + 多轮工具往返可能很慢，10 分钟足够覆盖合法流程并容忍慢链路；
// 同时把「用户为 A 事授权过」的旧令牌压在一个很短的窗口内，避免它被用来做
// 完全无关的 B 事。刻意不按「轮次」失效：令牌是在问卷里发的，使用时通常已经
// 进入模型的下一次补全（轮次号已经变了），按轮次绑定会误杀正常流程。
export const CONFIRM_TOKEN_TTL_MS = 10 * 60 * 1000;
export const CONFIRM_TOKEN_MAX = 50;
const CONFIRM_TOKEN_EXPIRE_REASON = '确认令牌已过期（有效期 10 分钟）。请通过 ask_user 重新确认后再操作。';

function asTokenMap() {
    if (!(OFAI.confirmTokens instanceof Map)) OFAI.confirmTokens = new Map();
    return OFAI.confirmTokens;
}

function pruneConfirmTokens(map, nowMs) {
    for (const [key, rec] of map) {
        const at = typeof rec === 'number' ? rec : Number(rec?.at);
        if (!Number.isFinite(at) || nowMs - at > CONFIRM_TOKEN_TTL_MS) map.delete(key);
    }
}

export function addConfirmToken(token, opts) {
    const key = String(token || '').trim();
    if (!key) return null;
    const map = asTokenMap();
    const nowMs = Number.isFinite(Number(opts?.now)) ? Number(opts.now) : Date.now();
    pruneConfirmTokens(map, nowMs);
    map.delete(key);
    map.set(key, { at: nowMs, askId: String(opts?.askId || '') });
    // 插入序即签发序：超上限时淘汰最旧的
    while (map.size > CONFIRM_TOKEN_MAX) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
    }
    return key;
}

export function checkConfirmToken(token, nowMs) {
    const key = String(token || '').trim();
    if (!key) return { ok: false, reason: 'missing' };
    const map = OFAI.confirmTokens;
    if (!map) return { ok: false, reason: 'missing' };
    const entry = typeof map.get === 'function' ? map.get(key) : null;
    if (entry == null) return { ok: false, reason: 'unknown' };
    const rec = typeof entry === 'number' ? { at: entry } : entry;
    const at = Number(rec?.at);
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    if (!Number.isFinite(at) || now - at > CONFIRM_TOKEN_TTL_MS) {
        if (typeof map.delete === 'function') map.delete(key);
        return { ok: false, reason: 'expired' };
    }
    if (map instanceof Map && now > at + 1000) { map.delete(key); map.set(key, rec); }
    return { ok: true, reason: 'ok' };
}

function confirmTokenExpireReason(token, nowMs) {
    const reason = checkConfirmToken(token, nowMs).reason;
    return reason === 'expired' || reason === 'unknown' ? CONFIRM_TOKEN_EXPIRE_REASON : '';
}

export function createEmptySession() {
    return {
        convHistory: [],
        undoStack: [],
        redoStack: [],
        undoGroups: [],
        truncationIndex: -1,
        truncatedRounds: [],
        // 撤回墓碑：记着"哪些楼层被撤回过"，跟着会话同步，免得对端旧副本把它们合并回来。
        retractState: emptyRetractState(),
        // 压缩表层表：每条 { id, startMid, endMid, spanCount, spanTokens, summary, at }。
        // 照 DSH 的语义 —— 正文（convHistory）一条都不删，压缩只在"发给模型的那份消息"上做替换。
        compactions: [],
        workers: [],
        todos: [],
        watchRules: [],
        title: '',
    };
}

export const OFAI = {
    sidebarWidth: 440,
    sidebarOpen: false,
    convHistory: [],
    undoStack: [],
    redoStack: [],
    undoGroups: [],
    logEntries: [],
    isGenerating: false,
    currentAbort: null,
    // ── 中断（停止）状态 ────────────────────────────────────────────────
    // 一轮生成是一条很长的异步链（请求 → 流 → 工具 → 再请求 → 落盘）。
    // `isGenerating` 只说明"界面上在跑"，管不住"按了停止之后还有哪些活会继续跑"，
    // 所以另外记三样：
    //   genSeq          每轮自增的序号。收尾只在"序号还是我这轮"时才复位全局状态 ——
    //                   否则按停止后立刻重发，上一轮的 finally 会把新一轮抹成空闲。
    //   stopping        用户已经按了停止，这一轮还在收尾（撤请求、存部分输出、放锁）。
    //   interruptCause  谁按的：user（面板上的停止）/ tavern（酒馆那边的停止）/ dispose（切页、关面板）
    genSeq: 0,
    stopping: false,
    interruptCause: null,
    streamText: '',
    truncationIndex: -1,
    truncatedRounds: [],
    retractState: emptyRetractState(),
    compactions: [],
    accumulatedSignatures: { thought: [], reasoning: null },
    settings: {
        ...DEFAULT_SETTINGS,
            searchProviders: [],
        scriptRuntimes: [...DEFAULT_SETTINGS.scriptRuntimes],
        autoApplyRegions: { ...DEFAULT_SETTINGS.autoApplyRegions },
        // ⚠️ 必须显式拷一份：`{...DEFAULT_SETTINGS}` 是**浅**拷贝，数组字段会跟默认值共用同一个
        // 数组对象。设置面板往里 push 一个 agent，就会把 DEFAULT_SETTINGS 也改掉，
        // 于是"新开的会话""测试台重置后的状态"都带着上一条 agent —— 而且不报错，只是数据悄悄串了。
        // 这个文件里 searchProviders / scriptRuntimes / allowGlobals 都是这么显式拷的，同一个理由。
        recommendedAgents: [],
        wsPolicyTemplate: {
            ...DEFAULT_SETTINGS.wsPolicyTemplate,
            allowGlobals: [...(DEFAULT_SETTINGS.wsPolicyTemplate.allowGlobals || [])],
        },
    },
    workers: [],
    dispatchCountThisTurn: 0,
    boundChatId: null,
    pendingAsk: null,
    writeConfirmWait: null,
    confirmTokens: new Map(),
    currentWorkspaceId: '',
    currentConversationId: '',
    currentWorkspaceName: '',
    // 协作偏好的**原始正文**缓存（含注释）。提示词构建是同步的，读不了盘，
    // 所以由 collab-preference.js 在启动 / 换工作区 / 每轮开始前刷新它。
    collabPreferenceRaw: '',
    // 上面那份正文**求值后**的结果（先宏、后 EJS，见 ejs-support.js）。
    // 单独一格的理由同样是"构建同步、求值异步"：求值在刷新缓存时做完，构建只读这一格。
    // 空串 = 还没求过值（构建时退回未求值的那份，不让偏好整段消失）。
    collabPreferenceEval: '',
    // 正在跑的那一轮"切走去看别的对话"时，这里放那份**只读预览**
    // （{ id, workspaceId, workspaceName, title, session }）。
    // 关键约定：它只影响"画哪一份"，绝不影响任何活状态 ——
    // OFAI.convHistory / workers / watchRules / currentConversationId 仍然属于正在跑的那条对话。
    // 只有等这一轮结束（不再有活状态）才允许真正切过去。
    viewConversation: null,
    // 排队发送：预览别处时输入框照常能打字，按发送就排到这里，
    // 等正在跑的那一轮结束后自动切过去发出去。每条 { conversationId, text, attachments, quotes, at }。
    queuedSends: [],
    // AI 调的"刷新页面"挂在这里（refresh_after_turn / refresh_and_continue）：
    // 生成中途刷新会把这一轮的输出掐断，所以只挂标记，真正刷新发生在整轮结束、会话落盘之后。
    // { keepUi: boolean, continueWith: string, reason: string }
    pendingReload: null,
    persistMode: 'memory',
    idbAvailable: false,
    accountSync: { state: 'idle', at: 0, detail: '', url: '' },
    // 浏览器给本页面分配的存储：是否已申请到"持久化"（不会被自动清理），以及占用/配额。
    // 只有 IndexedDB 模式才有意义。注意：明文 http 访问时浏览器**根本不提供**这个接口
    // （实测 http://<局域网IP>:port 下 navigator.storage === undefined），
    // 所以这里要能表达"接口不存在"，不能把"问不到"显示成"没保护"。
    storage: { supported: false, persisted: false, usage: -1, quota: -1, checkedAt: 0, error: '' },
    // 服务端备份的体检结果（存在性、占用字节、revision）
    remoteBackup: { exists: false, url: '', bytes: -1, revision: 0, updatedAt: 0, checkedAt: 0, error: '' },
    todos: [],
    watchRules: [],
    sinkLocks: {},
    activeTextEdit: null,
    currentUndoGroupId: null,
    resumeCard: null,
    pendingConflicts: [],
    chromeCollapsed: false,
    filePanelCollapsed: false,
    fileTreeShowHidden: false,
    statusText: '',
    statusColor: '#999',
    statusMetrics: { cacheHit: null, tokPerSec: null, contextUsed: null, contextMax: null },
    roundStartedAt: 0,
    followupQueue: [],
    followupBusy: false,
    agentOverlayOpen: false,
    agentOverlayHandle: '',
    // 文件预览悬浮窗是否开着。和 agentOverlayOpen 一样只是个"布局同步用的开关"，
    // 真正的 DOM 常驻（display 由 overlay-shell 的 ofai-open 类控制），不开着就不占地方。
    filePreviewOpen: false,
    // 两块面板在电脑端各自是"浮动的窗口"还是"停靠回侧栏"（dockview 的 Float / Dock 那一对）。
    //   agent：默认浮动（用户口径「电脑端应该是一个单独的模态窗」）；
    //   file ：默认停靠（那一列本来就该挨着文件列表，不该一开就盖住半屏）。
    // 组操作里那颗 ⧉ 切的就是这两个值，切完 syncOverlayLayouts() 立刻改布局。
    // 只放内存不落盘：这是"这一次怎么看着顺眼"，不是跨端要同步的偏好。
    floatGroups: { agent: true, file: false },
    pendingAttachments: [],
    // 本条消息的引用清单：选中插入的原文块（输入框里只有 ［引用N］ 短指代）。
    // 跟 pendingAttachments 一样是"消息级"的，发出去 / 换会话就清空。
    pendingQuotes: [],
    promptPrefixHash: '',
    promptCacheEpoch: 0,
};

// 悬浮球要靠这两个字段判断"在跑 / 等你回答"。写成带通知的访问器：
// 改值的地方散在 generate.js、ask.js 好几处，与其每处加一行通知（漏一处就永久显示错），
// 不如让"改值本身"就是通知。读性能无差别，写只有几次。
let __ofaiIsGenerating = false;
let __ofaiPendingAsk = null;
Object.defineProperty(OFAI, 'isGenerating', {
    configurable: true,
    enumerable: true,
    get: () => __ofaiIsGenerating,
    set: (v) => {
        __ofaiIsGenerating = !!v;
        try { document.dispatchEvent(new Event('ofai-status-changed')); } catch { /* ignore */ }
    },
});
Object.defineProperty(OFAI, 'pendingAsk', {
    configurable: true,
    enumerable: true,
    get: () => __ofaiPendingAsk,
    set: (v) => {
        __ofaiPendingAsk = v || null;
        try { document.dispatchEvent(new Event('ofai-status-changed')); } catch { /* ignore */ }
    },
});

let reminderModulePromise = null;
function ownReminder(type, message) {
    if (typeof document === 'undefined') return;
    reminderModulePromise = reminderModulePromise || import('../ui/reminders.js');
    reminderModulePromise.then((m) => m.showOwnReminder(type, message)).catch(() => {});
}

/**
 * 酒保自己的消息提醒。先走酒馆原生 toastr（主题、动画、用户插件改过的位置都原样尊重）；
 * ui/reminders.js 随后量实际位置：原生那枚被酒保自己的高层面板挡住，就撤掉它改由酒保最高层提醒；
 * 原生位置看得见则保持原样，不重复弹第二份。只作用于这里发出的酒保消息，不接管全局 toastr。
 */
export function toast(type, message) {
    let kind = String(type || 'info').toLowerCase();
    if (message === undefined) { message = String(type == null ? '' : type); kind = 'info'; } // 兼容只传一句话的老调用
    if (kind === 'warn') kind = 'warning';
    if (!['success', 'error', 'warning', 'info'].includes(kind)) kind = 'info';
    const t = globalThis.toastr;
    if (t && typeof t[kind] === 'function') {
        if (typeof document === 'undefined') { try { t[kind](message); } catch { console.log('[酒保]', message); } return; }
        let before = null;
        try { before = new Set(document.querySelectorAll('.toast')); } catch { before = null; }
        try { t[kind](message); } catch { ownReminder(kind, message); return; }
        if (before) {
            reminderModulePromise = reminderModulePromise || import('../ui/reminders.js');
            reminderModulePromise.then((m) => m.reconcileTavernToast({ type: kind, message, before })).catch(() => {});
        }
        return;
    }
    if (typeof document !== 'undefined') ownReminder(kind, message);
    else console[kind === 'error' ? 'error' : 'log']('[酒保]', message);
}

/**
 * 用户手上正在忙（打字 / 拖着球 / 划选）的时间戳。
 *
 * 为什么要这个东西：酒保有几件"重活"是一次占主线程 200~670ms 的（最典型的是账号备份
 * 每次都 dumpAllStores()，把 conversations / files 全量 getAll() 出来做克隆）。
 * 用户那份 13,753 秒的 trace 里，打字那 32.7 秒中夹了 7 次这种整库读取，最长 671ms，
 * 还顺带触发 MajorGC —— 打十个字就卡半秒，感觉就是"输入框卡"。
 *
 * 现在这些活先问一句"用户是不是正在操作"，是就往后排队（见 account-sync 的
 * scheduleAccountPush）。用户停手 1.2 秒后照旧执行，不丢数据。
 */
const userActivity = { last: 0, kind: '' };
export function noteUserActivity(kind) {
    userActivity.last = Date.now();
    userActivity.kind = kind || '';
}
export function isUserBusy(withinMs) {
    const win = Number(withinMs) || 900;
    return Date.now() - userActivity.last < win;
}

/**
 * 现在看到的是不是"另一份会话"（运行中切走去看的那个）。
 * 为真时：侧栏画的是 OFAI.viewConversation.session，
 * 而 OFAI.convHistory / workers / currentConversationId 仍然属于正在跑的那条对话。
 */
export function isPreviewing() {
    return !!OFAI.viewConversation;
}

/** 正在跑的那条对话 id（预览时为"活"的那条，不是正在看的那条）。 */
export function liveConversationId() {
    return OFAI.currentConversationId || '';
}

/** 老消息里那坨"工具原文冒充正文"的文本：就地清掉。返回 true = 改过。 */
function scrubToolDumpText(m) {
    const parts = Array.isArray(m.parts) ? m.parts : [];
    const tools = parts.filter((p) => p && p.kind === 'tool');
    if (!tools.length) return false;
    // 每个工具在这条消息里"可能贡献的那几段原文"
    const needles = [];
    tools.forEach((p) => {
        const name = p.name || '';
        if (p.error) needles.push((name || '工具') + ' 失败：' + p.error);
        else if (p.incomplete) needles.push((name || '未应用（截断）') + ' 未应用（截断）');
        else if (p.pending) needles.push((name || '待确认。') + ' 待确认。' + (p.result || ''));
        else needles.push(String(p.result || ''));
    });
    const solid = needles.filter((n) => n.length >= 12);
    if (!solid.length) return false;
    // 判据：把这段正文里能对上的工具原文一段段抠掉，最后**只剩空白**
    // 才算"整段都是拼出来的"；只要还剩一句人话，就不是拼装，一个字都不动。
    const isDump = (text) => {
        let rest = String(text || '');
        if (rest.trim().length < 12) return false;
        let hit = 0;
        for (const n of solid) {
            if (!n || !rest.includes(n)) continue;
            rest = rest.split(n).join('');
            hit++;
        }
        if (!hit) return false;
        return rest.replace(/[\s\u200b]/g, '') === '';
    };
    let changed = false;
    for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        if (!p || p.kind !== 'text') continue;
        if (!isDump(p.text)) continue;
        parts.splice(i, 1);
        changed = true;
    }
    if (!changed) return false;
    m.parts = parts;
    const text = parts.filter((p) => p && p.kind === 'text').map((p) => p.text).join('\n\n').trim();
    m.content = text;
    return true;
}

// 归一化一条从存储/备份里读回来的消息。
// index 传入时（顶层 convHistory）额外保证消息带稳定 mid：
// 旧备份里的消息没有 mid，需要补一个**确定性**的，否则同一楼层在两端认不出是同一条，
// 基于 mid 的会话合并会失效。返回 true 表示"这次改了东西、需要回写持久化"。
function normalizeLoadedMessage(m, index) {
    if (!m || typeof m !== 'object') return false;
    let touched = false;
    if (m.draft) { m.draft = false; touched = true; }
    if (index != null && messageNeedsId(m)) {
        m.mid = deriveMessageId(m, index);
        touched = true;
    }
    delete m._rawStream;
    delete m._streamReasoning;
    delete m._streamThinkId;
    delete m._streamTextId;
    delete m._streamToolIds;
    delete m._continuePrefix;
    // 旧版本可能把被放弃尝试的思考留在下一轮思考旁边。相邻两段没有任何工具/正文隔开，
    // 不是正常的模型阶段；载入时只保留后一段（真正接续执行的那次推理），并请求回写清理。
    if (Array.isArray(m.parts)) {
        // 与 ui/conversation/scroll.js 的 collapseAdjacentThinking 同一判据：空白/未知
        // 非绘制零件不隔开两个思考，因此看得见的两行“思考”也只保留后一段。
        const 可见 = (p) => !!p && (p.kind === 'thinking' || p.kind === 'tool'
            || (p.kind === 'text' && !!String(p.text || '').trim()));
        let 上一段可见思考 = -1;
        for (let i = 0; i < m.parts.length;) {
            const p = m.parts[i];
            if (p?.kind === 'thinking') {
                if (上一段可见思考 >= 0) {
                    m.parts.splice(上一段可见思考, 1);
                    i--;
                    touched = true;
                }
                上一段可见思考 = i;
                i++;
            } else if (可见(p)) {
                上一段可见思考 = -1;
                i++;
            } else {
                i++;
            }
        }
    }
    (m.parts || []).forEach((p) => {
        if (!p || typeof p !== 'object') return;
        if (p.autoExpanded && !p.userToggled) {
            p.autoExpanded = false;
            p.open = p.kind === 'text';
        } else if (p.kind === 'text' && p.open == null && !p.userToggled) {
            p.open = true;
        }
    });
    // 历史里可能留着"正文为空时把工具返回原文拼成正文"那段（generate.js 的兜底已删）。
    // 不清掉的话：界面上一直挂着一屏 JSON，而且每轮都会当"助手说过的话"发给模型。
    if (m.role !== 'user' && scrubToolDumpText(m)) touched = true;
    return touched;
}

function restoreWorkerConv(w) {
    if (Array.isArray(w.convHistory) && w.convHistory.length) {
        w.convHistory.forEach(normalizeLoadedMessage);
        return w.convHistory;
    }
    const hist = [];
    if (w.prompt) hist.push({ role: 'user', content: String(w.prompt), kind: 'parent_prompt' });
    const body = String(w.result || w.error || '').trim();
    if (body) {
        hist.push({
            role: 'assistant',
            content: body,
            parts: [{ kind: 'text', id: 'p1', text: body, open: true, autoExpanded: false, userToggled: false }],
        });
    }
    return hist;
}

export function persistWorkerConv(hist) {
    if (!Array.isArray(hist)) return [];
    return hist.map((m) => {
        if (!m || typeof m !== 'object') return m;
        const copy = { ...m };
        delete copy.draft;
        delete copy._rawStream;
        delete copy._streamReasoning;
        delete copy._streamThinkId;
        delete copy._streamTextId;
        delete copy._streamToolIds;
        delete copy._continuePrefix;
        if (Array.isArray(copy.parts)) {
            copy.parts = copy.parts.map((p) => {
                if (!p || typeof p !== 'object') return p;
                const part = { ...p };
                delete part._foldScrollTop;
                return part;
            });
        }
        return copy;
    });
}

let sessionUiSync = null;

export function setSessionUiSync(fn) {
    sessionUiSync = typeof fn === 'function' ? fn : null;
}

function notifySessionUi() {
    try { sessionUiSync?.(); } catch { /* ignore */ }
}

/**
 * 把一份会话装进"界面正在看的那一格"。
 *
 * `opts.keepRunning`：这份会话里还有**活着的一轮**（见 runs.js）时用。
 * 默认行为（不传）是"这是刚从存储里读出来的一份存档"—— 存档里的 running 一律降级成
 * interrupted（上一台设备/上一次会话里跑到一半的东西已经不可能还在跑），流式缓冲清空，
 * 待续跑队列清空。但"从后台切回一条正在跑的会话"不是读存档：它那一轮真的还在跑，
 * 降级会把活的那轮判死（worker 变 interrupted、followup 队列被清），必须原样保留。
 */
export function applySession(session, opts) {
    const next = session && typeof session === 'object' ? session : createEmptySession();
    const keepRunning = !!(opts && opts.keepRunning);
    OFAI.convHistory = Array.isArray(next.convHistory) ? next.convHistory : [];
    // 顶层会话消息需要 mid（会话合并按 mid 认楼层）。这里补的 id 是确定性的，
    // 所以补完立刻回写：下一次加载就不必再派生，两端也不会各自算出不同的 id。
    let midBackfilled = false;
    OFAI.convHistory.forEach((m, i) => {
        if (normalizeLoadedMessage(m, i)) midBackfilled = true;
    });
    if (midBackfilled) {
        // 动态 import：state.js 不持有 persist 的静态依赖，避免 state<->persist 环。
        // 只补了一次性 id，延迟到防抖保存窗口结束再落盘即可。
        import('./persist.js')
            .then((mod) => { if (typeof mod.scheduleSessionSave === 'function') mod.scheduleSessionSave(); })
            .catch(() => { /* 存不下也不影响内存里已经补好的 mid */ });
    }
    OFAI.undoStack = Array.isArray(next.undoStack) ? next.undoStack : [];
    OFAI.redoStack = Array.isArray(next.redoStack) ? next.redoStack : [];
    OFAI.undoGroups = Array.isArray(next.undoGroups) ? next.undoGroups : [];
    OFAI.truncationIndex = Number.isInteger(next.truncationIndex) ? next.truncationIndex : -1;
    OFAI.truncatedRounds = Array.isArray(next.truncatedRounds) ? next.truncatedRounds : [];
    OFAI.retractState = normalizeRetractState(next.retractState);
    OFAI.compactions = normalizeCompactions(next.compactions);
    OFAI.todos = normalizeTodos(next.todos);
    OFAI.watchRules = Array.isArray(next.watchRules) ? next.watchRules : [];
    /* 没有 Run 在跑 ≠ 没有活代理：send_message 继续出来的 worker 是独立内存对象，
     * 账号同步/读档回来时它在新快照里可能仍写着旧状态（或已被降级成 interrupted）。
     * 同一 handle 在本页确实还在 running，就不能用存档副本把活的覆盖掉，否则原执行闭包
     * 还会继续跑，但界面/收件箱看到的已经是“已中断”，后续通知也无处收口。 */
    const 本页代理 = new Map();
    if (!keepRunning) {
        for (const w of (Array.isArray(OFAI.workers) ? OFAI.workers : [])) {
            // abort 是创建时挂上的内存能力，存档白名单从不带它——有它就是本页创建/继续的
            // 真实现场，不是从服务器或存储反序列化出来的历史副本。
            if (w && w.handle && w.abort) 本页代理.set(String(w.handle), w);
        }
    }
    let 保留了本页代理 = false;
    const 来件代理 = Array.isArray(next.workers) ? next.workers : [];
    const 来件编号 = new Set(来件代理.map((w) => String(w && w.handle || '')));
    OFAI.workers = 来件代理.map((w) => {
        const live = !keepRunning && w ? 本页代理.get(String(w.handle)) : null;
        if (live) {
            保留了本页代理 = true;
            return live;
        }
        const worker = {
            ...w,
            status: (!keepRunning && w.status === 'running') ? 'interrupted' : w.status,
            streamText: keepRunning ? (w.streamText || '') : '',
            block: !!w.block,
            model: w.model || '',
            llmPresetName: w.llmPresetName || '',
        };
        worker.convHistory = restoreWorkerConv(worker);
        return worker;
    });
    // 更旧的同步快照可能连 handle 都还没有（刚派出还没落盘）。同一会话里本页真实现场
    // 仍然活着或刚产出、通知还没交付，就不能让旧快照把它从账上抹掉。
    if (!keepRunning && 本页代理.size) {
        const 本页会话 = String(next.conversationId || OFAI.currentConversationId || '');
        for (const [h, w] of 本页代理) {
            if (来件编号.has(h) || String(w.convId || '') !== 本页会话) continue;
            OFAI.workers.push(w);
            保留了本页代理 = true;
        }
    }
    if (!keepRunning && !保留了本页代理) {
        OFAI.followupQueue = [];
        OFAI.followupBusy = false;
    }
    OFAI.agentOverlayOpen = false;
    OFAI.agentOverlayHandle = '';
    // 待发送的附件 / 引用属于输入框里正在写的那条草稿，不属于正在浏览的会话存档。
    // 切换会话只换聊天记录，不能把附件卡片和引用记录清掉（否则输入框里的原子胶囊
    // 会失去解析目标，退回成［引用1］纯文本）。真正消费它们的时机只有发送：由
    // snapshotPendingAttachments / snapshotPendingQuotes 取走并清空。
    OFAI.promptPrefixHash = '';
    OFAI.promptCacheEpoch = (OFAI.promptCacheEpoch || 0) + 1;
    notifySessionUi();
}

function normalizeTodos(raw) {
    let list = raw;
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch { return []; }
    }
    return Array.isArray(list) ? list : [];
}

/**
 * 把"一份会话"读成存盘载荷。
 *
 * `view` 为空 = 读正在看的那条（原来的行为，一个字节不差）。
 * 传一个 view（见 runs.js 的 Run）时按它读 —— 后台那条会话在跑，界面看的却是另一条，
 * 它的正文/待办/看门规则/子 Agent 都不在全局里，只能从它自己身上取。
 */
export function snapshotSession(view) {
    const v = view && typeof view === 'object' ? view : OFAI;
    const 取 = (k, 空) => (v[k] === undefined || v[k] === null ? 空 : v[k]);
    return {
        convHistory: 取('convHistory', []),
        undoStack: 取('undoStack', []),
        redoStack: 取('redoStack', []),
        undoGroups: 取('undoGroups', []),
        truncationIndex: Number.isInteger(v.truncationIndex) ? v.truncationIndex : -1,
        truncatedRounds: 取('truncatedRounds', []),
        retractState: 取('retractState', null),
        compactions: 取('compactions', []),
        todos: 取('todos', []),
        watchRules: (取('watchRules', []) || []).map((w) => ({
            id: w.id,
            event: w.event,
            match: w.match || '',
            timeout_ms: w.timeout_ms,
            createdAt: w.createdAt,
            fired: !!w.fired,
        })),
        title: currentConversationTitle(v),
        workers: (取('workers', []) || []).map((w) => ({
            handle: w.handle,
            title: w.title,
            type: w.type,
            status: w.status === 'running' ? 'interrupted' : w.status,
            result: w.result || '',
            error: w.error || '',
            createdAt: w.createdAt,
            finishedAt: w.finishedAt,
            prompt: w.prompt || '',
            block: !!w.block,
            model: w.model || '',
            llmPresetName: w.llmPresetName || '',
            convHistory: persistWorkerConv(w.convHistory),
        })),
    };
}

export function isHiddenConvMsg(m) {
    if (!m) return false;
    if (m.hidden || m.kind === 'worker_followup') return true;
    if (m.role === 'tool') return true;
    return m.role === 'user' && /^\[系统\] 子agent[「"]/.test(String(m.content || ''));
}

export function isVisibleUserMsg(m) {
    // 检查点（kind === 'checkpoint'）不算"用户说了什么"：它是压缩产物，
    // 算进去会让 historyDepth / 工具概览那套按回合数的逻辑跟着漂。
    return !!(m && m.role === 'user' && m.kind !== 'subagent_card' && m.kind !== 'checkpoint' && !isHiddenConvMsg(m));
}

/**
 * 这条会话叫什么（= 第一条人类消息的前 36 字）。
 *
 * `view` 可以是"一份会话"（{convHistory}）也可以直接是消息数组；不给就读正在看的那条。
 * 后台那条会话在跑时界面看的是另一条，名字必须从它自己那份历史里取。
 */
export function currentConversationTitle(view) {
    const hist = Array.isArray(view)
        ? view
        : ((view && typeof view === 'object' && view.convHistory) || OFAI.convHistory || []);
    const firstUser = (hist || []).find(isVisibleUserMsg);
    const raw = String(firstUser?.content || '').replace(/\s+/g, ' ').trim();
    if (raw) return raw.slice(0, 36);
    const att = Array.isArray(firstUser?.attachments) ? firstUser.attachments[0] : null;
    if (att && att.path) {
        const p = String(att.path).replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/|files\/|ws\/)/, '');
        return (p ? 'ws/' + p : '图片').slice(0, 36);
    }
    return '新对话';
}

export function pushSystemCard(text, extra) {
    const card = {
        mid: uid('m'),
        role: 'system',
        kind: 'system_card',
        content: text,
        payload: text,
        createdAt: Date.now(),
        ...(extra || {}),
    };
    OFAI.convHistory.push(card);
    return card;
}
