/* GitHub保存先の難しい場面(api.github.com を実際の仕様に近い形でモック)
 * 1) 保存先のフォルダに関係のないファイルがある: README・他形式のJSON・壊れたJSON・サブフォルダ・名前の違う写し → 読み飛ばし、触らない
 * 2) 2台で同時に編集(SHA不一致): 別の端末の版を conflicts/ に退避してから保存し、知らせる。次の保存では退避しない
 * 3) 1MBを超えるプロジェクト: 通常のJSON形式の取得は 403 too_large になる(GitHubの仕様)ので、SHAは object 形式で取り、保存・復元できる */
const crypto = require('crypto');
const { launch, seedConnected, assert } = require('./helpers');

exports.name = 'GitHub保存先(同時編集・1MB超・関係のないファイル)';

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const unb64 = s => Buffer.from(s, 'base64').toString('utf8');
const sha = s => crypto.createHash('sha1').update(s).digest('hex');
const appFile = project => JSON.stringify({ format: 'gc-sdd-project', version: 1, project });
const blank = (id, name, updatedAt, extra = {}) => ({ id, name, phase: 'hearing', updatedAt, messages: [], specVersions: [], builds: [], testCases: [], evaluations: [], ...extra });

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    const UNRELATED = {
      'sdd-projects/README.md': '# 設計データ置き場',
      'sdd-projects/package.json': '{"name":"other-tool"}',
      'sdd-projects/broken.json': '{"format": "gc-sdd-project", "project": ',
      'sdd-projects/copy-of-prj_a.json': appFile(blank('prj_a', '写しの業務(読まない)', 9e15)),
      'sdd-projects/archive/prj_old.json': appFile(blank('prj_old', 'サブフォルダの業務(読まない)', 1))
    };
    const files = { ...UNRELATED, 'sdd-projects/prj_a.json': appFile(blank('prj_a', '共有の業務', 1000)) };
    const commits = [];
    await page.route('https://api.github.com/**', async route => {
      const req = route.request();
      const p = decodeURIComponent(new URL(req.url()).pathname);
      const accept = req.headers().accept || '';
      const json = (j, status = 200) => route.fulfill({ status, json: j });
      if (p === '/repos/me/designs') return json({ full_name: 'me/designs', private: true, permissions: { push: true } });
      if (p === '/repos/me/designs/branches/main') return json({ name: 'main' });
      const m = p.match(/^\/repos\/me\/designs\/contents\/(.+)$/);
      if (!m) return json({ message: 'nf' }, 404);
      const path = m[1];
      if (req.method() === 'GET') {
        if (path === 'sdd-projects') {
          const names = new Set();
          const entries = [];
          Object.keys(files).filter(f => f.startsWith('sdd-projects/')).forEach(f => {
            const rest = f.slice('sdd-projects/'.length);
            const [head] = rest.split('/');
            if (names.has(head)) return;
            names.add(head);
            entries.push(rest.includes('/') ? { type: 'dir', name: head, path: `sdd-projects/${head}`, sha: 'tree' } : { type: 'file', name: head, path: f, sha: sha(files[f]), size: files[f].length });
          });
          return json(entries);
        }
        if (!(path in files)) return json({ message: 'Not Found' }, 404);
        const text = files[path];
        if (accept.includes('raw')) return route.fulfill({ status: 200, body: text });
        const big = Buffer.byteLength(text) > 1024 * 1024;
        if (accept.includes('object')) return json({ type: 'file', sha: sha(text), size: text.length, content: big ? '' : b64(text), encoding: big ? 'none' : 'base64' });
        if (big) return json({ message: 'This API returns blobs up to 1 MB in size.', errors: [{ code: 'too_large' }] }, 403);
        return json({ type: 'file', sha: sha(text), content: b64(text), encoding: 'base64' });
      }
      const body = JSON.parse(req.postData());
      if (req.method() === 'PUT') {
        if (path in files && !body.sha) return json({ message: 'Invalid request. "sha" wasn\'t supplied.' }, 422);
        if (path in files && body.sha !== sha(files[path])) return json({ message: `${path} does not match ${body.sha}` }, 409);
        files[path] = unb64(body.content);
        commits.push(`${body.message} @${path}`);
        return json({ content: { path, sha: sha(files[path]) } });
      }
      if (req.method() === 'DELETE') { delete files[path]; commits.push(body.message); return json({}); }
      return json({}, 405);
    });

    await seedConnected(page, url);
    await page.waitForSelector('.hero');
    await page.click('#settingsBtn');
    await page.waitForSelector('#storageCard');
    await page.check('[name="storageMode"][value="github"]');
    await page.fill('[name="ghOwner"]', 'me');
    await page.fill('[name="ghRepo"]', 'designs');
    await page.fill('[name="ghToken"]', 'github_pat_test');
    await page.click('#ghCheck');
    await page.waitForSelector('#ghResult .success');
    await page.click('#storageApply');
    await page.click('.modal [data-act="ok"]');
    await page.waitForSelector('text=件を取り込み');

    // 1) 関係のないファイル
    const nav = await page.textContent('#nav');
    assert(nav.includes('共有の業務'), `このアプリのファイルは取り込む: ${nav}`);
    assert(!nav.includes('写しの業務') && !nav.includes('サブフォルダの業務'), `名前の違う写し・サブフォルダは読まない: ${nav}`);
    for (const [path, text] of Object.entries(UNRELATED)) assert(files[path] === text, `関係のないファイルに触らない: ${path}`);
    assert(!commits.some(c => /README|package|broken|copy-of|archive/.test(c)), `関係のないファイルへのコミットなし: ${commits}`);

    const lib = () => page.evaluate(async () => { window.__store = await import('./js/core/store.js'); window.__sync = await import('./js/core/sync.js'); });
    await lib();
    const editLocal = (id, patch) => page.evaluate(async ({ id, patch }) => {
      const p = await window.__store.getProject(id);
      await window.__store.saveProject({ ...p, ...patch });
    }, { id, patch });
    const flushNow = () => page.evaluate(async () => { await window.__sync.flush(); return window.__sync.getSyncState(); });

    // 2) 同時編集: この端末で編集している間に、別の端末が同じプロジェクトを保存した
    await editLocal('prj_a', { messages: [{ role: 'user', content: 'この端末の変更', at: 1 }] });
    files['sdd-projects/prj_a.json'] = appFile(blank('prj_a', '共有の業務', 2000, { messages: [{ role: 'user', content: '別の端末の変更', at: 2 }] }));
    const st = await flushNow();
    const backups = Object.keys(files).filter(f => f.startsWith('sdd-projects/conflicts/prj_a-'));
    assert(st.status === 'conflict' && st.message.includes('共有の業務') && st.message.includes('conflicts/'), `同時編集を知らせる: ${JSON.stringify(st)}`);
    assert(backups.length === 1 && files[backups[0]].includes('別の端末の変更'), `別の端末の版を退避: ${backups}`);
    assert(files['sdd-projects/prj_a.json'].includes('この端末の変更'), 'この端末の版を保存');
    await page.waitForFunction(() => document.querySelector('#syncPill').textContent.includes('⚠'));
    assert((await page.textContent('#toast')).includes('conflicts/'), '画面でも知らせる');
    await page.click('#syncPill');
    await page.waitForFunction(() => document.querySelector('#syncPill').textContent.includes('✓'));

    // 退避したファイルは次の読み込みで取り込まれない(読み込み対象のフォルダの外)
    const pulled = await page.evaluate(async () => (await window.__sync.pull()).remote);
    assert(pulled === 1, `conflicts/ は読み込まない: ${pulled}件`);
    const localAfterPull = await page.evaluate(async () => (await window.__store.getProject('prj_a')).messages[0].content);
    assert(localAfterPull === 'この端末の変更', `読み込み後も手元はこの端末の版のまま: ${localAfterPull}`);

    // この端末だけが続けて編集しても、退避は起きない(元の版を覚えている)
    await editLocal('prj_a', { messages: [{ role: 'user', content: 'この端末の変更2', at: 3 }] });
    const st2 = await flushNow();
    assert(st2.status === 'ok', `通常の保存: ${JSON.stringify(st2)}`);
    assert(Object.keys(files).filter(f => f.includes('/conflicts/')).length === 1, '自分の続けての保存では退避しない');

    // 書き込む直前に割り込まれた(409)時も、版の確認からやり直して退避する
    await editLocal('prj_a', { messages: [{ role: 'user', content: 'この端末の変更3', at: 4 }] });
    let raced = false;
    await page.route('https://api.github.com/repos/me/designs/contents/sdd-projects/prj_a.json', async route => {
      if (route.request().method() === 'PUT' && !raced) {
        raced = true;
        files['sdd-projects/prj_a.json'] = appFile(blank('prj_a', '共有の業務', 3000, { messages: [{ role: 'user', content: '割り込んだ変更', at: 5 }] }));
      }
      return route.fallback();
    });
    const st3 = await flushNow();
    assert(st3.status === 'conflict', `割り込みも同時編集として扱う: ${JSON.stringify(st3)}`);
    // 確認するまでは、続けて保存しても知らせを出し続ける
    await editLocal('prj_a', { name: '共有の業務' });
    assert((await flushNow()).status === 'conflict', '確認するまで知らせ(⚠)を出し続ける');
    assert(Object.entries(files).some(([f, t]) => f.includes('/conflicts/') && t.includes('割り込んだ変更')), '割り込んだ版も退避');
    assert(files['sdd-projects/prj_a.json'].includes('この端末の変更3'), 'この端末の版を保存');
    await page.evaluate(() => window.__sync.acknowledgeSync());

    // 3) 1MBを超えるプロジェクト
    const bigText = 'あ'.repeat(400 * 1024); // UTF-8で約1.2MB
    await page.evaluate(async text => {
      await window.__store.saveProject({ id: 'prj_big', name: '大きな業務', phase: 'hearing', updatedAt: Date.now(), messages: [{ role: 'user', content: text, at: 1 }], specVersions: [], builds: [], testCases: [], evaluations: [] });
    }, bigText);
    assert((await flushNow()).status === 'ok', '1MB超の新規保存');
    assert(Buffer.byteLength(files['sdd-projects/prj_big.json']) > 1024 * 1024, '保存先のファイルは1MB超');
    await editLocal('prj_big', { name: '大きな業務(更新)' });
    const st4 = await flushNow();
    assert(st4.status === 'ok' && files['sdd-projects/prj_big.json'].includes('大きな業務(更新)'), `1MB超の上書き保存(SHAは object 形式で取る): ${JSON.stringify(st4)}`);
    assert(!Object.keys(files).some(f => f.includes('/conflicts/prj_big')), '自分の保存は同時編集と誤判定しない');

    // ブラウザのデータを消しても、1MB超のプロジェクトが保存先から戻る
    await page.evaluate(() => new Promise(r => { const q = indexedDB.deleteDatabase('gc_sdd_v1'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
    await page.goto(url);
    await page.reload();
    await page.waitForSelector('#nav .nav-item');
    assert((await page.textContent('#nav')).includes('大きな業務(更新)'), '1MB超のプロジェクトを復元');
    await lib();
    const restored = await page.evaluate(async () => (await window.__store.getProject('prj_big')).messages[0].content.length);
    assert(restored === bigText.length, `中身も欠けずに戻る: ${restored}`);

    const unexpected = errors.filter(e => !/status of (404|403|409)/.test(e));
    assert(!unexpected.length, `コンソールエラー: ${unexpected.join(' | ')}`);
  } finally {
    await close();
  }
};
