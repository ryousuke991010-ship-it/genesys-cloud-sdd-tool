/* 他で作られた同名の設定(フロー・AVA・データテーブル)は触らない。その理由は失敗ではなく補足として出す
 * 計画でも結果でも「既存」の行の補足が赤字(失敗の表示)にならず、組織に書き込まないこと */
const { launch, seedConnected, assert, mockGenesys } = require('./helpers');

exports.name = '既存の設定を触らない時の補足表示';

const SPEC = {
  business: { name: '既存', summary: '既存の設定がある組織' },
  timeZone: 'Asia/Tokyo',
  hours: [], holidays: [], skills: ['一般'], wrapupCodes: ['解決'],
  agents: [{ email: 'sato@example.com', skills: [{ name: '一般', proficiency: 3 }], queues: [] }],
  queues: [{ name: '既存_窓口', description: '', skills: [] }],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '既存_窓口' }], noInput: { action: 'disconnect' }, afterHoursMessage: '', holidayMessage: '' },
  callRouting: { numbers: ['+81312345678'] },
  dataTables: [{ name: '既存_表', key: 'キー', columns: [{ name: '値' }], rows: [{ key: 'a', 値: '1' }] }],
  ava: [{ name: '既存AVA', role: 'あなたは会員サポートの担当アシスタントです。会員の登録変更を手伝います。', instructions: ['短く答える'], guardrails: [], escalationMessage: '担当者におつなぎします', userExitMessage: 'ありがとうございました', guardrailMessage: 'お答えできません', guardrailThreshold: 3 }],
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
    // このアプリ以外で作られた同名の設定(説明文に目印がない)
    store.flows.push({ id: 'flow-other', name: '既存_着信_営業時間内', type: 'INBOUNDCALL', description: '他の担当者が作成' }); // 未公開
    store.virtualagents.push({ id: 'ava-other', name: '既存AVA', description: '他の担当者が作成' });
    store.datatables.push({ id: 'dt-other', name: '既存_表', description: '他の担当者が作成' });
    // スキル「一般」はすでにエージェントに付与済み
    store.skills.push({ id: 'skill-general', name: '一般' });
    store.dids.push({ id: 'did-1', phoneNumber: '+81312345678' });
    store.users.push({ id: 'u-sato', email: 'sato@example.com', name: '佐藤' });
    store.userSkills['u-sato'] = [{ id: 'skill-general', proficiency: 3 }];

    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '既存');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '窓口とAVAを作りたい');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn');
    await page.click('#commitBtn');
    await page.waitForSelector('text=設計書 v1');

    await page.click('.step[data-phase="build"]');
    await page.click('#planBtn');
    await page.waitForSelector('#planArea table', { timeout: 30000 });
    const rowsOf = area => page.$$eval(`${area} table tbody tr`, trs => trs.map(tr => ({ text: tr.textContent, fail: !!tr.querySelector('td.fail') })));
    const check = (rows, name, reason, label) => {
      const r = rows.find(x => x.text.includes(name) && x.text.includes(reason));
      assert(r, `${label}: 「${name}」に理由「${reason}」が出る: ${rows.map(x => x.text).join(' | ')}`);
      assert(!r.fail, `${label}: 「${name}」の理由は失敗の表示(赤字)にしない`);
    };
    const plan = await rowsOf('#planArea');
    check(plan, '既存_着信', 'このアプリ以外で作られた同名のフロー', '計画');
    check(plan, '既存AVA', 'このアプリ以外で作られた同名のAVA', '計画');
    check(plan, '既存_表', 'このアプリ以外で作られた同名のデータテーブル', '計画');
    check(plan, 'sato@example.com', '付与済み', '計画');

    const writesBefore = store.writes.length;
    await page.click('#runBtn');
    await page.waitForSelector('.modal');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('#resultArea table', { timeout: 60000 });
    const result = await rowsOf('#resultArea');
    check(result, '既存_着信', '既存のため触らず', '結果');
    check(result, '既存AVA', '既存のため触らず', '結果');
    check(result, '既存_表', '既存のため触らず', '結果');
    const touched = store.writes.slice(writesBefore).filter(w => /flow-other|ava-other|dt-other/.test(w));
    assert(!touched.length, `他で作られた設定に書き込まない: ${touched}`);
    assert(!store.writes.some(w => w.includes('u-sato/routingskills')), '付与済みのスキルを付け直さない');

    // 検証: 付与済みのスキルは「組織に存在しません」ではなく、設計どおりと確かめられる
    await page.click('#toTest');
    await page.click('#verifyBtn');
    await page.waitForSelector('#verifyArea table', { timeout: 30000 });
    const vt = await page.textContent('#verifyArea');
    assert(/スキル付与sato@example\.com ← 一般\(3\)✓/.test(vt), `付与済みのスキルを検証で確かめる: ${vt}`);
    // 他で作られて触らなかった設定は、設計書と違っても不一致(✕)に数えず、対象外として違いを参考に出す
    const vrows = await rowsOf('#verifyArea');
    for (const name of ['既存AVA', '既存_表']) {
      const r = vrows.find(x => x.text.includes(name));
      assert(r && r.text.includes('他で作られた設定のため触っていません') && !r.text.includes('✕') && !r.fail, `「${name}」は検証の対象外として出す: ${r?.text}`);
    }
    assert(vrows.find(x => x.text.includes('既存_表')).text.includes('設計書との違い・参考'), `違いは参考として残す: ${vt}`);
    assert(/対象外 2/.test(vt), `合否の数に含めない: ${vt.slice(0, 80)}`);
    // このアプリのコールルーティングが使う着信フローは、他で作られていても合否に数える(電話の流れに関わるため)
    const flowRow = vrows.find(x => x.text.includes('既存_着信_営業時間内'));
    assert(flowRow && flowRow.text.includes('✕') && flowRow.fail && flowRow.text.includes('他で作られた設定'), `この構築が使う他の着信フローは、設計と違えば不一致にする(未公開): ${flowRow?.text}`);
    assert(!/不一致 0/.test(vt), `電話の流れに関わる不一致を隠さない: ${vt.slice(0, 80)}`);

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
