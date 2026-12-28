/**
 * 酒馆能力总闸：把这个 fork 通过 getContext() 开给插件的整套接口，按"能力"交给酒保用。
 *
 * 为什么要有这个模块：st-context.js 里 getContext() 一共开了 260 多个接口，
 * 酒保以前只用了其中十几个（读楼、改楼、世界书、预设、变量那几个专用工具）。
 * 剩下的（生成、变量系统、世界书激活模拟、正则、token 计数、斜杠命令、楼层状态、
 * 弹窗、滚动、媒体……）全都白白浪费了。这里做三件事：
 *
 *   1. 编目：给每个接口一句中文说明 + 风险等级（读 / 会改东西 / 危险要确认）。
 *   2. 只读调用：读类随便调。
 *   3. 受控写入：会改东西的记日志；会删/清/覆盖/导入的必须带用户确认令牌。
 *
 * 三条硬线（跟插件其它地方一致，绝不放开）：
 *   · 密钥内容永远不给 AI（secrets 类接口一律拒绝，只有专用工具能拿"名字"）；
 *   · 权限文件（ws/.ofai/settings.json）不归 AI 写（见 library.js 的守卫）；
 *   · 不给 AI 任何"改自己权限"的路径。
 */
import { getCtx } from './state.js';
import { checkConfirmToken } from './state.js';

/** 风险等级：read = 只读；act = 会改东西/花 token，允许但记账；risk = 会删/清/覆盖/导入，必须用户确认。 */
const CATALOGUE = [
    // ── 楼层与消息 ────────────────────────────────────────────────
    ['chat', '当前聊天的楼层数组', 'read'],
    ['getMessage', '按楼号取一层（含它的全部属性）', 'read'],
    ['getMessageCount', '当前聊天一共几层', 'read'],
    ['readPluginFloors', '把楼层按"模型吃的形态"读出来（含角色卡/世界书处理后的样子）', 'read'],
    ['updateMessageBlock', '只重建某一层的显示（不触发扩展事件）', 'act'],
    ['addOneMessage', '往聊天末尾插一层（会广播渲染事件）', 'act'],
    ['addMessages', '批量插入楼层', 'act'],
    ['appendChatMessages', '批量追加楼层', 'act'],
    ['updateMessages', '按 patch 改楼层（酒保改楼走的就是这个）', 'act'],
    ['deleteMessage', '删一层', 'risk'],
    ['deleteLastMessage', '删最后一层', 'risk'],
    ['deleteMessages', '批量删楼层', 'risk'],
    ['messageFormatting', '把正文按酒馆规则渲染成显示用的 HTML', 'read'],
    ['parseReasoningFromString', '从文本里解析思维链（用当前思维链模板）', 'read'],
    ['updateReasoningUI', '重刷某层的思维链显示', 'act'],
    ['ensureMessageMediaIsArray', '把某层的媒体字段规整成数组（修数据用）', 'act'],
    ['getMediaDisplay', '某层媒体的展示方式（内联/画廊等）', 'read'],
    ['getMediaIndex', '某层当前显示第几张图', 'read'],
    ['appendMediaToMessage', '把媒体挂到某层上', 'act'],
    ['createMessageEditorHandle', '拿到"楼层编辑器"的句柄（程序化打开/保存编辑）', 'act'],

    // ── 版本分支（swipe）─────────────────────────────────────────
    ['swipe', '版本分支整套：left/right/to/show/hide/refresh/isAllowed/state', 'act'],
    ['swipe.left', '切到上一个版本分支（纯切换，不重新生成）', 'act'],
    ['swipe.right', '切到下一个版本分支；没有下一支时会触发生成（重roll）', 'act'],
    ['swipe.to', '切到指定版本分支：swipe.to(楼号, 第几支)。纯切换，不生成', 'act'],
    ['swipe.refresh', '重新计算界面上左右箭头的数量', 'act'],
    ['swipe.show', '显示左右切换箭头', 'act'],
    ['swipe.hide', '隐藏左右切换箭头', 'act'],
    ['swipe.isAllowed', '某一层现在能不能滑', 'read'],
    ['swipe.state', '当前滑动状态（含各层的分支数/当前位置）', 'read'],

    // ── 生成（用酒馆自己的管线，不是酒保自己的接口）──────────────
    ['generateQuietPrompt', '静默生成：用当前角色/预设生成一段，不写进聊天、不给用户看', 'act'],
    ['generateRaw', '原生生成：按你给的提示词生成（不走预设），返回文本', 'act'],
    ['generateRawData', '原生生成，返回完整数据（含 token 用量等）', 'act'],
    ['generateTask', '按指定预设跑一次生成任务（预设感知，最强）', 'act'],
    ['generateTaskStream', '同上，流式返回', 'act'],
    ['generate', 'Generate 类：控制完整生成流程', 'act'],
    ['stopGeneration', '立刻停止正在进行的生成', 'act'],
    ['isStreamingPresetEnabled', '当前预设是不是开了流式', 'read'],
    ['canPerformToolCalls', '当前模型/预设能不能用工具调用', 'read'],
    ['sendSystemMessage', '往聊天里插一条系统提示（用户看得到）', 'act'],
    ['sendTextareaMessage', '把文本填进酒馆的输入框（不自动发送）', 'act'],
    ['getTokenCount', '数一段文本的 token（同步，估得准）', 'read'],
    ['getTokenCountAsync', '数 token（异步，更准）', 'read'],
    ['getTextTokens', '把文本切成 token 列表（排障用）', 'read'],
    ['getTokenizerModel', '当前用的分词器模型名', 'read'],

    // ── 变量系统 ──────────────────────────────────────────────────
    ['variables', '变量整套：local（聊天级）/ global（全局）的 get/set/del/add/inc/dec', 'act'],
    ['variables.local.get', '读聊天级变量（世界书/预设里的 {{getvar}} 就是它）', 'read'],
    ['variables.local.set', '写聊天级变量', 'act'],
    ['variables.local.del', '删聊天级变量', 'risk'],
    ['variables.local.add', '往数组型聊天变量里加一项', 'act'],
    ['variables.local.inc', '聊天级数字变量加一', 'act'],
    ['variables.local.dec', '聊天级数字变量减一', 'act'],
    ['variables.global.get', '读全局变量（跨聊天）', 'read'],
    ['variables.global.set', '写全局变量（跨聊天，影响所有聊天）', 'act'],
    ['variables.global.del', '删全局变量', 'risk'],
    ['getChatState', '读"楼层状态"：扩展挂在某一层上的结构化数据', 'read'],
    ['setChatState', '覆盖某层的楼层状态（整份替换）', 'risk'],
    ['patchChatState', '按 patch 改楼层状态', 'act'],
    ['createFloorState', '给某层建一份空的楼层状态', 'act'],
    ['getCharacterState', '读"角色状态"：扩展挂在角色上的结构化数据', 'read'],
    ['setCharacterState', '覆盖角色状态（整份替换）', 'risk'],
    ['patchCharacterState', '按 patch 改角色状态', 'act'],
    ['macros', '宏引擎：macros.parse / macros.engine 之类，展开 {{user}} 这类宏', 'read'],
    ['substituteParams', '把 {{user}}/{{char}}/{{getvar}} 这些宏展开成实际文本', 'read'],
    ['substituteParamsExtended', '同上，可带自定义宏', 'read'],

    // ── 世界书 ────────────────────────────────────────────────────
    ['loadWorldInfo', '读一整本世界书', 'read'],
    ['loadWorldInfoBatch', '一次读多本世界书', 'read'],
    ['saveWorldInfo', '保存世界书到存储', 'risk'],
    ['createWorldBook', '新建一本世界书', 'act'],
    ['deleteWorldBook', '删一整本世界书', 'risk'],
    ['getWorldInfoNames', '列出所有世界书名字', 'read'],
    ['getWorldInfoSettings', '世界书全局设置', 'read'],
    ['updateWorldInfoList', '刷新世界书列表', 'act'],
    ['reloadWorldInfoEditor', '刷新世界书编辑器', 'act'],
    ['getWorldInfoPrompt', '按当前聊天算出"世界书会注入什么"', 'read'],
    ['resolveWorldInfoForMessages', '根据指定楼层计算世界书条目的激活状态', 'read'],
    ['simulateWorldInfoActivation', '**模拟激活**：不真跑，只看哪些条目会被触发', 'read'],
    ['buildWorldInfoChatInput', '拼出世界书进提示词的那段文本', 'read'],
    ['importEmbeddedWorldInfo', '把角色卡里内嵌的世界书导入', 'act'],
    ['convertCharacterBook', '把角色卡里的书转成世界书格式', 'read'],

    // ── 角色 / 预设 / 连接 ───────────────────────────────────────
    ['characters', '所有角色卡（数组）', 'read'],
    ['character', '当前角色', 'read'],
    ['getCharacterCardFields', '当前角色卡的各个字段（描述/性格/开场白…）', 'read'],
    ['getCharaFilename', '角色对应的文件名', 'read'],
    ['getCharacterEmbeddedWorld', '角色内嵌的世界书', 'read'],
    ['getCharaAuxWorlds', '角色附加的世界书', 'read'],
    ['charUpdatePrimaryWorld', '设置角色的主世界书', 'act'],
    ['chars', '角色列表（原始）', 'read'],
    ['updateCharacterData', '修改并保存角色卡字段', 'act'],
    ['persistCharacterData', '把角色卡改动写盘', 'act'],
    ['selectCharacterById', '切换当前角色', 'act'],
    ['unshallowCharacter', '把"浅拷贝"角色实体化', 'act'],
    ['presets', '预设管理器（对话补全预设）', 'read'],
    ['getPresetManager', '拿某类预设的管理器（可列/可改）', 'act'],
    ['applyFromPresetBody', '把预设体里的采样参数套到目标对象上', 'act'],
    ['extractFromPresetBody', '从预设体里抽出参数', 'read'],
    ['getActivePromptLayout', '当前提示词条目布局', 'read'],
    ['powerUserSettings', 'Power User 设置', 'read'],
    ['oai_settings', 'Chat Completion 设置对象', 'read'],
    ['textgenerationwebui_settings', 'Text Completion 设置对象', 'read'],
    ['chatCompletionSettings', 'Chat Completion 设置（别名）', 'read'],
    ['textCompletionSettings', 'Text Completion 设置（别名）', 'read'],
    ['connectionProfiles', '所有连接配置（渠道/密钥绑定，**密钥值不在这里**）', 'read'],
    ['CONNECT_API_MAP', '各渠道的元信息（地址/模型列表）', 'read'],
    ['getChatCompletionModel', '当前 Chat Completion 用的模型名', 'read'],
    ['getTextGenServer', '当前 Text Completion 的后端地址', 'read'],
    ['getRequestHeaders', '酒馆内部请求头（含 csrf）', 'read'],

    // ── 正则 / 文本处理 ──────────────────────────────────────────
    ['applyRegex', '对文本跑酒馆的正则脚本（美化/清洗就是这一层）', 'read'],
    ['regex', '正则脚本管理器', 'read'],
    ['extractMessageFromData', '从原始数据里抽消息文本', 'read'],
    ['DiffMatchPatch', '字符级 diff 库（比较两版差异）', 'read'],
    ['DOMPurify', 'HTML 清洗库', 'read'],
    ['showdown', 'Markdown 转换库', 'read'],
    ['lodash', 'lodash 工具库', 'read'],
    ['yaml', 'YAML 解析库', 'read'],
    ['lib', '酒馆内部工具库（libs）', 'read'],

    // ── 斜杠命令 ─────────────────────────────────────────────────
    ['executeSlashCommands', '执行酒馆斜杠命令（如 /hide、/summarize…）', 'act'],
    ['executeSlashCommandsWithOptions', '同上，可控制是否静默、是否回显', 'act'],
    ['registerSlashCommand', '注册一条自己的斜杠命令', 'act'],
    ['registerFunctionTool', '注册一条给模型用的函数工具', 'act'],
    ['unregisterFunctionTool', '注销函数工具', 'act'],
    ['registerMacro', '注册一个自定义宏', 'act'],
    ['registerExtensionApi', '注册 API，供其他扩展调用', 'act'],
    ['SlashCommandParser', '斜杠命令解析器（可查已注册命令）', 'read'],
    ['SlashCommand', '斜杠命令类型', 'read'],
    ['ToolManager', '工具管理器', 'read'],

    // ── 界面 / 交互 ──────────────────────────────────────────────
    ['callPopup', '弹一个酒馆原生对话框（返回值取决于类型）', 'act'],
    ['callGenericPopup', '弹通用对话框（可自定义按钮）', 'act'],
    ['POPUP_TYPE', '对话框类型常量', 'read'],
    ['POPUP_RESULT', '对话框返回值常量', 'read'],
    ['showLoader', '显示加载指示', 'act'],
    ['hideLoader', '隐藏加载指示', 'act'],
    ['scrollChatToBottom', '把聊天滚到底部', 'act'],
    ['scrollOnMediaLoad', '媒体加载后滚动', 'act'],
    ['isMobile', '当前是不是手机布局', 'read'],
    ['shouldSendOnEnter', '回车是发送还是换行', 'read'],
    ['renderExtensionTemplate', '用扩展模板渲染一段 HTML', 'read'],
    ['renderExtensionTemplateAsync', '同上（异步）', 'read'],
    ['openThirdPartyExtensionMenu', '打开"第三方扩展"菜单', 'act'],

    // ── 聊天文件 / 元数据 / 存储 ─────────────────────────────────
    ['getCurrentChatId', '当前聊天文件名', 'read'],
    ['getPastCharacterChats', '某角色的历史聊天文件列表', 'read'],
    ['openCharacterChat', '打开某个聊天文件', 'act'],
    ['openGroupChat', '打开群聊', 'act'],
    ['renameChat', '给聊天文件改名', 'risk'],
    ['closeCurrentChat', '关闭当前聊天', 'act'],
    ['doNewChat', '开一个新聊天', 'act'],
    ['deleteCharacterChat', '删一个聊天文件', 'risk'],
    ['saveChat', '立刻把聊天写盘', 'act'],
    ['saveChatDebounced', '稍后写盘（防抖）', 'act'],
    ['reloadCurrentChat', '重新载入当前聊天（会重绘）', 'act'],
    ['printMessages', '重绘全部楼层', 'act'],
    ['chat_metadata', '当前聊天的元数据（作者注释/变量都在里面）', 'read'],
    ['saveMetadata', '把元数据写盘', 'act'],
    ['saveChatMetadata', '把聊天元数据写盘', 'act'],
    ['accountStorage', '账号级存储（跨设备跟着账号走）', 'act'],
    ['extensionSettings', '扩展设置总对象', 'read'],
    ['writeExtensionField', '改某个扩展自己的设置字段', 'act'],
    ['writeExtensionFieldBulk', '批量改扩展设置字段', 'act'],
    ['getExtensionApi', '拿另一个扩展暴露的 API（能拿到就能调它的能力）', 'read'],
    ['getExtensionManifest', '看某个扩展的清单（名字/版本/作者）', 'read'],
    ['readExtensions', '列出已加载扩展', 'read'],
    ['registerDataBankScraper', '注册数据银行抓取器', 'act'],

    // ── 其它工具 ─────────────────────────────────────────────────
    ['humanizedDateTime', '人话时间字符串', 'read'],
    ['timestampToMoment', '时间戳转 moment 对象', 'read'],
    ['uuidv4', '生成 uuid', 'read'],
    ['translate', '界面翻译函数', 'read'],
    ['t', '翻译函数（i18n）', 'read'],
    ['getCurrentLocale', '当前界面语言', 'read'],
    ['secrets', '密钥库', 'deny'],
];

const DENY_WHY = {
    secrets: '密钥内容不提供给 AI',
};

const CAT = new Map();
CATALOGUE.forEach(([name, desc, risk]) => CAT.set(name, { name, desc, risk }));

/** 名字里带这些的一律不给：密钥、以及"改我自己"的路径。 */
function isDenied(name) {
    const n = String(name || '');
    if (/secret/i.test(n)) return DENY_WHY.secrets || '密钥相关接口不给 AI 用';
    if (/wsPolicyTemplate|ofai\/settings/i.test(n)) return '权限/全局设置里敏感的那部分不归 AI 改';
    return '';
}

function riskOf(name) {
    const hit = CAT.get(name);
    if (hit) return hit.risk;
    // 没编目到的接口：按名字猜风险，宁可保守
    if (/^(delete|clear|remove|import|reset|drop|rename|close|do|unshallow)/i.test(name)) return 'risk';
    if (/^(set|write|save|update|patch|add|append|push|pop|inc|dec|del|create|send|generate|stop|execute|register|open|print|reload|apply)/i.test(name)) return 'act';
    return 'read';
}

function describe(name) {
    const hit = CAT.get(name);
    return hit ? hit.desc : '（酒馆原始接口，暂无中文说明）';
}

/** 把返回值收拾成"能给模型看"的文本：丢函数/Symbol、裁长度、对象转 JSON。 */
function safeView(value, max = 4000) {
    let seen = 0;
    const clean = (v, depth) => {
        if (v == null) return v;
        const t = typeof v;
        if (t === 'function' || t === 'symbol') return '[函数]';
        if (t === 'string') return v.length > 1200 ? v.slice(0, 1200) + '…（共 ' + v.length + ' 字）' : v;
        if (t === 'number' || t === 'boolean') return v;
        if (t === 'bigint') return String(v);
        if (v instanceof Element || (v && v.nodeType === 1)) return '[DOM 元素 ' + (v.id ? '#' + v.id : v.tagName) + ']';
        if (depth > 3) return '[…]';
        if (Array.isArray(v)) {
            const out = [];
            for (const item of v) { if (seen++ > 300) { out.push('[还有更多…]'); break; } out.push(clean(item, depth + 1)); }
            return out;
        }
        if (t === 'object') {
            const out = {};
            let n = 0;
            for (const k of Object.keys(v)) {
                if (seen++ > 300) { out['…'] = '还有更多字段'; break; }
                if (++n > 60) { out['…'] = '字段太多，已截断'; break; }
                out[k] = clean(v[k], depth + 1);
            }
            return out;
        }
        return String(v);
    };
    let text;
    try { text = JSON.stringify(clean(value, 0), null, 2); } catch { text = String(value); }
    if (text == null) text = String(value);
    return text.length > max ? text.slice(0, max) + '\n…（内容太长已截断，共 ' + text.length + ' 字）' : text;
}

/** 列能力清单。filter 按名字/说明过滤；只有编目到的才有中文说明，没编目的也照样列出来（它们是真实存在的接口）。 */
export function listTavernApis(filter = '', opts = {}) {
    const ctx = getCtx() || {};
    const f = String(filter || '').trim().toLowerCase();
    const uniq = new Map();
    // available 必须跟着每条走：以前只存在于 CATALOGUE 的条目和真实 ctx 键在返回 JSON 里
    // 完全同形，返回结构本身就断言了那些接口存在（注释里说"让模型知道这台机器上没有"，
    // 但实现没做到）。现在逐条标出来，模型不必先调一次才知道。
    const add = (name, risk, desc, available) => {
        if (uniq.has(name)) return;
        uniq.set(name, { name, risk, desc, available: available !== false });
    };
    // 点号路径要一段一段查：swipe.to 的 available 取决于 ctx.swipe 上有 to。
    const pathExists = (path) => {
        const parts = String(path || '').split('.').filter(Boolean);
        let parent = ctx;
        for (const seg of parts) {
            if (parent == null) return false;
            try {
                if (typeof parent[seg] === 'undefined') return false;
            } catch { return false; }
            parent = parent[seg];
        }
        return true;
    };

    // 1) 酒馆真实存在的接口（含没编目的），以及对象上的子接口（swipe.to 这种）
    Object.keys(ctx).forEach((k) => {
        add(k, riskOf(k), describe(k), true);
        let v = null;
        try { v = ctx[k]; } catch { v = null; }
        if (v && typeof v === 'object' && !Array.isArray(v) && !(typeof Element !== 'undefined' && v instanceof Element)) {
            let subs = [];
            try { subs = Object.keys(v); } catch { subs = []; }
            subs.forEach((sub) => add(k + '.' + sub, riskOf(k + '.' + sub), describe(k + '.' + sub), true));
        }
    });
    // 2) 编目里有、但当前酒馆版本可能没有的：照样列出来，但带上真实 available
    CATALOGUE.forEach(([name, desc, risk]) => add(name, risk, desc, pathExists(name)));

    let list = [...uniq.values()];
    if (f) list = list.filter((r) => r.name.toLowerCase().includes(f) || String(r.desc).toLowerCase().includes(f));
    list.sort((a, b) => a.name.localeCompare(b.name));
    const total = list.length;
    const cap = Number(opts.limit) > 0 ? Math.min(300, Number(opts.limit)) : 80;
    const shown = list.slice(0, cap);
    const missingShown = shown.filter((r) => !r.available).length;
    return {
        total,
        shown: shown.length,
        availableCount: shown.filter((r) => r.available).length,
        apis: shown,
    };
}

/**
 * 调一个酒馆接口。
 * name 支持点号路径：'swipe.to'、'variables.local.set'。
 * args 是数组（按位置传参）；返回值收拾成文本给模型看。
 */
export async function callTavernApi(name, args, opts = {}) {
    const path = String(name || '').trim();
        if (!path) throw new Error('要给 name。');
    const denied = isDenied(path);
    if (denied) throw new Error('这个接口不给 AI 用：' + path + '。原因：' + denied);

    const risk = riskOf(path);
    if (risk === 'risk') {
        const chk = checkConfirmToken(opts.confirmToken);
        if (!chk || chk.ok !== true) {
        throw new Error('“' + path + '”是会删/清/覆盖/导入的动作，需要用户确认和有效的 confirm_token。'
                + '当前没有有效令牌（' + ((chk && chk.reason) || 'missing') + '），本次没有执行。');
        }
    }

    const parts = path.split('.').filter(Boolean);
    let parent = getCtx();
    for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (parent == null) break;
        parent = parent[seg];
    }
    const key = parts[parts.length - 1];
    if (parent == null || typeof parent[key] === 'undefined') {
        throw new Error('酒馆没有这个接口：' + path + '。');
    }
    const target = parent[key];
    const list = Array.isArray(args) ? args : (args == null ? [] : [args]);
    let out;
    if (typeof target === 'function') {
        out = await target.apply(parent, list);
    } else {
        out = target;
    }
    return {
        name: path,
        risk,
        desc: describe(path),
        result: safeView(out),
    };
}
