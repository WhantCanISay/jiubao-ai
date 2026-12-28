/**
 * 插件设置体积闸（防回归）。
 *
 * 为什么需要这一道：
 * 酒馆的设置文件（`data/default-user/settings.json`）里，每个扩展占一段 `extensionSettings[名字]`。
 * 酒馆**每次保存设置都是把整个文件重新序列化一遍再写盘**，所以插件这一段只要长胖，
 * 代价不是"多占几 KB 磁盘"，而是**每一次保存都多一次全量序列化**。2026-10-03 的真机崩溃
 * （`Allocation failed - JavaScript heap out of memory`）就是这么来的：
 * 单个字段 `accountSyncLastLocalBackup` 被写成了 70.13MB（= 整个设置文件的 90%），
 * 而滚动进度每 500ms 就触发一次保存 → 服务器堆 4.0GB 打满、崩溃。
 *
 * 结论（也是这一道闸要守住的不变式）：
 *   **设置里只能放小配置。凡是会随对话数 / 文件数 / 楼层数增长的，一律不放设置。**
 * 备份、快照、冲突正文、整工作区副本这类东西进 IndexedDB 或工作区文件，设置里最多留一个指针。
 *
 * 本模块**不依赖任何别的模块**（尤其不依赖 persist.js / state.js）：
 *   - 它要被 saveSettings / loadSettings 调用，而那两个地方是启动最早期、最容易踩依赖环的地方；
 *   - 它也要能被测试台单独 import 出来量体积。
 * 所以它只做一件事：**量一个对象的 JSON 体积，按顶层键拆开，超阈值就报告**。
 */

/** 插件设置序列化后的**总体**上限。超过就告警。 */
export const SETTINGS_BUDGET_BYTES = 256 * 1024;      // 256 KB
/** 单个顶层字段的**上限**。超过就点名告警（即使总体还没超）。 */
export const SETTINGS_FIELD_BUDGET_BYTES = 32 * 1024; // 32 KB

function byteLen(s) {
    // 按 JSON 文本的 UTF-8 字节数统计；代理对（如 emoji）占 4 字节，不能按两个码元算 6 字节。
    // 孤立代理码元按 UTF-8 replacement character 计 3 字节（现代 JSON.stringify 会先转义它）。
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
            n += 4;
            i += 1;
        } else n += 3;
    }
    return n;
}

function sizeOf(value) {
    if (value === undefined) return 0;
    try {
        const s = JSON.stringify(value);
        return s === undefined ? 0 : byteLen(s);
    } catch {
        // 循环引用 / BigInt 这类不能序列化的东西：如实报 -1，绝不让体检本身抛错
        return -1;
    }
}

/**
 * 只清点、不拦截：按顶层键把插件设置量一遍。
 *
 * @param {object} settings  要量的对象（生产路径传的就是 OFAI.settings）
 * @param {{totalBudget?:number, fieldBudget?:number}} [opts]
 * @returns {{total:number, budget:number, fieldBudget:number, over:boolean, worst:{key:string,bytes:number}|null, fields:Array<{key:string,bytes:number,over:boolean}>, unmeasurable:string[]}}
 */
export function auditSettingsVolume(settings, opts = {}) {
    const budget = Number(opts.totalBudget) > 0 ? Number(opts.totalBudget) : SETTINGS_BUDGET_BYTES;
    const fieldBudget = Number(opts.fieldBudget) > 0 ? Number(opts.fieldBudget) : SETTINGS_FIELD_BUDGET_BYTES;
    const src = (settings && typeof settings === 'object') ? settings : {};

    const keys = Object.keys(src);
    // 第一轮：每个键各自序列化一次拿准确值。键的数量是固定的几十个（不是随数据增长的量），
    // 所以这一步的开销是"设置里所有内容各序列化一次"，和酒馆保存时做的事同阶 —— 不会额外放大。
    const fields = [];
    const unmeasurable = [];
    for (const key of keys) {
        const bytes = sizeOf(src[key]);
        if (bytes < 0) { unmeasurable.push(key); continue; }
        fields.push({ key, bytes, over: bytes > fieldBudget });
    }
    // 第二轮：整对象序列化一次拿总体值（含键名、括号、逗号）。
    const total = sizeOf(src);
    fields.sort((a, b) => b.bytes - a.bytes || (a.key < b.key ? -1 : 1));
    const worst = fields.length ? { key: fields[0].key, bytes: fields[0].bytes } : null;
    return {
        total,
        budget,
        fieldBudget,
        over: total < 0 ? true : (total > budget || fields.some((f) => f.over)),
        worst,
        fields,
        unmeasurable,
    };
}

/** 一行给人看的说法（日志 / 状态栏 / 报告共用，避免三处各写一套措辞）。 */
export function formatVolume(r) {
    if (!r) return '未能测量设置数据大小';
    const kb = (n) => (n / 1024).toFixed(1) + 'KB';
    const fieldBudget = r.fieldBudget || SETTINGS_FIELD_BUDGET_BYTES;
    const head = '插件设置总大小 ' + (r.total < 0 ? '序列化失败，未能计算大小' : kb(r.total))
        + '（总大小告警阈值 ' + kb(r.budget) + '；单字段告警阈值 ' + kb(fieldBudget) + '）';
    const notice = '此检查仅记录告警，不会阻止保存或生成。';
    if (!r.over) return head + '，均在阈值内。' + notice;
    const over = r.fields.filter((f) => f.over).map((f) => f.key + '=' + kb(f.bytes));
    const reasons = [];
    if (r.total < 0) reasons.push('有值无法序列化为 JSON，并非大小超限');
    else if (r.total > r.budget) reasons.push('设置总大小超过告警阈值');
    else reasons.push('设置总大小未超过告警阈值');
    if (over.length) reasons.push('单字段超过 ' + kb(fieldBudget) + '：' + over.join('、'));
    const biggest = r.worst ? ('最大的字段为 ' + r.worst.key + '（' + kb(r.worst.bytes) + '）。') : '';
    return head + '，' + reasons.join('；') + '。' + biggest + notice
        + '设置只适合存放小型配置；持续增长的内容应存入 IndexedDB 或工作区文件，设置中只保留引用。';
}

// ── 体检结果缓存 ──────────────────────────────────────────────────────────
// 给测试台和界面读"最近一次保存前是什么情况"。它本身只是几十个数字，不占地方。
const state = {
    at: 0,
    context: '',
    total: -1,
    budget: SETTINGS_BUDGET_BYTES,
    fieldBudget: SETTINGS_FIELD_BUDGET_BYTES,
    over: false,
    worst: null,
    fields: [],
    unmeasurable: [],
    warnings: 0,
    previousTotal: -1,
    delta: 0,
};

/**
 * 清点并更新缓存。**只量、不拦、不打日志**（打日志是调用方的事，
 * 因为只有调用方知道用哪种通道说话：控制台、插件日志面板、还是状态栏）。
 * @returns {{total:number, over:boolean, worst:object|null, report:object, delta:number, warnings:number}}
 */
export function noteSettingsVolume(settings, opts = {}) {
    const report = auditSettingsVolume(settings, opts);
    state.at = Date.now();
    state.context = String(opts.context || '');
    state.previousTotal = state.total;
    state.total = report.total;
    state.budget = report.budget;
    state.fieldBudget = report.fieldBudget;
    state.over = report.over;
    state.worst = report.worst;
    state.fields = report.fields;
    state.unmeasurable = report.unmeasurable;
    if (report.over) state.warnings += 1;
    state.delta = (state.previousTotal >= 0 && report.total >= 0) ? (report.total - state.previousTotal) : 0;
    return {
        total: report.total,
        over: report.over,
        worst: report.worst,
        report,
        delta: state.delta,
        warnings: state.warnings,
    };
}

/** 最近一次体检结果（只读副本，测试台/界面用）。 */
export function settingsVolumeState() {
    return {
        ...state,
        fields: state.fields.map((f) => ({ ...f })),
        worst: state.worst ? { ...state.worst } : null,
        unmeasurable: state.unmeasurable.slice(),
    };
}

/**
 * 保存设置**之前**的那道闸：量一遍、更新缓存，并把该说的话说出来。
 *
 * @param {object} settings
 * @param {{context?:string, warn?:(text:string, detail?:string)=>void}} [opts]
 *        warn 由调用方注入（persist.js 传的是插件的 addLog），本模块不 import 任何模块。
 * @returns {boolean} true = 体积在阈值内；false = 超了（**不阻止保存**：
 *          保存被挡掉会造成"改了设置却丢了"，比多一次序列化更糟。这里只负责让它可见 + 可断言）
 */
export function guardSettingsBeforeSave(settings, opts = {}) {
    // 测试台反向对照（生产永不设置）：装回"这道闸根本不存在"的旧行为 ——
    // 体积再大也不量、不记缓存、不告警。用来证明"超阈值必须有一条点名最大字段的告警"
    // 这条断言真的在盯（开了它，相关断言必须 FAIL）。
    if (globalThis.__ofaiBreak && globalThis.__ofaiBreak.noVolumeGate) {
        return true;
    }
    const r = noteSettingsVolume(settings, opts);
    if (r.over && typeof opts.warn === 'function') {
        try { opts.warn(formatVolume(r.report), '设置数据大小超过告警阈值'); } catch { /* 日志写不上不能挡住保存 */ }
    }
    return !r.over;
}

/** 仅供测试台：把体检缓存清回出厂状态（不然同一个页面里第二轮会读到上一轮的计数）。 */
export function resetSettingsVolumeForTest() {
    state.at = 0;
    state.context = '';
    state.total = -1;
    state.budget = SETTINGS_BUDGET_BYTES;
    state.fieldBudget = SETTINGS_FIELD_BUDGET_BYTES;
    state.over = false;
    state.worst = null;
    state.fields = [];
    state.unmeasurable = [];
    state.warnings = 0;
    state.previousTotal = -1;
    state.delta = 0;
}

// ── 设置"退化"闸：挡住"把用户设置写成默认值"这类事故 ──────────────────────
//
// 2026-11-21 真机事故：有一轮页面（探针开的无痕上下文）在设置袋还没到手的时候
// 先把内存里的默认值写回了 `extensionSettings['outfield-ai']`，用户那边的
// 推荐子 agent、主题、暗色、并发数、工作区上限、上下文裁剪全被换成了出厂值。
// 体积闸**看不见**这件事（默认值的体积和真设置只差几 KB），所以要单独量"语义"。
//
// 判据：身份字段（主题 / 主预设 / 子预设）、推荐 agent、搜索源、脚本运行时、
// 字段总数、工作区上限。只要其中若干项"从有到无"，就不许写盘。
const IDENTITY_FIELDS = ['themeMode', 'mainApiPreset', 'workerLlmPreset'];
let baseline = null;

function regressionSnapshot(s) {
    if (!s || typeof s !== 'object') return null;
    const ident = {};
    for (const k of IDENTITY_FIELDS) ident[k] = typeof s[k] === 'string' ? s[k] : '';
    return {
        fieldCount: Object.keys(s).length,
        identity: ident,
        agents: Array.isArray(s.recommendedAgents) ? s.recommendedAgents.length : 0,
        providers: Array.isArray(s.searchProviders) ? s.searchProviders.length : 0,
        runtimes: Array.isArray(s.scriptRuntimes) ? s.scriptRuntimes.length : 0,
        wsLimit: Number(s.maxWorkspaceBytes || 0) || 0,
    };
}

/** 记下"这次**真正读到的**设置"，当作后面所有保存的对照基线。
 *  只在 loadSettings() 确实从设置袋/本机备份里拿到东西时调用；拿不到就别调（宁可不设基线）。 */
export function noteSettingsBaseline(settings) {
    baseline = regressionSnapshot(settings);
    return baseline;
}

/** 仅供测试台 / 事故复盘：读当前基线。 */
export function settingsBaselineSnapshot() {
    return baseline ? JSON.parse(JSON.stringify(baseline)) : null;
}

/** 仅供测试台：清掉基线。 */
export function resetSettingsBaselineForTest() {
    baseline = null;
}

/**
 * 保存设置**之前**的第二道闸：这次要写的东西，是不是把用户设置"退化成默认值"了。
 *
 * @param {object} settings 即将写盘的对象
 * @param {{allowReset?:boolean}} [opts] allowReset = 用户自己点了「恢复默认」
 * @returns {{blocked:boolean, reasons:string[]}}
 */
export function guardSettingsRegression(settings, opts = {}) {
    // 测试台反向对照（生产永不设置）
    if (globalThis.__ofaiBreak && globalThis.__ofaiBreak.noRegressionGate) return { blocked: false, reasons: [] };
    if (opts.allowReset) return { blocked: false, reasons: [] };
    if (!baseline) return { blocked: false, reasons: [] };
    const now = regressionSnapshot(settings);
    if (!now) return { blocked: false, reasons: [] };

    const reasons = [];
    if (baseline.agents > 0 && now.agents === 0) {
        reasons.push('推荐子 Agent 从 ' + baseline.agents + ' 条减至 0 条');
    }
    if (baseline.providers > 0 && now.providers < baseline.providers) {
        reasons.push('搜索源从 ' + baseline.providers + ' 个变成 ' + now.providers + ' 个');
    }
    const identLost = IDENTITY_FIELDS.filter((k) => baseline.identity[k] && !now.identity[k]);
    if (identLost.length >= 2) {
        reasons.push('主题和预设相关项同时被清空（' + identLost.join('、') + '）');
    }
    if (baseline.wsLimit > 0 && now.wsLimit > 0 && now.wsLimit < baseline.wsLimit / 4) {
        reasons.push('工作区上限从 ' + Math.round(baseline.wsLimit / 1048576) + 'MB 降到 ' + Math.round(now.wsLimit / 1048576) + 'MB');
    }
    if (now.fieldCount + 8 <= baseline.fieldCount) {
        reasons.push('设置项从 ' + baseline.fieldCount + ' 个减至 ' + now.fieldCount + ' 个');
    }

    // 单项强信号（推荐 agent 归零）已经足够拦；其余情况要两条以上才拦，免得误伤正常删减
    const strong = baseline.agents > 0 && now.agents === 0;
    const blocked = strong || reasons.length >= 2;
    return { blocked, reasons };
}

// ── 老存档里"大块内容"的降级 ─────────────────────────────────────────────
// 老版本把**整份工作区 + 全部对话副本**写进过：
//   accountSyncLastLocalBackup = { at, workspaces:[...], conversations:[...], fileCount }
// 真机实测这一个字段 70.13MB。它在**全库没有任何读取点**（只有写入点），所以：
//   ① 新代码不再写它（见 account-sync.js）；
//   ② 读到老存档时把大块内容摘掉、只留一个极小指针 —— 指针里**不保留**任何正文，
//      因为按插件现在的代码，这份副本谁都不读；把它搬进内存再搬到别处，正是崩溃现场被放大的方式。
// 还留着的小字段（冲突索引 sessionConflicts / conflictDir）原样保留：它们本来就只有几百字节。
export const LEGACY_HEAVY_KEYS = ['accountSyncLastLocalBackup'];
// 老存档的降级用**更严**的线：这几个字段按设计就该只有几十字节，超过 1KB 就说明是老版本写坏的。
export const LEGACY_HEAVY_BUDGET_BYTES = 1024;

/** 一个字段算不算"大块内容"：序列化超过单项阈值就算。 */
export function isHeavyValue(value, fieldBudget = SETTINGS_FIELD_BUDGET_BYTES) {
    const b = sizeOf(value);
    return b >= 0 && b > fieldBudget;
}

/**
 * 就地降级老存档里的重字段。**永不抛错**（它跑在 loadSettings 的最早期，
 * 老存档是用户的既有事实，插件必须能洗完继续用）。
 * @returns {{key:string, bytes:number, kept:string[]}[]} 这次摘掉了什么（给日志/测试台）
 */
export function degradeLegacyHeavyFields(settings) {
    const out = [];
    if (!settings || typeof settings !== 'object') return out;
    // 测试台反向对照（生产永不设置）：装回"发现大块内容也不管"的旧行为。
    // 用来证明"老存档被洗干净"这条断言**真的在盯**（把这个开关打开，体积闸必须报超阈值）。
    if (globalThis.__ofaiBreak && globalThis.__ofaiBreak.legacyKeep) return out;
    for (const key of LEGACY_HEAVY_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(settings, key)) continue;
        const value = settings[key];
        if (!isHeavyValue(value, LEGACY_HEAVY_BUDGET_BYTES)) continue;
        const bytes = sizeOf(value);
        const kept = [];
        const pointer = {
            movedOut: true,
            movedAt: Number(value && value.at) || 0,
            movedBytes: bytes,
            note: '旧版会在设置中保存整个工作区和全部对话的副本（实测最大为 70.13MB）。'
                + '插件已无读取这些副本的代码，因此设置中只保留引用，不再保存正文。 '
                + '每次保存都会重写整个设置文件。正文数据过大可能使酒馆服务器过载。',
        };
        // 小字段（冲突索引/目录）留着：几个字节到几百字节，而且侧栏/日志会引用。
        if (value && typeof value === 'object') {
            for (const sub of ['sessionConflicts', 'conflictDir']) {
                if (value[sub] == null) continue;
                if (isHeavyValue(value[sub])) continue;
                pointer[sub] = value[sub];
                kept.push(sub);
            }
        }
        settings[key] = pointer;
        out.push({ key, bytes, kept, kind: 'legacyHeavy' });
    }
    return out;
}

// ── 推荐子agent 行里那份"连接快照"的清洗 ─────────────────────────────────
// 老版本每一行都存了一份 `snapshot` = `resolveWorkerApiSnapshot()` 的返回，也就是**酒馆那坨
// 完整 API 设置对象**。它是典型的"随用户操作增长"的东西：每加一行就多一份完整拷贝，而设置文件
// 是酒馆**每次保存都全量重写**的地方，还会跟着账号同步走到服务器上。
// 真机实测：单这一项把 `recommendedAgents` 顶到 35.7KB（总量 39.6KB / 上限 256KB）——
// 离总上限还远，但撞的是**单项**阈值（32KB），而且它本来就不该在设置里。
//
// 新代码不再写它（见 recommended-agents.js）。这个函数负责把**老存档里已经有的**摘掉：
//   · 只删 `snapshot` 这一个键，同一行别的字段**一个都不动**（用户填的 model / url /
//     标签 / 备注 / 角色提示必须原样留着 —— 它们才是这一行真正的内容）；
//   · **永不抛错**：它跑在 loadSettings 的最早期，老存档是用户的既有事实。
//
// @returns {{key:string, bytes:number, id:string, kind:string}[]} 这次摘掉了什么（给日志/测试台）
export function stripRecommendedAgentSnapshots(settings) {
    const out = [];
    if (!settings || typeof settings !== 'object') return out;
    // 反向控制 `__ofaiKeepSnapshot`（`?break=keepsnapshot`，**只有测试台会设置**，生产永不设置）：
    // 这一档要装回"快照就存在设置里"的旧世界，所以清洗也得一起停 —— 否则反向档里老数据会被
    // 洗干净，那几条断言就红不出来了（反向控制必须真能撬动它声称撬动的那件事）。
    if (globalThis.__ofaiKeepSnapshot === true) return out;
    const list = Array.isArray(settings.recommendedAgents) ? settings.recommendedAgents : null;
    if (!list) return out;
    for (const row of list) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        if (!Object.prototype.hasOwnProperty.call(row, 'snapshot')) continue;
        const bytes = sizeOf(row.snapshot);
        delete row.snapshot;
        out.push({ key: 'recommendedAgents[].snapshot', bytes, id: String(row.id || ''), kind: 'agentSnapshot' });
    }
    return out;
}
