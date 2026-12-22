/* AIの返答が崩れている・想定外の形の時に、読み取れるものは読み、読めないものは次の一手を案内すること
 * 1) extractJson: コードブロックの揺れ(大文字JSON・別言語のブロックが先・言語名なし・末尾カンマ)と、読めない時の案内
 * 2) chat(): Claude / OpenAI / Gemini それぞれの応答形(考え中ブロック混在・partsの分割・本文なし・回答拒否・安全フィルタ)
 * 3) 画面: 設計書の作成で、壊れた返答・設計書でない返答・1段包まれた設計書 */
const { launch, seedConnected, assert } = require('./helpers');

exports.name = 'AIの返答の揺れと案内(Claude/OpenAI/Gemini)';

const SPEC = {
  business: { name: '揺れ', summary: '返答の揺れの確認' },
  timeZone: 'Asia/Tokyo',
  hours: [{ name: '平日', days: ['MO', 'TU', 'WE', 'TH', 'FR'], open: '09:00', close: '18:00' }],
  holidays: [], skills: [], wrapupCodes: ['解決'],
  queues: [{ name: '揺れ_窓口', description: '', skills: [] }],
  ivr: { greeting: 'お電話ありがとうございます', menu: [{ digit: '1', label: '窓口', action: 'queue', target: '揺れ_窓口' }], noInput: { action: 'disconnect' }, afterHoursMessage: '時間外です', holidayMessage: '' },
  openQuestions: []
};

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    // --- 2) の各社APIのモック。次に返す本文を providerReplies に積む ---
    const replies = { anthropic: [], openai: [], gemini: [] };
    await page.route('https://api.anthropic.com/v1/messages', route => route.fulfill({ json: replies.anthropic.shift() }));
    await page.route('https://api.openai.com/v1/chat/completions', route => route.fulfill({ json: replies.openai.shift() }));
    await page.route('https://generativelanguage.googleapis.com/**', route => route.fulfill({ json: replies.gemini.shift() }));

    await page.goto(url);

    // 1) 取り出し
    const r1 = await page.evaluate(async () => {
      const { extractJson } = await import('./js/core/ai.js');
      const ok = t => { try { return extractJson(t); } catch (e) { return { error: e.message }; } };
      const err = (t, what) => { try { extractJson(t, what); return null; } catch (e) { return e.message; } };
      return {
        upper: ok('こちらです。\n```JSON\n{"a":1}\n```'),
        yamlFirst: ok('参考:\n```yaml\nname: x\n```\n設計書:\n```json\n{"b":2}\n```'),
        plainFence: ok('```\n{"c":3}\n```'),
        noFence: ok('設計書は {"d":{"e":4}} です。'),
        trailingComma: ok('```json\n{"f":[1,2,],}\n```'),
        fenceInString: ok('```json\n{"g":"```の説明"}\n```'),
        oneLine: ok('```json{"i":5}``` 補足 {x}'),
        commaInString: ok('```json\n{"j":"選択: 1,]","k":[1,],}\n```'),
        slow: (() => { const t0 = performance.now(); try { extractJson('```' + 'a'.repeat(100000)); } catch { /* 読めないのが正しい */ } return performance.now() - t0; })(),
        broken: err('```json\n{"h": \n```', '設計書'),
        array: err('```json\n[1,2]\n```', 'テストシナリオ'),
        empty: err('', '採点結果')
      };
    });
    assert(r1.upper.a === 1, `大文字のJSONブロック: ${JSON.stringify(r1.upper)}`);
    assert(r1.yamlFirst.b === 2, `別言語のブロックが先でもJSONのブロックを読む: ${JSON.stringify(r1.yamlFirst)}`);
    assert(r1.plainFence.c === 3, '言語名なしのブロック');
    assert(r1.noFence.d.e === 4, 'ブロックなしの文中のJSON');
    assert(r1.trailingComma.f.length === 2, '末尾の余分なカンマは許す');
    assert(r1.fenceInString.g === '```の説明', `文字列中の\`\`\`でも全体から読む: ${JSON.stringify(r1.fenceInString)}`);
    assert(r1.oneLine.i === 5, `1行の\`\`\`json{…}\`\`\`: ${JSON.stringify(r1.oneLine)}`);
    assert(r1.commaInString.j === '選択: 1,]' && r1.commaInString.k.length === 1, `末尾カンマの除去は文字列の中身を変えない: ${JSON.stringify(r1.commaInString)}`);
    assert(r1.slow < 300, `長い返答でも遅くならない: ${Math.round(r1.slow)}ms`);
    assert(r1.broken === 'AIの返答から設計書(JSON)を読み取れませんでした。もう一度お試しください。', `読めない時は何を読めなかったかを案内: ${r1.broken}`);
    assert(r1.array.includes('テストシナリオ(JSON)'), 'オブジェクト以外は受け付けない');
    assert(r1.empty.includes('採点結果(JSON)'), '空の返答');
    const r1b = await page.evaluate(async () => {
      const m = await import('./js/sdd/spec.js');
      const onlyQuestions = m.normalizeSpec({ business: { name: '', summary: '' }, hours: [], openQuestions: ['営業時間は?'] });
      const wrappedWithOuter = m.normalizeSpec({ spec: { business: { name: '包み' }, queues: [{ name: 'Q' }] }, openQuestions: ['外の未定事項'] });
      const notSpec = m.normalizeSpec({ status: 'ok', message: '了解' });
      const legit = m.normalizeSpec({ business: '文字列の業務名', queues: [{ name: 'Q2' }] });
      return {
        onlyQuestions: m.hasSpecContent(onlyQuestions),
        wrapped: [wrappedWithOuter.business.name, wrappedWithOuter.queues.length, wrappedWithOuter.openQuestions.join()],
        notSpec: m.hasSpecContent(notSpec),
        legit: [legit.business.name, legit.queues[0]?.name]
      };
    });
    assert(r1b.onlyQuestions === true, '未定事項だけの設計書(指示どおりの返答)は受け付ける');
    assert(r1b.wrapped.join('|') === '包み|1|外の未定事項', `包みの外の未定事項も中に足してほどく: ${r1b.wrapped}`);
    assert(r1b.notSpec === false, '設計書の項目が無い返答は中身なしと判定');
    assert(r1b.legit.join('|') === '文字列の業務名|Q2', `業務名が文字列でも読む: ${r1b.legit}`);

    // 2) 各社の応答形
    const settings = { ai: { anthropic: { apiKey: 'a' }, openai: { apiKey: 'o' }, gemini: { apiKey: 'g' } } };
    replies.anthropic.push(
      { content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '前半' }, { type: 'text', text: '後半' }], stop_reason: 'end_turn' },
      { content: [], stop_reason: 'refusal' },
      { content: [{ type: 'thinking', thinking: '…' }], stop_reason: 'max_tokens' }
    );
    replies.openai.push(
      { choices: [{ message: { content: '  OpenAIの本文  ' } }] },
      { choices: [{ message: { content: null, refusal: 'できません' } }] }
    );
    replies.gemini.push(
      { candidates: [{ content: { parts: [{ text: '分割' }, { text: 'された本文' }] } }] },
      { candidates: [], promptFeedback: { blockReason: 'SAFETY' } }
    );
    const r2 = await page.evaluate(async settings => {
      const { chat } = await import('./js/core/ai.js');
      const call = async provider => { try { return await chat({ settings, provider, system: 's', messages: [{ role: 'user', content: 'u' }] }); } catch (e) { return `ERR:${e.message}`; } };
      return {
        claude: await call('anthropic'), claudeRefusal: await call('anthropic'), claudeEmpty: await call('anthropic'),
        openai: await call('openai'), openaiEmpty: await call('openai'),
        gemini: await call('gemini'), geminiBlocked: await call('gemini')
      };
    }, settings);
    assert(r2.claude === '前半\n後半', `Claude: 考え中のブロックを除いて本文をつなぐ: ${r2.claude}`);
    assert(r2.claudeRefusal.startsWith('ERR:') && r2.claudeRefusal.includes('回答を控えました'), `Claude: 回答拒否を案内: ${r2.claudeRefusal}`);
    assert(r2.claudeEmpty.includes('本文のない応答'), `Claude: 本文なし: ${r2.claudeEmpty}`);
    assert(r2.openai === 'OpenAIの本文', 'OpenAI: 本文の前後の空白を除く');
    assert(r2.openaiEmpty.includes('回答を控えました'), `OpenAI: 回答拒否(refusal)を案内: ${r2.openaiEmpty}`);
    assert(r2.gemini === '分割された本文', 'Gemini: partsをつなぐ');
    assert(r2.geminiBlocked.includes('安全フィルタの可能性'), `Gemini: ブロックされた時: ${r2.geminiBlocked}`);

    // 3) 画面: 設計書の作成
    let specReply = '';
    await page.unroute('https://api.anthropic.com/v1/messages');
    await page.route('https://api.anthropic.com/v1/messages', async route => {
      const body = JSON.parse(route.request().postData());
      const text = body.system.includes('設計書の作成') ? specReply : 'ありがとうございます。';
      await route.fulfill({ json: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
    });
    await seedConnected(page, url);
    await page.click('[data-act="new"]');
    await page.fill('form [name="name"]', '揺れ');
    await page.click('form button[type="submit"]');
    await page.waitForSelector('#chatInput');
    await page.fill('#chatInput', '平日9時から18時の窓口です');
    await page.click('#sendBtn');
    await page.waitForSelector('.msg-assistant');

    const tryToSpec = async (reply, expectToast) => {
      specReply = reply;
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.click('#toSpecBtn');
      await page.waitForFunction(t => (document.querySelector('#toast')?.textContent || '').includes(t), expectToast, { timeout: 15000 });
      assert(await page.$('#chatInput'), 'ヒアリングの画面に留まる');
      assert(!(await page.$('#commitBtn')), '設計書の案は作られない');
    };
    await tryToSpec('設計書です。\n```json\n{"business": {"name": "揺れ",\n```', '設計書(JSON)を読み取れませんでした');
    await tryToSpec('```json\n{"status": "ok", "message": "了解しました"}\n```', '設計書の形になっていませんでした');

    specReply = '設計書をまとめました。\n```JSON\n' + JSON.stringify({ spec: SPEC }) + '\n```';
    await page.click('#toSpecBtn');
    await page.waitForSelector('#commitBtn', { timeout: 15000 });
    const design = await page.textContent('#phaseBody');
    assert(design.includes('揺れ_窓口') && design.includes('返答の揺れの確認'), `1段包まれた設計書もほどいて読む: ${design.slice(0, 200)}`);

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
