/* 既存の組織から始める(読むだけ): 組織のスキル・後処理コード・キュー・営業時間・休業日を読み、設計書の案(未確定)を作る
 *
 * 組織には一切書き込まない。読む一覧は構築・検証ですでに使っている公開APIだけ:
 *   GET /api/v2/routing/skills          (SkillEntityListing: entities[].name, pageCount)
 *   GET /api/v2/routing/wrapupcodes     (WrapupCodeEntityListing: entities[].name, pageCount)
 *   GET /api/v2/routing/queues          (QueueEntityListing: entities[].name / description, pageCount)
 *   GET /api/v2/architect/schedulegroups (ScheduleGroupEntityListing: entities[].name / timeZone / openSchedules[] / holidaySchedules[] / closedSchedules[])
 *   GET /api/v2/architect/schedules/{id} (Schedule: name / start / end / rrule)
 *   GET /api/v2/architect/ivrs?name=…    (IVREntityListing: entities[].name / description / dnis[])
 * 電話番号は、構築で使う名前(業務名_コールルーティング)のコールルーティングのうち、このアプリが作ったもの(説明文に目印)だけから読む。
 * 営業時間・休業日は、このアプリが構築で作る形とそっくり同じもの(設計書に戻して構築の本文を作ると一致するもの)だけを読む。
 * そうすれば読み込んだスケジュールは構築で「既存」になり、検証でも設計どおりと判定される。
 * それ以外の形・IVR・電話番号・キューに必要なスキルは読まず、未決事項として残す。
 * 読み込んだ設定は組織に既にあるので、構築しても「既存(触らない)」となり上書きされない。
 */
import { gcGet, findByName } from '../core/gcApi.js';
import { normalizeSpec, DAYS } from './spec.js';
import { scheduleGroupName, scheduleName, schedulePayload, compareSchedule } from './builder.js';
import { MANAGED_MARK, callRoutingName } from './flowYaml.js';

const MAX_PAGES = 20; // 1ページ100件 × 20 = 2000件まで(それ以上は読み切れなかったことを未決事項で知らせる)

/** 一覧を全ページ読む。{ items: [{ name, description, ...応答の項目 }], truncated } */
async function listAll(path) {
  const out = [];
  let page = 1;
  let pageCount = 1;
  do {
    const data = await gcGet(`${path}?pageSize=100&pageNumber=${page}`);
    if (!data || !Array.isArray(data.entities)) throw new Error(`${path} の応答形式が想定と違います(権限不足またはAPI仕様変更の可能性)。`);
    data.entities.forEach(e => { if (typeof e?.name === 'string' && e.name.trim()) out.push({ ...e, name: e.name.trim(), description: typeof e.description === 'string' ? e.description : '' }); });
    pageCount = Number(data.pageCount) || 1;
    page++;
  } while (page <= pageCount && page <= MAX_PAGES);
  return { items: out, truncated: pageCount > MAX_PAGES };
}

const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

/** 'YYYY-MM-DDTHH:MM[:SS[.sss]]'(タイムゾーンなし)を { date, time:'HH:MM' } に。秒以下が0でなければ null */
function splitDateTime(v) {
  const m = DATETIME_RE.exec(typeof v === 'string' ? v : '');
  if (!m || Number(m[4] || 0) || Number(m[5] || 0)) return null;
  return { date: m[1], time: `${m[2]}:${m[3]}` };
}

function nextDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** 毎週繰り返しの1日の時間帯(FREQ=WEEKLY;BYDAY=…、同じ日の開始〜終了)なら営業時間の候補に */
function toHours(s, name) {
  const m = /^FREQ=WEEKLY;BYDAY=([A-Z,]+)$/.exec(String(s.rrule || ''));
  if (!m) return null;
  const days = m[1].split(',');
  if (!days.length || days.some(d => !DAYS.includes(d))) return null;
  const a = splitDateTime(s.start), b = splitDateTime(s.end);
  if (!a || !b || a.date !== b.date || a.time >= b.time) return null;
  return { name, days: DAYS.filter(d => days.includes(d)), open: a.time, close: b.time };
}

/** 繰り返しなしの終日(その日の0時〜翌日0時)なら休業日の候補に */
function toHoliday(s, name) {
  if (s.rrule) return null;
  const a = splitDateTime(s.start), b = splitDateTime(s.end);
  if (!a || !b || a.time !== '00:00' || b.time !== '00:00' || b.date !== nextDate(a.date)) return null;
  return { name, date: a.date };
}

/** 構築はスケジュール名の前に「業務名_」を付けるので、付いていれば外す */
function bareName(name, businessName) {
  const prefix = `${businessName}_`;
  return name.startsWith(prefix) && name.length > prefix.length ? { name: name.slice(prefix.length), prefixed: true } : { name, prefixed: false };
}

const listNames = names => names.slice(0, 5).map(n => `「${n}」`).join('') + (names.length > 5 ? ` ほか${names.length - 5}件` : '');

/**
 * 営業時間・休業日を、スケジュールグループ1つから読む。読むグループは、構築で使う名前(業務名_営業時間)のもの、
 * それが無くグループが1つだけならそのグループ。複数あって決められない時は読まずに未決事項で知らせる。
 */
async function readSchedules(businessName, open, onProgress) {
  const groups = await listAll('/api/v2/architect/schedulegroups');
  if (!groups.items.length) return null;
  const builtName = scheduleGroupName({ business: { name: businessName } });
  const named = groups.items.find(g => g.name === builtName);
  const group = named || (groups.items.length === 1 ? groups.items[0] : null);
  if (!group) {
    open.push(`スケジュールグループが複数(${listNames(groups.items.map(g => g.name))})あり、どれがこの業務のものか決められないため、営業時間・休業日は読み込んでいません。ヒアリングで決めてください。`);
    return null;
  }
  const spec = { business: { name: businessName } };
  const hours = [], holidays = [], skipped = [], unprefixed = [], dupes = [];
  const seen = new Set(); // 営業時間・休業日をまたいで、構築時の名前(業務名_名前)がぶつからないようにする
  const read = async (refs, kind, convert, out) => {
    for (const ref of Array.isArray(refs) ? refs : []) {
      const label = ref?.name || ref?.id || '(名前なし)';
      if (!ref?.id) { skipped.push(label); continue; }
      onProgress(`スケジュール「${label}」を読み込み中…`);
      const s = await gcGet(`/api/v2/architect/schedules/${encodeURIComponent(ref.id)}`);
      if (!s || typeof s.name !== 'string' || !s.name.trim()) { skipped.push(label); continue; }
      const n = bareName(s.name.trim(), businessName);
      // 既存のグループ(業務名_営業時間)をそのまま使う時、業務名の付かないスケジュールは構築で別名の新規になりグループに入らないので読まない
      if (!n.prefixed && named) { unprefixed.push(s.name); continue; }
      const item = convert(s, n.name);
      // 設計書に戻して構築の本文を作り、組織のものと一致する時だけ読む(一致しないと検証で違いが出る)
      if (!item || compareSchedule(s, schedulePayload(kind, item, scheduleName(spec, n.name))).length) { skipped.push(s.name); continue; }
      if (seen.has(n.name)) { dupes.push(s.name); continue; }
      seen.add(n.name);
      out.push(item);
    }
  };
  await read(group.openSchedules, 'hours', toHours, hours);
  await read(group.holidaySchedules, 'holiday', toHoliday, holidays);
  open.push(`営業時間・休業日はスケジュールグループ「${group.name}」から読み込みました。`);
  if (!named) open.push(`構築すると、スケジュールとグループは「${businessName}_」で始まる名前で新しく作られます(グループ「${group.name}」と元のスケジュールは変更しません)。`);
  if (skipped.length) open.push(`スケジュール${listNames(skipped)}は、このアプリが構築で作る形(毎週の1日の時間帯・終日の休業日)と同じではないか読み取れなかったため、読み込んでいません。必要ならヒアリングで決めてください。`);
  if (unprefixed.length) open.push(`スケジュール${listNames(unprefixed)}は名前が「${businessName}_」で始まらないため読み込んでいません(構築するとグループ「${group.name}」の外に別名で作られてしまうため)。必要ならヒアリングで決めてください。`);
  if (dupes.length) open.push(`スケジュール${listNames(dupes)}は、業務名を外した名前が他のスケジュールと同じになるため読み込んでいません。`);
  if (Array.isArray(group.closedSchedules) && group.closedSchedules.length) open.push(`スケジュールグループ「${group.name}」の休止時間(closedSchedules)は読み込んでいません。`);
  return { timeZone: typeof group.timeZone === 'string' && group.timeZone ? group.timeZone : undefined, hours, holidays, groupId: group.id, named: Boolean(named) };
}

/**
 * 電話番号を、構築で使う名前(業務名_コールルーティング)のコールルーティングから読む。
 * - このアプリが作ったもの(説明文に目印)だけを読む。他で作られた同名のものは構築でも触らないので、番号を設計書に入れない。
 * - 構築はコールルーティングのスケジュールグループ・時間外の行き先も設計書の内容に置き換えるので、
 *   そのコールルーティングが今つながっているグループ(業務名_営業時間)から営業時間を読めた時だけ読む(読めないまま構築すると時間外の設定が外れるため)。
 * - 読めなかった時(権限が無い等)も、他の読み込み結果は残して未決事項で知らせる。
 */
async function readNumbers(businessName, sched, open) {
  const name = callRoutingName({ business: { name: businessName } });
  let ivr;
  try {
    ivr = await findByName('/api/v2/architect/ivrs', name);
  } catch {
    open.push(`コールルーティングを読めなかったため(権限が無い等)、電話番号は読み込んでいません。`);
    return null;
  }
  if (!ivr) return null;
  if (!String(ivr.description || '').includes(MANAGED_MARK)) {
    open.push(`同名のコールルーティング「${name}」がありますが、このアプリ以外で作られたため電話番号は読み込んでいません(構築でも変更しません)。`);
    return null;
  }
  const numbers = [...new Set((Array.isArray(ivr.dnis) ? ivr.dnis : []).filter(n => typeof n === 'string' && n.trim()).map(n => n.trim()))];
  if (!numbers.length) return null;
  if (!sched?.named || !ivr.scheduleGroup?.id || ivr.scheduleGroup.id !== sched.groupId) {
    open.push(`コールルーティング「${name}」の電話番号は読み込んでいません。つながっているスケジュールグループ(${scheduleGroupName({ business: { name: businessName } })})から営業時間を読めなかったため、このまま構築すると時間外・休業日の設定が外れるおそれがあります。営業時間と電話番号をヒアリングで決めてください。`);
    return null;
  }
  open.push(`電話番号はコールルーティング「${name}」から読み込みました。構築すると、このコールルーティングはこの設計書の着信フローに付け替えられます。IVR(音声メニュー)の内容は読み込んでいないため、ヒアリングで決めてから構築してください。`);
  return numbers;
}

/** 組織を読んで設計書の案を作る(書き込みなし) */
export async function specFromOrg(businessName, onProgress = () => {}) {
  onProgress('スキルを読み込み中…');
  const skills = await listAll('/api/v2/routing/skills');
  onProgress('後処理コードを読み込み中…');
  const wrapups = await listAll('/api/v2/routing/wrapupcodes');
  onProgress('キューを読み込み中…');
  const queues = await listAll('/api/v2/routing/queues');
  onProgress('営業時間・休業日を読み込み中…');
  const open = [];
  const sched = await readSchedules(businessName, open, onProgress);
  onProgress('電話番号を読み込み中…');
  const numbers = await readNumbers(businessName, sched, open);
  const notRead = [...(sched ? [] : ['営業時間・休業日']), 'IVR(音声メニュー)', ...(numbers ? [] : ['電話番号'])];
  open.unshift(`${notRead.join('・')}は読み込んでいません。ヒアリングで決めてください。`,
  '各キューに必要なスキルは読み込んでいません。必要ならヒアリングで決めてください。');
  [['スキル', skills], ['後処理コード', wrapups], ['キュー', queues]].forEach(([label, r]) => {
    if (r.truncated) open.push(`${label}が多いため、先頭の${r.items.length}件だけを読み込みました。`);
  });
  const uniq = list => [...new Set(list)];
  const uniqBy = list => list.filter((x, i, a) => a.findIndex(y => y.name === x.name) === i);
  return normalizeSpec({
    business: { name: businessName, summary: '既存の組織から読み込んだ設定(読み込み時点のもの)' },
    ...(sched?.timeZone ? { timeZone: sched.timeZone } : {}),
    hours: sched ? sched.hours : [],
    holidays: sched ? sched.holidays : [],
    skills: uniq(skills.items.map(x => x.name)),
    wrapupCodes: uniq(wrapups.items.map(x => x.name)),
    queues: uniqBy(queues.items).map(q => ({ name: q.name, description: q.description, skills: [] })),
    ...(numbers ? { callRouting: { numbers } } : {}),
    openQuestions: open
  });
}
