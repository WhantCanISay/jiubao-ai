/**
 * 脚本运行胶囊：用户点一下就按 AI 预设的方式跑那个文件。
 *
 * 设计上的三条线：
 *
 * 1. **用户点了才算数**。所以这里的执行不走 runScript 的沙箱判定
 *    （isStrictSandbox / pageAccess），直接进页面上下文。理由见 net.js 里
 *    runUserScript 的注释：权限系统管的是"AI 自己决定要跑"，不是"用户亲手点"。
 *
 * 2. **再点一次就是停**。同一个文件同时只允许一个实例在跑；再点 = abort。
 *    中断靠 AbortController，和 runPageJs 里的 signal 是同一套。
 *
 * 3. **要不要二次确认，交给 AI 决定**。confirm=1 就弹模态框，框里的标题和
 *    详细说明也都是 AI 填的参数 —— 只有它知道这个脚本会干什么、后果有多重。
 *    所以"小问题不弹"不是我们替它判断，是它自己判断完写进参数里。
 */

import { ensureWorkspaceReady, readWorkspaceFile } from '../src/persist.js';
import { runUserScript } from '../src/net.js';
import { OFAI, pushSystemCard, toast } from '../src/state.js';

/** key（文件路径）→ 正在跑的那一次 */
const runs = new Map();

/** 给侧栏那个"正在运行"按钮用的计数。 */
export function runningScriptCount() {
    return runs.size;
}

export function listRunningScripts() {
    return [...runs.values()].map((r) => ({
        key: r.key,
        title: r.title,
        file: r.file,
        startedAt: r.startedAt,
        seconds: Math.max(0, Math.round((Date.now() - r.startedAt) / 1000)),
    }));
}

/**
 * 一次运行的标识。**不能用文件路径当 key** ——
 * 同一个脚本可以被摆成好几个胶囊，彼此只差参数（用户那张「参数探针」就是：
 * 空手点 / input=hello / input=中文测试，指向同一个文件）。
 * 早先 key 只取文件路径，于是点一个、三个一起变绿，用户看到的是「全跑完了」，
 * 而另外两个其实根本没跑过 —— 状态在说谎。
 * 所以把影响执行的参数编进来：文件 + input + timeout + lang。
 * title / detail / wake 不算：它们不改变这次执行，只影响提示语和跑完叫不叫醒。
 */
function sigKey(file, spec) {
    const parts = [
        String(file || '').replace(/^script\//i, ''),
        String((spec && spec.input) || ''),
        String((spec && spec.timeout) || ''),
        String((spec && spec.lang) || ''),
    ];
    return parts.join('\u0000');
}

/** 从胶囊 DOM 读出同一套参数，算出与 sigKey 一致的 key。 */
function keyOfEl(el) {
    return sigKey(
        String(el.getAttribute('data-ofai-script-key') || '').replace(/^script\//i, ''),
        {
            input: el.getAttribute('data-ofai-script-input') || '',
            timeout: el.getAttribute('data-ofai-script-timeout') || '',
            lang: el.getAttribute('data-ofai-script-lang') || '',
        },
    );
}

/** 把状态刷到「同一次运行」的那些胶囊上（同文件同参数、可能分散在好几条消息里）。 */
function paintPills(key, state, extra) {
    let els = [];
    try {
        els = [...document.querySelectorAll('[data-ofai-script-key]')]
            .filter((el) => keyOfEl(el) === key);
    } catch { els = []; }
    for (const el of els) {
        el.setAttribute('data-ofai-script-state', state);
        el.classList.remove('ofai-script-running', 'ofai-script-done', 'ofai-script-failed');
        if (state === 'running') el.classList.add('ofai-script-running');
        else if (state === 'done') el.classList.add('ofai-script-done');
        else if (state === 'failed') el.classList.add('ofai-script-failed');
        if (extra) el.setAttribute('title', extra); else el.removeAttribute('title');
    }
    try {
        window.dispatchEvent(new CustomEvent('ofai-script-state', { detail: { key, state, count: runs.size } }));
    } catch { /* 没人在听就算了 */ }
}

/** 中断一个。返回是否真的停掉了什么。 */
export function abortScriptRun(key) {
    const r = runs.get(key);
    if (!r) return false;
    try { r.ctrl.abort(); } catch { /* 已经结束就无所谓 */ }
    runs.delete(key);
    paintPills(key, 'idle', '');
    toast('info', '已中断：' + (r.title || r.file));
    return true;
}

export function abortAllScripts() {
    const n = runs.size;
    for (const key of [...runs.keys()]) abortScriptRun(key);
    return n;
}

/**
 * 问用户要不要跑。返回 true = 跑。
 *
 * 标题和正文都是 AI 通过链接参数填的：它知道这个脚本会改什么、失败会怎样。
 * 这里只负责把话原样摆给用户看，不替它加"危险操作"之类的定性 ——
 * 定性该由 AI 写在 detail 里，我们瞎加反而会误导。
 */
function askRunScript({ title, detail, file }) {
    return new Promise((resolve) => {
        // **用 <dialog> + showModal()，不用 div**。
        // 酒馆自己的弹窗就是 <dialog>，它进的是浏览器 top layer ——
        // 在那里 z-index 完全失效，div 做得再高也会被盖在后面。
        // 后 showModal 的排在先的上面，所以这里能稳稳压住它。
        const mask = document.createElement('dialog');
        mask.className = 'ofai-confirm-modal ofai-script-dlg ofai-script-ask';
        const box = document.createElement('div');
        box.className = 'ofai-confirm-box';

        const h = document.createElement('div');
        h.className = 'ofai-sm-asktitle';
        h.textContent = title || '要运行这个脚本吗？';

        const body = document.createElement('div');
        body.className = 'ofai-sm-asklines';

        const addLine = (text, cls) => {
            if (!text) return;
            const d = document.createElement('div');
            d.className = 'ofai-sm-askline' + (cls ? ' ' + cls : '');
            d.textContent = text;
            body.appendChild(d);
        };
        addLine(file, 'ofai-script-file');
        for (const line of (detail ? String(detail).split(/\n+/) : [])) addLine(line);

        const foot = document.createElement('div');
        foot.className = 'ofai-sm-askfoot';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'ofai-sm-askbtn';
        cancel.textContent = '取消';
        const ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'ofai-sm-askbtn ofai-sm-askdanger';
        ok.textContent = '运行';

        const close = (v) => {
            try { mask.close(); } catch { /* 没开过就无所谓 */ }
            mask.remove();
            document.removeEventListener('keydown', onKey, true);
            resolve(v);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); close(false); }
            if (e.key === 'Enter') { e.stopPropagation(); close(true); }
        };
        ok.onclick = () => close(true);
        cancel.onclick = () => close(false);
        // 点遮罩关掉：dialog 里点到的是 dialog 元素本身（box 之外的区域）
        mask.onclick = (e) => { if (e.target === mask) close(false); };
        foot.append(cancel, ok);
        box.append(h, body, foot);
        mask.appendChild(box);
        document.body.appendChild(mask);
        try { mask.showModal(); } catch { mask.setAttribute('open', ''); }
        document.addEventListener('keydown', onKey, true);
        setTimeout(() => ok.focus(), 30);
    });
}

/**
 * 唤醒：脚本跑完之后，让酒保自己收到一条系统播报。
 *
 * 四种写法，都是酒保填的链接参数：
 *   wake=1       跑完就叫醒写脚本的那一方（成功失败都叫）
 *   wake=ok      只有成功才叫
 *   wake=fail    只有失败才叫
 *   wake=<文字>   返回结果里含这段文字才叫 —— 这才是"指定返回才醒"
 *
 * 醒来靠 pushSystemCard：往对话历史推一条 role:'system' 的卡片，
 * 拼 prompt 时模型能看见，**界面上不会冒出任何"用户说的话"**。
 *
 * 这条链上最不能踩的线就在这里：用户没开口，一个字都不能替用户说。
 * 所以唤醒永远只能是系统播报，不能是 user 消息、不能是 assistant 消息、
 * 更不能顺手让 AI 接着发一段话。
 */
function maybeWake(spec, { ok, result, file }) {
    const w = String(spec.wake || '').trim();
    if (!w || w === '0' || w === 'off') return false;
    const text = String(result == null ? '' : result);
    let fire = false;
    if (w === '1' || w === 'always') fire = true;
    else if (w === 'ok') fire = ok;
    else if (w === 'fail') fire = !ok;
    else fire = text.includes(w);
    if (!fire) return false;

    const CAP = 1200;
    const head = text.length > CAP
        ? text.slice(0, CAP) + '\n…（后面还有 ' + (text.length - CAP) + ' 字）'
        : text;
    const hint = String(spec.wakeHint || '').trim();
    const label = String(spec.title || '').trim();
    // title 没写的时候第一行就是文件路径，再补一行「文件：」等于说两遍
    const body = [
        '脚本' + (ok ? '跑完了' : '出错了') + '：' + (label || file),
        label && label !== file ? '文件：' + file : '',
        hint,
        '返回：',
        head || '(没有返回值)',
    ].filter(Boolean).join('\n');

    pushSystemCard(body, { kind: 'script_card', scriptFile: file });
    toast('info', '脚本结果已送到对话里');
    try {
        import('./conversation.js').then((m) => m.renderConversation()).catch(() => {});
    } catch { /* 渲染不了不影响卡片已经在历史里 */ }
    return true;
}

async function loadScriptSource(file) {
    const rel = String(file || '').replace(/^(ws|files)\//, '').replace(/^\/+/, '');
    if (!rel) throw new Error('脚本路径为空');

    // **先直接读，不要无条件 ensureWorkspaceReady()**。
    // 那个函数会把账号同步也跑一遍，而同步过程中文件记录会短暂变成"只有元数据的占位"，
    // 这时候读了就抛 EntityBodyMissingError —— 实测点胶囊 100% 走这条路失败。
    // 工作区本来就绪时，直接读是稳的；只有真读不到才去初始化一次。
    let rec = null;
    if (OFAI.currentWorkspaceId) {
        try { rec = await readWorkspaceFile(OFAI.currentWorkspaceId, rel); } catch { rec = null; }
    }
    const hasBody = !!rec && (typeof rec.text === 'string' || rec.blob != null);
    if (!hasBody) {
        await ensureWorkspaceReady();
        if (!OFAI.currentWorkspaceId) throw new Error('没有当前工作区，读不到这个脚本');
        rec = await readWorkspaceFile(OFAI.currentWorkspaceId, rel);
    }
    if (!rec) throw new Error('工作区里没有这个文件：' + rel);
    // 记录的形状是 { id, workspaceId, path, mime, size, text, blob, updatedAt, rev }。
    // 文本在 **text** 里；blob 只有二进制文件才有。以前这里读 rec.content（不存在），
    // 于是每个脚本都被判成"空脚本"，用户点胶囊永远没反应。
    if (typeof rec.text === 'string' && rec.text) return rec.text;
    const raw = rec.blob != null ? rec.blob : rec.text;
    if (typeof raw === 'string') return raw;
    if (raw instanceof Blob) return await raw.text();
    if (raw instanceof ArrayBuffer) return new TextDecoder().decode(raw);
    return String(raw == null ? '' : raw);
}

/**
 * 点胶囊的总入口。
 *
 * spec: { file, confirm, title, detail, timeout, lang, input, wake, wakeHint }
 * 同一个文件正在跑 → 停掉；否则走（可选的）确认 → 读文件 → 跑。
 */
export async function togglePillScript(spec = {}) {
    const file = String(spec.file || '').trim();
    if (!file) { toast('error', '这个胶囊没写要运行哪个文件'); return 'noop'; }
    // key 带上参数：同文件不同 input 是两个独立胶囊，点一个不能让另一个变绿。
    const key = sigKey(file, spec);

    if (runs.has(key)) { abortScriptRun(key); return 'aborted'; }

    let code = '';
    try {
        code = await loadScriptSource(file);
    } catch (e) {
        const why = String((e && e.message) || e);
        toast('error', why);
        paintPills(key, 'failed', why);
        return 'loadfail:' + why;
    }
    if (!code.trim()) { toast('error', '脚本是空的：' + file); return 'empty'; }

    // confirm 默认 false：AI 觉得是小事就别打扰用户。
    // 它凭什么判断？它知道自己写了什么脚本。我们不知道，所以不替它默认成 true。
    const wantConfirm = String(spec.confirm || '') === '1'
        || String(spec.confirm || '').toLowerCase() === 'true';
    if (wantConfirm) {
        const ok = await askRunScript({ title: spec.title, detail: spec.detail, file });
        if (!ok) return 'cancelled';
    }

    const ctrl = new AbortController();
    const rec = {
        key, title: spec.title || file, file,
        startedAt: Date.now(), ctrl,
    };
    runs.set(key, rec);
    paintPills(key, 'running', '运行中，再点一次可中断');

    try {
        const out = await runUserScript({
            code,
            input: spec.input || '',
            timeout_ms: Number(spec.timeout) || 120000,
            language: spec.lang || 'javascript',
        }, { signal: ctrl.signal });
        runs.delete(key);
        paintPills(key, 'done', '');
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        // 跑完不弹窗：脚本多数是 AI 派的，用户没有主动点"运行"。
        // 结果本身有两条去处 —— 侧栏那个按钮上的状态（上一行 paintPills）、
        // 以及控制台里那段带文件名的输出（下一行）。失败仍在上面的 catch 里弹。
        try { console.log('[ofai 脚本结果] ' + file + '\n' + text); } catch { /* 控制台没了 */ }
        if (maybeWake(spec, { ok: true, result: text, file })) return 'woke';
        return 'done';
    } catch (e) {
        runs.delete(key);
        const msg = String(e && e.message || e);
        const aborted = /取消|abort/i.test(msg);
        paintPills(key, aborted ? 'idle' : 'failed', '');
        if (!aborted) toast('error', '脚本出错：' + msg);
        if (!aborted && maybeWake(spec, { ok: false, result: msg, file })) return 'woke:' + msg;
        // 把原因带在返回值上：调用方（和自检脚本）要能知道为什么没跑成，
        // 光一个 'failed' 对排查等于没说
        return aborted ? 'aborted' : ('failed:' + msg);
    }
}

/**
 * 运行管理器：列出正在跑的，逐个中断。
 * 从侧栏那个"正在运行"按钮打开。
 */
export function openScriptManager() {
    const old = document.getElementById('ofai-script-manager');
    if (old) old.remove();

    const mask = document.createElement('dialog');
    mask.className = 'ofai-confirm-modal ofai-script-dlg';
    mask.id = 'ofai-script-manager';
    const box = document.createElement('div');
    box.className = 'ofai-confirm-box ofai-script-manager-box';

    const h = document.createElement('div');
    h.className = 'ofai-sm-asktitle';
    h.textContent = '正在运行的脚本';

    const list = document.createElement('div');
    list.className = 'ofai-sm-asklines ofai-script-list';

    const refresh = () => {
        list.textContent = '';
        const items = listRunningScripts();
        if (!items.length) {
            const d = document.createElement('div');
            d.className = 'ofai-sm-askline';
            d.textContent = '现在没有脚本在跑。对话里的运行胶囊点一下就会出现在这里。';
            list.appendChild(d);
            return;
        }
        for (const it of items) {
            const row = document.createElement('div');
            row.className = 'ofai-script-row';
            const name = document.createElement('span');
            name.className = 'ofai-script-row-name';
            name.textContent = it.title || it.file;
            const secs = document.createElement('span');
            secs.className = 'ofai-script-row-secs';
            secs.textContent = it.seconds + ' 秒';
            const stop = document.createElement('button');
            stop.type = 'button';
            stop.className = 'ofai-sm-askbtn ofai-sm-askdanger ofai-script-stop';
            stop.textContent = '中断';
            stop.onclick = () => { abortScriptRun(it.key); refresh(); };
            row.append(name, secs, stop);
            list.appendChild(row);
        }
    };
    refresh();

    const foot = document.createElement('div');
    foot.className = 'ofai-sm-askfoot';
    const stopAll = document.createElement('button');
    stopAll.type = 'button';
    stopAll.className = 'ofai-sm-askbtn';
    stopAll.textContent = '全部中断';
    stopAll.onclick = () => { abortAllScripts(); refresh(); };
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ofai-sm-askbtn';
    close.textContent = '关闭';
    const shut = () => { clearInterval(timer); try { mask.close(); } catch { /* 略 */ } mask.remove(); };
    close.onclick = shut;
    const timer = setInterval(refresh, 1000);
    mask.onclick = (e) => { if (e.target === mask) shut(); };
    foot.append(stopAll, close);

    box.append(h, list, foot);
    mask.appendChild(box);
    document.body.appendChild(mask);
    try { mask.showModal(); } catch { mask.setAttribute('open', ''); }
}
