/* 構築の途中で失敗した時の「続きから再実行」:
 * 1回目でスケジュールグループの作成とデータテーブルの2行目が失敗 → 計画し直すと、作成済みは既存扱い(IDで再利用)、
 * 失敗したグループだけ作成、データテーブルは未登録の行だけ追加 → 重複を作らず、検証で全件一致する */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = '構築の続きから再実行';

const SPEC = {
  business: { name: '再開', summary: '再実行の確認' },
  timeZone: 'Asia/Tokyo',
  hours: [{ name: '平日', days: ['MO', 'TU', 'WE', 'TH', 'FR'], open: '09:00', close: '18:00' }],
  holidays: [{ name: '大晦日', date: '2026-12-31' }],
  skills: ['一般'],
  wrapupCodes: ['解決'],
  queues: [{ name: '再開_窓口', description: '', skills: [] }],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '再開_窓口' }], noInput: { action: 'disconnect' }, afterHoursMessage: '時間外です', holidayMessage: '休業日です' },
  dataTables: [{ name: '再開_案内', description: '', key: 'コード', columns: [{ name: '文言', type: 'string' }], rows: [{ key: 'A1', 文言: 'あ' }, { key: 'A2', 文言: 'い' }, { key: 'A3', 文言: 'う' }] },
    { name: '再開_他', description: '', key: 'コード', columns: [{ name: '文言', type: 'string' }], rows: [{ key: 'B1', 文言: 'え' }] }],
  openQuestions: []
};

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    await page.route('https://api.anthropic.com/v1/messages', async route => {
      const body = JSON.parse(route.request().postData());
      const text = body.system.includes('設計書の作成') ? '```json\n' + JSON.stringify(SPEC) + '\n```' : '了解しました。';
      await route.fulfill({ json: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
    });
    const store = await mockGenesys(page);
    // 他で作られた同名のデータテーブル(行は空)。1回目・2回目とも行を追加してはいけない
    store.datatables.push({ id: 'dt-other', name: '再開_他', description: '', schema: { properties: { key: {}, 文言: {} } } });

    // 1回目だけ失敗させる(後から登録したrouteが優先される。書き込みの5xxは再試行されない)
    let failGroup = true;
    let rowPosts = 0;
    await page.route('https://api.mypurecloud.jp/api/v2/architect/schedulegroups', async route => {
      if (route.request().method() === 'POST' && failGroup) { failGroup = false; return route.fulfill({ status: 503, json: { message: 'Service Unavailable' } }); }
      return route.fallback();
    });
    await page.route(/\/api\/v2\/flows\/datatables\/[^/]+\/rows$/, async route => {
      if (route.request().method() === 'POST' && ++rowPosts === 2) return route.fulfill({ status: 500, json: { message: 'Internal Error' } });
      return route.fallback();
    });

    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '再開');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '平日9時から18時の窓口');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');

    // 1回目の構築(途中で失敗)
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('text=件を新しく作成', { timeout: 30000 });
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea', { timeout: 90000 });
    const r1 = await page.textContent('#resultArea');
    assert((r1.match(/失敗/g) || []).length === 2, `1回目はグループとデータテーブルの2件が失敗: ${r1}`);
    assert(store.schedulegroups.length === 0, 'グループは作られていない');
    const table = store.datatables.find(t => t.name === '再開_案内');
    assert(table && store.rows[table.id].length === 1, '行は1件だけ登録された');

    // 1回目の結果をそのまま検証すると、未登録の行を見逃さない
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const v1 = await page.textContent('#verifyArea');
    assert(v1.includes('2行が登録されていません'), `途中で失敗した表の行不足を検証で出す: ${v1}`);

    // 2回目: 計画し直す
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('#planArea').textContent.includes('件を新しく作成'), null, { timeout: 30000 });
    const plan = await page.textContent('#planArea');
    assert(plan.includes('1件を新しく作成'), `作成はグループの1件だけ: ${plan}`);
    assert(plan.includes('2件が未登録のため、その行だけを追加'), `データテーブルは不足行だけ: ${plan}`);
    assert(plan.includes('前回までの構築で作成済み'), '作成済みのものは既存として案内する');

    const counts = () => ({ skills: store.skills.length, queues: store.queues.length, schedules: store.schedules.length, wrap: store.wrapupcodes.length, tables: store.datatables.length });
    const before = counts();
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    const modal = await page.textContent('.modal');
    assert(modal.includes('[行を追加]') && modal.includes('再開_案内'), `確認ダイアログに行の追加を明示: ${modal}`);
    assert(!modal.includes('ACDスキル「一般」'), '作成済みのスキルは確認対象に入らない');
    await page.click('.modal [data-act="ok"]');
    await page.waitForFunction(() => document.querySelectorAll('#resultArea .badge-danger').length === 0 && document.querySelector('#resultArea'), null, { timeout: 90000 });

    assert(JSON.stringify(counts()) === JSON.stringify(before), `重複を作らない: ${JSON.stringify(before)} → ${JSON.stringify(counts())}`);
    const keys = store.rows[table.id].map(r => r.key).sort();
    assert(JSON.stringify(keys) === '["A1","A2","A3"]', `行は重複なく3件: ${keys}`);
    const group = store.schedulegroups[0];
    assert(store.schedulegroups.length === 1 && group.openSchedules.length === 1 && group.holidaySchedules.length === 1, `グループは1回目のスケジュールIDを使う: ${JSON.stringify(group)}`);
    assert(store.schedules.some(s => s.id === group.openSchedules[0].id), 'グループの営業時間は既存のスケジュール');
    assert(!(store.rows['dt-other'] || []).length && !store.writes.some(w => w.includes('dt-other')), '他で作られた表には2回目も行を追加しない');

    // 2回目の結果を検証すると、全件一致
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForFunction(() => /検証/.test(document.querySelector('#verifyArea')?.textContent || '') && document.querySelector('#verifyArea table'), null, { timeout: 30000 });
    await page.waitForFunction(prev => document.querySelector('#verifyArea').textContent !== prev, v1, { timeout: 30000 });
    const v2 = await page.textContent('#verifyArea');
    assert(v2.includes('不一致 0'), `再実行後は全件一致: ${v2}`);

    assert(!errors.some(e => !/50[03]/.test(e)), `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
