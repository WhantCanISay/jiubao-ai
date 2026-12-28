/**
 * 推荐子agent：用户挑好的代理配置，主对话按 id 直接调用。
 *
 * ── 为什么要有这个模块 ────────────────────────────────────────────────────────
 * `task` 原本已经能指定连接配置 / 模型 / 补全预设（见 tools.js 里那段参数说明），但那是
 * "每次调用都要现场拼参数"。用户想要的是：**先在设置里挑好、起个名字、标上特性**，
 * 之后主对话只要说"用那个按次计费的快模型"就能套上去。
 *
 * 所以这里只干三件事，全都不碰 UI、不碰网络（那些在 settings.js / 调用方）：
 *   ① 把设置里那份东西归一化成一个可靠的数据形状（坏数据不许把同步/提示词带崩）；
 *   ② 把它渲染成一段给主对话看的**名单文本**（含用户标的特性，用来选人）；
 *   ③ 把"用哪个 id"解析成一组 task 覆盖值（连接 / 模型 / 地址 / 预设 / 非流式 / 角色提示）。
 *
 * ── 一条硬要求（用户点名）──────────────────────────────────────────────────
 * "首次调用 agent 的时候让 AI 必读它"。做法不是只把名单塞进系统提示就算了（那只是"看得见"，
 * 证明不了它读没读），而是：**名单非空时，`task` 必须显式传 `recommended_agent`** ——
 * 要么是名单里的 id，要么是字面量 `none`（明确表示这次不用用户的配置）。
 * 不传就**拒绝这次派遣并回一张名单**。一次调用就能补上，而且它无法"忘了"。
 * 名单为空（默认）时这道门不存在，行为与改动前逐字节一致。
 *
 * ── 什么不做 ──────────────────────────────────────────────────────────────
 * 不探测模型能力、不自动挑人、不替用户判断"哪个模型适合这个任务"。标签是**用户的原话**，
 * 我们只负责如实转达；选人是主对话的事（它有任务上下文，我们没有）。
 */
import { OFAI } from './state.js';

/** id 前缀。带上它，一眼能看出这个字符串来自本模块而不是别的序号。 */
export const AGENT_ID_PREFIX = 'ra_';
/** 名单条数上限：这是给人看的名单，不是数据库。 */
export const MAX_AGENTS = 12;
/** 一组标签最多几个、每个多长（提示词里要留得下）。 */
export const MAX_TAGS = 12;
export const MAX_TAG_LEN = 24;
/** 名字/备注/模型名这类单行文本的上限。 */
const MAX_NAME_LEN = 24;
const MAX_NOTE_LEN = 120;
const MAX_FIELD_LEN = 200;
/** 角色提示（这个 agent 干什么）上限：它会进系统提示，不能无限长。 */
const MAX_PROMPT_LEN = 4000;

/** 明确表示"这次不用用户的推荐配置"。写成常量，免得两边拼错。 */
export const AGENT_OPT_OUT = 'none';

/**
 * 稳定的 id。`Math.random` 足够：它只用来在**本机设置里**自增区分，不是安全标识，
 * 也不参与任何同步/去重判断（同步比的是 digest，不是这个）。
 * 只给"用户点加号新建一行"用 —— 见 stableIdFrom() 的说明。
 */
export function newAgentId() {
    return AGENT_ID_PREFIX + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

/**
 * 从这一行自己的内容算出来的**确定性** id。
 *
 * ⚠️ 为什么不能用 newAgentId() 兜底：`recommendedAgents()` 每次调用都会重新归一化一遍
 * （它读的是设置），如果"id 缺失就随机生成"，那同一行每次读出来的 id 都不一样 ——
 * 系统提示里给模型的是一串，`task` 传回来时又按另一串去比对，**永远匹配不上**，
 * 而且症状是"明明填对了却说不在名单里"（这种 bug 极难查，因为数据看起来是好的）。
 * 确定性哈希保证：同一行内容 ⇒ 同一个 id ⇒ 读多少次都一样。
 * 用户真的手改设置、把 id 写坏时，也还是能匹配上，只是 id 会变成另一串稳定值。
 */
function stableIdFrom(row) {
    const seed = [row.name, row.profileId, row.model, row.url, row.llmPresetName].map(str).join('\u0000');
    let h1 = 0x811c9dc5;
    let h2 = 0x1000193;
    for (let i = 0; i < seed.length; i++) {
        const c = seed.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619);
        h2 = Math.imul(h2 + c, 2246822519);
    }
    return AGENT_ID_PREFIX + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

function str(v) {
    return v == null ? '' : String(v);
}

function clampText(v, max) {
    const s = str(v).trim();
    return s.length > max ? s.slice(0, max) : s;
}

function flagTrue(v) {
    return v === true || v === 1 || v === 'true' || v === '1' || v === 'yes';
}

/**
 * 标签列表。接受三种输入：数组、逗号/顿号/分号分隔的字符串、单个标签。
 *
 * 为什么容忍字符串：这个字段会被"用户手打"和"AI 改设置"两条路写进来，
 * 前者在测试台里就是字符串。不认字符串的话，手打一次就会把这一栏清空（实测踩过同类问题）。
 * 去重按**去空白后的原样**比，不改大小写 —— 中文没有大小写，"逻辑好"和"逻辑 好"是两回事。
 */
export function normalizeTagList(raw) {
    let items = [];
    if (Array.isArray(raw)) items = raw;
    else if (typeof raw === 'string') items = raw.split(/[,，、;；\n]/);
    else if (raw == null) items = [];
    else items = [raw];
    const out = [];
    for (const it of items) {
        const s = clampText(it, MAX_TAG_LEN);
        if (!s) continue;
        if (out.includes(s)) continue;
        out.push(s);
        if (out.length >= MAX_TAGS) break;
    }
    return out;
}

// ── 快照这条路**生产上已经不再走**（2026-10-03 起）────────────────────────────
// 下面这一组（SNAPSHOT_KEYS / plainValue / persistableSnapshot）唯一还活着的地方是
// **反向控制** `__ofaiKeepSnapshot`（`?break=keepsnapshot`，只有测试台会设置）。
// 为什么留着而不是删掉：那一档要"忠实地把旧行为装回来"—— 旧行为就是**把
// resolveWorkerApiSnapshot() 的返回存进设置**。测试台要证明"体积哨兵真的在盯快照这件事"，
// 就必须有一条真正会把快照写回去的路；把它删了，反向档就只能靠测试台自己造假数据，
// 那验的是测试台而不是产品。它自己不抛错、生产路径一个字节都到不了这里。
//
// 为什么生产上不再存快照：它是**随用户操作增长**的东西（每加一条推荐子agent 就多存一份
// 连接配置的完整拷贝），而设置文件是酒馆**每次保存都全量重写**的地方。真机实测 recommendedAgents
// 被顶到 35.7KB —— 离 256KB 的总上限还远，但撞的是**单项**阈值，而且它还会跟着账号同步走。
// 现在只存"怎么找到那份配置"（profileId）+"这一行自己的覆盖值"（model / url），
// 用的时候按 profileId 现解析（见 agent-probe.js 的 agentConnectionSnapshot）。

/**
 * 快照里**真正需要留下来的**那几个键。
 * 白名单而不是黑名单：`resolveWorkerApiSnapshot()` 返回的是 `{...live}`，而 live 里带着
 * 酒馆的实时 `ctx`（DOM、eventSource 那些引用）—— 黑名单漏一个就是把一个大对象塞进设置。
 */
const SNAPSHOT_KEYS = [
    'oai', 'source', 'model', 'maxTokens', 'maxContext',
    'streamPreset', 'showThoughts', 'available', 'secretId', 'profileName',
];

/** 只留下能 JSON 往返的普通值（函数 / DOM 节点 / 循环引用一律丢掉）。 */
function plainValue(v, depth = 0) {
    if (v == null) return null;
    const t = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean') return v;
    if (t !== 'object' || depth > 3) return undefined;
    if (Array.isArray(v)) {
        const arr = v.map((x) => plainValue(x, depth + 1)).filter((x) => x !== undefined);
        return arr;
    }
    const out = {};
    for (const k of Object.keys(v)) {
        if (k === '__proto__' || k === 'constructor') continue;
        const got = plainValue(v[k], depth + 1);
        if (got !== undefined) out[k] = got;
    }
    return out;
}

/**
 * 把一份快照变成**可以存进设置**的形状。
 *
 * ⚠️ 这是踩过的坑，不是防御性编程：第一版直接把 `resolveWorkerApiSnapshot()` 的原样结果
 * 存进 `OFAI.settings.recommendedAgents[].snapshot`，而它带着实时 `ctx`。于是 `saveSettings()`
 * 在序列化设置时**抛错**（循环引用 / DOM 引用），而抛的位置在 `render()` 之前 ——
 * 用户看到的就是**「加载api预设为agent」按下去毫无反应**（按钮没坏，是它后面那一步炸了）。
 *
 * ⚠️ 但**这条路本身现在已经不该走**：设置里不再存快照（见上面那一整段说明）。
 * 它只服务于反向控制 `__ofaiKeepSnapshot`。留着它的第二个理由也在这里：
 * 就算哪天有人把快照写回设置，这一份至少保证写进去的是能 JSON 往返、且不含实时 ctx 的，
 * 而不是把 DOM 引用同步到服务器上去。
 *
 * 丢掉 `ctx` 是安全的：`stream.js` 组装请求时是
 * `ctx: (live && live.ctx) || snapshot.ctx || ctx` —— 快照里没有就用当前页面的实时 ctx。
 */
export function persistableSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
    const out = {};
    for (const k of SNAPSHOT_KEYS) {
        if (snapshot[k] === undefined) continue;
        const v = plainValue(snapshot[k]);
        if (v !== undefined) out[k] = v;
    }
    if (!out.source && !out.model && !out.oai) return null;
    // 真验证一次：这一份**必须**能 JSON 往返，否则宁可不要它，也不能让它把设置写坏。
    try { JSON.parse(JSON.stringify(out)); } catch { return null; }
    return out;
}

/** 卡片上的上下文窗口：正整数，上限一千万；其余一律当"跟随全局"（0）。 */
function normalizeContextTokens(raw) {
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, 10000000);
}

/**
 * 单条推荐配置。
 *
 * **不存连接快照**（见文件上面那一大段说明）：这一行只记"怎么找到那份配置"（`profileId`）
 * 和"这一行自己的覆盖值"（`model` / `url`），连接在用的那一刻按 profileId 现解析。
 * 于是每一行的大小是**常数级**的：不随用户加了多少行、也不随酒馆那份 API 设置长多大而变化。
 *
 * 曾经存过 `snapshot`（= resolveWorkerApiSnapshot() 的返回，就是酒馆那坨完整 API 设置对象）。
 * 老存档里已有的那份由 persist.js 在 loadSettings 时摘掉（只删这一个键，别的字段一个都不动）。
 */
export function normalizeRecommendedAgent(raw) {
    const r = (raw && typeof raw === 'object') ? raw : {};
    const givenId = str(r.id);
    const id = /^ra_[A-Za-z0-9_]+$/.test(givenId) ? givenId : stableIdFrom(r);
    // 反向控制 `__ofaiKeepSnapshot`（`?break=keepsnapshot`，**只有测试台会设置**，生产永不设置）：
    // 把"把连接快照写进设置"的旧行为整个装回来 —— 体积哨兵与"行里没有 snapshot 键"那两条必须因此变红。
    // 它一起撬动 settings-guard.js 里那条老存档清洗（那边同样认这个开关），所以反向档下**到处都是旧世界**。
    // 老的 `__ofaiRawSnapshot`（`?break=rawsnapshot`）留着同一个落点：它再多装一层"连实时 ctx 一起存"，
    // 用来证明"行里没有 snapshot 键"那条断言真的在盯**数据本身**，而不是碰巧因为别的原因为真。
    const rawSnap = globalThis.__ofaiRawSnapshot === true;
    const keepSnap = rawSnap || globalThis.__ofaiKeepSnapshot === true;
    const snap = keepSnap
        ? (rawSnap
            ? (r.snapshot && typeof r.snapshot === 'object' && !Array.isArray(r.snapshot) ? r.snapshot : null)
            : persistableSnapshot(r.snapshot))
        : null;
    const out = {
        id,
        name: clampText(r.name, MAX_NAME_LEN),
        /** 连接配置的 id/名。调用时按它现解析（不再存快照），界面上用来显示"这份是从哪加载的"。 */
        profileId: clampText(r.profileId, MAX_FIELD_LEN),
        model: clampText(r.model, MAX_FIELD_LEN),
        /** 代理地址覆盖。空 = 用那份连接配置自己的。 */
        url: clampText(r.url, MAX_FIELD_LEN),
        /** 建议使用的对话补全预设名（采样参数那一层，不是连接配置）。 */
        llmPresetName: clampText(r.llmPresetName, MAX_FIELD_LEN),
        /**
         * 这套接口真实支持的上下文窗口（token）。0 = 跟随设置里那份接口的值，再没有就跟随全局默认。
         * 为什么放在卡片上：推荐子agent 本来就是"这一行用哪个模型"的声明，窗口是模型的属性之一；
         * 换成长上下文模型时，用户不该再去全局设置里改一遍、用完再改回来。
         */
        contextTokens: normalizeContextTokens(r.contextTokens),
        forceNonStream: flagTrue(r.forceNonStream),
        positiveTags: normalizeTagList(r.positiveTags),
        negativeTags: normalizeTagList(r.negativeTags),
        note: clampText(r.note, MAX_NOTE_LEN),
        /** 这个 agent 的角色提示（走 task 的 system_prompt / role 模式）。 */
        systemPrompt: clampText(r.systemPrompt, MAX_PROMPT_LEN),
    };
    // 只有反向控制那一档才会多出这个键（正常档这个键**根本不存在**，"行里没有 snapshot 键"那条断言盯的就是它）。
    if (snap) out.snapshot = snap;
    return out;
}

/**
 * 整张名单。**不做"空行就丢掉"的清理** —— 用户点"加一个"之后还没填的那一行必须留得住，
 * 否则他一点按钮那一行就自己消失了（看起来像按钮坏了）。
 */
export function normalizeRecommendedAgents(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seenIds = new Set();
    for (const it of raw) {
        if (out.length >= MAX_AGENTS) break;
        if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
        const a = normalizeRecommendedAgent(it);
        // id 撞了就换一个：设置是手改得动的（还能被 AI 改），撞了会让"用哪个"变得不确定。
        if (seenIds.has(a.id)) a.id = newAgentId();
        seenIds.add(a.id);
        out.push(a);
    }
    return out;
}

/** 设置里此刻那张名单（已归一化）。 */
export function recommendedAgents() {
    return normalizeRecommendedAgents(OFAI && OFAI.settings ? OFAI.settings.recommendedAgents : null);
}

/** 名单里有没有东西。空名单 = 这道门整体不存在。 */
export function hasRecommendedAgents() {
    return recommendedAgents().length > 0;
}

/**
 * 按 id 或**名字**找一条。认名字是刻意的：主对话看到的是名字，
 * 它偶尔会照着名字传（而不是那串 id），为此拒掉一次派遣是纯摩擦。
 * 名字匹配要求唯一；两个同名就只认 id，免得不确定。
 */
export function findRecommendedAgent(idOrName) {
    const want = str(idOrName).trim();
    if (!want) return null;
    const list = recommendedAgents();
    const byId = list.find((a) => a.id === want);
    if (byId) return byId;
    const key = want.toLowerCase();
    const sameName = list.filter((a) => a.name && a.name.toLowerCase() === key);
    return sameName.length === 1 ? sameName[0] : null;
}

/**
 * 一行"特性"：正面标签 + 负面标签。两边都空就不出现这一行。
 * 措辞刻意用"用户标注的" —— 我们不知道这些标签准不准，是用户说的。
 */
function tagLine(agent) {
    const pos = agent.positiveTags.length ? ('用户标注的擅长项：' + agent.positiveTags.join('、')) : '';
    const neg = agent.negativeTags.length ? ('用户标注的局限：' + agent.negativeTags.join('、')) : '';
    return [pos, neg].filter(Boolean).join('；');
}

/** 单条名字 → 给主对话看的那一行。 */
export function agentRosterLine(agent) {
    const parts = [agent.id + ' ' + (agent.name || '（未命名）')];
    const tags = tagLine(agent);
    if (tags) parts.push(tags);
    if (agent.model) parts.push('模型 ' + agent.model);
    if (agent.llmPresetName) parts.push('补全预设 ' + agent.llmPresetName);
    if (agent.forceNonStream) parts.push('强制非流式');
    if (agent.note) parts.push('备注 ' + agent.note);
    return '- ' + parts.join('｜');
}

/**
 * 给主对话的系统提示那一段。名单为空返回 ''（调用方直接不拼）。
 *
 * 里面**写死**了"必须传 recommended_agent"这条，因为它同时也是 dispatchTask 里的硬校验。
 * 提示词和校验必须说同一件事：只写校验，模型会莫名其妙被拒；只写提示词，模型可以无视。
 */
export function buildAgentRosterText(agents) {
    const list = Array.isArray(agents) ? agents : [];
    if (!list.length) return '';
    const lines = list.map(agentRosterLine);
    return [
        '【推荐子 Agent（用户预选的代理配置）】',
        '以下代理由用户在设置中配置。调用 task 时，将 recommended_agent 设为对应的 id，即可沿用该代理的连接、模型和补全预设，无需重复填写。'
        + '标签由**用户本人填写**，用于比较各代理的擅长项和局限。',
        ...lines,
        '注意：这只是**推荐，不是限制**：名单里的配置是省事的默认值，用不用随你。'
        + '如果名单里没有合适的模型，或本次需要不同的采样参数，仍可直接传入 '
        + 'model / connection_profile / llm_preset_name；这些参数可与 recommended_agent 一起传入。'
        + '显式传入的参数会覆盖推荐配置中的同名项；如果既未指定推荐配置，也未传入这些参数，则沿用原有默认行为。',
    ].join('\n');
}

/** 同上，但直接读设置。 */
export function agentRosterText() {
    return buildAgentRosterText(recommendedAgents());
}

/** 已经提醒过"名单在这"的对话（一个对话只提醒一次，见 agentFirstCallNote）。 */
const notedConversations = new Set();

/** **仅供测试台**：把"已提醒过"的账清掉。 */
export function resetAgentRosterNoteForTest() {
    notedConversations.clear();
}

/**
 * 一个对话里**第一次**派代理时，附带在结果里的那句话。
 *
 * 用户的原话是"首次调用 agent 的时候让 AI 必读它"。名单本身每一轮都在系统提示里，
 * 但"当时读过"和"轮到你用的时候还记得"是两回事 —— 所以第一次真派代理时把这张名单
 * **再指一次**（只指路，不重复内容）。
 *
 * ⚠️ 它**不是**一道门：不管 AI 有没有用推荐配置、有没有传 recommended_agent，
 * 派遣都照常进行。推荐就是推荐。
 */
export function agentFirstCallNote() {
    const list = recommendedAgents();
    if (!list.length) return '';
    // 反向控制 `__ofaiNoFirstCallNote`（**只有测试台会设置**，生产永不设置）：
    // 不发这句提醒，用来证明"首次派代理时确实带了提醒"那条断言真的在盯。
    if (globalThis.__ofaiNoFirstCallNote === true) return '';
    const conv = String((OFAI && OFAI.currentConversationId) || '');
    if (notedConversations.has(conv)) return '';
    notedConversations.add(conv);
    return '【提醒】用户已在设置中配置 ' + list.length + ' 条「推荐子 Agent」（见系统提示中的名单，'
        + '其中包含用户标注的特性）。要套用推荐配置，请传入 recommended_agent=<id>；'
        + '如果名单中没有合适的代理，或本次需要不同的参数，可直接传入 model / connection_profile / llm_preset_name。';
}

/**
 * 解析 task 的 recommended_agent 参数。返回：
 *   { agent: <行>|null, optOut: boolean, note: string }
 *
 * **它永远不会失败**：这是推荐，不是必填项。认不出来的名字/编号不会拦下这次派遣，
 * 只是不套用任何配置，并把"没认出这条"作为 note 回给模型（静默忽略才是坏行为 ——
 * 模型会以为自己套上了配置，其实什么都没发生）。
 */
export function resolveAgentCall(raw) {
    const list = recommendedAgents();
    const want = str(raw).trim();
    if (!list.length) return { agent: null, optOut: true, note: '' };
    if (!want) return { agent: null, optOut: false, note: '' };
    if (want.toLowerCase() === AGENT_OPT_OUT) return { agent: null, optOut: true, note: '' };
    const agent = findRecommendedAgent(want);
    if (!agent) {
        return {
            agent: null,
            optOut: false,
            note: 'recommended_agent="' + want + '" 不在推荐名单中，本次未套用推荐配置；任务照常派发。',
        };
    }
    return { agent, optOut: false, note: '' };
}

/**
 * 「来源 → 酒馆内置的上游地址」。
 *
 * 为什么需要这张表：非自定义来源时，这份配置**自己往往没有**代理地址（`reverse_proxy` 为空，
 * 或者那个值是页面上别处残留的，见 agent-probe.js 的 urlForSnapshot）。地址栏留空会让人以为
 * "这个配置没地址、用不了"，可实际上酒馆对每个渠道都写死了上游地址，它照样能跑。
 * 用户的原话就是「聊天补全来源使用非自定义模式时应做到兼容而不是没有就不填，
 * 例如选DeepSeek后url这栏就是空的」。
 *
 * 值照抄酒馆 `src/endpoints/backends/chat-completions.js` 里那几个常量，**不编**。
 * 表里没有的来源（azure_openai 那种地址由配置自己给、claude / vertexai 那种拼法我们不掌握的）
 * 一律返回空串 —— 宁可留空，也不能猜一个看起来像的地址出来，那会让用户照着它改错东西。
 *
 * ⚠️ 这张表**只用于显示**。它不代表我们要把这个地址当覆盖发出去：见 applyAgentUrl。
 */
export const SOURCE_UPSTREAM_URLS = Object.freeze({
    openai: 'https://api.openai.com/v1',
    deepseek: 'https://api.deepseek.com/beta',
    openrouter: 'https://openrouter.ai/api/v1',
    mistralai: 'https://api.mistral.ai/v1',
    groq: 'https://api.groq.com/openai/v1',
    xai: 'https://api.x.ai/v1',
    cohere: 'https://api.cohere.ai/v1',
});

/**
 * 查一个来源的内置上游地址。表里没有就返回空串。
 * 单独一个函数（而不是两处各写一份映射）：agent-probe.js 的地址栏和这里的 applyAgentUrl
 * 必须查**同一张表** —— 一边显示、一边判断"要不要当覆盖发"，两份表一旦漂移，
 * 症状就是"显示的是一个地址、发出去的是另一个"，最难查。
 */
export function upstreamUrlForSource(source) {
    const key = str(source).trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(SOURCE_UPSTREAM_URLS, key) ? SOURCE_UPSTREAM_URLS[key] : '';
}

/**
 * 把 URL 覆盖写进快照。
 *
 * ⚠️ 酒馆有两个地址字段，用哪个**取决于 source**：自定义源读 `custom_url`，
 * 走代理的源读 `reverse_proxy`。所以这里按"原来有哪个"决定改哪个，两个都没有就按 source 判。
 * 猜错的表现是"改了 URL 但不生效"，所以注释写清楚：这是启发式，不是契约。
 */
export function applyAgentUrl(snapshot, url) {
    const u = str(url).trim();
    if (!snapshot || typeof snapshot !== 'object' || !u) return snapshot;
    const oai = { ...(snapshot.oai || {}) };
    if (str(oai.custom_url).trim() || str(snapshot.source) === 'custom') {
        oai.custom_url = u;
        return { ...snapshot, oai };
    }
    // ⚠️ **显示 ≠ 要发。** 地址栏里那串很可能就是 urlForSnapshot() 填进去的**内置上游地址**
    // （非自定义来源没自己的地址时就是这么显示的）。这种情况下再写 reverse_proxy 等于给酒馆
    // 塞一个多余的覆盖：地址一样，却绕开了酒馆随版本更新的常量 —— 哪天上游地址变了，
    // 我们这份过期的拷贝就成了唯一生效的那个，而且它是从用户看不出来的地方来的。
    // 所以：等于该来源的内置地址 ⇒ 当用户没填（原样返回，oai 里一个键都不加）。
    const source = str(snapshot.source || oai.chat_completion_source);
    const builtin = upstreamUrlForSource(source);
    // 反向控制 `__ofaiWriteBuiltinUpstream`（**只有测试台会设置**，生产永不设置）：
    // 装回"非自定义来源一律写 reverse_proxy"的旧行为 —— 用来证明
    // "填的正好是内置地址时不写覆盖"那条断言真的在盯，而不只是碰巧通过。
    if (globalThis.__ofaiWriteBuiltinUpstream !== true && builtin && builtin === u) return snapshot;
    oai.reverse_proxy = u;
    return { ...snapshot, oai };
}

/**
 * 把"某一条推荐配置 + 主对话这次显式给的参数"合成 task 的各轴。
 *
 * 优先级刻意是 **显式参数 > 推荐配置 > 不指定**：推荐配置是"默认值"，
 * 主对话手里有这次任务的具体信息，它要覆盖就该覆盖（和 llm_preset_name 的既有口径一致）。
 * 返回的键就是 dispatchTask 要用的那几个，免得两处各写一份合并逻辑。
 */
export function agentCallOverrides(agent, args = {}) {
    const a = agent || null;
    const has = (v) => v !== undefined && v !== null && str(v).trim() !== '';
    const out = {
        connectionProfile: '',
        model: '',
        llmPresetName: '',
        forceNonStream: false,
        systemPrompt: '',
        systemPromptMode: '',
        /** 反代地址覆盖：由派代理那一步套到"按 profileId 现解析出来的那份"上（见 agents.js）。 */
        agentUrl: '',
        apiSnapshot: null,
        agentId: '',
        agentName: '',
    };
    if (!a) return out;
    out.agentId = a.id;
    out.agentName = a.name;
    if (!has(args.connection_profile) && !has(args.connectionProfile)) out.connectionProfile = a.profileId;
    if (!has(args.model)) out.model = a.model;
    if (!has(args.llmPresetName) && !has(args.llm_preset_name)) out.llmPresetName = a.llmPresetName;
    if (args.force_non_stream === undefined && args.forceNonStream === undefined) out.forceNonStream = !!a.forceNonStream;
    // 角色提示：显式给了就用显式的（连同它的 mode）；否则用这条 agent 自己的，按 role 模式
    // （保留操作纪律那一段 —— 用户填的是"这个 agent 干什么"，不是"把纪律丢掉"）。
    if (!has(args.system_prompt) && !has(args.systemPrompt) && a.systemPrompt) {
        out.systemPrompt = a.systemPrompt;
        out.systemPromptMode = 'role';
    }
    // 设置里不再存快照，所以生产路径上 a.snapshot **永远不存在**，走的是"派代理时按 profileId
    // 现解析"那条路（agents.js 的 runWorker）。这一支只服务反向控制 `__ofaiKeepSnapshot`：
    // 那一档里行上还带着快照，就照旧直接用（否则反向档会顺带把派遣也弄坏，红成一片说不清是哪个）。
    // 卡片上填的窗口要传下去：派代理时（agents.js 的 runWorker）拿它算压缩阈值。
    // 放在这里而不是 dispatchTask 里直接读名单，是因为"显式传参优先于卡片"这条规则
    // 和其它几个轴（model / preset / 地址）保持一致。
    if (a.contextTokens) out.contextTokens = a.contextTokens;
    if (a.snapshot) out.apiSnapshot = applyAgentUrl(a.snapshot, a.url);
    // 地址覆盖：**这条一直在**（用户在这一行里填的地址必须生效）。以前它是套在存下来的快照上，
    // 现在由 runWorker 套在现解析出来的那份上 —— 逻辑还是 applyAgentUrl 那一处，没有第二份实现。
    out.agentUrl = a.url;
    return out;
}
