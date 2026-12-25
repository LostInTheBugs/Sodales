'use strict';
/**
 * Ce qu'un joueur reçoit réellement (et pas seulement ce que l'écran montre) :
 * jetons d'une autre campagne, cartes à venir, PV des PNJ ; et rétrogradation
 * d'un administrateur.
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const H = require('./helpers');

let server, db, users, gm, player, outsider, admin;
let camp, carteActive, carteSecrete, pnj, heros;
const sockets = [];

before(async () => {
  await H.resetDatabase();
  server = await H.startServer();
  users = await H.seedUsers();
  [gm, player, outsider, admin] = ['gm', 'player', 'outsider', 'admin'].map((n) => H.makeApi(users[`${n}@test.local`].token));
  camp = (await gm.post('/campaigns', { name: 'Visibilité' })).data;
  await player.post('/campaigns/join', { invite_code: camp.invite_code });
  carteSecrete = (await gm.post(`/campaigns/${camp.id}/maps`, { name: 'Repaire du boss' })).data.id;
  db = new Client({ connectionString: H.dbUrl() });
  await db.connect();
  carteActive = (await db.query('SELECT id FROM maps WHERE campaign_id=$1 AND is_active', [camp.id])).rows[0].id;
  const perso = (await player.post(`/campaigns/${camp.id}/characters`, { name: 'Héros', hp_max: 30 })).data.id;
  const jeton = async (label, hp, max, ch) => (await db.query(
    'INSERT INTO tokens (map_id,label,hp_current,hp_max,character_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [carteActive, label, hp, max, ch])).rows[0].id;
  pnj = await jeton('Dragon', 150, 200, null);
  heros = await jeton('Héros', 25, 30, perso);
});
after(async () => {
  sockets.forEach((s) => s.close());
  await db.end();
  server.kill('SIGKILL');
  await H.dropDatabase();
});

async function join(email) {
  const s = H.connectSocket(users[email].token);
  sockets.push(s);
  await H.once(s, 'connect');
  const etat = H.once(s, 'campaign_state');
  const pret = H.once(s, 'online_users');
  s.emit('join_campaign', { campaign_id: camp.id });
  s.etat = await etat;
  await pret;
  return s;
}
const pv = (t) => [t.hp_current, t.hp_max];
const trouver = (liste, id) => liste.find((t) => t.id === id);

describe('Cartes et jetons', () => {
  test('le MJ d\'une autre campagne ne lit pas les jetons de celle-ci', async () => {
    const autre = (await outsider.post('/campaigns', { name: 'Autre' })).data;
    const r = await outsider.get(`/campaigns/${autre.id}/maps/${carteActive}/tokens`);
    assert.deepEqual(r.data, []);
  });

  test('un joueur ne reçoit que la carte active, le MJ les reçoit toutes', async () => {
    for (const lire of [
      async (api) => (await api.get(`/campaigns/${camp.id}/maps`)).data,
      async (api) => (await api.get(`/campaigns/${camp.id}`)).data.maps,
    ]) {
      assert.deepEqual((await lire(player)).map((m) => m.id), [carteActive]);
      assert.equal((await lire(gm)).length, 2);
    }
  });

  test('un joueur ne lit pas les jetons d\'une carte non active', async () => {
    await db.query("INSERT INTO tokens (map_id,label) VALUES ($1,'Boss')", [carteSecrete]);
    assert.deepEqual((await player.get(`/campaigns/${camp.id}/maps/${carteSecrete}/tokens`)).data, []);
    assert.equal((await gm.get(`/campaigns/${camp.id}/maps/${carteSecrete}/tokens`)).data.length, 1);
  });
});

describe('PV des PNJ (réglage npc_mode)', () => {
  const lire = async (api) => (await api.get(`/campaigns/${camp.id}/maps/${carteActive}/tokens`)).data;

  test('« aucun » : rien n\'est envoyé aux joueurs, tout au MJ', async () => {
    const j = await join('player@test.local');
    const m = await join('gm@test.local');
    for (const liste of [j.etat.tokens, await lire(player)]) {
      assert.deepEqual(pv(trouver(liste, pnj)), [null, null]);
      assert.deepEqual(pv(trouver(liste, heros)), [25, 30], 'le personnage du joueur reste lisible');
    }
    for (const liste of [m.etat.tokens, await lire(gm)]) assert.deepEqual(pv(trouver(liste, pnj)), [150, 200]);
  });

  test('« barre » puis « exact » : les joueurs sont mis à jour aussitôt', async () => {
    const j = await join('player@test.local');
    const m = await join('gm@test.local');
    let recu = H.once(j, 'token_hp_updated');
    m.emit('hp_display_update', { npc_mode: 'bar', pc_mode: 'bar' });
    assert.deepEqual(pv(await recu), [75, 100]);
    recu = H.once(j, 'token_hp_updated');
    m.emit('hp_display_update', { npc_mode: 'exact', pc_mode: 'bar' });
    assert.deepEqual(pv(await recu), [150, 200]);
    m.emit('hp_display_update', { npc_mode: 'none', pc_mode: 'bar' });
    await H.wait(300);
  });

  test('dégâts, création et changement de carte respectent le réglage', async () => {
    const j = await join('player@test.local');
    const m = await join('gm@test.local');
    let [vuJ, vuM] = [H.once(j, 'token_hp_updated'), H.once(m, 'token_hp_updated')];
    m.emit('token_hp', { token_id: pnj, hp_current: 120 });
    assert.equal((await vuJ).hp_current, null);
    assert.equal((await vuM).hp_current, 120);
    vuJ = H.once(j, 'token_created');
    m.emit('token_create', { map_id: carteActive, label: 'Orc', x: 1, y: 1, hp_current: 15 });
    assert.deepEqual(pv(await vuJ), [null, null]);
    [vuJ, vuM] = [H.once(j, 'map_changed'), H.once(m, 'map_changed')];
    m.emit('map_change', { map_id: carteActive });
    assert.deepEqual(pv(trouver((await vuJ).tokens, pnj)), [null, null]);
    assert.deepEqual(pv(trouver((await vuM).tokens, pnj)), [120, 200]);
  });

  test('suivi de combat : PNJ masqués, personnages lisibles', async () => {
    const j = await join('player@test.local');
    const m = await join('gm@test.local');
    const [vuJ, vuM] = [H.once(j, 'combat_state'), H.once(m, 'combat_state')];
    m.emit('combat_start', { combatants: [
      { id: 'a', name: 'Dragon', initiative: 20, hp: 150, hp_max: 200, is_pc: false },
      { id: 'b', name: 'Héros', initiative: 10, hp: 25, hp_max: 30, is_pc: true },
    ] });
    const [dragon, perso] = (await vuJ).combatants;
    assert.deepEqual([dragon.hp, dragon.hp_max, dragon.down], [null, null, false]);
    assert.equal(perso.hp, 25);
    assert.equal((await vuM).combatants[0].hp, 150);
    const tardif = H.connectSocket(users['player@test.local'].token); // arrivée en cours de combat
    sockets.push(tardif);
    await H.once(tardif, 'connect');
    const etat = H.once(tardif, 'combat_state');
    tardif.emit('join_campaign', { campaign_id: camp.id });
    assert.equal((await etat).combatants[0].hp, null);
  });
});

describe('Administration — changement de niveau', () => {
  test('rétrograder un admin lui retire réellement ses droits', async () => {
    const cible = users['outsider@test.local'];
    const jeton = async () => {
      const u = (await db.query('SELECT * FROM users WHERE id=$1', [cible.id])).rows[0];
      return H.makeApi(H.signToken(u));
    };
    await admin.put(`/admin/users/${cible.id}/set-tier`, { tier: 'admin' });
    assert.equal((await (await jeton()).get('/admin/users')).status, 200);
    const r = await admin.put(`/admin/users/${cible.id}/set-tier`, { tier: 'player' });
    assert.equal(r.data.is_admin, false);
    assert.equal((await (await jeton()).get('/admin/users')).status, 403);
  });

  test('un admin ne peut pas modifier son propre niveau', async () => {
    const r = await admin.put(`/admin/users/${users['admin@test.local'].id}/set-tier`, { tier: 'player' });
    assert.equal(r.status, 400);
  });
});
