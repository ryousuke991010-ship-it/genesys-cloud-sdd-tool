/* Genesys Cloudへのログイン(ポップアップ+PKCE)。Genesysのログイン画面はモックで、戻り先へリダイレクトする */
const { launch, assert } = require('./helpers');

exports.name = 'Genesys Cloudへのログイン';

const CLIENT_ID = '00000000-0000-4000-8000-000000000000';

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    let mode = 'ok';
    const tokenBodies = [];
    const ctx = page.context();
    // ログイン画面: mode に応じて、戻り先へ code か error を付けて返す
    await ctx.route('https://login.mypurecloud.jp/oauth/authorize**', async route => {
      const u = new URL(route.request().url());
      const back = new URL(u.searchParams.get('redirect_uri'));
      back.searchParams.set('state', u.searchParams.get('state'));
      if (mode === 'error') {
        back.searchParams.set('error', 'unauthorized_client');
        back.searchParams.set('error_description', 'client is not allowed this grant');
        return route.fulfill({ status: 302, headers: { Location: back.toString() } });
      }
      back.searchParams.set('code', 'code-123');
      if (mode === 'severed') {
        // 本体とのつながりが切れた状態を再現: openerを外してから戻り先へ移る
        return route.fulfill({ status: 200, contentType: 'text/html', body: `<script>window.opener = null; location.replace(${JSON.stringify(back.toString())});</script>` });
      }
      return route.fulfill({ status: 302, headers: { Location: back.toString() } });
    });
    await ctx.route('https://login.mypurecloud.jp/oauth/token', async route => {
      tokenBodies.push(route.request().postData());
      await route.fulfill({ json: { access_token: 'tok-abc', expires_in: 3600 } });
    });
    await ctx.route('https://api.mypurecloud.jp/api/v2/users/me**', route => route.fulfill({ json: { name: '佐藤', organization: { name: 'テスト組織' } } }));

    await page.goto(`${url}#/settings`);
    await page.waitForSelector('#gcLogin');
    await page.selectOption('[name="region"]', 'mypurecloud.jp');
    await page.fill('[name="clientId"]', CLIENT_ID);

    // 1. 正常: ポップアップでログイン → 本体が接続済みになる
    await page.click('#gcLogin');
    await page.waitForFunction(() => document.querySelector('#gcPill').textContent.includes('接続中'), null, { timeout: 15000 });
    const body = new URLSearchParams(tokenBodies[0]);
    assert(body.get('code') === 'code-123' && body.get('code_verifier') && body.get('grant_type') === 'authorization_code', 'PKCEで認可コードを交換する');
    assert(await page.evaluate(() => !localStorage.getItem('gc_sdd_oauth_result')), '受け渡し用の値を残さない');

    // 2. Genesysがエラーを返した: 「キャンセル」ではなく理由と次の一手を出す
    await page.click('#gcConnectBtn');
    await page.click('.modal [data-act="ok"]');
    await page.waitForFunction(() => document.querySelector('#gcPill').textContent.includes('未接続'));
    mode = 'error';
    await page.goto(`${url}#/settings`);
    await page.waitForSelector('#gcLogin');
    await page.click('#gcLogin');
    await page.waitForFunction(() => (document.getElementById('toast')?.textContent || '').includes('unauthorized_client'), null, { timeout: 15000 });
    const toast = await page.textContent('#toast');
    assert(toast.includes('unauthorized_client') && toast.includes('Code Authorization') && !toast.includes('キャンセル'), `エラーの理由を出す: ${toast}`);

    // 3. ログイン画面と本体のつながりが切れても、戻り先から受け取って接続できる
    mode = 'severed';
    await page.goto(`${url}#/settings`);
    await page.waitForSelector('#gcLogin');
    await page.click('#gcLogin');
    await page.waitForFunction(() => document.querySelector('#gcPill').textContent.includes('接続中'), null, { timeout: 15000 });

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
