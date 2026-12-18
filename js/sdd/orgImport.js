/* 既存の組織から始める(読むだけ): 組織のスキル・後処理コード・キューを読み、設計書の案(未確定)を作る
 *
 * 組織には一切書き込まない。読む一覧は構築・検証ですでに使っている公開APIだけ:
 *   GET /api/v2/routing/skills       (SkillEntityListing: entities[].name, pageCount)
 *   GET /api/v2/routing/wrapupcodes  (WrapupCodeEntityListing: entities[].name, pageCount)
 *   GET /api/v2/routing/queues       (QueueEntityListing: entities[].name / description, pageCount)
 * 営業時間・休業日・IVR・電話番号・キューに必要なスキルは形の対応が確かでないため読まず、未決事項として残す。
 * 読み込んだ設定は組織に既にあるので、構築しても「既存(触らない)」となり上書きされない。
 */
import { gcGet } from '../core/gcApi.js';
import { normalizeSpec } from './spec.js';

const MAX_PAGES = 20; // 1ページ100件 × 20 = 2000件まで(それ以上は読み切れなかったことを未決事項で知らせる)

/** 一覧を全ページ読む。{ names: [{ name, description }], truncated } */
async function listAll(path) {
  const out = [];
  let page = 1;
  let pageCount = 1;
  do {
    const data = await gcGet(`${path}?pageSize=100&pageNumber=${page}`);
    if (!data || !Array.isArray(data.entities)) throw new Error(`${path} の応答形式が想定と違います(権限不足またはAPI仕様変更の可能性)。`);
    data.entities.forEach(e => { if (typeof e?.name === 'string' && e.name.trim()) out.push({ name: e.name.trim(), description: typeof e.description === 'string' ? e.description : '' }); });
    pageCount = Number(data.pageCount) || 1;
    page++;
  } while (page <= pageCount && page <= MAX_PAGES);
  return { items: out, truncated: pageCount > MAX_PAGES };
}

/** 組織を読んで設計書の案を作る(書き込みなし) */
export async function specFromOrg(businessName, onProgress = () => {}) {
  onProgress('スキルを読み込み中…');
  const skills = await listAll('/api/v2/routing/skills');
  onProgress('後処理コードを読み込み中…');
  const wrapups = await listAll('/api/v2/routing/wrapupcodes');
  onProgress('キューを読み込み中…');
  const queues = await listAll('/api/v2/routing/queues');
  const open = [
    '営業時間・休業日・IVR(音声メニュー)・電話番号は読み込んでいません。ヒアリングで決めてください。',
    '各キューに必要なスキルは読み込んでいません。必要ならヒアリングで決めてください。'
  ];
  [['スキル', skills], ['後処理コード', wrapups], ['キュー', queues]].forEach(([label, r]) => {
    if (r.truncated) open.push(`${label}が多いため、先頭の${r.items.length}件だけを読み込みました。`);
  });
  const uniq = list => [...new Set(list)];
  return normalizeSpec({
    business: { name: businessName, summary: '既存の組織から読み込んだ設定(読み込み時点のもの)' },
    skills: uniq(skills.items.map(x => x.name)),
    wrapupCodes: uniq(wrapups.items.map(x => x.name)),
    queues: queues.items.filter((q, i, a) => a.findIndex(x => x.name === q.name) === i).map(q => ({ name: q.name, description: q.description, skills: [] })),
    openQuestions: open
  });
}
