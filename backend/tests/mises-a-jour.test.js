'use strict';
/** Mises à jour depuis l'administration : API, puis applicateur côté serveur. */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const H = require('./helpers');

const RACINE = path.join(__dirname, '..', '..');
const VERSION = require('../package.json').version;
const APPLICATEUR = path.join(RACINE, 'deploy', 'appliquer-maj.py');
const lire = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8'));

function dossierMaj() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maj-'));
  for (const s of ['demande', 'etat']) fs.mkdirSync(path.join(d, s));
  return d;
}

describe('API des mises à jour', () => {
  const dir = dossierMaj();
  const battement = (x = {}) => fs.writeFileSync(path.join(dir, 'etat', 'applicateur.json'), JSON.stringify({ vu: Date.now() / 1000, ...x }));
  let server, github, admin, joueur, conditionnelles = 0, panne = false;
  before(async () => {
    github = http.createServer((req, res) => {
      if (panne) { res.writeHead(500); return res.end(); }
      if (req.headers['if-none-match'] === '"e1"') { conditionnelles++; res.writeHead(304); return res.end(); }
      const v = (tag_name, x = {}) => ({ tag_name, body: `Notes ${tag_name}`, published_at: '2099-01-01T00:00:00Z', ...x });
      res.writeHead(200, { ETag: '"e1"' });
      res.end(JSON.stringify([v('2099.01.002'), v('2099.01.010'), v('2099.01.010-c2'), v('2020.01.001'),
        v('assets-2099.01'), v('2099.02.001', { draft: true }), v('2099.02.002', { prerelease: true })]));
    });
    await new Promise((r) => github.listen(0, '127.0.0.1', r));
    await H.resetDatabase();
    server = await H.startServer({ UPDATE_DIR: dir, UPDATE_API: `http://127.0.0.1:${github.address().port}` });
    const u = await H.seedUsers();
    admin = H.makeApi(u['admin@test.local'].token);
    joueur = H.makeApi(u['gm@test.local'].token);
  });
  after(async () => { server.kill('SIGKILL'); github.close(); await H.dropDatabase(); fs.rmSync(dir, { recursive: true }); });

  test('réservée aux administrateurs', async () => {
    assert.equal((await joueur.get('/admin/updates')).status, 403);
    assert.equal((await joueur.post('/admin/updates/apply')).status, 403);
    assert.equal((await H.makeApi().get('/admin/updates')).status, 401);
    assert.equal((await H.makeApi().get('/version')).data.version, VERSION);
  });
  test('versions publiées seulement, de la plus récente à la plus ancienne ; ETag réutilisé', async () => {
    const e = (await admin.post('/admin/updates/check')).data;
    assert.deepEqual(e.nouvelles.map((n) => n.version), ['2099.01.010-c2', '2099.01.010', '2099.01.002']);
    assert.equal((await admin.post('/admin/updates/check')).data.nouvelles.length, 3);
    assert.equal(conditionnelles, 1);
    panne = true;
    const p = (await admin.post('/admin/updates/check')).data;
    panne = false;
    assert.match(p.erreur, /500/);
    assert.equal(p.nouvelles.length, 3, 'une panne de GitHub ne fait pas oublier les versions connues');
  });
  test('sans programme actif sur le serveur : refus', async () => {
    assert.equal((await admin.post('/admin/updates/apply')).status, 409);
    assert.ok(!fs.existsSync(path.join(dir, 'demande', 'demande.json')));
  });
  test('demande, double demande, annulation, retour arrière', async () => {
    battement({ precedente: '2020.01.001' });
    assert.equal((await admin.post('/admin/updates/apply')).status, 200);
    const d = lire(dir, 'demande', 'demande.json');
    assert.deepEqual([d.action, d.version, d.par], ['installer', '2099.01.010-c2', 'Admin']);
    assert.equal((await admin.post('/admin/updates/rollback')).status, 409);
    assert.equal((await admin.del('/admin/updates/request')).data.demande, null);
    const e = (await admin.post('/admin/updates/rollback')).data;
    assert.deepEqual([e.demande.action, e.demande.version, e.reglages.ignorer], ['revenir', '2020.01.001', VERSION]);
    await admin.del('/admin/updates/request');
  });
  test('réglages contrôlés', async () => {
    assert.equal((await admin.put('/admin/updates/settings', { intervalle: 5 })).status, 400);
    const e = (await admin.put('/admin/updates/settings', { intervalle: 86400, auto: true })).data;
    assert.deepEqual([e.reglages.intervalle, e.reglages.auto], [86400, true]);
  });
});

test('installation automatique : jamais avec un joueur connecté, ni après un échec', async () => {
  const dir = dossierMaj();
  const etat = (x) => fs.writeFileSync(path.join(dir, 'etat', 'applicateur.json'), JSON.stringify({ vu: Date.now() / 1000, ...x }));
  fs.writeFileSync(path.join(dir, 'demande', 'reglages.json'), '{"auto":true}');
  fs.writeFileSync(path.join(dir, 'demande', 'versions.json'), JSON.stringify({ verifie: Date.now(), versions: [{ version: '2099.01.001' }] }));
  process.env.UPDATE_DIR = dir;
  const maj = require('../services/mises-a-jour');
  const demande = () => maj.etat().demande?.version;
  etat({}); await maj.passage({ engine: { clientsCount: 1 } }); assert.equal(demande(), undefined);
  etat({ echec: '2099.01.001' }); await maj.passage({ engine: { clientsCount: 0 } }); assert.equal(demande(), undefined);
  etat({}); await maj.passage({ engine: { clientsCount: 0 } }); assert.equal(demande(), '2099.01.001');
  fs.rmSync(dir, { recursive: true });
});

const sansPython = spawnSync('python3', ['--version']).status !== 0 && 'python3 absent';
describe('Applicateur (deploy/appliquer-maj.py)', { skip: sansPython }, () => {
  let dir, site, enService;
  before(async () => {
    dir = dossierMaj();
    // Commande factice : note l'appel ; « 2099.01.666 » casse le site.
    fs.writeFileSync(path.join(dir, 'cmd'), `#!/bin/sh\necho "$1" >> ${dir}/appels\necho "$1" > ${dir}/en-service\n[ "$1" != 2099.01.666 ]\n`, { mode: 0o755 });
    site = http.createServer((_, res) => res.end(JSON.stringify({ version: fs.readFileSync(path.join(dir, 'en-service'), 'utf8').trim() })));
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    enService = (v) => { fs.writeFileSync(path.join(dir, 'en-service'), v); fs.rmSync(path.join(dir, 'appels'), { force: true }); };
  });
  after(() => { site.close(); fs.rmSync(dir, { recursive: true }); });

  // asynchrone : le site factice tourne dans ce même processus
  async function passer(demande) {
    const f = path.join(dir, 'demande', 'demande.json');
    if (demande) fs.writeFileSync(f, typeof demande === 'string' ? demande : JSON.stringify(demande));
    const { spawn } = require('node:child_process');
    const p = spawn('python3', ['-I', APPLICATEUR], { stdio: 'ignore', env: {
      ...process.env, SODALES_MAJ_DIR: dir, SODALES_MAJ_COMMANDE: path.join(dir, 'cmd'), SODALES_MAJ_ATTENTE_S: '1',
      SODALES_MAJ_URL: `http://127.0.0.1:${site.address().port}`, no_proxy: '127.0.0.1' } });
    await new Promise((r) => p.once('exit', r));
    assert.ok(!fs.existsSync(f), 'la demande est toujours retirée');
    let appels = [];
    try { appels = fs.readFileSync(path.join(dir, 'appels'), 'utf8').trim().split('\n'); } catch { /* aucun */ }
    return { ...lire(dir, 'etat', 'applicateur.json'), appels };
  }

  test('installe, garde la précédente, sait y revenir', async () => {
    enService('2099.01.001');
    let e = await passer({ action: 'installer', version: '2099.01.002' });
    assert.deepEqual([e.appels, e.precedente, e.en_cours], [['2099.01.002'], '2099.01.001', '']);
    e = await passer({ action: 'revenir', version: '2099.01.001' });
    assert.deepEqual([e.appels.at(-1), e.precedente], ['2099.01.001', '2099.01.002']);
  });
  test('échec : la version d\'avant est remise en service', async () => {
    enService('2099.01.001');
    const e = await passer({ action: 'installer', version: '2099.01.666' });
    assert.deepEqual(e.appels, ['2099.01.666', '2099.01.001']);
    assert.match(e.resultat, /échec.*2099\.01\.001 remise en service/);
    assert.equal(e.echec, '2099.01.666');
  });
  test('demandes trafiquées refusées sans rien lancer', async () => {
    enService('2099.01.005');
    for (const d of ['pas du json', '[]', { action: 'installer', version: '2099.01.004' }, { action: 'installer', version: '2099.01.005' },
      { action: 'revenir', version: '2000.01.001' }, { action: 'installer', version: '2099.01.009; reboot' },
      { action: 'installer', version: '2099.01.009\n' }, { action: 'rm', version: '2099.01.009' }]) {
      const e = await passer(d);
      assert.deepEqual(e.appels, [], JSON.stringify(d));
      assert.match(e.resultat, /^refusé/);
    }
  });
  test('lien symbolique : ni suivi, ni modifié', async () => {
    const cible = path.join(dir, 'secret');
    fs.writeFileSync(cible, '{"action":"installer","version":"2099.01.009"}');
    fs.symlinkSync(cible, path.join(dir, 'demande', 'demande.json'));
    assert.deepEqual((await passer()).appels, []);
    assert.ok(fs.existsSync(cible));
  });
  test('interruption signalée au passage suivant', async () => {
    fs.writeFileSync(path.join(dir, 'etat', 'applicateur.json'), '{"en_cours":"2099.01.009"}');
    const e = await passer();
    assert.deepEqual([e.en_cours, e.resultat], ['', 'opération interrompue']);
  });
});
