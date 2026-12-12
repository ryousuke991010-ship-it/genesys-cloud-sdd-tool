/* PCのフォルダ保存先の同時編集(フォルダはブラウザ内の非公開ファイルシステム OPFS で代用)
 * 「前回の同期から変わったか」を更新日時ではなく中身の要約(SHA-256)で判定することを確かめる
 * 1) 別の端末の変更に古い日時が付いていても(時計のずれ)、上書きする前に conflicts/ へ退避する
 * 2) 自分だけが続けて保存した時・中身を変えずに書き直されただけの時は退避しない。書き出し待ちが無ければ日時の古い別の端末の変更も取り込む
 * 3) 保存先が変わっていなければ、日時が新しく見えても取り込まずに手元の版を守る
 * 4) 未書き出しの変更と、保存先の別の版がぶつかったら、手元の版を別のプロジェクトとして残す
 * 5) 削除の前に、別の端末で更新された版を退避する */
const { launch, seedConnected, assert } = require('./helpers');

exports.name = 'フォルダ保存先(同時編集・時計のずれ)';

exports.run = async () => {
  const { page, url, errors, close } = await launch();
  try {
    await seedConnected(page, url);
    await page.waitForSelector('.hero');
    await page.evaluate(async () => {
      // 保存の1.5秒後に予約される自動の書き出しは止め、各手順では明示的に書き出す(遅い環境でも順序が崩れないように)
      const origSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => (ms === 1500 ? 0 : origSetTimeout(fn, ms, ...args));
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('sdd', { create: true });
      window.__store = await import('./js/core/store.js');
      window.__sync = await import('./js/core/sync.js');
      const dir = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('sdd', { create: true }); // 7b で選ぶフォルダを変えても、元のフォルダを読む
      window.__fs = {
        async read(name) { try { return await (await (await (await dir()).getFileHandle(name)).getFile()).text(); } catch { return null; } },
        async write(name, text) { const w = await (await (await dir()).getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); },
        async conflicts() {
          const out = [];
          try { for await (const [, e] of (await (await dir()).getDirectoryHandle('conflicts')).entries()) out.push(await (await e.getFile()).text()); } catch { /* まだない */ }
          return out;
        }
      };
      await window.__store.saveProject({ id: 'prj_f', name: 'フォルダの業務', phase: 'hearing', messages: [{ role: 'user', content: '最初の版', at: 1 }], specVersions: [], builds: [], testCases: [], evaluations: [] });
      await window.__sync.pickFolder();
      await window.__sync.switchMode({ mode: 'folder' });
    });
    const file = () => page.evaluate(() => window.__fs.read('prj_f.json'));
    const conflicts = () => page.evaluate(() => window.__fs.conflicts());
    const other = (content, updatedAt) => page.evaluate(({ content, updatedAt }) => window.__fs.write('prj_f.json', JSON.stringify({ format: 'gc-sdd-project', version: 1, project: { id: 'prj_f', name: 'フォルダの業務', phase: 'hearing', updatedAt, messages: [{ role: 'user', content, at: 2 }], specVersions: [], builds: [], testCases: [], evaluations: [] } })), { content, updatedAt });
    const edit = content => page.evaluate(async content => { const p = await window.__store.getProject('prj_f'); await window.__store.saveProject({ ...p, messages: [{ role: 'user', content, at: 3 }] }); }, content);
    const flush = () => page.evaluate(async () => { await window.__sync.flush(); const s = window.__sync.getSyncState(); window.__sync.acknowledgeSync(); return s; });
    assert((await file())?.includes('最初の版'), 'フォルダに書き出す');

    // 1) 時計の遅れた別の端末が、古い日時で保存した
    await other('別の端末の変更(時計が遅れ)', 1);
    await edit('この端末の変更');
    const st1 = await flush();
    assert(st1.status === 'conflict' && st1.message.includes('conflicts/'), `別の端末の変更を知らせる: ${JSON.stringify(st1)}`);
    assert((await conflicts()).some(t => t.includes('別の端末の変更(時計が遅れ)')), '日時が古くても退避する');
    assert((await file()).includes('この端末の変更'), 'この端末の版を保存');

    // 2) 自分だけが続けて保存
    await edit('この端末の変更2');
    assert((await flush()).status === 'ok', '通常の保存');
    assert((await conflicts()).length === 1, '自分の続けての保存では退避しない');

    // 2b) 別の端末が中身を変えずに書き直しただけ(保存時刻だけ違う)なら、別の端末の変更とみなさない
    await page.evaluate(async () => { const d = JSON.parse(await window.__fs.read('prj_f.json')); d.savedAt = '2099-01-01T00:00:00.000Z'; await window.__fs.write('prj_f.json', JSON.stringify(d, null, 2)); });
    await edit('この端末の変更3');
    assert((await flush()).status === 'ok' && (await conflicts()).length === 1, '書き直しただけでは退避しない');

    // 2c) 書き出し待ちが無い時、別の端末の変更は日時が古くても取り込む(時計の遅れた端末の変更を見落とさない)
    await other('古い日時の別の端末の変更', 1);
    await page.evaluate(() => window.__sync.pull());
    const pulled2c = await page.evaluate(async () => (await window.__store.getProject('prj_f')).messages[0].content);
    assert(pulled2c === '古い日時の別の端末の変更', `日時が古くても、保存先が変わっていれば取り込む: ${pulled2c}`);

    // 3) 保存先は変わっていないが、保存先の日時の方が新しく見える(この端末の時計が遅れている)
    await edit('時計が遅れた端末の変更');
    await page.evaluate(async () => { const p = await window.__store.getProject('prj_f'); await window.__store.putProjectRaw({ ...p, updatedAt: 1 }); });
    await page.evaluate(() => window.__sync.pull());
    const kept = await page.evaluate(async () => (await window.__store.getProject('prj_f')).messages[0].content);
    assert(kept === '時計が遅れた端末の変更', `保存先が変わっていなければ取り込まずに手元の版を守る: ${kept}`);
    assert((await flush()).status === 'ok' && (await file()).includes('時計が遅れた端末の変更'), '手元の版を書き出す');
    assert((await page.evaluate(async () => (await window.__store.listProjects()).length)) === 1 && (await conflicts()).length === 1, '写しも退避も作らない');

    // 4) 未書き出しの変更があるところに、別の端末の版が来た
    await edit('書き出す前の変更');
    await other('別の端末の新しい変更', Date.now() + 60 * 60 * 1000);
    await page.evaluate(() => window.__sync.pull());
    const names = await page.evaluate(async () => (await window.__store.listProjects()).map(p => `${p.name}:${p.messages[0].content}`));
    assert(names.includes('フォルダの業務:別の端末の新しい変更') && names.includes('フォルダの業務(この端末の未保存の変更):書き出す前の変更'), `どちらの変更も残す: ${names}`);
    await flush();

    // 5) 削除の前に、別の端末で更新された版を退避する
    await other('消される前の別の端末の変更', Date.now() + 2 * 60 * 60 * 1000);
    await page.evaluate(() => window.__store.deleteProject('prj_f'));
    const st5 = await flush();
    assert((await file()) === null, '削除は保存先に反映');
    assert((await conflicts()).some(t => t.includes('消される前の別の端末の変更')) && st5.message.includes('削除する前に'), `消す前に退避して知らせる: ${JSON.stringify(st5)}`);

    // 6) 同期サービスがぶつかった時に作る名前の違う写し: 自動では読まずに知らせ、選べば別のプロジェクトとして取り込む
    const appText = (id, content) => JSON.stringify({ format: 'gc-sdd-project', version: 1, project: { id, name: '写しの業務', phase: 'hearing', updatedAt: 5, messages: [{ role: 'user', content, at: 1 }], specVersions: [], builds: [], testCases: [], evaluations: [] } });
    await page.evaluate(async ({ a, b }) => { await window.__fs.write('prj_g.json', a); await window.__fs.write('prj_g (1).json', b); }, { a: appText('prj_g', '本体の版'), b: appText('prj_g', '写しの版') });
    await page.evaluate(() => window.__sync.pull());
    const st6 = await page.evaluate(() => window.__sync.getSyncState());
    assert(st6.status === 'conflict' && st6.message.includes('prj_g (1).json') && st6.message.includes('設定画面'), `写しがあることを知らせる: ${JSON.stringify(st6)}`);
    const list6 = await page.evaluate(async () => (await window.__store.listProjects()).filter(p => p.id.startsWith('prj_g')).map(p => `${p.id}:${p.messages[0].content}`));
    assert(list6.length === 1 && list6[0] === 'prj_g:本体の版', `写しは自動では読まない: ${list6}`);
    await page.evaluate(() => window.__sync.acknowledgeSync());
    await page.evaluate(() => window.__sync.pull());
    assert((await page.evaluate(() => window.__sync.getSyncState().status)) === 'ok', '同じ写しは何度も知らせない');

    await page.click('#settingsBtn');
    await page.waitForSelector('#folderCopies [data-import-copy="prj_g (1).json"]');
    await page.click('#folderCopies [data-import-copy="prj_g (1).json"]');
    await page.waitForSelector('#folderCopies .badge-success');
    const list6b = await page.evaluate(async () => (await window.__store.listProjects()).map(p => `${p.name}:${p.messages[0].content}`));
    assert(list6b.includes('写しの業務(写し: prj_g (1).json):写しの版') && list6b.includes('写しの業務:本体の版'), `写しを別のプロジェクトとして取り込む: ${list6b}`);
    assert((await page.evaluate(() => window.__fs.read('prj_g (1).json'))).includes('写しの版'), '写しのファイルには触らない');
    assert((await page.textContent('#nav')).includes('(写し: prj_g (1).json)'), '取り込んだプロジェクトを一覧に出す');
    // 写しの中身が変わったら、もう一度知らせる
    await page.evaluate(async b => window.__fs.write('prj_g (1).json', b), appText('prj_g', '写しの版2'));
    await page.evaluate(() => window.__sync.pull());
    assert((await page.evaluate(() => window.__sync.getSyncState().message)).includes('prj_g (1).json'), '中身の変わった写しは改めて知らせる');
    await page.evaluate(() => window.__sync.acknowledgeSync());
    // 6b) 取り込みと読み込み・二重の取り込みが重なっても、同じ写しを二度取り込まず、「取り込み済み」の記録を失わない
    const race = await page.evaluate(async () => {
      const r = await Promise.allSettled([window.__sync.pull(), window.__sync.importStorageCopy('prj_g (1).json'), window.__sync.importStorageCopy('prj_g (1).json'), window.__sync.pull()]);
      window.__sync.acknowledgeSync();
      await window.__sync.pull();
      const copies = (await window.__store.listProjects()).filter(p => p.messages?.[0]?.content === '写しの版2');
      return { imports: r.slice(1, 3).map(x => x.status === 'fulfilled' ? 'ok' : x.reason.message), copies: copies.length, imported: window.__sync.listStorageCopies().find(c => c.name === 'prj_g (1).json')?.imported, status: window.__sync.getSyncState().status };
    });
    assert(race.copies === 1 && race.imports.filter(x => x === 'ok').length === 1 && race.imports.some(x => x.includes('取り込み済み')), `同じ写しは一度だけ取り込む: ${JSON.stringify(race)}`);
    assert(race.imported === true && race.status !== 'conflict', `取り込み済みの記録が残り、改めて知らせない: ${JSON.stringify(race)}`);

    // 7a) 同じフォルダを選び直しても、元の版の記録を保つ(自分の版を別の端末の変更として退避しない)
    const conflictsBefore = (await conflicts()).length;
    await page.evaluate(() => window.__sync.pickFolder());
    await page.evaluate(async () => { const p = await window.__store.getProject('prj_g'); await window.__store.saveProject({ ...p, messages: [{ role: 'user', content: '選び直した後の変更', at: 4 }] }); });
    const st7a = await flush();
    assert(st7a.status === 'ok' && (await conflicts()).length === conflictsBefore, `同じフォルダの選び直しで自分の版を退避しない: ${JSON.stringify(st7a)}`);

    // 7b) 「フォルダを変える」: 切り替えを押すまでは今のフォルダに保存し、押したら新しいフォルダへ書き出す
    await page.evaluate(() => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('sdd2', { create: true }); });
    const read2 = name => page.evaluate(async name => { try { return await (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('sdd2')).getFileHandle(name)).getFile()).text(); } catch { return null; } }, name);
    await page.click('#pickFolder');
    await page.waitForSelector('#folderPendingNote');
    assert((await page.textContent('#storageConfig strong')) === 'sdd2' && (await page.textContent('#storageApply')) === 'このフォルダに切り替える', '選んだフォルダと、切り替えが必要なことを示す');
    await page.evaluate(async () => { const p = await window.__store.getProject('prj_g'); await window.__store.saveProject({ ...p, messages: [{ role: 'user', content: '切り替え前の変更', at: 5 }] }); });
    await flush();
    assert((await page.evaluate(() => window.__fs.read('prj_g.json'))).includes('切り替え前の変更') && (await read2('prj_g.json')) === null, '切り替えを押すまでは今のフォルダに保存する');
    await page.evaluate(async () => { const p = await window.__store.getProject('prj_g'); await window.__store.saveProject({ ...p, messages: [{ role: 'user', content: '切り替え直前の変更', at: 6 }] }); });
    await page.click('#storageApply');
    await page.click('.modal [data-act="ok"]');
    await page.waitForFunction(() => (document.querySelector('#toast')?.textContent || '').includes('同期しました'));
    assert((await page.evaluate(() => window.__fs.read('prj_g.json'))).includes('切り替え直前の変更'), '書き出し待ちの変更は切り替える前に今のフォルダへ書き出す');
    assert((await read2('prj_g.json'))?.includes('切り替え直前の変更'), '切り替えたら新しいフォルダへ書き出す');
    assert((await page.evaluate(() => window.__sync.currentFolderName())) === 'sdd2', '新しいフォルダを使う');

    assert(!errors.length, `コンソールエラー: ${errors.join(' | ')}`);
  } finally {
    await close();
  }
};
