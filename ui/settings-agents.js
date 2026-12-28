/**
 * 设置面板里的两块新东西：**推荐子agent** 和 **协作偏好**。
 *
 * 单独一个模块而不是继续往 settings.js 里堆：那个文件已经一千两百行、管着十几个互不相干的
 * 设置项；这两块有自己的数据形状（一张名单、一个工作区文件）和两个会真的发请求的按钮，
 * 混在一起以后谁都改不动。settings.js 只负责把它们 append 上去。
 *
 * 界面上的一条硬约束（用户点名）：标签输入框**必须自定样式**，不许借用酒馆原生类名。
 * 见 ui/chips.js 顶部那段说明。
 */
import { OFAI, toast } from '../src/state.js';
import { saveSettings } from '../src/persist.js';
import { showConfirm } from './dom.js';
import { createChipInput } from './chips.js';
import { iconSvg } from './icons.js';
import { listConnectionProfileOptions, listWorkerCompletionPresetOptions } from '../src/env.js';
import {
    MAX_AGENTS, MAX_TAGS, agentRosterLine, normalizeRecommendedAgents,
    recommendedAgents,
} from '../src/recommended-agents.js';
import { agentConnectionSnapshot, agentFromProfile, fetchModelList, testAgentCall, urlForSnapshot } from '../src/agent-probe.js';
import { ejsAvailable } from '../src/ejs-support.js';
import {
    COLLAB_FILE_SEED, refreshCollabPreference, writeCollabPreference,
} from '../src/collab-preference.js';

/**
 * `showConfirm` 是**回调式**的（`showConfirm(msg, cb)`），不是 Promise。
 * 这里包一层，因为下面几个动作都是"问了之后接着 await 干活"，回调里套 async 会很难读。
 * 包一层也是唯一能保证"用户点遮罩关掉 = 取消"的地方 —— 回调只会在确认时被调到。
 */
function confirmAsync(message) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        try {
            showConfirm(message, () => done(true));
        } catch { done(false); return; }
        // showConfirm 的"取消/点遮罩"路径不会回调 → 用 MutationObserver 看那个框还在不在。
        // 不能靠 setTimeout 猜时间，也不能不处理：不处理的话 await 会永远挂着，按钮永久禁用。
        const modalId = 'ofai-confirm-modal';
        const obs = new MutationObserver(() => {
            if (!document.getElementById(modalId)) { obs.disconnect(); done(false); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
    });
}

/** 与 settings.js 里那个同名同形状（同一个 CSS 类），这里不为了一个 div 去跨模块导出。 */
function toggleEl(active) {
    const el = document.createElement('div');
    el.className = 'ofai-setting-toggle' + (active ? ' active' : '');
    return el;
}

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

function field(labelText, badgeText) {
    const wrap = el('div', 'ofai-ra-field');
    if (labelText) {
        const line = el('div', 'ofai-ra-label', labelText);
        // 第二参不再是默认常显的一整句解释，而是贴在字段名旁的小语义标。
        // 例：仅本卡 / 防截断 / 可选。解释用占位示例或操作本身来示范。
        if (badgeText) line.appendChild(el('span', 'ofai-ra-flag', badgeText));
        wrap.appendChild(line);
    }
    return wrap;
}

/**
 * 字段名下面那行小字「已启用 EJS」——**只在那个扩展真的在**的时候才建出来。
 *
 * 为什么不能无条件显示：那一行是给用户看的状态（"你在这里写的 `<% %>` 会被求值"）。
 * 没装「提示词模板」的时候显示它，等于告诉用户一件不成立的事 —— 他照着写 EJS，
 * 结果按原文发出去了。所以判据就是 ejsAvailable() 本身，没有第二套开关。
 *
 * 为什么是"建/不建"而不是"显示/隐藏"：省得留一个恒隐的节点让以后的测试去断言它。
 */
function ejsBadgeInto(labelBox) {
    if (!labelBox || !ejsAvailable()) return;
    labelBox.appendChild(el('div', 'ofai-ejs-on', '已启用 EJS'));
}

function textInput(value, placeholder, onInput) {
    const i = document.createElement('input');
    i.type = 'text';
    i.className = 'ofai-ra-input';
    i.value = value == null ? '' : String(value);
    if (placeholder) i.placeholder = placeholder;
    i.oninput = () => onInput(i.value);
    return i;
}

/** 给 native 分支里的 `<input list=…>` 发号用（原生 datalist 要一个页面内唯一的 id）。 */
let pickSeq = 0;

/**
 * 模型名那一栏：**自定义**下拉（不是浏览器原生 datalist）。
 *
 * 为什么不用 `<input list>` + `<datalist>`：那层下拉是**浏览器自己画的** —— 白底、系统字体、
 * 系统圆角，既不受我们控制，也不跟随 ofai-light / ofai-dark 切换（用户截图里那块白框就是它）。
 * 做法照 ui/chips.js 那个候选面板：一个绝对定位的 div + 自己画的条目。
 *
 * 交互（刻意与 chips 对齐 —— 用户已经会那一套，不发明新手势）：
 *   · 获得焦点 / 点一下：已经有候选就展开；**没取过候选就什么都不弹**（空面板比不弹更让人困惑）
 *   · 打字：按子串过滤（大小写不敏感）。**框里的字永远是用户自己打的字** ——
 *     候选只是建议，不是必须从里面选，所以过滤只换候选、绝不回写输入框
 *   · 点条目：填进输入框并收起
 *   · 失焦：收起；Esc：收起
 *
 * @param {{value?: string, placeholder?: string, onInput?: (v: string) => void}} opts
 */
function createPickInput({ value, placeholder, onInput } = {}) {
    const root = el('div', 'ofai-pick');
    const fireInput = (v) => { if (typeof onInput === 'function') onInput(v); };

    // 反向控制 `__ofaiPickNative`（**只有测试台会设置**，生产永不设置）：
    // 退回 `<input list>` + `<datalist>` 的旧做法，把那个浏览器画的白框装回来 ——
    // 用来证明"模型名那栏是自定义下拉、且页面上没有原生 datalist"那组断言真的在盯。
    if (globalThis.__ofaiPickNative === true) {
        const nativeInput = document.createElement('input');
        nativeInput.type = 'text';
        nativeInput.className = 'ofai-pick-input';
        if (placeholder) nativeInput.placeholder = placeholder;
        nativeInput.value = value == null ? '' : String(value);
        nativeInput.oninput = () => fireInput(nativeInput.value);
        const listId = 'ofai-ra-models-' + (++pickSeq);
        nativeInput.setAttribute('list', listId);
        const datalist = document.createElement('datalist');
        datalist.id = listId;
        root.appendChild(nativeInput);
        root.appendChild(datalist);
        return {
            root,
            input: nativeInput,
            setCandidates(models) {
                datalist.textContent = '';
                (Array.isArray(models) ? models : []).forEach((m) => {
                    const o = document.createElement('option');
                    o.value = m;
                    datalist.appendChild(o);
                });
            },
            // 原生那层由浏览器自己弹，我们既不展开也不该假装展开了 —— 空实现就是它的真实行为。
            expand() {},
        };
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ofai-pick-input';
    if (placeholder) input.placeholder = placeholder;
    input.value = value == null ? '' : String(value);
    const pop = el('div', 'ofai-pick-pop');
    pop.style.display = 'none';
    /** 这张卡**自己的**候选（点「连接」取回来的那批）。空数组 = 从没取过。 */
    let candidates = [];

    const hide = () => { pop.style.display = 'none'; };
    const isOpen = () => pop.style.display !== 'none';

    /** 画一批候选。空列表直接收起 —— 不留一个空白框在那儿。 */
    function paint(list) {
        pop.textContent = '';
        if (!list.length) { hide(); return; }
        list.forEach((m) => {
            const item = el('button', 'ofai-pick-item', m);
            item.type = 'button';
            // ⚠️ 必须用 mousedown 而不是 click：输入框的 blur 在 click **之前**触发，
            // 失焦里收起面板之后这个条目就不再是"可见元素"，click 便永远收不到
            // （chips.js 的候选条目踩的是同一个坑，那边也这么写的）。
            item.onmousedown = (ev) => {
                ev.preventDefault();   // 别让条目抢走焦点：抢了就是 blur → 收起 → 顺序乱
                input.value = m;
                fireInput(m);
                hide();
            };
            pop.appendChild(item);
        });
        pop.style.display = '';
    }

    /**
     * 打字时的候选。**只过滤候选，不碰输入框的值** ——
     * 用户手打的名字哪怕一个候选都不沾，也得原样留在框里（候选是建议，不是白名单）。
     */
    function showFiltered() {
        const q = String(input.value || '').trim().toLowerCase();
        if (!q) { paint(candidates); return; }
        paint(candidates.filter((m) => m.toLowerCase().includes(q)));
    }

    input.oninput = () => {
        fireInput(input.value);
        showFiltered();
    };
    // 获得焦点 = 想挑一个 ⇒ 给完整候选（此刻框里那串字是上次留下的，不该拿它当过滤条件）。
    input.onfocus = () => { paint(candidates); };
    // 点一下也展开，但**只在收起时**：面板已经开着（正在按子串过滤）时再点不该把过滤重置掉。
    input.onclick = () => { if (!isOpen()) paint(candidates); };
    input.onblur = () => { hide(); };
    input.onkeydown = (e) => {
        if (e.key === 'Escape') hide();
    };

    root.appendChild(input);
    root.appendChild(pop);
    return {
        root,
        input,
        /** 换一批候选（「连接」取回模型名之后调它）。去重、去空白，非字符串一律丢。 */
        setCandidates(models) {
            candidates = [...new Set((Array.isArray(models) ? models : [])
                .map((m) => String(m == null ? '' : m).trim())
                .filter(Boolean))];
        },
        /** 有候选就展开：刚取回来的那批直接摆给用户看，不用他再点一下。 */
        expand() { paint(candidates); },
    };
}

function selectEl(options, current, fallbackLabel) {
    const s = document.createElement('select');
    s.className = 'ofai-ra-select';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = fallbackLabel;
    s.appendChild(blank);
    const seen = new Set(['']);
    options.forEach((o) => {
        const v = o.value == null ? '' : String(o.value);
        if (seen.has(v)) return;
        seen.add(v);
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = o.label || v;
        s.appendChild(opt);
    });
    const cur = current == null ? '' : String(current);
    if (cur && !seen.has(cur)) {
        const extra = document.createElement('option');
        extra.value = cur;
        extra.textContent = cur + '（已从列表移除）';
        s.appendChild(extra);
    }
    s.value = cur;
    if (s.selectedIndex < 0) s.value = '';
    return s;
}

function button(text, cls) {
    const b = el('button', 'ofai-ra-btn' + (cls ? ' ' + cls : ''), text);
    b.type = 'button';
    return b;
}

function setStatus(node, text, kind) {
    node.textContent = text || '';
    node.className = 'ofai-ra-status' + (kind ? ' ofai-ra-' + kind : '');
}

/** 写回名单并落盘。所有编辑都走这里，避免十处各写一次 saveSettings。 */
function commitAgents(list) {
    OFAI.settings.recommendedAgents = normalizeRecommendedAgents(list);
    saveSettings();
    return OFAI.settings.recommendedAgents;
}

/**
 * 卡片头上"来源"徽标该写什么字。
 *
 * 以前这里是 `'来源：' + agent.profileId` —— 那是一串 UUID，对用户来说又长又没信息量：
 * 认不出是哪个渠道，而且在窄屏上正是它把左边的名称输入框挤没了（见 styles.css 里
 * .ofai-ra-head 那段说明）。改成优先写**连接配置的可读名字** —— 用的就是"加载api预设为agent"
 * 那个下拉里的同一份名单（listConnectionProfileOptions 的 label），用户在下拉里认得它。
 * 查不到（配置被删了、或这行的来源本来就不是连接配置）才退回 id 的前 8 位 + 省略号：
 * 至少还能把几行区分开，又绝不会把整串 UUID 塞进徽标。
 */
function profileBadgeText(profileId) {
    const id = String(profileId == null ? '' : profileId).trim();
    if (!id) return '来源：当前 API 配置';
    // 反向控制 `__ofaiRawProfileBadge`（**只有测试台会设置**，生产永不设置）：
    // 装回"徽标直接写整串 profileId"的旧行为 —— 用来证明"徽标写的是可读名字"那几条断言真的在盯。
    if (globalThis.__ofaiRawProfileBadge === true) return '来源：' + id;
    let label = '';
    try {
        const hit = listConnectionProfileOptions().find((p) => p.value === id);
        label = hit ? String(hit.label || '') : '';
    } catch { label = ''; }
    if (label) return '来源：' + label;
    return '来源：' + (id.length > 8 ? id.slice(0, 8) + '…' : id);
}

/**
 * 候选池：**这个框可以挑的所有标签** = 名单里**每一行**的正面 + 负面的并集，
 * 每条候选还带上它自己的分色标记 `tone`（正面标签淡绿 / 负面标签淡红 / 两边都出现过 = 半红半绿）。
 *
 * ⚠️ 两边都必须收进来，这是用户点名的行为：负面框的候选里要有正面标签、正面框的候选里也要有
 * 负面标签（"别处用过的词点一下就能复用"）。谁已经加过谁就不再出现，那一步**只在**
 * ui/chips.js 的 freshPool() 里做（唯一的定义处），所以两个框看到的**集合完全一样** ——
 * 差别只在下面的顺序和每条候选的颜色。这一条很容易被后来的人"顺手优化"成只取一边（看着像是
 * "正面框当然只该给正面标签"），测试台 ⑩ 那几条对称性断言就是拦这个的。
 *
 * 顺序上**把自己这一类排在前面**：正面框先列正面标签、负面框先列负面标签。
 * 为什么非要管顺序：候选面板有高度上限（.ofai-chips-pop 的 max-height:160px，overflow:auto），
 * 排在后面的词不滚动就看不见。而**原来**那个并集是"逐行把正面、负面拼起来"的（正面天然在前），
 * 于是**负面框**的面板顶上永远是一大片正面标签，而**正面框**把自己那一行的正面标签滤掉之后，
 * 顶上剩下的是自己这一行的负面标签；用户看到的就是"负面框里全是正面标签、正面框里又没有正面
 * 标签"，两边像是各有一套池子（集合其实一模一样）。按"同类优先"排，两个框的观感就对称了：
 * 都是先看自己这一类（可复用的同类词），再看另一类。
 *
 * 反向控制 `__ofaiPosPoolOnly`（**只有测试台会设置**，生产永不设置）：只收正面标签，
 * 装出"池子只从一边取"的样子 —— 用来证明"两边候选都含全部用过的标签"那几条断言真的在盯。
 * 这一支只少收一边、别的什么都不动，所以它自己能干净地走完（反向控制不许自己抛错）。
 * 它走的是"只收正面"那条路，所以每条候选的 tone 都会算成 'pos' —— 颜色那几条断言在那一档
 * 另有自己的反面（`__ofaiChipOneTone`），不会因为这一档变红而互相混淆。
 *
 * @param {'pos'|'neg'} side 这个框是哪一边（决定"同类优先"里谁在前）
 */
function candidateTags(side) {
    const pos = [];
    const neg = [];
    recommendedAgents().forEach((a) => {
        a.positiveTags.forEach((t) => { if (!pos.includes(t)) pos.push(t); });
        a.negativeTags.forEach((t) => { if (!neg.includes(t)) neg.push(t); });
    });
    if (globalThis.__ofaiPosPoolOnly === true) return pos.slice();
    const same = side === 'neg' ? neg : pos;
    const other = side === 'neg' ? pos : neg;
    const out = [];
    same.concat(other).forEach((t) => { if (!out.includes(t)) out.push(t); });
    // 分色在这里现算，而不是在 ui/chips.js 里再抄一份标签状态：要判断的正是"整张名单里
    // 这个词出现在哪几边"，而名单住在设置这一层、随时会被改（用户就在面板上打字）。
    // 抄一份出去，抄下来的那一刻就可能已经过期 —— 表现就是候选颜色和实际数据对不上。
    //   · 只在某些行的正面出现过   ⇒ 'pos'  （候选画淡绿）
    //   · 只在某些行的负面出现过   ⇒ 'neg'  （候选画淡红）
    //   · 正面、负面**都**出现过   ⇒ 'both' （候选画半红半绿）
    // 判据是"跨**所有行**"而不是"同一行里两边都有"：候选要回答的是"这个词在整份名单里算哪一类"，
    // "同一行两边都标"只是它的一个特例（那种情况下它当然也是 both）。
    return out.map((tag) => {
        const inPos = pos.includes(tag);
        const inNeg = neg.includes(tag);
        return { tag, tone: inPos && inNeg ? 'both' : (inPos ? 'pos' : (inNeg ? 'neg' : '')) };
    });
}

/**
 * 推荐子agent 那一整块。
 * 返回 { section, refresh }：refresh 在别处改了名单（比如协作偏好那块不需要）时重画。
 */
export function buildRecommendedAgentsSection() {
    const section = el('div', 'ofai-setting-section');
    section.appendChild(el('div', 'ofai-setting-section-title', '推荐子 Agent'));
    section.appendChild(el('div', 'ofai-setting-desc',
        '把常用接口存成卡片并写明优劣，派遣子 Agent 时会据此挑选。编辑卡片不改原接口设置。'));

    // ── 顶部：选一个连接配置 + 补全预设，按一下装成一条 ────────────────────────
    const build = el('div', 'ofai-setting-row');
    build.innerHTML = '<div><div class="ofai-setting-label">保存当前接口为卡片</div></div>';
    const pickWrap = el('div', 'ofai-ra-field');
    const profileSel = selectEl(listConnectionProfileOptions(), '', '当前 API 配置');
    const presetSel = selectEl(listWorkerCompletionPresetOptions(), '', '当前补全预设');
    const loadBtn = button('保存为卡片');
    pickWrap.appendChild(profileSel);
    pickWrap.appendChild(presetSel);
    pickWrap.appendChild(loadBtn);
    build.appendChild(pickWrap);
    section.appendChild(build);

    const cards = el('div', 'ofai-ra-cards');
    section.appendChild(cards);
    const emptyHint = el('div', 'ofai-ra-hint ofai-ra-empty', '暂无推荐子 Agent');
    section.appendChild(emptyHint);

    loadBtn.onclick = () => {
        const list = recommendedAgents();
        if (list.length >= MAX_AGENTS) {
            toast('warning', '最多 ' + MAX_AGENTS + ' 条推荐子 Agent');
            return;
        }
        const profileId = profileSel.value;
        const presetName = presetSel.value;
        const label = (profileSel.selectedOptions[0] && profileSel.selectedOptions[0].textContent) || '';
        const row = agentFromProfile(profileId, presetName, label.slice(0, 24));
        commitAgents([...list, row]);
        render();
    };

    function render() {
        const list = recommendedAgents();
        cards.textContent = '';
        emptyHint.style.display = list.length ? 'none' : '';
        list.forEach((agent, index) => cards.appendChild(buildCard(agent, index)));
    }

    function patch(index, patchObj) {
        const list = recommendedAgents();
        if (!list[index]) return;
        list[index] = { ...list[index], ...patchObj };
        commitAgents(list);
    }

    function buildCard(agent, index) {
        const card = el('div', 'ofai-ra-card');

        // ── 头：名字 + 来源徽标 ────────────────────────────────────────────────
        const head = el('div', 'ofai-ra-head');
        const nameWrap = el('div', 'ofai-ra-name');
        const nameInput = textInput(agent.name, '例如：代码审查', (v) => patch(index, { name: v }));
        nameWrap.appendChild(nameInput);
        head.appendChild(nameWrap);
        // 徽标写"可读的来源名"，不写 UUID（见 profileBadgeText）。
        const badge = el('span', 'ofai-ra-badge', profileBadgeText(agent.profileId));
        // 反向控制 `__ofaiBadgeOldHead`（**只有测试台会设置**，生产永不设置）：
        // 把这一行改回改动前的样子 —— 徽标不收缩、名称列 min-width:0、不许换行。
        // 走内联样式而不是加类名，是因为它必须**压过样式表**：反向档要忠实地装回旧的
        // flex 行为（徽标越长越挤名称框），而不是"看起来像旧的"。它自己不抛错、也不动别的行。
        if (globalThis.__ofaiBadgeOldHead === true) {
            head.style.flexWrap = 'nowrap';
            nameWrap.style.flex = '1 1 auto';
            nameWrap.style.minWidth = '0';
            badge.style.flex = '0 0 auto';
            badge.style.maxWidth = 'none';
            badge.style.overflow = 'visible';
            badge.style.textOverflow = 'clip';
            badge.style.whiteSpace = 'normal';
        }
        head.appendChild(badge);
        card.appendChild(head);

        const grid = el('div', 'ofai-ra-grid');

        // ── 地址 + 模型 ────────────────────────────────────────────────────────
        // 地址栏的措辞要说清"它显示的就是这份配置实际会用的地址"：非自定义来源自己没有地址时，
        // 这里显示的是该来源在酒馆里的内置上游地址（见 agent-probe.js 的 urlForSnapshot）。
        // 用户看得见才知道能不能改；改它就是把它当代理地址覆盖。
        const urlF = field('接口地址', '仅本卡');
        // 存下来的 url 是空、而这个来源有内置上游地址时，也把内置那个显示出来 ——
        // 不然"以前存下来的那些行"打开面板还是一片空，用户还以为这份配置没地址。
        // ⚠️ 这**只是显示**：没动过输入框就不往设置里写（render 不许有副作用）。
        // 而且它跟"存下来"在行为上等价：applyAgentUrl 对"空"和"正好等于内置地址"是同一种处理。
        //
        // ⚠️ 地址现在是**现解析**出来的（设置里不再存快照，见 recommended-agents.js）：
        // 按这一行的 profileId 取那份连接配置，再交给 urlForSnapshot。
        // 那个连接配置要是**已经不在了**（用户删了），就**如实说**，绝不拿"当前 API 配置"的地址顶上 ——
        // resolveWorkerApiSnapshot 对找不到的配置是静默退回实时的，照它显示的话，这一栏会写着
        // 另一份配置的地址，而用户以为那是这一行的（他会照着它改错东西）。
        const conn = agentConnectionSnapshot(agent);
        const shownUrl = agent.url || (conn.snapshot ? urlForSnapshot(conn.snapshot) : '');
        urlF.appendChild(textInput(shownUrl, 'http://…/v1', (v) => patch(index, { url: v })));
        if (conn.missing) {
            // 这一句要说清"现在这一栏里那串字是哪来的"，两种情况完全不同：
            //   · 你自己填过地址 ⇒ 留着你填的（那还是你的东西，不该因为来源没了就被抹掉）；
            //   · 没填过 ⇒ 空的，**不**拿当前那份配置的地址顶上。
            urlF.appendChild(el('div', 'ofai-ra-warn', conn.message
                + (agent.url ? '保留了之前为这张卡片填写的地址。' : '没有可用的默认地址，地址栏暂时留空。')));
        }
        grid.appendChild(urlF);

        const modelF = field('模型名');
        const modelPick = createPickInput({
            value: agent.model,
            placeholder: 'model-name',
            onInput: (v) => patch(index, { model: v }),
        });
        modelF.appendChild(modelPick.root);
        grid.appendChild(modelF);

        const presetF = field('补全预设');
        const presetPick = selectEl(listWorkerCompletionPresetOptions(), agent.llmPresetName, '（不指定）');
        presetPick.onchange = () => patch(index, { llmPresetName: presetPick.value });
        presetF.appendChild(presetPick);
        grid.appendChild(presetF);

        // 最大上下文：这张卡片自己的窗口，留空 = 跟随设置里那份接口 / 全局默认。
        // 说明里要带上"填错会怎样"：填小了压得早（多花一次摘要钱），填大了不压（撞超窗）。
        const ctxF = field('上下文窗口');
        const ctxInput = document.createElement('input');
        ctxInput.className = 'ofai-setting-input';
        ctxInput.type = 'number';
        ctxInput.min = '0';
        ctxInput.max = '10000000';
        ctxInput.step = '1000';
        ctxInput.placeholder = '跟随全局';
        ctxInput.value = agent.contextTokens ? String(agent.contextTokens) : '';
        ctxInput.onchange = () => {
            const n = Math.max(0, Math.min(10000000, Math.floor(Number(ctxInput.value) || 0)));
            ctxInput.value = n ? String(n) : '';
            patch(index, { contextTokens: n });
        };
        ctxF.appendChild(ctxInput);
        grid.appendChild(ctxF);

        // 说明文字只写用户能感觉到的两件事：**会不会被截断**、**途中看不看得到进度**。
        // 不要写"丢用量"这类内部概念 —— 那是我第一次写的时候犯的错：把服务端返回的 token 计数
        // 当成用户会关心的东西，用户根本不知道那是什么，也不会因为它去开这个开关。
        const nsF = field('强制非流式', '防截断');
        const nsTog = toggleEl(!!agent.forceNonStream);
        nsTog.onclick = () => {
            nsTog.classList.toggle('active');
            patch(index, { forceNonStream: nsTog.classList.contains('active') });
        };
        nsF.appendChild(nsTog);
        grid.appendChild(nsF);

        // ── 正面 / 负面标签（芯片输入）────────────────────────────────────────
        // ⚠️ 分色**不在芯片上**，在**候选条目**上（样式见 ui/styles.css 的 ofai-chips-sug-*）：
        // 用户在候选里挑词的时候才需要"这个词是正面还是负面"这个信息，已经加成芯片的标签
        // 本来就躺在标明了自己是哪一边的框里，再给它上色只会让两个框的颜色互相打架
        // （同一个词两边都可能出现，那样两个框里就会各画一个别的颜色）。
        // 所以这里一个 tone / 冲突参数都不往下传 —— 芯片一律是同一块中性底色。
        // 卡片默认要能一屏看完：标签 / 角色提示 / 备注 三块是"偶尔改"的，
        // 收进 <details>，默认收起（见 styles.css 的 .ofai-ra-more）。
        const more = document.createElement('details');
        more.className = 'ofai-ra-more ofai-ra-wide';
        const moreSum = document.createElement('summary');
        moreSum.textContent = '标签、角色与备注';
        more.appendChild(moreSum);
        const moreGrid = el('div', 'ofai-ra-grid ofai-ra-grid-inner');
        more.appendChild(moreGrid);

        const posF = field('擅长');
        posF.classList.add('ofai-ra-wide');
        const posChips = createChipInput({
            value: agent.positiveTags,
            maxTags: MAX_TAGS,
            placeholder: '例如：长文，按回车添加',
            onChange: (v) => { patch(index, { positiveTags: v }); },
            onOverflow: (n) => toast('warning', '一组最多 ' + n + ' 个标签'),
            suggest: () => candidateTags('pos'),
        });
        posF.appendChild(posChips.root);
        moreGrid.appendChild(posF);

        const negF = field('不擅长');
        negF.classList.add('ofai-ra-wide');
        const negChips = createChipInput({
            value: agent.negativeTags,
            maxTags: MAX_TAGS,
            placeholder: '例如：易跑题，按回车添加',
            onChange: (v) => { patch(index, { negativeTags: v }); },
            onOverflow: (n) => toast('warning', '一组最多 ' + n + ' 个标签'),
            suggest: () => candidateTags('neg'),
        });
        negF.appendChild(negChips.root);
        moreGrid.appendChild(negF);

        const roleF = field('角色提示', '可选');
        roleF.classList.add('ofai-ra-wide');
        // 装了「提示词模板」时这里能写 `<% %>`：求值发生在**派遣那一刻**（见 agents.js 的 ejs 分支），
        // 不是现在。这里只说"能用"，不承诺什么时候生效 —— 承诺错了比不说更糟。
        // firstElementChild 就是 field() 建的那个 label（短名 + 可选语义标）。
        ejsBadgeInto(roleF.firstElementChild);
        const roleArea = document.createElement('textarea');
        roleArea.className = 'ofai-ra-area';
        roleArea.value = agent.systemPrompt || '';
        roleArea.placeholder = '说明它负责做什么、怎么干';
        roleArea.oninput = () => patch(index, { systemPrompt: roleArea.value });
        roleF.appendChild(roleArea);
        moreGrid.appendChild(roleF);

        const noteF = field('备注', '可选');
        noteF.classList.add('ofai-ra-wide');
        noteF.appendChild(textInput(agent.note, '例如：适合代码审查', (v) => patch(index, { note: v })));
        moreGrid.appendChild(noteF);
        grid.appendChild(more);

        card.appendChild(grid);

        // ── 动作：测试 / 连接 / 删除 ───────────────────────────────────────────
        const actions = el('div', 'ofai-ra-actions');
        const status = el('div', 'ofai-ra-status');
        const testBtn = button('测试');
        const connBtn = button('连接');
        const delBtn = button('删除', 'ofai-ra-danger');

        // 「测试」会真的发一次请求、可能计费 —— 用户点之前必须知道，所以先问一句。
        testBtn.onclick = async () => {
            const okGo = await confirmAsync('测试会向此模型发送一条消息，可能产生费用。继续？');
            if (!okGo) return;
            setStatus(status, '正在调用…');
            testBtn.disabled = true;
            const cur = recommendedAgents()[index];
            const r = await testAgentCall(cur);
            testBtn.disabled = false;
            if (r.ok) setStatus(status, '可用（' + r.ms + ' 毫秒）：' + (r.text || '（模型未返回文本）'), 'ok');
            else setStatus(status, '失败：' + r.error, 'err');
        };

        connBtn.onclick = async () => {
            setStatus(status, '正在获取模型列表…');
            connBtn.disabled = true;
            const cur = recommendedAgents()[index];
            // 现解析（同地址栏那一条判据）：设置里不再存快照，这一份是**按来源现取**的。
            // 来源已经不在了就如实说，不拿"当前 API 配置"顶上 —— 那样取回来的模型列表是别人配置的，
            // 用户会把它填进这一行，然后怎么都对不上。
            const conn = agentConnectionSnapshot(cur);
            if (!conn.ok) {
                connBtn.disabled = false;
                setStatus(status, conn.message, 'err');
                return;
            }
            const r = await fetchModelList({ ...conn.snapshot });
            connBtn.disabled = false;
            if (!r.ok) { setStatus(status, r.error, 'err'); return; }
            // 候选存进**这张卡自己的**下拉里（原来是塞进 datalist），顺手展开给它看：
            // 用户按下「连接」就是想挑一个模型名，不该再让他多点一次才看得到候选。
            modelPick.setCandidates(r.models);
            modelPick.expand();
            setStatus(status, '已获取 ' + r.models.length + ' 个模型', 'ok');
        };

        delBtn.onclick = async () => {
            const okGo = await confirmAsync('删除「' + (agent.name || '未命名') + '」这张推荐子 Agent 卡片？'
                + '仅删除此卡片，不会更改酒馆的连接配置。');
            if (!okGo) return;
            const list = recommendedAgents();
            list.splice(index, 1);
            commitAgents(list);
            render();
        };

        actions.appendChild(testBtn);
        actions.appendChild(connBtn);
        actions.appendChild(delBtn);
        actions.appendChild(status);
        card.appendChild(actions);

        // 主对话实际看到什么：是核对用的数据预览，不是使用说明。默认收成一行「👁 主对话可见」，
        // 想看的人点开看原文即可，不让一串内部编号占满每张卡。
        const preview = document.createElement('details');
        preview.className = 'ofai-ra-preview';
        const previewSum = document.createElement('summary');
        previewSum.innerHTML = iconSvg('eye', 12) + '<span>主对话可见</span>';
        preview.appendChild(previewSum);
        preview.appendChild(el('div', 'ofai-ra-roster', agentRosterLine(agent)));
        card.appendChild(preview);
        return card;
    }

    render();
    return { section, refresh: render };
}

/**
 * 协作偏好那一块：正文是**工作区文件**，这里只是一个编辑器。
 * 打开面板时读一次文件；保存写回文件；「恢复默认」写回种子内容（种子全是注释，等于清空）。
 */
export function buildCollabSection() {
    const section = el('div', 'ofai-setting-section');
    section.appendChild(el('div', 'ofai-setting-section-title', '协作偏好'));
    const pathLine = el('div', 'ofai-ra-hint', 'AI 也会读这份偏好');
    if (ejsAvailable()) {
        // 这一段真的会过求值（顺序是先宏、后 EJS，见 ejs-support.js）：读文件/保存时求，
        // 提示词构建只读那份结果。所以"已启用 EJS"在这里是事实陈述，不是安慰。
        pathLine.appendChild(el('div', 'ofai-ejs-on', '已启用 EJS'));
    }
    section.appendChild(pathLine);

    const area = document.createElement('textarea');
    area.className = 'ofai-ra-area';
    area.style.minHeight = '160px';
    area.value = '';
    area.placeholder = '例如：改稿前先说明范围，等我确认后再动手';
    section.appendChild(area);

    const actions = el('div', 'ofai-ra-actions');
    const status = el('div', 'ofai-ra-status');
    const saveBtn = button('保存');
    const reloadBtn = button('重读');
    const seedBtn = button('清空');
    actions.appendChild(saveBtn);
    actions.appendChild(reloadBtn);
    actions.appendChild(seedBtn);
    actions.appendChild(status);
    section.appendChild(actions);

    const load = async () => {
        try {
            await refreshCollabPreference();
            const raw = String(OFAI.collabPreferenceRaw || '');
            const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim();
            // 种子文件全是给用户看的注释，不等于用户写了偏好：编辑框里显示为空，
            // 用 placeholder 给一个短例子；只有用户真的写了内容才显示正文。
            area.value = norm(raw) === norm(COLLAB_FILE_SEED) ? '' : raw;
            setStatus(status, raw.trim() ? '已读取' : '未设置', 'ok');
        } catch (e) {
            setStatus(status, '读取失败：' + ((e && e.message) || e), 'err');
        }
    };
    load();

    saveBtn.onclick = async () => {
        if (!OFAI.currentWorkspaceId) { setStatus(status, '尚未打开工作区', 'err'); return; }
        try {
            await writeCollabPreference(area.value);
            setStatus(status, '已保存，下一轮生效', 'ok');
        } catch (e) {
            setStatus(status, '写入失败：' + ((e && e.message) || e), 'err');
        }
    };
    reloadBtn.onclick = () => { load(); };
    seedBtn.onclick = async () => {
        const okGo = await confirmAsync('将协作偏好恢复默认？这会清空自定义内容；默认内容只有注释，不会加入提示词。');
        if (!okGo) return;
        area.value = '';
        try {
            await writeCollabPreference(COLLAB_FILE_SEED);
            setStatus(status, '已清空。', 'ok');
        } catch (e) {
            setStatus(status, '写失败：' + ((e && e.message) || e), 'err');
        }
    };

    return { section, reload: load };
}
