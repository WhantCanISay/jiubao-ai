/**
 * 文案规范（动笔前先看这一节，别再各写各的）
 * ─────────────────────────────────────────────────────────────
 * ① 动词只有一个说法，全站共用这张表。同一个动作用词不准出现两种：
 *    写入 / 读取 / 浏览 / 搜索 / 修改 / 插入 / 删除 / 新建 / 复制 / 移动 / 重命名 /
 *    应用 / 取消 / 完成 / 清空 / 打开 / 运行 / 检查 / 分派 / 引用 / 预览。
 * ② 不用口语和随手词：改一下、弄、搞定、弄好、移走、清空掉、打开它、弄一个、扔掉、算了 ——
 *    一律换成上面那张表里的词（修改、应用、完成、移除、清空、打开、新建、删除、取消）。
 * ③ 名词用界面上能看见的东西：文件、目录、条目、楼层、会话、角色卡、预设、世界书、
 *    扩展、接口、脚本、待办。不拿 path、uid、protocol 名当名字给用户看。
 * ④ 行标题 = 动词 + 对象，对象用人话（`读取 工作区权限`），不铺参数；
 *    参数只在展开的详情里出现，那里本来就是给排查用的。
 */
/** 工具协议名 → 折叠行里给人看的动词。不要改 function.name。 */
const TOOL_VERB = {
    task: '分派',
    library_read: '读取',
    library_ls: '浏览',
    library_grep: '搜索',
    str_replace: '修改',
    insert: '插入',
    write: '写入',
    delete_floor: '删除楼层',
    library_write: '写入',
    get_chat_floor: '读取楼层',
    get_chat_range: '读取楼层',
    get_worldbook: '读取世界书',
    get_character: '读取角色卡',
    list_chats: '浏览会话',
    read_chat: '读取会话',
    preview_inject: '预览注入',
    ask_user: '发起问卷',
    inspect_env: '检查环境',
    search: '搜索网页',
    fetch_url: '抓取网页',
    copy: '复制内容',
    batch: '批量执行',
    run_script: '运行脚本',
    inspect_ui: '检查界面',
    invoke: '调用接口',
    tavern_api: '调用接口',
    tavern_api_list: '列出接口',
    prepare_reload: '准备刷新',
    lock_sink: '锁定编辑框',
    unlock_sink: '解锁编辑框',
    begin_text_edit: '开始编辑',
    end_text_edit: '结束编辑',
    todo_write: '更新待办',
    todo_read: '查看待办',
    wait: '等待',
    watch: '监视',
    edit_floor: '修改楼层',
    edit_lines: '修改',
    ofai_append: '插入',
    ofai_delete: '删除',
    ofai_replace: '修改',
    ofai_replace_regex: '修改',
    ofai_edit_line: '修改',
    ofai_delete_range: '删除',
    ws_op: '整理工作区',
    // v2.5.51：工具定义表已扩展到 53 个，这 16 个此前漏了中文动词，界面只能显示
    // “其他工具”，参数又退回英文键值。协议名不改；这里补齐所有对外暴露工具的称呼。
    jump_declare: '声明跳转',
    secret: '管理密钥',
    swipe: '管理版本分支',
    chat_var: '读写变量',
    count_tokens: '统计 Token',
    run_slash: '执行斜杠命令',
    quiet_generate: '后台生成文本',
    apply_regex: '应用正则',
    refresh_after_turn: '稍后刷新页面',
    refresh_and_continue: '刷新后继续',
    send_message: '追加代理指令',
    list_agents: '查看代理',
    interrupt_agent: '中断代理',
    list_devices: '查看在线设备',
    multi_device_edit: '多端执行工具',
    recall: '回想工具记录',
    read_image: '读取图片画面',
    read_video_frame: '读取指定视频帧',
    listen_audio: '读取音频内容',
    // 这 5 个不在 definitions.js 的静态表里，而是 Object.assign(all, DS_TOOL_DEFS) 动态挂入。
    ds_search: 'DeepSeek 网页搜索',
    ds_fetch: '提取网页正文',
    ds_ocr: '识别文档文字',
    ds_upload_file: '上传文件到 DeepSeek',
    ds_ask_file: '让 DeepSeek 阅读文档',
    ds_transcribe: '转写音频文字',
};

/** 连续折叠计数用的粗类。个人工具行仍用 TOOL_VERB。 */
const TOOL_CATEGORY = {
    library_read: '读取',
    get_chat_floor: '读取',
    get_chat_range: '读取',
    get_worldbook: '读取',
    get_character: '读取',
    read_chat: '读取',
    todo_read: '读取',
    library_grep: '搜索',
    search: '搜索',
    library_ls: '浏览',
    list_chats: '浏览',
    str_replace: '修改',
    ofai_replace: '修改',
    ofai_replace_regex: '修改',
    edit_lines: '修改',
    ofai_edit_line: '修改',
    insert: '插入',
    ofai_append: '插入',
    write: '写入',
    library_write: '写入',
    delete_floor: '删除',
    ofai_delete: '删除',
    ofai_delete_range: '删除',
    task: '分派',
    run_script: '运行脚本',
    invoke: '调用接口',
    tavern_api: '调用接口',
    tavern_api_list: '调用接口',
    inspect_env: '检查',
    inspect_ui: '检查',
    count_tokens: '检查',
    quiet_generate: '生成',
    list_agents: '读取',
    list_devices: '读取',
    recall: '读取',
    read_image: '读取',
    read_video_frame: '读取',
    listen_audio: '读取',
    send_message: '分派',
    interrupt_agent: '分派',
    ds_search: '搜索',
    ds_fetch: '读取',
    ds_ocr: '读取',
    ds_transcribe: '读取',
    ds_ask_file: '读取',
};

// 汇总行里各类的先后：读 → 找 → 改 → 产 → 分派。别按工具名排序，那是给机器看的。
const CATEGORY_ORDER = ['读取', '浏览', '搜索', '修改', '插入', '写入', '删除', '生成', '运行脚本', '调用接口', '检查', '分派'];

export const WORKER_TYPE_LABEL = {
    generalPurpose: '通用',
    explore: '侦察',
    floorEdit: '修改楼层',
};

export function toolDisplayName(name) {
    const n = String(name || '').trim();
    if (!n) return '工具';
    return TOOL_VERB[n] || '其他工具';
}

export function toolCategory(name) {
    const n = String(name || '').trim();
    if (!n) return '工具';
    return TOOL_CATEGORY[n] || TOOL_VERB[n] || '其他工具';
}

export function toolFoldTitle(name, glance) {
    const verb = toolDisplayName(name);
    const g = String(glance || '').trim();
    if (!g) return verb;
    if (String(name || '') === 'task') return verb + '：' + g;
    return verb + ' ' + g;
}

/**
 * 对话流里“此刻正在发生什么”的一行字。它从第一个参数增量到达时就有，
 * 不是等工具跑完才补记账；动词仍取统一表，编辑类工具合并成用户要看的
 * 「正在编辑中」，后面跟对象（楼层/文件）。完整工具名与参数在展开详情里。
 */
const TOOL_ACTIVE = {
    jump_declare: '正在声明跳转',
    secret: '正在管理密钥',
    swipe: '正在管理版本分支',
    chat_var: '正在读写变量',
    count_tokens: '正在统计 Token',
    run_slash: '正在执行斜杠命令',
    quiet_generate: '正在后台生成文本',
    apply_regex: '正在应用正则',
    refresh_after_turn: '正在安排本轮结束后刷新页面',
    refresh_and_continue: '正在准备刷新并继续',
    send_message: '正在向代理追加指令',
    list_agents: '正在查看代理',
    interrupt_agent: '正在中断代理',
    list_devices: '正在查看在线设备',
    multi_device_edit: '正在多端执行工具',
    recall: '正在回想工具记录',
    read_image: '正在读取图片画面',
    read_video_frame: '正在读取指定视频帧',
    listen_audio: '正在读取音频内容',
    ds_search: '正在用 DeepSeek 搜索网页',
    ds_fetch: '正在提取网页正文',
    ds_ocr: '正在识别文档文字',
    ds_upload_file: '正在上传文件到 DeepSeek',
    ds_ask_file: '正在让 DeepSeek 阅读文档',
    ds_transcribe: '正在转写音频文字',
};

export function toolRunningTitle(name, glance) {
    const key = String(name || '').trim();
    const verb = toolDisplayName(key);
    const known = Object.prototype.hasOwnProperty.call(TOOL_VERB, key);
    const editing = new Set(['修改', '插入', '写入', '修改楼层', '开始编辑', '结束编辑', '锁定编辑框', '解锁编辑框', '整理工作区', '删除', '删除楼层']);
    const active = TOOL_ACTIVE[key]
        || (!known ? '正在调用工具' : (editing.has(verb) ? '正在编辑中' : (verb.endsWith('中') ? '正在' + verb : '正在' + verb + '中')));
    const g = String(glance || '').trim();
    return active + (g ? ' · ' + g : '');
}

export function workerTypeLabel(type) {
    const t = String(type || '').trim();
    if (!t) return '';
    return WORKER_TYPE_LABEL[t] || t;
}

export function toolProtocolName(name) {
    const n = String(name || '').trim();
    return n || '工具';
}

// ── 路径 → 人话 ──────────────────────────────────────────────────────
// 行标题里出现 `ws/.ofai/settings.json`、`extensions/<模块>/session` 这种，
// 用户读不懂；统一换成界面上认得的说法（工作区权限、扩展设置…）。
const PATH_NICK = [
    [/^ws\/\.ofai\/settings\.json$/, '工作区权限'],
    [/^ws\/\.ofai\/collab\.md$/, '协作偏好'],
    [/^ws\/\.ofai\/settings\/conv-scroll\.json$/, '会话位置'],
    [/^ws\/\.ofai$/, '工作区设置'],
    [/^ws$/, '工作区文件'],
    [/^extensions$/, '扩展目录'],
    [/^worldbooks$/, '世界书目录'],
    [/^presets$/, '预设目录'],
    [/^characters$/, '角色卡目录'],
    [/^chats\/@current$/, '当前会话'],
    [/^chats\/@current\/(\d+)$/, (_m, n) => '第 ' + n + ' 楼'],
    [/^chats\/(.+)$/, (_m, n) => '会话 ' + n],
    [/^chats$/, '会话目录'],
    [/^worldbooks\/(.+)\/(\d+)$/, (_m, book, id) => '《' + book + '》第 ' + id + ' 条'],
    [/^worldbooks\/(.+)$/, (_m, book) => '《' + book + '》'],
    [/^presets\/([^/]+)\/([^/]+)$/, (_m, pre, it) => '预设「' + it + '」'],
    [/^presets\/(.+)$/, (_m, pre) => '预设「' + pre + '」'],
    [/^characters\/([^/]+)\/([^/]+)$/, (_m, card, field) => '角色卡「' + card + '」· ' + field],
    [/^characters\/(.+)$/, (_m, card) => '角色卡「' + card + '」'],
    [/^regex\/([^/]+)\/(\d+)$/, (_m, scope, idx) => '正则 ' + scope + ' #' + idx],
    // `notes/` 是酒馆的「作者注释」（char note / depth prompt），不是工作区里的笔记。
    // 以前这里写成「备记 chat」这种，用户看不懂 chat 是什么，也对不上酒馆里的叫法。
    // 现在按"哪一份"直接说清楚，别名（chat/character/default）不再原样露出来。
    [/^notes\/(chat|character|default)(?:\/(interval|position|depth|role))?$/, (_m, which, field) => {
        const owner = { chat: '当前聊天的作者注释', character: '当前角色的作者注释', default: '全局作者注释' }[which];
        return field ? owner + ' · ' + ({ interval: '插入频率', position: '插入位置', depth: '插入深度', role: '插入角色' }[field]) : owner;
    }],
    [/^notes\/chats\/([^/]+)\/([^/]+)$/, (_m, card, file) => '会话《' + file + '》的作者注释'],
    [/^notes\/chats\/([^/]+)$/, (_m, card) => '角色《' + card + '》各会话的作者注释'],
    [/^notes\/(.+)$/, (_m, n) => '作者注释 ' + n],
];

// 工作区里的常见子目录：只给文件名就够，前面那层目录名不用念
const DROP_PARENT = new Set([
    'notes', 'files', 'scratch', 'tmp', 'docs', 'extensions', 'worldbooks', 'presets',
    'characters', 'chats', 'regex', 'personas', 'themes', 'assets', 'user', 'ofai-acct',
]);

// 末段是这些通用文件名时，前面补上它所在目录的名字：extensions/<模块>/settings → <模块> 设置
const GENERIC_SEG = {
    settings: '设置',
    session: '会话',
    config: '配置',
    state: '状态',
    index: '索引',
    data: '数据',
    manifest: '清单',
    main: '主文件',
};

const API_NS = {
    extensionSettings: '扩展设置',
    worldInfo: '世界书',
    characters: '角色卡',
    chats: '会话',
    groups: '分组',
    presets: '预设',
    settings: '设置',
    assets: '资源',
    files: '文件',
    personas: '人格',
    themes: '主题',
    quickReplies: '快捷回复',
    sysprompt: '系统提示',
    stats: '统计',
    version: '版本',
};

const API_METHOD = {
    get: '读取',
    list: '列出',
    read: '读取',
    write: '写入',
    save: '保存',
    set: '设置',
    update: '更新',
    patch: '修改',
    delete: '删除',
    remove: '删除',
    create: '新建',
    add: '新增',
    copy: '复制',
    rename: '重命名',
    move: '移动',
    open: '打开',
    run: '运行',
    import: '导入',
    export: '导出',
    generate: '生成',
    search: '搜索',
    apply: '应用',
    toggle: '切换',
    reset: '重置',
    reload: '刷新',
    clear: '清空',
    insert: '插入',
    append: '插入',
};

function clipText(value, max) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.length > max ? s.slice(0, max) + '…' : s;
}

/** `ws/.ofai/settings.json` → 工作区权限；`extensions/<模块>/settings` → <模块> 设置 */
export function humanizePath(path) {
    const raw = String(path || '').trim().replace(/^\.?\//, '');
    if (!raw) return '';
    const trimmed = raw.replace(/\/+$/, '');
    // 工作区路径去掉 `ws/` 再认：ws/notes/周记.md → 周记.md
    const p = trimmed.replace(/^ws\//, '');
    if (!p) return '工作区文件';
    for (const [re, nick] of PATH_NICK) {
        const m = re.exec(trimmed);   // 只认原路径，别把 ws/ 里同名目录当成资料库路径
        if (m) return typeof nick === 'function' ? nick(...m) : nick;
    }
    const seg = p.split('/').filter(Boolean);
    if (!seg.length) return '';
    const last = seg[seg.length - 1];
    const parent = seg.length > 1 ? seg[seg.length - 2] : '';
    const isDir = /\/$/.test(raw) || !/\.[a-z0-9]{1,5}$/i.test(last);
    const generic = GENERIC_SEG[last.toLowerCase()];
    if (generic && parent) return parent + ' ' + generic;
    // 上层是这些通用目录时只念文件名：extensions/<模块> → <模块> 目录
    const name = (parent && !DROP_PARENT.has(parent.toLowerCase())) ? parent + '/' + last : last;
    if (isDir) return name + ' 目录';
    return name;
}

/** `extensionSettings.write` → 扩展设置 · 写入 */
function apiNameLabel(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const dot = s.lastIndexOf('.');
    if (dot < 0) return API_NS[s] || s;
    const ns = s.slice(0, dot);
    const method = s.slice(dot + 1);
    const nsLabel = API_NS[ns] || ns;
    const methodLabel = API_METHOD[method.toLowerCase()] || method;
    return nsLabel + ' · ' + methodLabel;
}

/** 脚本不给用户看源码：取开头第一行注释当用途，取不到就说"内联脚本 + 行数" */
function scriptNote(code) {
    const src = String(code || '');
    if (!src) return '';
    const comment = /(?:^|\n)\s*(?:\/\/|#|\/\*)\s*([^\n*]{2,40})/.exec(src);
    const lines = src.split('\n').length;
    if (comment && comment[1]) return clipText(comment[1], 20) + '（' + lines + ' 行）';
    return '内联脚本（' + lines + ' 行）';
}

/**
 * 折叠行标题里那段"对象"：一律给人话。
 * 以前的写法是把第一个非空参数原样贴上去（`limit=300`、`code=// 只读能力探针…`、
 * `name=extensionSettings.w…`），用户看不懂，还会被截断在半截单词上。
 */
export function toolGlance(name, args) {
    const n = String(name || '').trim();
    if (!args || typeof args !== 'object') return '';
    // 多端工具自己的 target 是本机/在线端，不是文件路径；必须在通用 target 之前解释。
    if (n === 'multi_device_edit') {
        const t = String(args.target || '').trim();
        const where = !t || t === 'local' ? '本机' : (t === 'all' ? '全部在线端' : '指定端 ' + clipText(t, 14));
        const what = args.tool ? toolDisplayName(args.tool) : '';
        return where + (what ? ' · ' + what : '');
    }
    if (n === 'swipe') {
        const a = {
            state: '查看分支状态', list: '列出各版本', read: '读取指定版本', switch: '切换版本',
            add: '追加新版本', show: '显示切换箭头', hide: '隐藏切换箭头', refresh: '刷新箭头状态',
        }[args.action] || '';
        const bits = [a];
        if (args.floor != null) bits.push('第 ' + args.floor + ' 楼');
        if (args.index != null) bits.push('版本 ' + args.index);
        return bits.filter(Boolean).join(' · ');
    }
    const target = String(args.target || args.path || '').trim();
    if (target) return clipText(humanizePath(target), 40);
    // 模型自己写的人话说明优先：比任何自动摘要都准（"拿脚本干什么"只有它知道）
    if (args.description) return clipText(args.description, 26);
    if (args.floor != null) return '第 ' + args.floor + ' 楼';
    if (args.start != null && args.end != null) return '第 ' + args.start + '–' + args.end + ' 行';
    if (args.start != null) return '从第 ' + args.start + ' 行起';
    if (args.code) return scriptNote(args.code);
    // v2.5.51：新工具的参数都是 action/scope/agent_id 等协议字段，摘要必须先翻译，
    // 不能再落到下面 keys[0] + '=' + value 的英文兜底。
    if (n === 'jump_declare') {
        const count = Array.isArray(args.声明) ? args.声明.length : 0;
        return count ? '登记 ' + count + ' 个跳转' : '';
    }
    if (n === 'secret') {
        const a = { list: '列出密钥', set: '设置密钥', delete: '删除密钥' }[args.action] || '';
        const who = a && args.name ? '「' + clipText(args.name, 20) + '」' : '';
        return a + (who ? ' · ' + who : '');
    }
    if (n === 'chat_var') {
        const a = { get: '读取变量', list: '列出变量', set: '设置变量', del: '删除变量', inc: '递增变量', add: '追加变量' }[args.action] || '';
        const bits = [a];
        if (args.name) bits.push('「' + clipText(args.name, 18) + '」');
        if (args.scope === 'global') bits.push('全局');
        else if (args.scope === 'local') bits.push('当前聊天');
        return bits.filter(Boolean).join(' · ');
    }
    if (n === 'count_tokens') return args.text ? '一段 ' + String(args.text).length + ' 字文本' : '';
    if (n === 'run_slash') return args.command ? '「' + clipText(args.command, 22) + '」' : '';
    if (n === 'quiet_generate') return args.prompt ? '「' + clipText(args.prompt, 20) + '」' : '';
    if (n === 'apply_regex') return '处理一段 ' + String(args.text || '').length + ' 字文本';
    if (n === 'refresh_after_turn') return args.reason ? '原因：' + clipText(args.reason, 22) : '';
    if (n === 'refresh_and_continue') return args.note ? '接着做：' + clipText(args.note, 20) : '';
    if (n === 'send_message' || n === 'interrupt_agent') {
        return args.agent_id ? '代理 ' + clipText(args.agent_id, 16) : '';
    }
    if (n === 'list_agents' || n === 'list_devices') return '';
    if (n === 'recall') {
        const a = { list: '列出记录', grep: '搜索记录', read: '读取记录' }[args.action || 'list'] || '';
        if (args.action === 'grep' && args.pattern) return a + ' 「' + clipText(args.pattern, 16) + '」';
        if (args.action === 'read' && args.index != null) return a + ' #' + args.index;
        if (args.name) return a + ' · ' + toolDisplayName(args.name);
        if (args.q) return a + ' · 筛选「' + clipText(args.q, 14) + '」';
        return a;
    }
    // 酒馆接口：name / filter / limit 合成一句，别把参数名摊在标题上
    if (n === 'tavern_api' || n === 'tavern_api_list' || n === 'invoke') {
        const bits = [];
        const api = apiNameLabel(args.name);
        if (api) bits.push(api);
        if (args.filter) bits.push('筛选 ' + clipText(args.filter, 16));
        if (args.limit != null) bits.push('最多 ' + args.limit + ' 条');
        if (args.pattern) bits.push('「' + clipText(args.pattern, 16) + '」');
        return bits.join(' · ');
    }
    if (args.file) return clipText(humanizePath(args.file), 24);
    if (args.find) return '「' + clipText(args.find, 16) + '」';
    if (args.query) return '「' + clipText(args.query, 20) + '」';
    if (args.url) return clipText(String(args.url).replace(/^https?:\/\/(www\.)?/i, ''), 28);
    if (args.title) return clipText(args.title, 20);
    if (args.old_string) return '「' + clipText(args.old_string, 16) + '」';
    const keys = Object.keys(args).filter((k) => k !== 'content' && k !== 'edits' && args[k] != null && args[k] !== '');
    if (!keys.length) return '';
    return clipText(keys[0] + '=' + args[keys[0]], 24);
}

/**
 * 仅最内层工具展开体提示。连续折叠标题禁止用这个。
 * running 时带上已耗时：工具卡在"正在运行"两分钟却看不出在等什么，是之前最难查的一类卡顿。
 * 这里也用动词表里的说法，不把协议名（tavern_api_list）直接甩给用户。
 */
export function toolCallLine(name, running, elapsedMs) {
    const base = (running ? '正在运行 ' : '已运行 ') + toolDisplayName(name);
    if (!running) return base;
    const ms = Number(elapsedMs);
    if (!Number.isFinite(ms) || ms < 1000) return base;
    return base + ' · 已 ' + formatFoldDuration(ms);
}

/**
 * 连续折叠标题：只数工具，按类汇总。
 * 一类：`3 次读取`；多类：`读取 2 · 搜索 1 · 替换 1`
 */
export function toolGroupFoldTitle(names) {
    const counts = new Map();
    (names || []).forEach((name) => {
        const cat = toolCategory(name);
        counts.set(cat, (counts.get(cat) || 0) + 1);
    });
    const entries = [];
    CATEGORY_ORDER.forEach((cat) => {
        const n = counts.get(cat);
        if (n) {
            entries.push([cat, n]);
            counts.delete(cat);
        }
    });
    counts.forEach((n, cat) => {
        if (n) entries.push([cat, n]);
    });
    if (!entries.length) return '工具';
    if (entries.length === 1) return entries[0][1] + ' 次' + entries[0][0];
    return entries.map(([cat, n]) => cat + ' ' + n).join(' · ');
}

/** 思考 / 过程共用：`12秒` 或 `1分05秒`。未计时返回空。 */
export function formatFoldDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const totalSec = Math.max(1, Math.round(n / 1000));
    if (totalSec < 60) return totalSec + '秒';
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return m + '分' + String(s).padStart(2, '0') + '秒';
}

export function processFoldTitle(durationMs) {
    const label = formatFoldDuration(durationMs);
    return label ? ('过程 · ' + label) : '过程';
}

/** 改动卡两级文字：中性动词只出现一次作标题，搜索/读取是次要信息。行内只写目标名。 */
export function changesCardHeading({ draft, n, searches, reads }) {
    return {
        title: (draft ? '正在编辑 ' : '已编辑 ') + n + ' 处',
        meta: [searches ? '搜索 ' + searches : '', reads ? '读取 ' + reads : ''].filter(Boolean).join(' · '),
    };
}

export function changesCardTitle({ pending, draft, n, searches, reads, pendingCount }) {
    const parts = changesCardHeading({ draft: draft || pending, n, searches, reads });
    let label = parts.title + (parts.meta ? ' · ' + parts.meta : '');
    // 有待确认的写入时把话说死：只写"正在编辑"会让人以为还在跑，不知道在等自己点确认。
    if (pending) {
        label += ' · 待确认' + (pendingCount > 0 ? ' ' + pendingCount + ' 项' : '')
            + '（点击下方「应用」或「丢弃」）';
    }
    return label;
}
