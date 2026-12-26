/*
 * 起点读书 · 福利中心 — 主脚本 v3（cron 定时任务，多账号版）
 * ──────────────────────────────────────────────────────────
 * 流程：1.1
 *   1) 读取 QDREADER_COOKIE（多账号 JSON）→ 逐账号执行
 *   2) 每账号：mainPage 拉取任务 → finishWatch 看广告（含惊喜福利）→ 签到 → 抽奖
 *   3) 汇总所有账号结果推送通知
 *
 * 签名机制：每个起点请求先调第三方签名网关 api.120399.xyz/qdreader/sign
 *          拿到签名头(sdksign/qdsign/borgus/tstamp/ibex/cecelia...) 再贴到请求上。
 *
 * Loon 配置：
 *   [Script]
 *   qidian_welfare = cron,30 8 * * *,tag=起点福利中心,script-path=本脚本地址
 *
 * 依赖：持久化存储 QDREADER_COOKIE，值为 JSON：
 *      {"uid1":"cookie串1","uid2":"cookie串2"}
 *
 * ── 迭代记录 ─────────────────────────────────────────────
 * v1  [多账号] readAllAccounts 读取所有账号；主流程遍历执行；账号间随机等待2-4秒。
 *
 * v2  [适配 2026-11 新版 mainPage] 抓包发现三处结构变动，逐条修正：
 *     1) 「加点·广告」更名为「广告·加点！」——脚本按模块 key 匹配，标题改名不影响；
 *        新增 SubTaskId，TaskId 已等于 SubTaskId，另加 /^\d{6,}$/ 数字校验，
 *        防止误用模块级 TaskId（T2026051906 这种原始 ID）。
 *     2) DailyBenefitModule.TaskList 实为「奖励位清单」：9 条共用同一 TaskId，
 *        Total/Process 恒为 0。旧逻辑会把它当 9 个独立任务，日志/通知里出现
 *        「惊喜礼包、10-3点订阅券、10点章节卡…」一堆同名条目；当前只有 1 条未完成
 *        看似没事，一旦多条未完成就会对同一 ID 连发请求。
 *        现改为按 模块+TaskId 聚合：未完成条目数 = 需要看广告的次数。
 *     3) VideoRewardTab 出现 IsFinished=0 但 Process==Total 且 IsReceived=1 的条目
 *        （奖励已领）。完成判定改为 IsFinished / IsReceived / Process>=Total 三选一。
 *     4) mainPage 增加 Result!==0 / 解析失败 的显式分支，Cookie 失效不再静默成"0 项待办"。
 *     5) finishWatch 失败且报错疑似参数类时，用任务自带 TaskType 再试一次（可关）。
 *     6) 通知与日志按聚合后的任务输出，不再出现「惊喜礼包 ×4」这种重复行。
 *
 * v3  [修复偶发漏卡 + 签名裸发 + 耗时失控] 实测第 3 张卡第 3 个广告失败后
 *     脚本 break 该卡且不回头补（4、5、6 张正常）。断点链：
 *        签名网关 5s 超时 → getSign 返回 null → finishWatch 不检查裸发
 *        → 起点 402 → 响应体无可用 Message、catch 吞 body，msg 退化成 'HTTP 402'
 *        → 原 fallback 要求 altType 非空 且 msg 匹配正则，两条都不满足，从未触发
 *        → break 该卡。
 *     逐条修正：
 *     1) doAdvJobs：失败重试（RETRY_MAX=2，总请求 3 次），不再直接放弃整张卡；
 *        finishWatch 每次内部重新 getSign，重试天然带新签名；
 *        「已领取/已完成/上限/次数用完」类报错不重试；仅参数类报错才换 type；
 *        重试耗尽后仍保留 break 兜底（停该卡、继续下一张），不空转跑完剩余次数。
 *     2) getSign：拆出 getSignOnce，重试 1 次；大小写无关校验 qdsign/tstamp
 *        （attachSigns 对 key 做 toLowerCase，网关字段名大小写未经证实，
 *         硬取 d.qdsign 可能把偶发漏卡变成必然漏卡）；三种失败路径分别打日志，
 *        incomplete 时打印完整 keys —— 第一次运行靠它确认网关字段名，不要删。
 *     3) finishWatch / mainPage / 签到 / 抽奖：sign 为 null 一律不发请求，
 *        文案写「签名网关异常」，不落入「Cookie 可能已失效」分支误导排查。
 *     4) finishWatch 的 catch 不再吞 body，补打 status + body 前 120 字符；
 *        msg 仍保留 'HTTP 402' —— while 条件只看 !r.ok，重试照常触发，
 *        且不会误入换 type 分支。
 *     5) 签名连续失败熔断（SIGN_FAIL_LIMIT=3）与单账号广告时长预算
 *        （ADV_BUDGET_MS=100000）：网关持续故障时最坏耗时远超 cron timeout=300s，
 *        不加守卫会把脚本拖到被掐断，后面账号/签到/抽奖全丢，比漏一张卡更糟。
 *        熔断检查同时进 while 重试条件，否则一张卡内部就能把 streak 刷到阈值还继续重试。
 *     6) TYPE_FALLBACK 常量删除（改造后已无引用），重试次数由 RETRY_MAX 承担。
 *
 *     不改：MAX_TIMES、聚合公式、MODULES、getTasks。
 *     暂缓：跑完复查一轮（doAdvJobs 结构需拆分重构，边际收益低）。
 *     独立问题：$argument 未被脚本读取，面板开关无效，本次不碰。
 *
 * v3.1 [账号数上限 + 全局预算 + 跨账号熔断] 确认单次运行最多 3 个账号后重算耗时：
 *     3 账号 × 单账号预算 100s = 300s 正好等于 cron timeout，加上签到/抽奖与账号间隔
 *     必然超时，故补三处：
 *     1) MAX_ACCOUNTS = 3：超出部分本次跳过，通知标题与正文都明确列出被跳过的 uid，
 *        避免「以为跑了其实没跑」。
 *     2) TOTAL_BUDGET_MS = 200000：广告任务全局总预算（跨账号）。超出后后续账号
 *        只做签到/抽奖、跳过广告任务，parts 文案为「广告跳过(预算)」。
 *     3) 签名熔断计数改为跨账号共享的 SIGN_STATE.failStreak（原先每账号独立）：
 *        签名网关故障与账号无关，若每账号各自把签名超时再烧一遍，3 账号下保护会失效。
 *        改后网关持续故障时，后续账号的签到/抽奖直接跳过，不再重复超时。
 *
 * v3.2 [修正签名字段名校验] 首次运行日志实锤网关返回 keys=sdksign,borgus,tstamp,helios,ibex，
 *     **没有 qdsign** —— 签名头实际叫 sdksign，v3 注释里「sdksign/qdsign 并列」是误记。
 *     v3 的校验只认 qdsign，导致每一次签名都被判 incomplete，熔断顺理成章触发、
 *     两个账号全跳过（真正的网关问题只有第一次超时，其余五次网关响应正常）。
 *     现改为 sdksign 或 qdsign 任一存在即通过：
 *        - sdksign：mainPage(GET) 已实测确认；
 *        - qdsign：可能只在 finishWatch 这类 POST 请求时才出现，尚未验证，两者都认最稳。
 *     保护机制在这次误判中全部按设计工作：零裸发、29.3 秒干净收尾、
 *     文案未误报 Cookie 失效 —— 这正是保留 keys 日志的目的。
 */

// ===== 配置区 =====
const STORE_COOKIE = 'QDREADER_COOKIE';  // 多账号 JSON {"uid1":"cookie1","uid2":"cookie2"}
const SIGN_GATEWAY = 'https://api.120399.xyz/qdreader/sign';

const MP_URL = 'https://h5.if.qidian.com/argus/api/v2/video/adv/mainPage';
const FW_URL = 'https://magev6.if.qidian.com/argus/api/v1/video/adv/finishWatch';
const WEEK_CHECKIN_URL = 'https://h5.if.qidian.com/argus/api/v3/checkin/getcurrentweekcheckininfo';
const CHECKIN_URL = 'https://h5.if.qidian.com/argus/api/v3/checkin/checkin';
const LOTTERY_URL = 'https://h5.if.qidian.com/argus/api/v2/checkin/lottery';

const ABTEST_GZIP = 'H4sIAAAAAAAAA6uuBQBDv6ajAgAAAA==';

const MAX_TIMES = 12;        // 单个任务单次最多执行次数（激励任务按未完成奖励位数跑，最多 9 个，留 3 个余量）
const RETRY_MAX = 2;         // v3：finishWatch 失败重试次数（总请求 3 次）
const ADV_BUDGET_MS = 100000;// v3：单账号广告任务总时长预算（cron timeout=300s，双账号需留余量）
const SIGN_FAIL_LIMIT = 3;   // v3：签名连续失败熔断阈值
const MAX_ACCOUNTS = 3;      // v3.1：单次运行最多执行账号数（超出部分本次跳过，通知里列出）
const TOTAL_BUDGET_MS = 200000; // v3.1：广告任务全局总预算（跨账号），超出后后续账号只做签到/抽奖

// v3.1：签名网关故障是全局性的（与账号无关），熔断计数跨账号共享，
//       避免每个账号各自把签名超时再烧一遍。
const SIGN_STATE = { failStreak: 0 };

// 模块注册表：key 必须与 mainPage Data 下的字段名一致
// reward:true 表示该模块 TaskList 是「奖励位清单」（同 TaskId 多条），执行次数按未完成条目数算
const MODULES = [
  { key: 'DailyBenefitModule',    label: '激励任务',   type: '0', reward: true  },
  { key: 'ReadingPageTaskModule', label: '广告·加点', type: '1', reward: false },
  { key: 'VideoRewardTab',        label: '额外任务',   type: '0', reward: false }
];

// ===== 工具函数 =====
function parseCookie(cookie) {
  const map = {};
  cookie.split(';').forEach(function (p) {
    const i = p.indexOf('=');
    if (i > 0) map[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return map;
}

// [多账号] 读取所有账号，返回 [{uid, cookie}, ...]
function readAllAccounts() {
  const stored = $persistentStore.read(STORE_COOKIE);
  if (!stored) return [];
  const accounts = [];
  try {
    const obj = JSON.parse(String(stored).trim());
    for (const uid in obj) {
      if (obj.hasOwnProperty(uid) && typeof obj[uid] === 'string' && obj[uid].indexOf('=') >= 0) {
        accounts.push({ uid: uid, cookie: obj[uid] });
      }
    }
  } catch (e) { console.log('[存储] QDREADER_COOKIE 解析失败: ' + e); }
  return accounts;
}

// [Loon修正] 统一 options 对象形式
function httpReq(method, url, headers, body) {
  return new Promise(function (resolve) {
    const cb = function (e, resp, data) {
      if (e) { console.log('[http] ' + method + ' ' + url + ' error: ' + e); resolve({ status: 0, body: '' }); return; }
      resolve({ status: (resp && resp.status) || 0, body: data || '' });
    };
    const options = { url: url, headers: headers || {} };
    if (method !== 'GET') options.body = body || '';
    if (method === 'GET') $httpClient.get(options, cb);
    else $httpClient.post(options, cb);
  });
}

// [v3] 单次签名请求：三种失败路径分别打日志，校验大小写无关
function getSignOnce(url, method, dataObj, ctx) {
  return new Promise(function (resolve) {
    const payload = {
      qdh: ctx.qdh, qdheader: '', url: url, method: method,
      data: dataObj || {}, uid: ctx.uid || '', guid: ctx.guid, qimei: ctx.qimei, qimei36: ctx.qimei,
    };
    $httpClient.post({
      url: SIGN_GATEWAY,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, function (e, resp, data) {
      if (e) { console.log('[sign] network error: ' + e); resolve(null); return; }
      let j = null;
      try { j = JSON.parse(data); }
      catch (ex) { console.log('[sign] parse fail, body=' + String(data).slice(0, 120)); resolve(null); return; }
      const d = j && j.data;
      if (!d || typeof d !== 'object' || !Object.keys(d).length) {
        console.log('[sign] empty data, body=' + String(data).slice(0, 120)); resolve(null); return;
      }
      // [v3.2] 大小写无关地确认关键字段存在。
      // 实测 mainPage(GET) 网关返回 keys=sdksign,borgus,tstamp,helios,ibex —— 没有 qdsign。
      // 签名头实际叫 sdksign，脚本注释里「sdksign/qdsign 并列」是误记。
      // qdsign 仍保留：它可能只在 finishWatch 这类 POST 请求时才出现（尚未验证），两个都认最稳。
      const keys = Object.keys(d).map(function (k) { return k.toLowerCase(); });
      const hasSign = keys.indexOf('sdksign') >= 0 || keys.indexOf('qdsign') >= 0;
      if (!hasSign || keys.indexOf('tstamp') < 0) {
        console.log('[sign] incomplete, keys=' + keys.join(',')); resolve(null); return;
      }
      resolve(d);
    });
  });
}

// [v3] 签名重试 1 次（控制总耗时）；连续失败计入 SIGN_STATE 供熔断判断
async function getSign(url, method, dataObj, ctx) {
  for (let i = 0; i < 2; i++) {
    const s = await getSignOnce(url, method, dataObj, ctx);
    if (s) { SIGN_STATE.failStreak = 0; return s; }
    if (i < 1) await randomWait(2, 3);
  }
  SIGN_STATE.failStreak += 1;
  return null;
}

function attachSigns(headers, signData) {
  if (!signData) return headers;
  for (const k in signData) {
    if (signData.hasOwnProperty(k)) headers[k.toLowerCase()] = signData[k];
  }
  return headers;
}

function baseHeaders(cookie, signData, isPost) {
  const h = {};
  attachSigns(h, signData);
  h['cookie'] = cookie;
  if (isPost) {
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    h['User-Agent'] = 'QDReaderAppStore/5.9.472 (iPhone; iOS 26.6.1; Scale/3.00)';
    h['Accept'] = 'application/json';
    h['Accept-Language'] = 'zh-Hans-GB;q=1';
    h['maxdpwidth'] = '844';
  } else {
    h['User-Agent'] = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/QDReaderiOS/5.9.472/746/QDReaderAppstore/QDNightStyle_1/QDShowNativeLoading/getTabHeight_91';
    h['Accept'] = 'application/json, text/plain, */*';
    h['Accept-Language'] = 'zh-CN,zh-Hans;q=0.9';
    h['abtest-gzip'] = ABTEST_GZIP;
    h['helios'] = '1';
    h['referer'] = 'https://h5.if.qidian.com/new/welfareCenter/?_viewmode=0';
  }
  return h;
}

// 随机等待 minSec~maxSec 秒，返回实际等待时长
function randomWait(minSec, maxSec) {
  const s = Number((minSec + Math.random() * (maxSec - minSec)).toFixed(1));
  return new Promise(function (r) { setTimeout(function () { r(s); }, s * 1000); });
}

function findValueByKey(obj, keySubstr) {
  const lower = keySubstr.toLowerCase();
  let found;
  (function walk(o) {
    if (found !== undefined || o === null || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    for (const k in o) {
      if (found !== undefined) return;
      if (k.toLowerCase().indexOf(lower) >= 0 && o[k] !== null && typeof o[k] !== 'object') { found = o[k]; return; }
      if (typeof o[k] === 'object') walk(o[k]);
    }
  })(obj);
  return found;
}

function isAlreadyCheckedIn(obj) {
  // 只查顶层确定性字段，不递归扫数组（避免命中历史天数的签到记录）
  const d = (obj && obj.Data) || obj || {};
  return d.TodayHasCheckin === 1 || d.TodayHasCheckin === true
      || d.IsCheckedIn === 1 || d.IsCheckedIn === true
      || d.IsTodayCheckin === 1 || d.IsTodayCheckin === true;
}

// ===== 任务完成判定（v2）=====
// IsFinished=1 / IsReceived=1 / Process>=Total 任一条成立即视为已完成。
// 新版 VideoRewardTab 会出现 IsFinished=0 但 IsReceived=1 的已领奖条目。
function isTaskFinished(t) {
  if (t.IsFinished === 1 || t.IsFinished === true) return true;
  if (t.IsReceived === 1 || t.IsReceived === true) return true;
  const total = Number(t.Total) || 0;
  const process = Number(t.Process) || 0;
  if (total > 0 && process >= total) return true;
  return false;
}

// ===== 从 mainPage 的 Data 里抽取任务（v2 聚合版）=====
// 返回 [{ id, name, label, type, taskType, total, process, times, finished }]
function getTasks(d) {
  const map = {};

  MODULES.forEach(function (m) {
    const mod = d[m.key];
    if (!mod || !Array.isArray(mod.TaskList)) return;

    mod.TaskList.forEach(function (t) {
      if (!t) return;

      // v2：TaskId 优先，SubTaskId 兜底；必须是纯数字，排除 T2026051906 这类模块级原始 ID
      const id = String(t.TaskId || t.SubTaskId || '');
      if (!/^\d{6,}$/.test(id)) {
        console.log('  [跳过] ' + m.label + ' 无有效数字 TaskId（' + id + '）');
        return;
      }

      const done = isTaskFinished(t);
      const total = Number(t.Total) || 0;
      const process = Number(t.Process) || 0;
      const name = t.Title || t.Desc || t.Subtitle || ('任务' + id.slice(-4));
      const key = m.label + '|' + id;

      let task = map[key];
      if (!task) {
        task = map[key] = {
          id: id, label: m.label, type: m.type, reward: !!m.reward,
          taskType: t.TaskType, raw: t.TaskRawId || '',
          total: total, process: process,
          slots: 0, pendingSlots: 0, names: [], detail: []
        };
      }
      task.total = Math.max(task.total, total);
      task.process = Math.max(task.process, process);
      task.slots += 1;
      if (!done) task.pendingSlots += 1;

      // v2.2：不再用 IsReceived 区分「已领取/未领取」——实测它常驻 0，
      //       而 finishWatch 当场返回 RewardList 即已发奖，没有二次领取环节。
      const status = done ? '已完成' : '待完成';
      task.detail.push({ no: task.slots, name: name, status: status });

      if (task.names.indexOf(name) < 0) task.names.push(name);
    });
  });

  const list = [];
  Object.keys(map).forEach(function (k) {
    const t = map[k];
    t.finished = t.pendingSlots === 0;
    // 多条目（奖励位清单）直接报数量，避免「惊喜礼包 等3项」这种糊在一起的名字
    t.name = t.slots > 1 ? (t.slots + ' 个奖励位') : t.names[0];

    if (t.finished) {
      t.times = 0;
    } else {
      // 奖励位清单：一个未完成条目 = 一次广告
      // 普通任务：剩余进度 = 需要执行的次数
      const left = t.reward ? t.pendingSlots : (t.total > 0 ? (t.total - t.process) : 1);
      t.times = Math.min(MAX_TIMES, Math.max(1, left));
    }
    list.push(t);
  });

  return list;
}

// ===== 单次 finishWatch =====
async function finishWatch(cookie, ctx, taskId, type) {
  const data = { h5: '0', taskId: String(taskId), type: String(type) };
  const sign = await getSign(FW_URL, 'post', data, ctx);
  // [v3] 拿不到签名不裸发：裸发会被起点判 402，且无法与业务错误区分
  if (!sign) return { ok: false, msg: '签名网关异常', rewards: 0, json: null };

  const headers = baseHeaders(cookie, sign, true);
  if (ctx.qdh) headers['qdh'] = ctx.qdh;
  const body = 'h5=0&taskId=' + taskId + '&type=' + type;

  const r = await httpReq('POST', FW_URL, headers, body);
  let j = null, ok = false, msg = 'HTTP ' + r.status;
  try {
    j = JSON.parse(r.body);
    ok = !!(j && j.Result === 0);
    msg = (j && (j.Message || j.message)) || msg;
  } catch (e) {
    // [v3] 不再静默吞 body：解析失败时补打 status + body 片段，便于区分 402/风控页
    console.log('[finishWatch] parse fail status=' + r.status + ' body=' + String(r.body).slice(0, 120));
  }
  const rewards = (j && j.Data && Array.isArray(j.Data.RewardList)) ? j.Data.RewardList.length : 0;
  return { ok: ok, msg: msg, rewards: rewards, json: j };
}

// ===== 看广告（含惊喜福利）=====
async function doAdvJobs(cookie, ctx) {
  const out = [];
  // [v3] 计时起点放在最前面：mainPage 那次签名超时也要计入预算
  const advStart = Date.now();
  const globalStart = ctx.globalStart || advStart;

  // [v3.1] 全局预算已用尽：本账号不再跑广告，只保留签到/抽奖
  if (Date.now() - globalStart > TOTAL_BUDGET_MS) {
    console.log('[广告] 全局预算已用尽（>' + TOTAL_BUDGET_MS + 'ms），本账号跳过广告任务');
    out.push('全局预算已用尽，广告任务跳过');
    return { lines: out, count: 0, fatal: false, budgetSkip: true };
  }

  // [v3.1] 熔断已触发（跨账号共享）：不再为 mainPage 烧签名超时
  if (SIGN_STATE.failStreak >= SIGN_FAIL_LIMIT) {
    console.log('[广告] 签名网关已熔断，本账号跳过广告任务');
    out.push('签名网关已熔断，广告任务跳过');
    return { lines: out, count: 0, fatal: false, circuitSkip: true };
  }

  const mpSign = await getSign(MP_URL, 'get', {}, ctx);
  // [v3] 守卫在 httpReq 之前；文案与「Cookie 可能已失效」区分，避免误导排查方向
  if (!mpSign) {
    console.log('[mainPage] 签名网关异常，跳过广告任务');
    out.push('签名网关异常，广告任务跳过');
    return { lines: out, count: 0, fatal: true, signError: true };
  }
  const mpHeaders = baseHeaders(cookie, mpSign, false);
  const mpRes = await httpReq('GET', MP_URL, mpHeaders, null);

  let obj = null;
  try { obj = JSON.parse(mpRes.body); } catch (e) {}
  if (!obj) {
    console.log('[mainPage] 解析失败 status=' + mpRes.status + ' body=' + String(mpRes.body).slice(0, 120));
    out.push('mainPage 解析失败（HTTP ' + mpRes.status + '）');
    return { lines: out, count: 0, fatal: true };
  }
  if (obj.Result !== 0) {
    console.log('[mainPage] Result=' + obj.Result + ' Message=' + (obj.Message || ''));
    out.push('接口异常（Result=' + obj.Result + ' ' + (obj.Message || '') + '），Cookie 可能已失效');
    return { lines: out, count: 0, fatal: true };
  }

  const d = obj.Data || {};
  const nick = d.NickName || ctx.uid || '-';
  const dbm = d.DailyBenefitModule;
  console.log('mainPage status=' + mpRes.status + ' 账号=' + nick
    + (dbm && dbm.Count !== undefined ? ' | 激励任务进度 ' + (dbm.Process || 0) + '/' + dbm.Count : ''));

  const tasks = getTasks(d);
  const pending = tasks.filter(function (t) { return !t.finished; });
  const done = tasks.filter(function (t) { return t.finished; });

  console.log('任务合计 ' + tasks.length + ' 项 | 待执行 ' + pending.length + ' 项 / 已完成 ' + done.length + ' 项');

  // 多条目模块（激励任务这种奖励位清单）逐条打印，方便对账「一共几个、每个什么状态」
  function printDetail(t, indent) {
    if (!t.detail || t.detail.length < 2) return;
    t.detail.forEach(function (x) {
      const mark = x.status === '待完成' ? '○' : '●';
      console.log(indent + String(x.no).padStart(2) + '. ' + mark + ' ' + x.name + '  ' + x.status);
    });
  }

  if (done.length) {
    console.log('── 已完成任务（跳过）──');
    done.forEach(function (t) {
      const p = t.total > 0 ? '（' + t.process + '/' + t.total + '）' : (t.slots > 1 ? '' : '（1项）');
      console.log('   ✓ [' + t.label + '] ' + t.name + p);
      printDetail(t, '      ');
    });
    out.push('已跳过 ' + done.length + ' 项：' + done.map(function (t) { return t.name; }).join('、'));
  }

  let firstCall = true;
  let totalWaited = 0;
  let advAborted = false;

  for (const t of pending) {
    if (advAborted) break;

    const times = t.times;
    const altType = (t.taskType && String(t.taskType) !== String(t.type)) ? String(t.taskType) : '';
    console.log('── [' + t.label + '] ' + t.name
      + '（共 ' + t.slots + ' 条：待完成 ' + t.pendingSlots + ' / 已完成 ' + (t.slots - t.pendingSlots)
      + '，本次执行 ' + times + ' 次，type=' + t.type + '）');
    printDetail(t, '     ');

    let okCount = 0, rewardCount = 0, lastMsg = '';
    for (let i = 0; i < times; i++) {
      // [v3] 时长预算 + 签名熔断：触发则跳出整个 pending 循环，剩余任务下次运行补
      // [v3.1] 增加全局预算；熔断计数改为跨账号共享的 SIGN_STATE
      const streak = SIGN_STATE.failStreak;
      const overAccount = Date.now() - advStart > ADV_BUDGET_MS;
      const overGlobal = Date.now() - globalStart > TOTAL_BUDGET_MS;
      if (overAccount || overGlobal || streak >= SIGN_FAIL_LIMIT) {
        const why = streak >= SIGN_FAIL_LIMIT ? '签名网关熔断'
                  : (overGlobal ? '全局超时预算' : '单账号超时预算');
        out.push('广告任务中断（' + why + '），剩余下次补');
        console.log('[中断] ' + (streak >= SIGN_FAIL_LIMIT
          ? '签名连续失败 ' + streak + ' 次，熔断'
          : '超出' + (overGlobal ? '全局' : '单账号') + '广告时长预算'));
        advAborted = true;
        break;
      }

      let waitNote = '';
      if (!firstCall) {
        const waited = await randomWait(1, 3);
        totalWaited += waited;
        waitNote = '（等待' + waited + 's）';
      }
      firstCall = false;

      let r = await finishWatch(cookie, ctx, t.id, t.type);

      // [v3] 失败重试：不再直接放弃整张卡；finishWatch 内部每次重新 getSign，天然带新签名。
      //      熔断检查进 while 条件，否则一张卡内部就能把 streak 刷到阈值还继续重试。
      let attempt = 1;
      while (!r.ok && attempt <= RETRY_MAX
             && SIGN_STATE.failStreak < SIGN_FAIL_LIMIT
             && !/(已领取|已完成|上限|次数.*用完)/.test(r.msg || '')) {
        console.log('   第' + (i + 1) + '/' + times + '次失败（' + r.msg + '），重试 ' + attempt + '/' + RETRY_MAX);
        await randomWait(2, 4);
        // 只有参数类报错才换 type；签名类报错保持原 type，靠重新拿签名解决
        const useType = (altType && /(参数|type|非法|invalid|illegal)/i.test(r.msg || '')) ? altType : t.type;
        r = await finishWatch(cookie, ctx, t.id, useType);
        attempt++;
      }

      if (r.ok) {
        okCount++;
        if (r.rewards) rewardCount += r.rewards;
        console.log('   第' + (i + 1) + '/' + times + '次' + waitNote + ' ✓ ' + (r.rewards ? '完成（奖励×' + r.rewards + '）' : '进度+1'));
      } else {
        lastMsg = r.msg;
        console.log('   第' + (i + 1) + '/' + times + '次' + waitNote + ' ✗ 失败（' + r.msg + '）');
        break; // 重试耗尽后仍停该任务，继续下一张
      }
    }

    if (t.reward && t.pendingSlots > times) {
      console.log('   ↳ 该模块仍有 ' + (t.pendingSlots - times) + ' 个箱位未解锁，超过单次上限 ' + MAX_TIMES + ' 时下次继续');
    }
    // [v3] 预算守卫在首次请求前就 break 时 lastMsg 为空，补一个可读文案
    const msgNote = lastMsg || '未执行';
    if (okCount === times) {
      out.push('[' + t.label + '] ' + t.name + ' ' + times + '/' + times + ' 完成'
        + (rewardCount ? '（奖励×' + rewardCount + '）' : ''));
    } else {
      out.push('[' + t.label + '] ' + t.name + ' ' + okCount + '/' + times + '（' + msgNote + '）');
    }
  }

  if (totalWaited > 0) console.log('[随机等待] 广告任务累计等待 ' + totalWaited.toFixed(1) + ' 秒');

  // 惊喜福利（[v3] 任务已中断时一并跳过，不再为它白烧一次签名请求）
  if (!advAborted) {
    try {
      const sbResult = await doSurpriseBenefit(cookie, ctx, d);
      if (sbResult) out.push(sbResult);
    } catch (e) { console.log('surprise benefit error: ' + e); }
  }

  return { lines: out, count: pending.length, fatal: false };
}

// ===== 惊喜福利 =====
async function doSurpriseBenefit(cookie, ctx, d) {
  const sb = d && d.SurpriseBenefit;
  if (!sb || !sb.TaskId) {
    console.log('── [惊喜福利] 无任务');
    return null;
  }
  const name = sb.Title || '惊喜福利';

  if (sb.IsFinished === 1) {
    console.log('── [惊喜福利] ' + name + ' ✓ 已完成（跳过）');
    return '[惊喜福利] ' + name + ' 已完成';
  }

  if (Number(sb.IntervalTime) < 0) {
    const mins = Math.round(Math.abs(Number(sb.IntervalTime)) / 60000);
    console.log('── [惊喜福利] ' + name + ' 冷却中（约' + mins + '分钟，依据 IntervalTime）');
    return '[惊喜福利] ' + name + ' 冷却中（约' + mins + '分钟）';
  }

  const waited = await randomWait(1, 3);
  const r = await finishWatch(cookie, ctx, sb.TaskId, '0');
  console.log('── [惊喜福利] ' + name + '（等待' + waited + 's）'
    + (r.ok ? ' ✓ 成功' + (r.rewards ? '（奖励×' + r.rewards + '）' : '') : ' ✗ 失败（' + r.msg + '）'));
  return '[惊喜福利] ' + name + (r.ok ? (' 成功' + (r.rewards ? '（奖励×' + r.rewards + '）' : '')) : ' 失败');
}

// ===== 签到 =====
async function doCheckin(cookie, ctx) {
  // [v3] 熔断已触发时直接跳过，不再为签到烧两次签名超时
  if (SIGN_STATE.failStreak >= SIGN_FAIL_LIMIT) {
    console.log('[签到] 签名网关熔断，跳过');
    return '签名网关熔断，跳过签到';
  }

  const wcSign = await getSign(WEEK_CHECKIN_URL, 'get', {}, ctx);
  // [v3] 拿不到签名不裸发
  if (!wcSign) {
    console.log('[签到] 签名网关异常，跳过');
    return '签名网关异常，跳过签到';
  }
  const wcHeaders = baseHeaders(cookie, wcSign, false);
  const wcRes = await httpReq('GET', WEEK_CHECKIN_URL, wcHeaders, null);
  let already = false;
  try {
    const obj = JSON.parse(wcRes.body);
    already = isAlreadyCheckedIn(obj);
  } catch (e) { /* 解析失败则继续尝试签到 */ }
  if (already) { console.log('[签到] 今日已签到，跳过'); return '今日已签到'; }

  const waited = await randomWait(1, 3);
  console.log('[签到] 执行（等待' + waited + 's）...');
  const ckSign = await getSign(CHECKIN_URL, 'post', {}, ctx);
  if (!ckSign) {
    console.log('[签到] 签名网关异常，跳过');
    return '签名网关异常，跳过签到';
  }
  const ckHeaders = baseHeaders(cookie, ckSign, true);
  if (ctx.qdh) ckHeaders['qdh'] = ctx.qdh;
  const r = await httpReq('POST', CHECKIN_URL, ckHeaders, '');
  let ok = false, msg = '';
  try {
    const j = JSON.parse(r.body);
    ok = (j && (j.Result === 0 || j.ok === true || j.Success === true));
    msg = (j && (j.Message || j.message)) || ('HTTP ' + r.status);
  } catch (e) { msg = 'HTTP ' + r.status; }
  if (ok) { console.log('[签到] 成功'); return '签到成功'; }
  if (/已签到|已经签到|今日已|重复|today|repeat/i.test(msg)) { console.log('[签到] 服务端确认已签到: ' + msg); return '今日已签到'; }
  console.log('[签到] 失败: ' + msg);
  return '签到失败(' + msg + ')';
}

// ===== 抽奖 =====
async function doLottery(cookie, ctx) {
  // [v3] 熔断已触发时直接跳过
  if (SIGN_STATE.failStreak >= SIGN_FAIL_LIMIT) {
    console.log('[抽奖] 签名网关熔断，跳过');
    return '签名网关熔断，跳过抽奖';
  }

  const waited = await randomWait(1, 3);
  console.log('[抽奖] 执行（等待' + waited + 's）...');
  const ltSign = await getSign(LOTTERY_URL, 'post', {}, ctx);
  if (!ltSign) {
    console.log('[抽奖] 签名网关异常，跳过');
    return '签名网关异常，跳过抽奖';
  }
  const ltHeaders = baseHeaders(cookie, ltSign, true);
  if (ctx.qdh) ltHeaders['qdh'] = ctx.qdh;
  const r = await httpReq('POST', LOTTERY_URL, ltHeaders, '');
  let ok = false, msg = '', j = null;
  try {
    j = JSON.parse(r.body);
    ok = (j && (j.Result === 0 || j.ok === true || j.Success === true));
    msg = (j && (j.Message || j.message)) || ('HTTP ' + r.status);
  } catch (e) { msg = 'HTTP ' + r.status; }
  if (ok) {
    let prize = '';
    if (j && j.Data) {
      const p = j.Data.prizeName || j.Data.PrizeName || j.Data.rewardName || j.Data.RewardName || findValueByKey(j.Data, 'prizename');
      if (p) prize = '（' + p + '）';
    }
    console.log('[抽奖] 成功' + prize);
    return '抽奖成功' + prize;
  }
  if (/无抽奖|次数|没有|不足|用完|已用|机会|no.*(lottery|draw)|not.*enough/i.test(msg)) { console.log('[抽奖] 暂无次数: ' + msg); return '暂无可抽次数'; }
  console.log('[抽奖] 失败: ' + msg);
  return '抽奖失败(' + msg + ')';
}

// ===== 主流程（多账号版）=====
(async function () {
  const started = Date.now();

  let accounts = readAllAccounts();
  if (!accounts.length) {
    $notification.post('起点读书', '未配置 Cookie', '请在持久化存储写入 QDREADER_COOKIE（格式 {"uid":"cookie串"}）\n或用 Cookie 获取脚本自动捕获');
    console.log('no cookie');
    $done();
    return;
  }

  // [v3.1] 账号数上限：超出部分本次跳过，通知里明确列出，避免「以为跑了其实没跑」
  let skippedAccounts = [];
  if (accounts.length > MAX_ACCOUNTS) {
    skippedAccounts = accounts.slice(MAX_ACCOUNTS).map(function (a) { return a.uid; });
    console.log('[账号] 共 ' + accounts.length + ' 个，超出上限 ' + MAX_ACCOUNTS
      + '，本次跳过：' + skippedAccounts.join(', '));
    accounts = accounts.slice(0, MAX_ACCOUNTS);
  }
  console.log('共 ' + accounts.length + ' 个账号待执行：' + accounts.map(function (a) { return a.uid; }).join(', '));

  const allResults = [];

  for (let a = 0; a < accounts.length; a++) {
    const acct = accounts[a];
    console.log('\n########## 账号 ' + (a + 1) + '/' + accounts.length + '（uid=' + acct.uid + '）##########');

    const cm = parseCookie(acct.cookie);
    // [v3.1] globalStart：全局预算计时起点；签名熔断计数改由 SIGN_STATE 跨账号共享
    const ctx = { uid: acct.uid, qdh: cm['QDH'] || '', guid: cm['ywguid'] || '', qimei: cm['qid'] || '', globalStart: started };
    console.log('cookie loaded uid=' + ctx.uid + ' QDH length=' + ctx.qdh.length);

    const results = [];
    const parts = [];

    // 1) 看广告（含惊喜福利）
    try {
      const adv = await doAdvJobs(acct.cookie, ctx);
      adv.lines.forEach(function (l) { results.push(l); });
      // [v3] 签名网关异常与 Cookie 失效分开呈现，避免误导排查方向
      parts.push(adv.signError ? '签名网关异常'
              : (adv.circuitSkip ? '广告跳过(熔断)'
              : (adv.budgetSkip ? '广告跳过(预算)'
              : (adv.fatal ? '接口异常' : (adv.count ? ('看广告' + adv.count + '项') : '无看广告待办')))));
    } catch (e) { results.push('看广告异常: ' + (e && e.message || e)); }

    // 2) 签到
    try {
      const c = await doCheckin(acct.cookie, ctx);
      results.push('签到: ' + c);
      parts.push((c.indexOf('成功') >= 0 || c.indexOf('已签到') >= 0) ? '已签到' : '签到未成');
    } catch (e) { results.push('签到异常: ' + (e && e.message || e)); }

    // 3) 抽奖
    try {
      const l = await doLottery(acct.cookie, ctx);
      results.push('抽奖: ' + l);
      parts.push(l.indexOf('成功') >= 0 ? '已抽奖' : '抽奖未成');
    } catch (e) { results.push('抽奖异常: ' + (e && e.message || e)); }

    allResults.push({ uid: acct.uid, lines: results, parts: parts });

    if (a < accounts.length - 1) {
      const gap = await randomWait(2, 4);
      console.log('[多账号] 切换下一账号前等待 ' + gap + 's');
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log('\n===== 全部账号执行结束，总耗时 ' + elapsed + ' 秒 =====');

  const title = '起点福利中心 · ' + accounts.length + '个账号'
    + (skippedAccounts.length ? '（另跳过' + skippedAccounts.length + '个）' : '');
  let content = allResults.map(function (r) {
    return '【账号 ' + r.uid + '】' + r.parts.join(' / ') + '\n' + r.lines.join('\n');
  }).join('\n\n');
  if (skippedAccounts.length) {
    content += '\n\n⚠️ 超出上限 ' + MAX_ACCOUNTS + ' 个账号，本次未执行：' + skippedAccounts.join('、');
  }

  $notification.post('起点读书', title, content || '今日无待办');
  $done();
})();
