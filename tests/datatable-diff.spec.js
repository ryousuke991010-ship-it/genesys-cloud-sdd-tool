/* データテーブル: 構築後に組織側で行の値・列が変わった時、計画では違いを補足として知らせ(既存の行・列は変更しない)、
 * 検証では値・列の違いを不一致にする(組織にだけある行は設計書に書いていないので不一致にしない) */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = 'データテーブルの既存の行・列の違い';

const SPEC = {
  business: { name: '表差分', summary: 'データテーブルの違いの確認' },
  timeZone: 'Asia/Tokyo',
  hours: [], holidays: [], skills: [], wrapupCodes: [], queues: [],
  dataTables: [{ name: '表差分_案内', description: '', key: 'コード', columns: [{ name: '文言', type: 'string' }, { name: '優先', type: 'integer' }, { name: '有効', type: 'boolean' }],
    rows: [{ key: 'A1', 文言: 'あ', 優先: 1, 有効: true }, { key: 'A2', 文言: 'い', 優先: 2, 有効: false }] }],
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

    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '表差分');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '案内文の表を作りたい');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');

    // 1回目の構築 → 検証は全件一致(型の違う値 1 / "1"、false / 未設定 を違いとみなさない)
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('text=件を新しく作成', { timeout: 30000 });
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea', { timeout: 90000 });
    const table = store.datatables.find(t => t.name === '表差分_案内');
    assert(table && store.rows[table.id].length === 2, '表と2行が作られた');
    store.rows[table.id][1] = { key: 'A2', 文言: 'い', 優先: '2' }; // 組織が数値を文字列で返す・false の列を省く場合も一致とみなす
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const v1 = await page.textContent('#verifyArea');
    assert(v1.includes('不一致 0'), `構築直後は一致: ${v1}`);

    // 組織側で行の値を変え、設計書に無い行を足し、列「有効」を消す
    store.rows[table.id][0] = { ...store.rows[table.id][0], 文言: '変更後' };
    store.rows[table.id].push({ key: 'Z9', 文言: '手作業' });
    delete table.schema.properties['有効'];
    const writesBefore = store.writes.length;

    // 検証: 値と列の違いは不一致。組織にだけある行は不一致の理由にしない
    await page.click('#verifyBtn');
    await page.waitForFunction(prev => { const a = document.querySelector('#verifyArea'); return a.querySelector('table') && a.textContent !== prev; }, v1, { timeout: 30000 });
    const v2 = await page.textContent('#verifyArea');
    assert(v2.includes('値が設計書と違う行 1件(キー: A1)'), `値の違いを検証で出す: ${v2}`);
    assert(v2.includes('列「有効」が組織にありません'), `列の不足を検証で出す: ${v2}`);
    assert(!v2.includes('設計書に無い行'), `組織にだけある行は検証の不一致にしない: ${v2}`);
    assert(v2.includes('不一致 1'), `表1件が不一致: ${v2}`);

    // 計画し直す: 違いを補足として知らせ、既存の行・列は変更しない(書き込みが起きない)
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForFunction(() => (document.querySelector('#planArea')?.textContent || '').includes('組織の表と設計書の違い'), null, { timeout: 30000 });
    const plan = await page.textContent('#planArea');
    assert(plan.includes('値が設計書と違う行 1件(キー: A1)'), `値の違いを計画で知らせる: ${plan}`);
    assert(plan.includes('列「有効」が組織にありません'), `列の不足を計画で知らせる: ${plan}`);
    assert(plan.includes('設計書に無い行 1件(キー: Z9)'), `組織にだけある行を参考として知らせる: ${plan}`);
    assert(plan.includes('既存の列・行は変更しない'), `変更しない方針を案内する: ${plan}`);
    assert(store.writes.length === writesBefore, `計画・検証で書き込みをしない: ${store.writes.slice(writesBefore).join(', ')}`);
    assert(store.rows[table.id].find(r => r.key === 'A1').文言 === '変更後', '組織の行は変更していない');

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
