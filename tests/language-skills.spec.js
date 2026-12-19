/* 言語スキル(ACD言語)とエージェントへの付与
 * 1) 設計書: 正規化(文字列だけなら習熟度5)と検査(習熟度の範囲・一覧にない言語)
 * 2) 構築: 無い言語スキルだけを作り(公開API仕様 POST /api/v2/routing/languages)、付与済みでない言語だけを付与する
 *    (POST /api/v2/users/{userId}/routinglanguages {id, proficiency})。既存の言語・付与済みは触らない
 * 3) 検証: 付与されているかを取り直して確かめる */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = '言語スキル(作成・エージェントへの付与・検証)';

const SPEC = {
  business: { name: '多言語', summary: '日本語と英語の窓口' },
  timeZone: 'Asia/Tokyo', hours: [], holidays: [], skills: [], wrapupCodes: ['解決'],
  languages: ['日本語', '英語'],
  queues: [{ name: '多言語_窓口', description: '', skills: [] }],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '多言語_窓口' }], noInput: { action: 'disconnect' }, afterHoursMessage: '', holidayMessage: '' },
  agents: [{ email: 'sato@example.com', skills: [], languages: [{ name: '日本語', proficiency: 5 }, { name: '英語', proficiency: 3 }], queues: [] }],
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
    store.languages.push({ id: 'lang-ja', name: '日本語' }); // 組織に既にある言語スキル
    store.users.push({ id: 'u-sato', email: 'sato@example.com', name: '佐藤' });
    store.userLanguages['u-sato'] = [{ id: 'lang-ja', proficiency: 5 }]; // 日本語は付与済み
    await seedConnected(page, url);

    // 1) 正規化と検査
    const r1 = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const s = m.normalizeSpec({ languages: ['日本語', '日本語'], agents: [{ email: 'a@x.jp', languages: ['日本語', { name: '中国語', proficiency: 7 }] }] });
      return { langs: s.languages, agent: s.agents[0].languages, issues: m.lintSpec(s).map(i => `${i.level}:${i.text}`) };
    });
    assert(r1.langs.length === 1 && r1.agent[0].proficiency === 5, `重複をまとめ、文字列だけなら習熟度5: ${JSON.stringify(r1)}`);
    assert(r1.issues.some(i => i.startsWith('error:') && i.includes('言語スキル「中国語」の習熟度は0〜5')), `習熟度の範囲: ${r1.issues}`);
    assert(r1.issues.some(i => i.startsWith('warn:') && i.includes('言語スキル「中国語」は設計の言語スキル一覧にありません')), `一覧にない言語: ${r1.issues}`);

    // 2) 構築
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '多言語');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '日本語と英語で対応したい');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    const design = await page.textContent('#phaseBody');
    assert(design.includes('言語スキル') && design.includes('言語: 英語 3'), `設計書に言語スキルを出す: ${design.slice(0, 200)}`);
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const plan = await page.$$eval('#planArea table tbody tr', trs => trs.map(tr => tr.textContent));
    const row = t => plan.find(x => x.includes(t)) || '';
    assert(/ACD言語スキル日本語既存\(触らない\)/.test(row('ACD言語スキル日本語')), `既存の言語スキルは作らない: ${plan}`);
    assert(/ACD言語スキル英語作成する/.test(row('ACD言語スキル英語')), `無い言語スキルは作る: ${plan}`);
    assert(/付与済み/.test(row('sato@example.com ← 日本語')) && /作成する/.test(row('sato@example.com ← 英語')), `付与済みの言語は付け直さない: ${plan}`);
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea', { timeout: 60000 });
    const en = store.languages.find(l => l.name === '英語');
    assert(en && store.languages.length === 2, `英語だけを作る: ${JSON.stringify(store.languages)}`);
    const granted = store.userLanguages['u-sato'];
    assert(granted.length === 2 && granted.find(g => g.id === en.id)?.proficiency === 3, `英語を習熟度3で付与する: ${JSON.stringify(granted)}`);
    assert(!store.writes.some(w => w.includes('lang-ja')), '既存の言語スキルに書き込まない');

    // 3) 検証
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const vt = await page.textContent('#verifyArea');
    assert(/言語スキル付与sato@example\.com ← 英語\(3\)✓/.test(vt) && /言語スキル付与sato@example\.com ← 日本語\(5\)✓/.test(vt), `付与を取り直して確かめる: ${vt}`);
    store.userLanguages['u-sato'] = store.userLanguages['u-sato'].filter(g => g.id !== en.id);
    await page.click('#verifyBtn');
    await page.waitForFunction(() => /英語\(3\)✕ 言語スキルが付与されていません/.test(document.querySelector('#verifyArea')?.textContent || ''), null, { timeout: 30000 });

    // 4) 以前の版のアプリで確定した設計書(言語スキルの項目が無い)でも、設計・構築・評価の画面が開ける
    await page.evaluate(async () => {
      const st = await import('./js/core/store.js');
      const old = { business: { name: '旧版', summary: '' }, timeZone: 'Asia/Tokyo', hours: [], holidays: [], skills: ['一般'], wrapupCodes: ['解決'],
        queues: [{ name: '旧版_窓口', description: '', skills: [] }], ivr: { greeting: 'こんにちは', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '旧版_窓口' }], noInput: null, afterHoursMessage: '', holidayMessage: '' },
        callRouting: { numbers: [] }, agents: [{ email: 'sato@example.com', skills: [{ name: '一般', proficiency: 3 }], queues: [] }], dataTables: [], botFlows: [], ava: [], openQuestions: [] };
      await st.saveProject({ id: 'prj_old', name: '旧版', phase: 'design', messages: [], specVersions: [{ version: 1, at: 1, spec: old }], builds: [], testCases: [], evaluations: [] });
    });
    await page.evaluate(() => { location.hash = '#/project/prj_old'; });
    await page.waitForSelector('text=設計書 v1', { timeout: 15000 });
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    assert((await page.textContent('#planArea')).includes('旧版_窓口'), '以前の版の設計書でも構築の計画を作れる');
    await page.click('.step[data-phase="evaluate"]');
    await page.waitForTimeout(300);
    assert(await page.$('#phaseBody'), '評価の画面も開ける');

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
