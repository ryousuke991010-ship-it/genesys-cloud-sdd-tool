/* 既存の組織から始める(続き): 営業時間・休業日をスケジュールグループから読む(読むだけ)
 * - 構築で使う名前(業務名_営業時間)のグループを選び、構築の本文とそっくり同じ形のスケジュールだけを読む
 *   (読み込んだものは構築で既存になり、検証でも設計どおりになる)
 * - 扱えない形・業務名の付かない名前・業務名を外すと重なる名前は読まず、未決事項で知らせる
 * - グループが複数あって決められない時は読まない
 * - 電話番号は、このアプリが作った「業務名_コールルーティング」からだけ読む(他で作られた同名のものからは読まない)
 * - 確定して計画すると、業務名付きで読み込んだスケジュールとグループは既存(触らない)になる */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = '既存の組織から営業時間・休業日・電話番号を読む(読むだけ)';

async function newProjectFromOrg(page, name) {
  await page.evaluate(() => { location.hash = '#/'; });
  await page.click('[data-act="new"]');
  await page.fill('form [name="name"]', name);
  await page.click('form button[type="submit"]');
  await page.waitForSelector('#chatInput');
  await page.click('.step[data-phase="design"]');
  await page.waitForSelector('#fromOrgBtn');
  await page.click('#fromOrgBtn');
  await page.waitForSelector('#commitBtn', { timeout: 15000 });
  return page.textContent('#phaseBody');
}

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    const store = await mockGenesys(page);
    store.schedules.push(
      { id: 'sc1', name: '既存組織_平日', start: '2024-01-01T09:00:00.000', end: '2024-01-01T18:00:00.000', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' },
      { id: 'sc2', name: '既存組織_土曜', start: '2024-01-06T10:00:00', end: '2024-01-06T15:30:00', rrule: 'FREQ=WEEKLY;BYDAY=SA' },
      { id: 'sc7', name: '日曜', start: '2024-01-07T10:00:00.000', end: '2024-01-07T12:00:00.000', rrule: 'FREQ=WEEKLY;BYDAY=SU' },
      { id: 'sc8', name: '既存組織_隔週', start: '2024-01-03T10:00:00.000', end: '2024-01-03T12:00:00.000', rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=WE' },
      { id: 'sc9', name: '既存組織_旧平日', start: '2023-05-01T09:00:00.000', end: '2023-05-01T18:00:00.000', rrule: 'FREQ=WEEKLY;BYDAY=MO' },
      { id: 'sc10', name: '既存組織_平日', start: '2026-08-13T00:00:00.000', end: '2026-08-14T00:00:00.000' },
      { id: 'sc3', name: '既存組織_毎日', start: '2024-01-01T08:00:00.000', end: '2024-01-01T09:00:00.000', rrule: 'FREQ=DAILY' },
      { id: 'sc4', name: '既存組織_年末', start: '2026-12-31T00:00:00.000', end: '2027-01-01T00:00:00.000' },
      { id: 'sc5', name: '既存組織_年始', start: '2027-01-01T00:00:00.000', end: '2027-01-04T00:00:00.000' },
      { id: 'sc6', name: '既存組織_<img src=x onerror="window.__xss=1">', start: '2026-05-05T00:00:00.000', end: '2026-05-06T00:00:00.000' }
    );
    store.schedulegroups.push(
      { id: 'g0', name: '別の業務の営業時間', timeZone: 'America/New_York', openSchedules: [{ id: 'sc2' }], holidaySchedules: [] },
      { id: 'g1', name: '既存組織_営業時間', timeZone: 'Asia/Tokyo',
        openSchedules: [{ id: 'sc1', name: '既存組織_平日' }, { id: 'sc2' }, { id: 'sc3' }, { id: 'sc7' }, { id: 'sc8' }, { id: 'sc9' }],
        holidaySchedules: [{ id: 'sc4', name: '既存組織_年末' }, { id: 'sc5' }, { id: 'sc6' }, { id: 'sc10' }], closedSchedules: [] }
    );
    await seedConnected(page, url);

    const design = await newProjectFromOrg(page, '既存組織');
    assert(design.includes('既存組織_営業時間」から読み込みました'), `業務名のグループを選ぶ: ${design}`);
    assert(/平日\s*月火水木金 09:00〜18:00/.test(design), `毎週の時間帯を営業時間にする(業務名_は外す): ${design}`);
    assert(/土曜\s*土 10:00〜15:30/.test(design), `秒なしの時刻も読む: ${design}`);
    assert(design.includes('2026-12-31 年末') && design.includes('2026-05-05'), `終日の休業日を読む: ${design}`);
    for (const n of ['既存組織_毎日', '既存組織_年始', '既存組織_隔週', '既存組織_旧平日']) assert(new RegExp(`「${n}」[^。]*構築で作る形`).test(design), `構築の本文と同じ形でない「${n}」は読まずに知らせる: ${design}`);
    assert(!design.includes('水 10:00') && !/月 09:00〜18:00/.test(design), '形の違うスケジュールを営業時間に入れない');
    assert(/「日曜」[^。]*は名前が「既存組織_」で始まらないため読み込んでいません/.test(design) && !/日 10:00/.test(design), `業務名の付かない名前は読まずに知らせる: ${design}`);
    assert(/「既存組織_平日」は、業務名を外した名前が他のスケジュールと同じ/.test(design) && !design.includes('2026-08-13'), `名前の重なる休業日は読まずに知らせる: ${design}`);
    assert(design.includes('IVR(音声メニュー)・電話番号は読み込んでいません') && !design.includes('営業時間・休業日・IVR'), '営業時間・休業日は読んだので未決事項から外す');
    assert(await page.evaluate(() => !window.__xss && !document.querySelector('#phaseBody img[src="x"]')), '組織の名前はそのまま表示しても実行されない');
    assert(store.writes.length === 0, `組織に書き込まない: ${store.writes}`);

    // 確定して計画すると、業務名付きで読み込んだスケジュールとグループは既存として触らない
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const rows = await page.$$eval('#planArea table tbody tr', trs => trs.map(tr => tr.textContent));
    for (const n of ['既存組織_平日', '既存組織_土曜', '既存組織_年末', '既存組織_営業時間']) {
      const r = rows.find(x => x.includes(n));
      assert(r && r.includes('既存(触らない)'), `読み込んだ「${n}」は既存として触らない: ${r}`);
    }
    assert(!rows.some(x => x.includes('既存組織_日曜')), '読まなかったスケジュールは計画に出ない');
    assert(store.writes.length === 0, `計画でも組織に書き込まない: ${store.writes}`);

    // 電話番号: このアプリが作った「業務名_コールルーティング」からだけ読む
    store.ivrs.push(
      { id: 'ivr1', name: '既存組織_コールルーティング', description: '[Genesys SDD Studio] 既存組織', dnis: ['+81312345678', '+81312345679'], scheduleGroup: { id: 'g1' } },
      { id: 'ivr3', name: '別業務_コールルーティング', description: '[Genesys SDD Studio] 別業務', dnis: ['+81388888888'], scheduleGroup: { id: 'g0' } },
      { id: 'ivr2', name: '他業務_コールルーティング', description: '手作業で作成', dnis: ['+81399999999'] }
    );
    const withNumbers = await newProjectFromOrg(page, '既存組織');
    assert(withNumbers.includes('+81312345678') && withNumbers.includes('+81312345679') && withNumbers.includes('コールルーティング「既存組織_コールルーティング」から読み込みました'), `このアプリが作ったコールルーティングの電話番号を読む: ${withNumbers}`);
    assert(withNumbers.includes('IVR(音声メニュー)は読み込んでいません') && !withNumbers.includes('・電話番号は読み込んでいません'), `読んだ電話番号は未決事項から外す: ${withNumbers}`);
    // IVRの内容を決めるまでは確定できない(空のフローにコールルーティングを付け替えない)
    assert(await page.isDisabled('#commitBtn'), 'IVRが未設計のまま電話番号だけでは確定できない');
    assert(store.writes.length === 0, `組織に書き込まない: ${store.writes}`);

    // グループが複数あり、業務名のグループが無い時は読まない
    const other = await newProjectFromOrg(page, '別業務');
    assert(other.includes('どれがこの業務のものか決められない') && other.includes('営業時間・休業日・IVR'), `決められない時は読まない: ${other}`);
    assert(!other.includes('09:00〜18:00'), '営業時間を推測で入れない');
    assert(!other.includes('+81388888888') && other.includes('時間外・休業日の設定が外れるおそれ'), `営業時間を読めない時は電話番号も読まない: ${other}`);
    const foreign = await newProjectFromOrg(page, '他業務');
    assert(!foreign.includes('+81399999999') && foreign.includes('このアプリ以外で作られたため電話番号は読み込んでいません'), `他で作られた同名のコールルーティングからは番号を読まない: ${foreign}`);
    // コールルーティングを読む権限が無くても、他の読み込み結果は残す
    await page.route(/\/api\/v2\/architect\/ivrs\?/, route => route.fulfill({ status: 403, json: { message: 'Forbidden' } }));
    const denied = await newProjectFromOrg(page, '既存組織');
    assert(denied.includes('平日') && denied.includes('コールルーティングを読めなかったため'), `権限が無くても他の読み込みは残す: ${denied}`);
    assert(store.writes.length === 0, `組織に書き込まない: ${store.writes}`);

    assert(!errors.some(e => !/403/.test(e)), `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
