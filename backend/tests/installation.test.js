'use strict';
/** Première installation : premier compte, base en retard, fichiers livrés. */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const H = require('./helpers');

const RACINE = path.join(__dirname, '..', '..');
const lire = (...p) => fs.readFileSync(path.join(RACINE, ...p), 'utf8');
const compte = (n, code) => ({ username: `Compte${n}`, email: `c${n}@test.local`, password: '12345678', invite_code: code });

describe('Premier compte (SETUP_CODE)', () => {
  let server;
  before(async () => { await H.resetDatabase(); server = await H.startServer({ SETUP_CODE: 'A1B2C3D4E5F6' }); });
  after(async () => { server.kill('SIGKILL'); await H.dropDatabase(); });

  test('mauvais code refusé, bon code → administrateur, puis code sans effet', async () => {
    const api = H.makeApi();
    assert.equal((await api.post('/auth/register', compte(1, 'FFFFFFFFFFFF'))).status, 400);
    const r = await api.post('/auth/register', compte(2, 'a1b2c3d4e5f6'));
    assert.equal(r.status, 201);
    assert.equal(r.data.user.is_admin, true);
    assert.equal((await H.makeApi(r.data.token).get('/admin/users')).data.length, 1);
    assert.equal((await api.post('/auth/register', compte(3, 'A1B2C3D4E5F6'))).status, 400);
  });
});

test('base pas encore démarrée : 503, puis prêt dès qu\'elle répond', async () => {
  await H.resetDatabase();
  const cible = new URL(H.dbUrl());
  const portBase = 20000 + (process.pid % 20000);
  const port = String(portBase + 1);
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, JWT_SECRET: H.JWT_SECRET, PORT: port, DATABASE_URL: H.dbUrl().replace(cible.host, `127.0.0.1:${portBase}`) }, stdio: 'ignore',
  });
  const relais = net.createServer((c) => { const d = net.connect(cible.port || 5432, cible.hostname); c.pipe(d).pipe(c); c.on('error', () => {}); d.on('error', () => {}); });
  const sante = async () => (await fetch(`http://127.0.0.1:${port}/rpg/api/health`)).status;
  try {
    await H.wait(1500);
    assert.equal(await sante(), 503);
    await new Promise((r) => relais.listen(portBase, r));
    let s; for (let i = 0; i < 40 && s !== 200; i++) { await H.wait(250); s = await sante(); }
    assert.equal(s, 200);
  } finally { srv.kill('SIGKILL'); relais.close(); await H.dropDatabase(); }
});

describe('Fichiers d\'installation', () => {
  test('.env.example ne contient aucune réponse toute faite', () => {
    for (const k of ['COMPOSE_PROFILES', 'DOMAIN', 'ALLOWED_ORIGIN', 'CERTBOT_EMAIL', 'JWT_SECRET', 'SETUP_CODE', 'RPG_DB_PASSWORD'])
      assert.match(lire('.env.example'), new RegExp(`^${k}=$`, 'm'), k);
  });
  test('docker-compose transmet les réglages au backend', () => {
    for (const k of ['TRUST_PROXY', 'SETUP_CODE', 'ALLOWED_ORIGIN']) assert.match(lire('docker-compose.yml'), new RegExp(`^ {6}${k}: `, 'm'));
  });
  test('le HTTPS intégré ne dépend pas de fichiers que certbot ne crée pas', () => {
    assert.doesNotMatch(lire('nginx', 'default.conf.template'), /^\s*(include|ssl_dhparam)\s/m);
  });
  test('les scripts visent le service nginx par son nom', () => {
    for (const f of ['install.sh', 'update.sh', 'scripts/renouveler-certificats.sh']) assert.doesNotMatch(lire(f), /exec (-T )?nginx-rpg/);
  });
});
