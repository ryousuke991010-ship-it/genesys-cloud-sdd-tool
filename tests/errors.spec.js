/* Genesys Cloud API が 401/403/429/5xx を返した時に、各画面が次の一手の分かるエラーを出すこと
 * 計画(403・429の再試行)、構築(書き込みの500)、検証(読み取りの503は再試行のうえ案内)、AVA会話テスト(403・401) */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = 'Genesys APIのエラー表示(401/403/429/5xx)';

const SPEC = {
  business: { name: '障害', summary: 'エラー表示の確認' },
  timeZone: 'Asia/Tokyo',
  hours: [], holidays: [],
  skills: ['一般'],
  wrapupCodes: ['解決'],
  queues: [{ name: '障害_窓口', description: '', skills: [] }],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '障害_窓口' }], noInput: { action: 'disconnect' }, afterHoursMessage: '時間外です', holidayMessage: '' },
  ava: [{ name: '障害AVA', role: 'あなたは会員サポートの担当アシスタントです。会員の登録変更を手伝います。料金の交渉はできません。', instructions: ['短く答える'], guardrails: [], escalationMessage: '担当者におつなぎします', userExitMessage: 'ありがとうございました', guardrailMessage: 'お答えできません', guardrailThreshold: 3 }],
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

    // 障害の差し込み: { method, re, status, times(残り回数。Infinityで常に), headers } を先頭から照合する
    const faults = [];
    const hits = [];
    await page.route('https://api.mypurecloud.jp/**', async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const f = faults.find(x => x.times > 0 && x.method === req.method() && x.re.test(path));
      if (!f) return route.fallback();
      f.times--;
      hits.push(`${f.status} ${req.method()} ${path}`);
      return route.fulfill({ status: f.status, headers: f.headers || {}, json: { message: f.message || `HTTP ${f.status}` } });
    });
    const fault = (method, re, status, times = 1, extra = {}) => { const f = { method, re, status, times, ...extra }; faults.push(f); return f; };
    const toastText = () => page.textContent('#toast');

    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '障害');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '窓口とAVAを作りたい');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');

    // 1) 計画: スキル一覧が403 → その項目だけ「実行しない」と権限の案内。キュー一覧の429は時間をおいて再試行し、計画は通る
    // (Retry-After は別オリジンの応答ではCORSで読めないことがあるため、ここでは待機時間までは確かめない)
    const f403 = fault('GET', /\/routing\/skills$/, 403, Infinity, { message: 'Missing permission routing:skill:view' });
    fault('GET', /\/routing\/queues$/, 429, 1, { headers: { 'Retry-After': '1' } });
    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const plan1 = await page.textContent('#planArea');
    assert(/ACDスキル一般実行しない.*Missing permission routing:skill:view.*権限が足りない可能性/.test(plan1), `403は項目ごとに権限の案内を出す: ${plan1}`);
    assert(/キュー障害_窓口作成する/.test(plan1), `429は再試行して計画できる: ${plan1}`);
    assert(hits.some(h => h.startsWith('429 GET') && h.includes('routing/queues')), '429を一度返している');
    f403.times = 0;

    // 2) 構築: キュー作成が500 → その項目は失敗、反映済みかもしれないので確認してから再実行するよう案内。他は続けて作る
    const f500 = fault('POST', /\/routing\/queues$/, 500, Infinity);
    await page.click('#planBtn');
    await page.waitForFunction(() => !document.querySelector('#planArea').textContent.includes('実行しない') && document.querySelector('#planArea table'), null, { timeout: 30000 });
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea', { timeout: 90000 });
    const r1 = await page.textContent('#resultArea');
    assert(/キュー障害_窓口失敗.*処理が実際には反映されている可能性があります/.test(r1), `書き込みの5xxは再実行前の確認を案内: ${r1}`);
    assert(store.queues.length === 0 && store.skills.length === 1 && store.virtualagents.length === 1, '失敗した項目以外は作成を続ける');
    assert(hits.filter(h => h.startsWith('500 POST') && h.endsWith('/routing/queues')).length === 1, `書き込みの5xxは自動で再試行しない(二重作成を避ける): ${hits}`);
    f500.times = 0;

    // 3) 検証: スキルの取得が503を返し続ける → 2回まで再試行し、一時的な問題として案内(画面は止まらない)
    const before = hits.length;
    fault('GET', /\/routing\/skills\/[^/]+$/, 503, Infinity);
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const vt = await page.textContent('#verifyArea');
    assert(/ACDスキル一般✕ 取得できませんでした: .*一時的な問題の可能性/.test(vt), `読み取りの5xxは一時的な問題として案内: ${vt}`);
    assert(/AVA\(AIエージェント\)障害AVA✓/.test(vt), `他の項目は検証を続ける: ${vt}`);
    assert(hits.slice(before).filter(h => h.startsWith('503')).length === 3, `読み取りの5xxは2回まで再試行: ${hits.slice(before)}`);
    faults.forEach(f => { f.times = 0; });

    // 4) AVA会話テスト: 403 → 権限の案内。401 → 接続切れの案内と、接続状態の解除
    await page.waitForSelector('[data-ava] [data-start]');
    fault('POST', /\/agentic\/virtualagents\/[^/]+\/sessions$/, 403, 1);
    await page.click('[data-ava] [data-start]');
    await page.waitForFunction(() => /権限が足りない可能性/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 });
    await page.waitForFunction(() => !document.querySelector('[data-ava] [data-start]').disabled, null, { timeout: 15000 });
    assert(await page.$eval('[data-ava] [data-send]', b => b.disabled), '403の後も、会話を始め直せて、始まるまで送信はできない');

    // 503 → 会話は組織の設定を変えないので、「反映を確認」ではなく始め直しを案内する(自動で再送しない)
    const before503 = hits.length;
    fault('POST', /\/agentic\/virtualagents\/[^/]+\/sessions$/, 503, 1);
    await page.click('[data-ava] [data-start]');
    await page.waitForFunction(() => /会話を始め直してください/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 });
    assert(!(await toastText()).includes('反映されている可能性'), `会話の5xxで書き込み向けの案内を出さない: ${await toastText()}`);
    assert(hits.slice(before503).filter(h => h.startsWith('503')).length === 1, '会話の5xxは自動で再送しない');
    await page.waitForFunction(() => !document.querySelector('[data-ava] [data-start]').disabled, null, { timeout: 15000 });

    fault('POST', /\/agentic\/virtualagents\/[^/]+\/sessions$/, 401, 1);
    await page.click('[data-ava] [data-start]');
    await page.waitForFunction(() => /接続が切れました/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 });
    assert((await toastText()).includes('もう一度接続してください'), '再接続を案内する');
    assert(await page.evaluate(() => localStorage.getItem('gc_sdd_token_v1') === null), '401で期限切れのトークンを捨てる');
    await page.waitForFunction(() => document.querySelector('[data-ava] [data-start]')?.disabled, null, { timeout: 15000 });
    assert((await page.textContent('[data-ava]')).includes('Genesys Cloudに接続する'), `接続切れの後は、再接続を促して会話を始められない状態にする`);
    assert(await page.$eval('#verifyBtn', b => b.disabled), '検証も再接続まで押せない');

    const unexpected = errors.filter(e => !/status of (40[13]|429|50[03])/.test(e));
    assert(!unexpected.length, `コンソールエラー: ${unexpected.join(' | ')}`);
  } finally {
    await close();
  }
};
