/* キューの詳細設定(応答目標・呼び出し時間・後処理・言語)
 * 1) 設計書: 正規化と検査(範囲外の値・時間で終わる方式の制限時間)
 * 2) 構築: 新しく作るキューにだけ公開API仕様の形(mediaSettings.call.serviceLevel / acwSettings)で設定し、既存のキューは変更しない
 * 3) 検証: 作ったキューを取り直して設計どおりか確かめ、違えば不一致にする */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = 'キューの詳細設定(応答目標・呼び出し時間・後処理・言語)';

const SPEC = {
  business: { name: '詳細', summary: 'キューの詳細設定' },
  timeZone: 'Asia/Tokyo', hours: [], holidays: [], skills: [], wrapupCodes: ['解決'],
  queues: [
    { name: '詳細_新規', description: '新しく作る', skills: [], serviceLevel: { percent: 80, seconds: 20 }, alertingSeconds: 12, language: 'ja-JP', acw: { mode: 'MANDATORY_TIMEOUT', timeoutSeconds: 60 } },
    { name: '詳細_既存', description: '組織にある', skills: [], serviceLevel: { percent: 90, seconds: 10 } }
  ],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '詳細_新規' }], noInput: { action: 'disconnect' }, afterHoursMessage: '', holidayMessage: '' },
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
    store.queues.push({ id: 'q-existing', name: '詳細_既存', description: '他の担当者が作成' });
    await seedConnected(page, url);

    // 1) 正規化と検査
    const r1 = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const s = m.normalizeSpec({ queues: [
        { name: 'A', serviceLevel: { percent: '80', seconds: '20' }, acw: { mode: 'mandatory_timeout' } },
        { name: 'B', serviceLevel: { percent: 150, seconds: 0.5 }, acw: { mode: 'OPTIONAL', timeoutSeconds: 30 } },
        { name: 'C', serviceLevel: { percent: 80 }, acw: { mode: 'なし' } },
        { name: 'D', serviceLevel: { percent: 0.8, seconds: 20 } },
        { name: 'E', alertingSeconds: 7.5, language: '日本語' },
        { name: 'F', language: 'zh_hant_tw' }
      ] });
      return { q: s.queues, issues: m.lintSpec(s).map(i => `${i.level}:${i.text}`) };
    });
    assert(r1.q[0].serviceLevel.percent === 80 && r1.q[0].serviceLevel.seconds === 20 && r1.q[0].acw.mode === 'MANDATORY_TIMEOUT', `数値・方式の正規化: ${JSON.stringify(r1.q[0])}`);
    assert(r1.q[2].serviceLevel === null && r1.q[2].acw === null, '不完全な応答目標・知らない方式は設定しない');
    const has = t => r1.issues.some(i => i.includes(t));
    assert(has('error:キュー「A」の後処理「必須(時間で終了)」には制限時間'), `時間で終わる方式の制限時間がない: ${r1.issues}`);
    assert(has('キュー「B」の応答目標の割合は1〜100') && has('キュー「B」の応答目標の秒数は1以上の整数'), `応答目標の範囲: ${r1.issues}`);
    assert(has('warn:キュー「B」の後処理「任意」では制限時間は使われません'), `使われない制限時間: ${r1.issues}`);
    assert(has('キュー「E」の言語は言語コード(例: ja-JP)で指定'), `言語は言語コード: ${r1.issues}`);
    assert(r1.q.find(q => q.name === 'F').language === 'zh-Hant-TW' && !has('キュー「F」'), `言語コードを正規の書き方にそろえる: ${JSON.stringify(r1.q.find(q => q.name === 'F'))}`);
    assert(has('キュー「E」の呼び出し時間は1以上の整数'), `呼び出し時間は整数の秒: ${r1.issues}`);
    assert(has('キュー「D」の応答目標の割合は1〜100'), `割合を小数(0.8=80%のつもり)で書いたら止める: ${r1.issues}`);

    // 2) 構築
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '詳細');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', 'キューの応答目標と後処理を決めたい');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    const design = await page.textContent('#phaseBody');
    assert(design.includes('言語 ja-JP') && design.includes('応答目標 80%を20秒以内') && design.includes('後処理 必須(時間で終了)(60秒)'), `設計書に詳細設定を出す: ${design.slice(0, 300)}`);
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const plan = await page.textContent('#planArea');
    assert(plan.includes('既存のキューのため、応答目標・呼び出し時間・後処理・言語の設定は変更しません'), `既存のキューは変更しないと知らせる: ${plan}`);
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea', { timeout: 60000 });
    const created = store.queues.find(q => q.name === '詳細_新規');
    assert(created?.mediaSettings?.call?.serviceLevel?.percentage === 0.8 && created.mediaSettings.call.serviceLevel.durationMs === 20000 && created.mediaSettings.call.alertingTimeoutSeconds === 12 && created.defaultMediaLanguage === 'ja-JP', `応答目標・呼び出し時間・言語を公開API仕様の形で送る: ${JSON.stringify(created)}`);
    assert(created.acwSettings?.wrapupPrompt === 'MANDATORY_TIMEOUT' && created.acwSettings.timeoutMs === 60000, `後処理を公開API仕様の形で送る: ${JSON.stringify(created.acwSettings)}`);
    const existing = store.queues.find(q => q.id === 'q-existing');
    assert(!existing.mediaSettings && store.writes.every(w => !w.includes('q-existing')), '既存のキューは変更しない');

    // 3) 検証
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const v1 = await page.textContent('#verifyArea');
    assert(/キュー詳細_新規✓ 設計どおり/.test(v1), '作ったキューは設計どおり');
    // 他で作られた既存のキューは、設計の応答目標が反映されていなくても「設計どおり」とは言わず、対象外として違いを出す
    assert(/キュー詳細_既存他で作られた設定のため触っていません\(設計書との違い・参考: 応答目標が 未設定 です/.test(v1), `既存のキューの設定の違いを隠さない: ${v1}`);
    created.acwSettings = { wrapupPrompt: 'OPTIONAL' };
    await page.click('#verifyBtn');
    await page.waitForFunction(() => /後処理の方式が OPTIONAL です/.test(document.querySelector('#verifyArea')?.textContent || ''), null, { timeout: 30000 });
    assert(/キュー詳細_新規✕/.test(await page.textContent('#verifyArea')), '組織で変えられていたら不一致にする');

    // 4) 構築し直し: このアプリが作ったキューは、応答目標・後処理だけを設計に合わせて更新する(他の項目・他で作られたキューは変えない)
    created.skillEvaluationMethod = 'BEST';
    created.mediaSettings.call.alertingTimeoutSeconds = 15; // 設計(12秒)と違う
    created.mediaSettings.call.enableAutoAnswer = true; // 設計に無い項目(変えない)
    created.defaultMediaLanguage = 'en-US'; // 設計(ja-JP)と違う
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForFunction(() => /設定を更新/.test(document.querySelector('#planArea')?.textContent || ''), null, { timeout: 30000 });
    const plan2 = await page.textContent('#planArea');
    assert(/キュー詳細_新規設定を更新応答目標・呼び出し時間・後処理・言語を設計に合わせて更新します\(言語が en-US です\(設計 ja-JP\) \/ 呼び出し時間が 15秒です\(設計 12秒\) \/ 後処理の方式が OPTIONAL です/.test(plan2), `このアプリが作ったキューは設定の更新を計画する: ${plan2}`);
    assert(/キュー詳細_既存既存\(触らない\)/.test(plan2), '他で作られたキューは触らない');
    const writes2 = store.writes.length;
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    assert((await page.textContent('.modal')).includes('[設定を更新] キュー「詳細_新規」'), '確認ダイアログに更新するキューの名前を出す');
    await page.click('.modal [data-act="ok"]');
    await page.waitForFunction(() => /設定を更新/.test(document.querySelector('#resultArea')?.textContent || ''), null, { timeout: 60000 });
    const after = store.queues.find(q => q.name === '詳細_新規');
    assert(after.acwSettings.wrapupPrompt === 'MANDATORY_TIMEOUT' && after.acwSettings.timeoutMs === 60000, `後処理を設計に戻す: ${JSON.stringify(after.acwSettings)}`);
    assert(after.skillEvaluationMethod === 'BEST' && after.mediaSettings.call.alertingTimeoutSeconds === 12 && after.defaultMediaLanguage === 'ja-JP' && after.mediaSettings.call.enableAutoAnswer === true && after.mediaSettings.call.serviceLevel.durationMs === 20000, `他の項目は変えない: ${JSON.stringify(after)}`);
    assert(store.writes.slice(writes2).every(w => !w.includes('q-existing')) && store.writes.slice(writes2).some(w => w.startsWith('PUT routing/queues/')), `このアプリが作ったキューだけを更新する: ${store.writes.slice(writes2)}`);
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForFunction(() => /キュー詳細_新規✓ 設計どおり/.test(document.querySelector('#verifyArea')?.textContent || ''), null, { timeout: 30000 });

    // 5) 組織が言語コードを別の大文字・小文字で返しても、違いとみなさない(更新・不一致を繰り返さない)
    after.defaultMediaLanguage = 'ja-jp';
    await page.click('#verifyBtn');
    await page.waitForFunction(() => /キュー詳細_新規✓ 設計どおり/.test(document.querySelector('#verifyArea')?.textContent || '') && document.querySelector('#verifyArea').dataset.n !== '1', null, { timeout: 30000 });
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    assert(!/キュー詳細_新規設定を更新/.test(await page.textContent('#planArea')), '大文字・小文字だけの違いでは更新しない');

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
