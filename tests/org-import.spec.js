/* 既存の組織から始める(読むだけ): 組織のスキル・後処理コード・キューを読んで設計書の案にする
 * 組織に書き込まないこと、外部の名前を安全に表示すること、構築の計画で読み込んだものを「既存(触らない)」にすること */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = '既存の組織から設計書の案を作る(読むだけ)';

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    const store = await mockGenesys(page);
    store.skills.push({ id: 's1', name: '請求' }, { id: 's2', name: '解約' });
    store.wrapupcodes.push({ id: 'w1', name: '解決' }, { id: 'w2', name: '折り返し' });
    store.queues.push({ id: 'q1', name: '請求窓口', description: '請求のお問い合わせ' }, { id: 'q2', name: '<img src=x onerror="window.__xss=1">', description: '' });

    // スキルは2ページに分かれて返る(全ページを読むこと)
    await page.route(/\/api\/v2\/routing\/skills\?/, route => {
      const n = Number(new URL(route.request().url()).searchParams.get('pageNumber') || 1);
      return route.fulfill({ json: { entities: n === 1 ? store.skills : [{ id: 's3', name: '2ページ目のスキル' }], pageNumber: n, pageCount: 2 } });
    });
    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '既存組織');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');

    await page.click('.step[data-phase="design"]');
    await page.waitForSelector('#fromOrgBtn');
    await page.click('#fromOrgBtn');
    await page.waitForSelector('#commitBtn', { timeout: 15000 });
    const design = await page.textContent('#phaseBody');
    assert(design.includes('設計書の案') && design.includes('組織からの読み込み'), `読み込みで作った未確定の案として出す: ${design.slice(0, 120)}`);
    for (const n of ['請求', '解約', '2ページ目のスキル', '解決', '折り返し', '請求窓口', '請求のお問い合わせ']) assert(design.includes(n), `組織の「${n}」を読み込む`);
    assert(design.includes('営業時間・休業日・IVR') && design.includes('読み込んでいません'), '読み込まないものは未決事項として残す');
    assert(await page.evaluate(() => !window.__xss && !document.querySelector('#phaseBody img[src="x"]')), '組織の名前はそのまま表示しても実行されない');
    assert(store.writes.length === 0, `組織に書き込まない: ${store.writes}`);

    // 確定して構築の計画を作ると、読み込んだものは既存として触らない
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const rows = await page.$$eval('#planArea table tbody tr', trs => trs.map(tr => tr.textContent));
    for (const n of ['請求窓口', '解約', '折り返し']) {
      const r = rows.find(x => x.includes(n));
      assert(r && r.includes('既存(触らない)'), `読み込んだ「${n}」は既存として触らない: ${r}`);
    }
    assert(store.writes.length === 0, `計画でも組織に書き込まない: ${store.writes}`);

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
