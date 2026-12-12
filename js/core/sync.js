/* データの保存先 — 利用者が選ぶ(運営側には何も保存しない)
 *
 *   browser : このブラウザの中だけ(IndexedDB)。消されにくいよう永続化をブラウザに申請する
 *   folder  : 自分のPCのフォルダ(File System Access API。Chrome/Edge)。OneDrive等の同期フォルダを選べばクラウドにも残る
 *   github  : 自分のGitHubリポジトリ(プロジェクト1つ=JSONファイル1つ。保存ごとにコミットされ履歴が残る)
 *
 * どの方式でもブラウザ内のIndexedDBが手元の作業コピーで、保存先へは少し待ってからまとめて書き出す。
 * 起動時・切り替え時は保存先を読み、保存先の方が新しいプロジェクトだけを手元に取り込む(更新日時で判断)。
 * GitHubのトークンはこの端末にだけ置き、api.github.com にだけ送る。
 *
 * 2台での同時編集(どちらの変更も残し、利用者に知らせる):
 *   書き出し(GitHub): 最後に読んだ・書いたファイルのSHA(元の版)を覚えておき、保存先の版が元の版から変わっていたら
 *     別の端末の変更とみなす。その版を conflicts/ に退避してから上書きする(削除の前も同じ)。退避先は読み込み対象の外。
 *   取り込み: まだ書き出していない変更(タブを閉じても残るよう、この端末に記録する)があるプロジェクトに、保存先の
 *     別の版が来たら、手元の版を「(この端末の未保存の変更)」という別のプロジェクトとして残してから取り込む。
 *     「前回の同期から保存先が変わったか」は、GitHubはSHA(違っても中身のSHA-256が同じなら変わっていない)、
 *     フォルダは中身のSHA-256で判定する(時計のずれに左右されない。保存時刻だけの書き直しは変更とみなさない)。
 *   書き出し(フォルダ): GitHubと同じく、保存先の中身が元の版から変わっていたら conflicts/ サブフォルダに退避してから上書きする。
 */
import { loadSettings, saveSettings, listProjects, getProject, saveProject, putProjectRaw, setChangeHook, getMeta, setMeta } from './store.js';

export const MODES = {
  browser: { label: 'このブラウザだけ', icon: '🌐' },
  folder: { label: 'PCのフォルダ', icon: '📁' },
  github: { label: 'GitHubリポジトリ', icon: '🐙' }
};

const FILE_FORMAT = 'gc-sdd-project';
const DELAY = { folder: 1500, github: 8000 };
const GH = 'https://api.github.com';

let state = { status: 'idle', message: '', at: null };
const listeners = new Set();
export const onSyncChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };
export const getSyncState = () => ({ ...state, mode: currentMode() });
function setState(patch) {
  state = { ...state, ...patch };
  listeners.forEach(fn => { try { fn(getSyncState()); } catch { /* noop */ } });
}

export function storageSettings() {
  const s = loadSettings().storage || {};
  return { mode: MODES[s.mode] ? s.mode : 'browser', github: { branch: 'main', dir: 'sdd-projects', ...(s.github || {}) } };
}
const currentMode = () => storageSettings().mode;

export function saveStorageSettings(storage) {
  const cur = loadSettings();
  cur.storage = storage;
  saveSettings(cur);
}

export const folderSupported = () => typeof window.showDirectoryPicker === 'function';

/* ---------- 永続化(ブラウザが容量不足の時に勝手に消さないよう申請) ---------- */
export async function requestPersist() {
  try {
    if (!navigator.storage?.persist) return null;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

/** 文字列の SHA-256(16進) */
async function digest(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/**
 * 「元の版」に使う中身の要約。このアプリのファイルは保存時刻(savedAt)を除いたプロジェクト部分だけにかける
 * (中身が同じまま書き直しただけで「別の端末の変更」と誤判定しないため)。それ以外のファイルは全文にかける。
 */
async function contentHash(text) {
  try {
    const d = JSON.parse(text);
    if (d?.format === FILE_FORMAT && d.project) return digest(JSON.stringify(d.project));
  } catch { /* このアプリの形式でない */ }
  return digest(text);
}
// 同じ秒に続けて退避しても名前がぶつからないよう、ミリ秒と短い乱数を付ける
const stamp = () => `${new Date().toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')}-${Math.random().toString(36).slice(2, 6)}`;

const fileText = project => JSON.stringify({ format: FILE_FORMAT, version: 1, savedAt: new Date().toISOString(), project }, null, 2);
const fileName = id => `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
function parseFile(text) {
  const d = JSON.parse(text);
  const p = d?.format === FILE_FORMAT ? d.project : null;
  return p && typeof p.id === 'string' && typeof p.name === 'string' ? p : null;
}

/* ---------- 名前の違う写し(フォルダ・GitHub共通) ----------
 * このアプリの形式だがファイル名が「<id>.json」でないもの(同期サービスが作る「prj_x (1).json」、手で複製した写し等)は
 * 本体を上書きしないよう読み込みの対象にせず、一覧にして知らせ、利用者が別のプロジェクトとして取り込むか選ぶ。
 * known: { [キー]: { hash, imported } } を保存先ごとの記録として meta に持つ */
// 写しの記録の読み書き(知らせ・取り込み)は1つずつ行う。重なると「取り込み済み」の記録が上書きされ、同じ写しを二度取り込めてしまうため
let copiesChain = Promise.resolve();
const serialCopies = fn => { const r = copiesChain.then(fn, fn); copiesChain = r.catch(() => {}); return r; };

const noticeCopiesOf = (metaKey, copies, keyOf, message) => serialCopies(async () => {
  const known = (await getMeta(metaKey)) || {};
  const fresh = copies.filter(c => known[keyOf(c.name)]?.hash !== c.hash);
  copies.forEach(c => { const k = known[keyOf(c.name)]; c.imported = k?.hash === c.hash && !!k?.imported; });
  if (!fresh.length) return [];
  fresh.forEach(c => { known[keyOf(c.name)] = { hash: c.hash, imported: false }; });
  await setMeta(metaKey, known);
  return fresh.map(c => ({ text: message(c) }));
});
const importCopyText = (metaKey, copies, key, name, text) => serialCopies(async () => {
  const p = text == null ? null : parseFile(text);
  if (!p || name === fileName(p.id)) throw new Error(`写し ${name} が見つかりません(移動・削除された可能性があります)。`);
  const hash = await contentHash(text);
  const known = (await getMeta(metaKey)) || {};
  if (known[key]?.imported && known[key].hash === hash) throw new Error(`写し ${name} はすでに取り込み済みです。`);
  const saved = await saveProject({ ...p, id: copyId(p.id), name: `${p.name}(写し: ${name})` });
  known[key] = { hash, imported: true };
  await setMeta(metaKey, known);
  const c = copies.find(x => x.name === name);
  if (c) c.imported = true;
  return saved;
});

/* ---------- PCのフォルダ ---------- */
let folderHandle = null; // 一度選んだ・読み込んだフォルダはメモリに持ち、毎回データベースから読み直さない
let folderCandidate = null; // 使用中のフォルダを変える時に選んだ新しいフォルダ。切り替えを確定するまで書き出し先にしない
async function sameEntry(a, b) {
  try { return typeof a?.isSameEntry === 'function' && await a.isSameEntry(b); } catch { return false; }
}
const folder = {
  async handle() {
    if (!folderHandle) folderHandle = (await getMeta('folderHandle')) || null;
    return folderHandle;
  },
  async permission(h, ask) {
    if (!h) return 'none';
    if (typeof h.queryPermission !== 'function') return 'granted';
    const opts = { mode: 'readwrite' };
    let p = await h.queryPermission(opts);
    if (p !== 'granted' && ask) p = await h.requestPermission(opts);
    return p;
  },
  /**
   * フォルダを選ぶ。同じフォルダを選び直した時は元の版の記録を保つ(自分の版を別の端末の変更と誤って退避しない)。
   * フォルダ保存中に別のフォルダを選んだ時は候補にとどめ、switchMode で切り替えを確定するまで今のフォルダに書き出す。
   */
  async pick() {
    const h = await window.showDirectoryPicker({ id: 'gc-sdd', mode: 'readwrite' });
    const cur = await folder.handle();
    if (cur && await sameEntry(cur, h)) { folderCandidate = null; return h; }
    if (cur && currentMode() === 'folder') { folderCandidate = h; return h; }
    folderCandidate = null;
    await folder.commit(h);
    return h;
  },
  async commit(h) {
    await setMeta('folderHandle', h);
    folderHandle = h;
    folder.baseCache = {};
    await setMeta('folderBase', {}); // 別のフォルダを選んだら、元の版の記録は使えない
    folder.copies = [];
    await setMeta('folderCopies', {});
  },
  /* 元の版: 最後に読んだ・書いたファイルの中身の要約(SHA-256)。日時に頼らず「前回の同期から変わったか」を判定する */
  baseCache: null,
  seen: new Map(),
  conflicts: [],
  /* 名前の違う写し(同期サービスがぶつかった時に作る「prj_x (1).json」等)。読み込みの対象にはせず、知らせて利用者が取り込むか選ぶ */
  copies: [],
  /** 写しの知らせ: まだ知らせていない写し(名前と中身の要約で区別)だけを知らせ、知らせた・取り込んだことを覚える */
  noticeCopies() {
    return noticeCopiesOf('folderCopies', folder.copies, name => name,
      c => `フォルダに「${c.projectName}」の写し ${c.name} があります(同期サービスが同時編集の時に作った可能性があります)。設定画面の保存先から別のプロジェクトとして取り込めます`);
  },
  async bases() {
    if (!folder.baseCache) folder.baseCache = (await getMeta('folderBase')) || {};
    return folder.baseCache;
  },
  async setBase(id, hash) {
    const b = await folder.bases();
    if (hash) b[id] = hash; else delete b[id];
    await setMeta('folderBase', b);
  },
  async markSynced(id) {
    const hash = folder.seen.get(id);
    if (hash) await folder.setBase(id, hash);
  },
  /** 直前の readAll で見た版が、前回この端末が同期した版から: 'unchanged' / 'changed' / 'unknown'(元の版の記録なし) */
  async remoteState(id) {
    const hash = folder.seen.get(id);
    const base = (await folder.bases())[id];
    return !hash || !base ? 'unknown' : hash === base ? 'unchanged' : 'changed';
  },
  async readText(h, name) {
    try {
      return await (await (await h.getFileHandle(name)).getFile()).text();
    } catch (e) {
      if (e.name === 'NotFoundError') return null;
      throw e;
    }
  },
  /** 保存先のファイルが元の版から変わっていたら(別の端末の変更)、conflicts/ に退避して元の版を更新する */
  async backupIfChanged(h, id, label, localUpdatedAt) {
    const text = await folder.readText(h, fileName(id));
    if (text == null) return;
    const hash = await contentHash(text);
    if (hash === (await folder.bases())[id]) return;
    let remote = null;
    try { remote = parseFile(text); } catch { /* このアプリの形式でなければ退避して残す */ }
    if (remote && localUpdatedAt != null && (remote.updatedAt || 0) === localUpdatedAt) { await folder.setBase(id, hash); return; } // 同じ版
    const dir = await h.getDirectoryHandle('conflicts', { create: true });
    const name = `${fileName(id).replace(/\.json$/, '')}-${stamp()}.json`;
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(text);
    await w.close();
    await folder.setBase(id, hash); // 失敗して再実行されても、同じ版を何度も退避しない
    const who = remote?.name || id;
    folder.conflicts.push({ text: label === 'delete' ? `「${who}」: 削除する前に、別の端末で更新された版を conflicts/${name} に退避しました` : `「${who}」: 別の端末の版を conflicts/${name} に退避し、この端末の版を保存しました` });
  },
  async write(project) {
    const h = await folder.ready();
    await folder.backupIfChanged(h, project.id, 'write', project.updatedAt || 0);
    const text = fileText(project);
    const fh = await h.getFileHandle(fileName(project.id), { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
    await folder.setBase(project.id, await contentHash(text));
  },
  async remove(id) {
    const h = await folder.ready();
    await folder.backupIfChanged(h, id, 'delete', null);
    try { await h.removeEntry(fileName(id)); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    await folder.setBase(id, null);
  },
  async readAll() {
    const h = await folder.ready();
    const out = [];
    const copies = [];
    folder.seen.clear();
    // フォルダ直下の .json だけを読む(conflicts/ などのサブフォルダ・他の形式は読まない。名前の違う写しは取り込まずに一覧にする)
    for await (const [name, entry] of h.entries()) {
      if (entry.kind !== 'file' || !name.endsWith('.json')) continue;
      try {
        const text = await (await entry.getFile()).text();
        const p = parseFile(text);
        if (p && name === fileName(p.id)) { out.push(p); folder.seen.set(p.id, await contentHash(text)); }
        else if (p) copies.push({ name, id: p.id, projectName: p.name, updatedAt: p.updatedAt || 0, hash: await contentHash(text) });
      } catch { /* このアプリのファイルでないものは無視 */ }
    }
    folder.copies = copies.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  },
  /** 写しを別のプロジェクトとして手元に取り込む(写しのファイルには触らない) */
  async importCopy(name) {
    const h = await folder.ready();
    return importCopyText('folderCopies', folder.copies, name, name, await folder.readText(h, name));
  },
  async ready() {
    const h = await folder.handle();
    if (!h) throw new Error('保存先のフォルダが選ばれていません。設定画面でフォルダを選んでください。');
    if (await folder.permission(h, false) !== 'granted') {
      const e = new Error('フォルダへのアクセス許可が切れています。「保存先へのアクセスを再開」を押してください。');
      e.needsPermission = true;
      throw e;
    }
    return h;
  }
};

/* ---------- GitHub ---------- */
function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const github = {
  cfg() {
    const g = storageSettings().github;
    if (!g.owner || !g.repo || !g.token) throw new Error('GitHubの保存先(オーナー・リポジトリ・トークン)が未設定です。');
    return g;
  },
  /** accept: 'raw'(中身そのもの・100MBまで)/ 'object'(1MB超でもSHA等のメタ情報が取れる)/ 省略(通常のJSON・1MBまで) */
  async call(method, path, { body, accept } = {}, g = github.cfg()) {
    let res;
    try {
      res = await fetch(`${GH}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${g.token}`,
          Accept: accept === 'raw' ? 'application/vnd.github.raw+json' : accept === 'object' ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (e) {
      throw new Error(`GitHubに接続できませんでした: ${e.message}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const hint = res.status === 401 ? '(トークンが無効か期限切れです)'
        : res.status === 403 ? '(トークンにこのリポジトリの Contents: Read and write 権限があるか確認してください)'
          : res.status === 409 || res.status === 422 ? '(別の端末で同時に保存された可能性があります。もう一度保存してください)' : '';
      const err = new Error(`GitHub: ${data.message || `HTTP ${res.status}`}${hint}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return accept === 'raw' ? res.text() : res.json();
  },
  path(g, id) {
    const dir = (g.dir || '').replace(/^\/+|\/+$/g, '');
    return `/repos/${encodeURIComponent(g.owner)}/${encodeURIComponent(g.repo)}/contents/${dir ? `${dir.split('/').map(encodeURIComponent).join('/')}/` : ''}${id ? fileName(id) : ''}`;
  },
  /** 保存先のファイルのSHA。1MBを超えるファイルは通常のJSON形式では取れないため object 形式で取る */
  async sha(g, id) {
    const meta = await github.call('GET', `${github.path(g, id)}?ref=${encodeURIComponent(g.branch)}`, { accept: 'object' }, g);
    return meta?.sha || undefined;
  },
  /* 元の版(最後に読んだ・書いたファイルのSHAと、中身の要約)。保存先(オーナー/リポジトリ/ブランチ/フォルダ)ごとに、この端末にだけ持つ。
   * SHAは保存時刻(savedAt)を含むファイル全体にかかるため、SHAが違っても中身の要約が同じなら、別の端末が中身を変えずに書き直しただけとみなす */
  baseKey(g, id) { return `${g.owner}/${g.repo}@${g.branch}:${(g.dir || '').replace(/^\/+|\/+$/g, '')}:${id}`; },
  async bases() {
    if (!github.baseCache) github.baseCache = (await getMeta('githubBase')) || {};
    return github.baseCache;
  },
  /** { sha, hash }。以前の版で記録したもの(SHAの文字列だけ)は hash なしとして読む */
  async base(g, id) {
    const v = (await github.bases())[github.baseKey(g, id)];
    return typeof v === 'string' ? { sha: v, hash: null } : { sha: v?.sha || null, hash: v?.hash || null };
  },
  async setBase(g, id, sha, hash = null) {
    const b = await github.bases();
    if (sha) b[github.baseKey(g, id)] = { sha, hash }; else delete b[github.baseKey(g, id)];
    await setMeta('githubBase', b);
  },
  /** pull で保存先の版を手元に取り込んだ(または同じ版だった)時に呼ぶ */
  async markSynced(id) {
    const g = github.cfg();
    const v = github.seen.get(id);
    if (v) await github.setBase(g, id, v.sha, v.hash);
  },
  seen: new Map(),
  conflicts: [],
  /* 名前の違う写し(手で複製した「prj_x copy.json」等)。読み込まずに知らせ、利用者が取り込むか選ぶ */
  copies: [],
  copyKey(name) { return github.baseKey(github.cfg(), `copy:${name}`); },
  noticeCopies() {
    return noticeCopiesOf('githubCopies', github.copies, n => github.copyKey(n),
      c => `リポジトリに「${c.projectName}」の写し ${c.name} があります(複製したファイルの可能性があります)。設定画面の保存先から別のプロジェクトとして取り込めます`);
  },
  /** 写しを別のプロジェクトとして手元に取り込む(リポジトリの写しのファイルには触らない) */
  async importCopy(name) {
    const g = github.cfg();
    const text = await github.call('GET', `${github.path(g, null)}${encodeURIComponent(name)}?ref=${encodeURIComponent(g.branch)}`, { accept: 'raw' }, g);
    return importCopyText('githubCopies', github.copies, github.copyKey(name), name, text);
  },
  /** 直前の readAll で見た版が、前回この端末が同期した版から: 'unchanged' / 'changed' / 'unknown'(元の版の記録なし) */
  async remoteState(id) {
    const v = github.seen.get(id);
    const base = await github.base(github.cfg(), id);
    if (!v || !base.sha) return 'unknown';
    if (v.sha === base.sha || (base.hash && v.hash === base.hash)) return 'unchanged';
    return 'changed';
  },
  /** 保存先の版(SHA)が元の版と違う時、中身まで違うか。違えば退避が要る。読んだ中身の要約も返す */
  async diverged(g, id, sha) {
    const base = await github.base(g, id);
    if (sha === base.sha) return { diverged: false };
    const text = await github.call('GET', `${github.path(g, id)}?ref=${encodeURIComponent(g.branch)}`, { accept: 'raw' }, g);
    if (text == null) return { diverged: false }; // 確認の間に消された: 退避するものがない
    const hash = await contentHash(text);
    return { diverged: !(base.hash && hash === base.hash), text, hash };
  },
  async write(project) {
    const g = github.cfg();
    const text = fileText(project);
    const hash = await contentHash(text);
    const body = sha => ({ message: `SDD: 「${project.name}」を保存`, content: b64encode(text), branch: g.branch, ...(sha ? { sha } : {}) });
    const attempt = async () => {
      const current = await github.sha(g, project.id);
      if (current) {
        const d = await github.diverged(g, project.id, current);
        if (d.diverged) await github.backupIfDiverged(g, project, d.text);
        // 退避は済んだ(または中身が同じだった): この後の保存が失敗して再実行されても、同じ版を何度も退避しない
        if (d.text != null) await github.setBase(g, project.id, current, d.hash);
      }
      const res = await github.call('PUT', github.path(g, project.id), { body: body(current) }, g);
      await github.setBase(g, project.id, res?.content?.sha, hash);
    };
    try {
      await attempt();
    } catch (e) {
      // 読んでから書くまでの間に別の端末が保存した: もう一度、版の確認からやり直す
      if (e.status !== 409 && e.status !== 422) throw e;
      await attempt();
    }
  },
  /** 保存先の版が手元の版と違う(別の端末で更新された)なら、上書きする前に conflicts/ へ退避する */
  async backupIfDiverged(g, project, text) {
    let remote = null;
    try { remote = parseFile(text); } catch { /* このアプリの形式でなければ退避して残す */ }
    if (remote && (remote.updatedAt || 0) === (project.updatedAt || 0)) return; // 同じ版(この端末が書いたもの)
    const path = await github.putBackup(g, project.id, text, `SDD: 「${remote?.name || project.name}」の別の端末の版を退避`);
    github.conflicts.push({ text: `「${project.name}」: 別の端末の版を ${path} に退避し、この端末の版を保存しました` });
  },
  /** conflicts/ に退避ファイルを置き、リポジトリ内のパスを返す */
  async putBackup(g, id, text, message) {
    const backupPath = github.path(g, null).replace(/\/$/, '') + `/conflicts/${fileName(id).replace(/\.json$/, '')}-${stamp()}.json`;
    await github.call('PUT', backupPath, { body: { message, content: b64encode(text), branch: g.branch } }, g);
    return backupPath.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, '');
  },
  async remove(id) {
    const g = github.cfg();
    const sha = await github.sha(g, id);
    if (sha) {
      // 最後に見た版から別の端末で更新されていたら、消す前に退避する(この端末はその変更を見ていない)
      const { diverged, text, hash } = await github.diverged(g, id, sha);
      if (diverged) {
        let name = id;
        try { name = parseFile(text)?.name || id; } catch { /* 名前が読めなくても退避する */ }
        const path = await github.putBackup(g, id, text, `SDD: 「${name}」を削除する前に、別の端末の版を退避`);
        github.conflicts.push({ text: `「${name}」: 削除する前に、別の端末で更新された版を ${path} に退避しました` });
        await github.setBase(g, id, sha, hash); // 削除が失敗して再実行されても、同じ版を何度も退避しない
      }
      await github.call('DELETE', github.path(g, id), { body: { message: `SDD: プロジェクト ${id} を削除`, sha, branch: g.branch } }, g);
    }
    await github.setBase(g, id, null);
  },
  async readAll() {
    const g = github.cfg();
    github.copies = []; // 前の保存先・前回の読み込みの写しを残さない(フォルダが無い時も)
    const list = await github.call('GET', `${github.path(g, null).replace(/\/$/, '')}?ref=${encodeURIComponent(g.branch)}`, {}, g);
    if (!list) return [];
    if (!Array.isArray(list)) throw new Error('GitHubの保存先がフォルダではありません。「フォルダ」の設定を確認してください。');
    const out = [];
    const copies = [];
    github.seen.clear();
    // フォルダ直下の .json だけを読む(サブフォルダ・他の形式・このアプリの形式でないJSONは無視する)
    for (const f of list.filter(x => x.type === 'file' && x.name.endsWith('.json'))) {
      try {
        const text = await github.call('GET', `${github.path(g, null)}${encodeURIComponent(f.name)}?ref=${encodeURIComponent(g.branch)}`, { accept: 'raw' }, g);
        const p = parseFile(text);
        if (p && f.name === fileName(p.id)) { out.push(p); github.seen.set(p.id, { sha: f.sha, hash: await contentHash(text) }); }
        else if (p) copies.push({ name: f.name, id: p.id, projectName: p.name, updatedAt: p.updatedAt || 0, hash: await contentHash(text) });
      } catch { /* このアプリのファイルでないものは無視 */ }
    }
    github.copies = copies.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  },
  /** 設定画面の「接続を確認」。書き込み権限まで確かめる */
  async check(g) {
    const repo = await github.call('GET', `/repos/${encodeURIComponent(g.owner)}/${encodeURIComponent(g.repo)}`, {}, g);
    if (!repo) throw new Error('リポジトリが見つかりません(名前か、トークンの対象リポジトリを確認してください)。');
    if (repo.permissions && !repo.permissions.push) throw new Error('このトークンでは書き込めません(Contents: Read and write が必要です)。');
    const branch = await github.call('GET', `/repos/${encodeURIComponent(g.owner)}/${encodeURIComponent(g.repo)}/branches/${encodeURIComponent(g.branch)}`, {}, g);
    if (!branch) throw new Error(`ブランチ「${g.branch}」がありません。`);
    return { private: repo.private, fullName: repo.full_name };
  }
};

const backend = mode => (mode === 'folder' ? folder : mode === 'github' ? github : null);

/* ---------- 書き出しの予約(保存のたびに呼ばれる) ---------- */
const pending = new Map();
let timer = null;

/* まだ書き出していない変更の一覧は、タブを閉じても残るようこの端末に記録する(保存先の方式ごと) */
const PENDING_KEY = 'syncPending';
const inflight = new Map(); // 書き出し中(まだ保存先に届いたと確かめていない)の項目。記録には pending と合わせて残す
function persistPending() {
  const items = [...new Map([...inflight, ...pending]).entries()];
  return setMeta(PENDING_KEY, { mode: currentMode(), items }).catch(() => { /* 記録できなくても書き出しは続ける */ });
}
async function restorePending() {
  const saved = await getMeta(PENDING_KEY).catch(() => null);
  if (saved?.mode !== currentMode() || !Array.isArray(saved.items)) return;
  saved.items.forEach(([id, kind]) => { if (!pending.has(id)) pending.set(id, kind); });
}

function schedule(kind, project) {
  const mode = currentMode();
  if (!backend(mode)) return;
  pending.set(project.id, kind);
  persistPending();
  setState({ status: 'pending', message: '保存先への書き出しを待っています' });
  clearTimeout(timer);
  timer = setTimeout(flush, DELAY[mode]);
}

export const hasUnsynced = () => pending.size > 0;
const copyId = id => `${id}_copy_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const unackedConflicts = [];

/** 予約されている書き出しを今すぐ行う */
let running = null; // 実行中の書き出し(切り替えの前に終わるのを待つため)
export async function flush() {
  while (running) await running.catch(() => {});
  running = flushOnce();
  try { return await running; } finally { running = null; }
}
async function flushOnce() {
  clearTimeout(timer);
  const mode = currentMode();
  const b = backend(mode);
  if (!b || !pending.size) return;
  const jobs = [...pending.entries()];
  jobs.forEach(([id, kind]) => inflight.set(id, kind));
  pending.clear();
  setState({ status: 'saving', message: '保存先に書き出し中…' });
  try {
    for (const [id, kind] of jobs) {
      if (kind === 'delete') await b.remove(id);
      else {
        const p = await getProject(id);
        if (p) await b.write(p);
      }
      inflight.delete(id);
    }
    await persistPending();
    unackedConflicts.push(...(b.conflicts || []).splice(0));
    if (!showConflicts()) setState({ status: 'ok', message: '保存先に保存済み', at: Date.now() });
  } catch (e) {
    // 途中まで成功した分の退避の知らせは捨てない(次に保存できた時に出す)
    unackedConflicts.push(...(b.conflicts || []).splice(0));
    jobs.forEach(([id, kind]) => { inflight.delete(id); if (!pending.has(id)) pending.set(id, kind); });
    await persistPending();
    setState({ status: e.needsPermission ? 'needsPermission' : 'error', message: e.message });
  }
}

/** 退避の知らせは、利用者が確認する(上部の表示を押す)まで出し続ける。知らせがあれば true */
function showConflicts() {
  if (!unackedConflicts.length) return false;
  setState({ status: 'conflict', message: `別の端末との同時編集がありました(どちらの変更も残しています): ${unackedConflicts.map(c => c.text).join(' / ')}`, at: Date.now() });
  return true;
}

/** 退避の知らせを読んだ(上部の表示を元に戻す) */
export function acknowledgeSync() {
  unackedConflicts.length = 0;
  if (state.status === 'conflict') setState({ status: pending.size ? 'pending' : 'ok', message: pending.size ? '保存先への書き出しを待っています' : '保存先に保存済み' });
}

/** 保存先を読み、保存先の方が新しいものを手元に取り込む。戻り値: { pulled, remote } */
export async function pull() {
  const b = backend(currentMode());
  if (!b) return { pulled: 0, remote: 0 };
  setState({ status: 'saving', message: '保存先を読み込み中…' });
  try {
    const remote = await b.readAll();
    let pulled = 0;
    for (const p of remote) {
      const local = await getProject(p.id);
      const unsynced = pending.get(p.id);
      if (!local && unsynced === 'delete') continue; // この端末で削除して、まだ書き出していない: 戻さない(削除時に版を確かめる)
      // 「前回の同期から保存先が変わったか」は元の版(SHA・中身の要約)で判定し、分からない時だけ更新日時に頼る(時計のずれ対策)
      const state = b.remoteState ? await b.remoteState(p.id) : 'unknown';
      if (local && unsynced === 'save' && state === 'unchanged') continue; // 日時が新しく見えても取り込まず、手元の版を守る
      const remoteNewer = !local || state === 'changed' || (state === 'unknown' && (p.updatedAt || 0) > (local.updatedAt || 0));
      if (local && unsynced === 'save' && remoteNewer) {
        // この端末の未書き出しの変更と、保存先のより新しい版がぶつかった: 手元の版を別のプロジェクトとして残してから取り込む
        const copy = await saveProject({ ...local, id: copyId(local.id), name: `${local.name}(この端末の未保存の変更)` });
        pending.delete(p.id);
        await persistPending();
        unackedConflicts.push({ text: `「${local.name}」: 保存先の新しい版を取り込み、この端末の未保存の変更は「${copy.name}」として残しました` });
      }
      if (remoteNewer) { await putProjectRaw(p); pulled++; }
      // 取り込んだ・同じ版だった時だけ「元の版」とする(手元の方が新しい時は、手元が保存先の版から作られたとは限らない)
      if (b.markSynced && (remoteNewer || (p.updatedAt || 0) === (local.updatedAt || 0))) await b.markSynced(p.id);
    }
    if (b.noticeCopies) unackedConflicts.push(...await b.noticeCopies());
    await persistPending();
    if (!showConflicts()) setState({ status: pending.size ? 'pending' : 'ok', message: pending.size ? '保存先への書き出しを待っています' : '保存先と同期済み', at: Date.now() });
    return { pulled, remote: remote.length };
  } catch (e) {
    await persistPending();
    showConflicts() || setState({ status: e.needsPermission ? 'needsPermission' : 'error', message: e.message });
    throw e;
  }
}

/** 手元の全プロジェクトを保存先へ書き出す(保存先を切り替えた直後に使う) */
export async function pushAll() {
  (await listProjects()).forEach(p => pending.set(p.id, 'save'));
  await flush();
  if (state.status === 'error' || state.status === 'needsPermission') throw new Error(state.message);
}

/** 保存先を切り替える: 保存先を読み(新しい方を取り込み)、手元の全件を書き出す */
export async function switchMode(storage) {
  const sameMode = storageSettings().mode === storage.mode;
  if (folderCandidate) {
    const next = folderCandidate;
    folderCandidate = null;
    if (storage.mode === 'folder') {
      if (sameMode) {
        await flush(); // 書き出し中・書き出し待ちの変更は、切り替える前に今のフォルダへ書き出す
        if (state.status === 'error' || state.status === 'needsPermission') {
          folderCandidate = next; // 選んだフォルダは覚えたまま、切り替えを中止する
          throw new Error(`今のフォルダへの書き出しに失敗したため、フォルダの切り替えを中止しました(${state.message})。アクセスを再開してからもう一度切り替えてください。`);
        }
      }
      await folder.commit(next);
    }
  }
  saveStorageSettings(storage);
  // 同じ方式のまま「今すぐ同期する」時は、書き出し待ちを消さない(取り込みで手元の未書き出しの変更を守るため)
  if (!sameMode) pending.clear();
  await persistPending();
  if (!backend(storage.mode)) { setState({ status: 'idle', message: '', at: null }); return { pulled: 0, remote: 0 }; }
  const r = await pull();
  await pushAll();
  return r;
}

export const pickFolder = () => folder.pick();
export async function currentFolderName() {
  const h = await folder.handle();
  return h ? h.name || '(名前のないフォルダ)' : '';
}
/** 切り替えを待っている新しいフォルダの名前(無ければ空) */
export const candidateFolderName = () => (folderCandidate ? folderCandidate.name || '(名前のないフォルダ)' : '');
export const checkGithub = g => github.check(g);
/** 使用中の保存先(フォルダ・GitHub)で見つかった名前の違う写し(直前の読み込み時点)。[{ name, projectName, updatedAt, imported }] */
export const listStorageCopies = () => (backend(currentMode())?.copies || []).map(({ name, projectName, updatedAt, imported }) => ({ name, projectName, updatedAt, imported: !!imported }));
export const importStorageCopy = name => {
  const b = backend(currentMode());
  if (!b?.importCopy) throw new Error('この保存先には写しがありません。');
  return b.importCopy(name);
};

/** フォルダの許可が切れた時(再読み込み後など)。ボタン押下の中で呼ぶ必要がある */
export async function resumeFolderAccess() {
  const h = await folder.handle();
  if (await folder.permission(h, true) !== 'granted') throw new Error('フォルダへのアクセスが許可されませんでした。');
  const r = await pull();
  await flush();
  return r;
}

/** 起動時: 永続化を申請し、保存先があれば読み込む(許可が要るフォルダは、利用者の操作を待つ) */
export async function initSync() {
  setChangeHook(schedule);
  requestPersist();
  window.addEventListener('beforeunload', e => {
    if (pending.size) { flush(); e.preventDefault(); e.returnValue = ''; }
  });
  if (!backend(currentMode())) return null;
  await restorePending(); // 前回書き出せなかった変更(タブを閉じた等)を、取り込みの前に思い出す
  try {
    return await pull();
  } catch {
    return null;
  } finally {
    if (pending.size) { clearTimeout(timer); timer = setTimeout(flush, DELAY[currentMode()]); }
  }
}
