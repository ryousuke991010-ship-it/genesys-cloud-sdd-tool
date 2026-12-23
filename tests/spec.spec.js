/* 設計書の正規化・検査・シミュレーター(ブラウザでモジュールを直接読む) */
const { launch, assert } = require('./helpers');

exports.name = '設計書の検査とシミュレーター';

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    await page.goto(url);
    const r = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const spec = m.normalizeSpec({
        business: { name: 'X' },
        hours: [{ name: '平日', days: ['mo', 'TU'], open: '9:00', close: '18:00' }, { name: '逆', days: ['SA'], open: '18:00', close: '09:00' }],
        queues: [{ name: 'A' }],
        ivr: { menu: [{ digit: '1', label: 'a', action: 'queue', target: 'B' }, { digit: '1', label: 'b', action: 'message', target: '' }] }
      });
      const issues = m.lintSpec(spec).map(i => i.level + ':' + i.text);
      const after = m.simulateCall(spec, { date: '2026-12-05', time: '10:00', digit: '' }); // 土曜
      const open = m.simulateCall(spec, { date: '2026-12-01', time: '09:00', digit: '9' }); // 火曜
      const s2 = m.normalizeSpec({
        business: { name: 'Y' },
        callRouting: { numbers: ['03-1234-5678'] },
        agents: [{ email: 'bad', skills: [{ name: 'Z', proficiency: 9 }] }],
        dataTables: [{ name: 'T', key: 'k', columns: [{ name: 'c' }], rows: [{ key: '' }, { key: 'a', x: 1 }] }],
        botFlows: [{ name: 'B', intents: [] }],
        ava: [{ name: 'A', role: 'あなたは親切なアシスタントです', instructions: [], guardrailThreshold: 20 }]
      });
      const issues2 = m.lintSpec(s2).map(i => i.level + ':' + i.text);
      const b = await import('./js/sdd/builder.js');
      const manualQ = b.manualTasks(m.normalizeSpec({ business: { name: 'Q' }, queues: [{ name: '請求', skills: ['請求', '英語'] }, { name: '一般' }] }));
      const manualNone = b.manualTasks(m.normalizeSpec({ business: { name: 'Q' }, queues: [{ name: '一般' }] }));
      return { hours: spec.hours[0], issues, after: after.result, open: open.steps, issues2, manualQ, manualNone };
    });
    const has = (t, level = 'error') => r.issues2.some(i => i.startsWith(level + ':') && i.includes(t));
    // キューの必要スキルは構築で設定しないので、手作業として明示する(黙って無視しない)
    const mq = r.manualQ.find(x => x.name.includes('必要スキル'));
    assert(mq && mq.detail.includes('請求: 請求、英語') && !mq.detail.includes('一般:'), `必要スキルのあるキューを手作業に出す: ${JSON.stringify(r.manualQ)}`);
    assert(!r.manualNone.some(x => x.name.includes('必要スキル')), '必要スキルが無ければ手作業に出さない');
    assert(has('国際形式'), '電話番号の形式');
    assert(has('着信フロー(アナウンスやメニュー)を設計'), 'フロー無しの番号割り当て');
    assert(has('メールアドレスの形式') && has('習熟度は0〜5'), 'エージェントの検査');
    assert(has('行目のキーが空') && has('列にない項目「x」'), 'データテーブルの検査');
    assert(has('意図(インテント)がありません'), 'ボットフローの検査');
    assert(has('ガイドライン(instructions)が1つもありません') && has('1〜10の整数') && has('一般的すぎ', 'warn'), 'AVAの検査');
    assert(r.hours.open === '09:00' && r.hours.days.join() === 'MO,TU', '時刻・曜日の正規化');
    assert(r.issues.some(i => i.startsWith('error:') && i.includes('終了時刻')), '逆転した時刻を検出');
    assert(r.issues.some(i => i.includes('転送先キュー「B」')), '存在しないキューを検出');
    assert(r.issues.some(i => i.includes('ダイヤル番号「1」が重複')), '番号重複を検出');
    assert(r.after === 'afterHours', '土曜10時は時間外');
    assert(r.open.some(s => s.includes('メニューにない番号')), 'メニューにない番号');
    // 設計書の差分: 名前だけでなく、変わった中身(スキルの追加・説明・メニュー・行など)まで示す
    const d = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const a = m.normalizeSpec({ business: { name: 'X' }, hours: [{ name: '平日', days: ['MO', 'TU'], open: '09:00', close: '18:00' }], queues: [{ name: 'Q', description: '旧', skills: ['一般'] }], agents: [{ email: 'a@x', skills: ['一般'], queues: ['Q'] }], dataTables: [{ name: 'T', key: 'k', columns: [{ name: 'c' }], rows: [{ key: 'r1', c: '1' }] }], ivr: { greeting: 'こんにちは', menu: [{ digit: '1', label: '窓口', action: 'queue', target: 'Q' }], noInput: { action: 'disconnect' } }, ava: [{ name: 'A', role: 'r', instructions: ['短く'], guardrailThreshold: 3 }] });
      const b = m.normalizeSpec({ business: { name: 'X2' }, hours: [{ name: '平日', days: ['MO', 'TU', 'WE'], open: '09:00', close: '17:00' }], queues: [{ name: 'Q', description: '新', skills: ['一般', '請求'] }, { name: 'Q2' }], agents: [{ email: 'a@x', skills: [{ name: '一般', proficiency: 5 }], queues: ['Q'] }], dataTables: [{ name: 'T', key: 'k', columns: [{ name: 'c' }, { name: 'd', type: 'integer' }], rows: [{ key: 'r1', c: '2' }, { key: 'r2', c: '3' }] }], ivr: { greeting: 'こんばんは', menu: [{ digit: '1', label: '窓口', action: 'queue', target: 'Q' }, { digit: '2', label: '請求', action: 'message', target: 'x' }], noInput: { action: 'queue', target: 'Q' } }, ava: [{ name: 'A', role: 'r', instructions: ['短く', '丁寧に'], guardrailThreshold: 5 }] });
      return { list: m.diffSpecs(a, b).map(x => `${x.kind}|${x.label}|${x.name}|${(x.details || []).join(' / ')}`), same: m.diffSpecs(a, a).length };
    });
    const hasDiff = t => d.list.includes(t) || assert(false, `差分に「${t}」がない: ${d.list.join(' ;; ')}`);
    hasDiff('change|キュー|Q|説明: 「旧」→「新」 / スキル: +請求');
    hasDiff('add|キュー|Q2|');
    hasDiff('change|営業時間|平日|曜日: +水 / 終了: 「18:00」→「17:00」');
    hasDiff('change|エージェント|a@x|スキル: 一般を変更(習熟度: 「3」→「5」)');
    hasDiff('change|データテーブル|T|列: +d / 行: r1を変更(c: 「1」→「2」) +r2');
    hasDiff('change|AVA|A|ガイドライン: +丁寧に / ガードレールの回数: 「3」→「5」');
    hasDiff('change|IVR|着信フロー|あいさつ: 「こんにちは」→「こんばんは」 / メニュー: +2番 / 無入力時: 「切断」→「キューへ Q」');
    hasDiff('change|業務|X2|名前: 「X」→「X2」');
    assert(d.same === 0, '同じ版どうしは差分なし');
    // 崩れた・紛らわしい行でも止まらず、取り違えない(セルが配列⇔文字列、キーが空で重複、name/email という列)
    const e = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const t = (r1, r2) => { const a = m.normalizeSpec({ dataTables: [{ name: 'T', rows: r1 }] }), b = m.normalizeSpec({ dataTables: [{ name: 'T', rows: r2 }] }); try { return m.diffSpecs(a, b)[0].details.join(' / '); } catch (err) { return `ERR ${err.message}`; } };
      return [t([{ key: 'r1', c: '1' }], [{ key: 'r1', c: ['1'] }]), t([{ key: '', c: '1' }, { key: '', c: '2' }], [{ key: '', c: '9' }, { key: '', c: '2' }]), t([{ key: 'r1', name: 'a', email: 'x' }], [{ key: 'r1', name: 'a', email: 'y' }])];
    });
    assert(e[0] === '行: r1を変更(c: 「1」→「["1"]」)', `セルの型が変わっても止まらない: ${e[0]}`);
    assert(e[1] === '行: 1件目を変更(c: 「1」→「9」)', `キーが空・重複の行は何件目かで示す: ${e[1]}`);
    assert(e[2] === '行: r1を変更(email: 「x」→「y」)', `行はキーで見分け、name/email の列の変更も示す: ${e[2]}`);

    assert(!errors.length, errors.join(' | '));
  } finally {
    await close();
  }
};
