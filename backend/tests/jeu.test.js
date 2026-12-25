'use strict';
/**
 * Bugs visibles en partie, corrigés en 2026.12.002 : brouillard, dessins et
 * objets au changement de carte, cibles partagées, initiative, montée de
 * niveau, transfert de campagne, migration de réparation.
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Client } = require('pg');
const H = require('./helpers');

let server, db, users, gm, player, camp, carteA, carteB, perso;
const sockets = [];
const MJ = 'gm@test.local', J1 = 'player@test.local', J2 = 'outsider@test.local';

before(async () => {
  await H.resetDatabase();
  server = await H.startServer();
  users = await H.seedUsers();
  gm = H.makeApi(users[MJ].token);
  player = H.makeApi(users[J1].token);
  camp = (await gm.post('/campaigns', { name: 'Partie' })).data;
  for (const j of [J1, J2]) await H.makeApi(users[j].token).post('/campaigns/join', { invite_code: camp.invite_code });
  carteB = (await gm.post(`/campaigns/${camp.id}/maps`, { name: 'Donjon' })).data.id;
  perso = (await player.post(`/campaigns/${camp.id}/characters`, { name: 'Héros', class: 'Magicien', hp_max: 12 })).data;
  db = new Client({ connectionString: H.dbUrl() });
  await db.connect();
  carteA = (await db.query('SELECT id FROM maps WHERE campaign_id=$1 AND is_active', [camp.id])).rows[0].id;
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
const trait = (n) => ({ color: '#fff', width: 3, points: [{ x: n, y: 0 }, { x: n, y: 9 }] });
const dessins = async (id) => (await db.query('SELECT drawings FROM maps WHERE id=$1', [id])).rows[0].drawings;

describe('Cartes', () => {
  test('changer de carte transmet brouillard, dessins et objets', async () => {
    const [m, j] = [await join(MJ), await join(J1)];
    const vu = H.once(j, 'fog_update');
    m.emit('fog_reveal', { map_id: carteB, circles: [{ x: 1, y: 2, r: 3 }] });
    await vu;
    m.emit('objects_save', { map_id: carteB, objects: [{ type: 'torche' }] });
    await H.once(j, 'objects_updated');
    m.emit('draw_stroke', { map_id: carteB, stroke: trait(1) });
    await H.once(j, 'draw_stroke');
    const recu = H.once(j, 'map_changed');
    m.emit('map_change', { map_id: carteB });
    const { map, fog } = await recu;
    assert.deepEqual(fog, { circles: [{ x: 1, y: 2, r: 3 }], allRevealed: false });
    assert.equal(map.drawings.length, 1);
    assert.equal(map.objects.length, 1);
    const arrivant = await join(J2);
    assert.equal(arrivant.etat.map.drawings.length, 1, 'les dessins survivent au rechargement');
    assert.deepEqual(arrivant.etat.fog.circles.length, 1);
  });

  test('une carte sans brouillard activé reste visible', async () => {
    const [m, j] = [await join(MJ), await join(J1)];
    const recu = H.once(j, 'map_changed');
    m.emit('map_change', { map_id: carteA });
    assert.equal((await recu).fog, null);
  });

  test('un identifiant de carte inconnu ne désactive pas la carte en cours', async () => {
    const m = await join(MJ);
    m.emit('map_change', { map_id: '00000000-0000-0000-0000-000000000000' });
    await H.wait(300);
    const r = await db.query('SELECT id FROM maps WHERE campaign_id=$1 AND is_active', [camp.id]);
    assert.deepEqual(r.rows.map((x) => x.id), [carteA]);
  });

  test('des dessins simultanés sont tous conservés, « annuler » retire le dernier', async () => {
    const [a, b, m] = [await join(J1), await join(J2), await join(MJ)];
    m.emit('draw_clear', { map_id: carteA });
    await H.once(a, 'draw_clear');
    for (let i = 0; i < 10; i++) { a.emit('draw_stroke', { map_id: carteA, stroke: trait(i) }); b.emit('draw_stroke', { map_id: carteA, stroke: trait(100 + i) }); }
    await H.wait(600);
    assert.equal((await dessins(carteA)).length, 20);
    const vu = H.once(b, 'draw_undo');
    a.emit('draw_undo', { map_id: carteA });
    await vu;
    assert.equal((await dessins(carteA)).length, 19);
  });
});

describe('Combat', () => {
  test('le MJ voit les cibles de tous, un joueur les siennes et les révélées', async () => {
    const [m, a, b] = [await join(MJ), await join(J1), await join(J2)];
    const dernier = {};
    for (const [n, s] of [['m', m], ['a', a], ['b', b]]) s.on('targets_state', (t) => { dernier[n] = t; });
    a.emit('set_target', { from_token_id: 'a1', to_token_id: 'x' });
    await H.wait(200);
    b.emit('set_target', { from_token_id: 'b1', to_token_id: 'y' });
    await H.wait(300);
    const de = (n) => dernier[n].map((t) => t.from_token_id).sort();
    assert.deepEqual([de('m'), de('a'), de('b')], [['a1', 'b1'], ['a1'], ['b1']]);
    a.emit('reveal_targets_on_roll', { from_token_id: 'a1' });
    await H.wait(300);
    assert.deepEqual([de('m'), de('a'), de('b')], [['a1', 'b1'], ['a1'], ['a1', 'b1']]);
    a.emit('clear_target', { from_token_id: 'a1' });
    await H.wait(300);
    assert.deepEqual([de('m'), de('a'), de('b')], [['b1'], [], ['b1']]);
  });

  test('initiative : personnage et PV lus en base, jet borné, usurpation refusée', async () => {
    const [m, a, b] = [await join(MJ), await join(J1), await join(J2)];
    m.emit('combat_start', { combatants: [] });
    await H.once(a, 'combat_state');
    b.emit('combat_roll_initiative', { combatant: { char_id: perso.id, initiative: 10 } });
    await H.wait(200);
    const vu = H.once(m, 'combat_state');
    a.emit('combat_roll_initiative', { combatant: { id: 'k', char_id: perso.id, name: 'Faux', initiative: 9999, hp: 9999, hp_max: 9999, color: '"><b>' } });
    assert.deepEqual((await vu).combatants, [{ id: 'k', char_id: perso.id, name: 'Héros', initiative: 60, hp: 12, hp_max: 12, color: '#888', is_pc: true }]);
  });

  test('montée de niveau : sorts du lobby conservés, niveau 20 maximum', async () => {
    const m = await join(MJ);
    const creer = async (level) => (await player.post(`/campaigns/${camp.id}/characters`,
      { name: `Mage ${level}`, class: 'Magicien', level, spells: ['Boule de feu (niv.3)', 'Lumière (cantrip)'] })).data;
    const mage = await creer(4);
    m.once('level_up_pending', (d) => m.emit('level_up_resolve', { request_id: d.request_id, approved: true }));
    const fait = H.once(m, 'level_up_resolved_broadcast');
    m.emit('level_up_request', { character_id: mage.id });
    const { updated_char: u } = await fait;
    assert.equal(u.level, 5);
    assert.deepEqual(u.spells.list, [{ name: 'Boule de feu', level: 3 }, { name: 'Lumière', level: 0 }]);
    assert.equal('0' in u.spells, false);
    const refus = H.once(m, 'level_up_error');
    m.emit('level_up_request', { character_id: (await creer(20)).id });
    assert.match((await refus).message, /niveau maximum/);
  });
});

describe('Migration 002 — réparation', () => {
  test('rend un MJ aux campagnes orphelines et répare les sorts, sans toucher au reste', async () => {
    const orpheline = (await db.query("INSERT INTO campaigns (name,owner_id,invite_code) VALUES ('O',$1,'ORPHELIN') RETURNING id", [users[J1].id])).rows[0].id;
    await db.query("INSERT INTO campaign_members VALUES ($1,$2,'player'),($1,$3,'player')", [orpheline, users[J1].id, users[J2].id]);
    const ch = async (sp) => (await db.query("INSERT INTO characters (campaign_id,name,spells) VALUES ($1,'x',$2) RETURNING id", [orpheline, JSON.stringify(sp)])).rows[0].id;
    const abime = await ch({ 0: { name: 'Boule de feu', level: 3 }, 1: 'Soin (niv.1)', slots: { 1: 4 }, slots_used: {} });
    const sain = { list: [{ name: 'A', level: 1 }], slots: {} };
    const ok = await ch(sain);
    const tableau = await ch(['B']);
    await db.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_reparations.sql'), 'utf8'));
    const lire = async (id) => (await db.query('SELECT spells FROM characters WHERE id=$1', [id])).rows[0].spells;
    assert.deepEqual(await lire(abime), { list: [{ name: 'Boule de feu', level: 3 }, { name: 'Soin', level: 1 }], slots: { 1: 4 }, slots_used: {} });
    assert.deepEqual(await lire(ok), sain);
    assert.deepEqual(await lire(tableau), ['B']);
    const roles = await db.query('SELECT user_id FROM campaign_members WHERE campaign_id=$1 AND role=$2', [orpheline, 'gm']);
    assert.deepEqual(roles.rows.map((r) => r.user_id), [users[J1].id]);
    await db.query('DELETE FROM campaigns WHERE id=$1', [orpheline]);
  });
});

describe('Navigateur', () => {
  test('supprimer un jeton et ouvrir le panneau d\'attaque utilisent bien le jeton choisi', () => {
    const emis = [];
    const el = () => ({ style: {}, classList: { add() {}, remove() {} }, value: '', textContent: '', innerHTML: '', appendChild() {} });
    const ctx = vm.createContext({ console, setTimeout, document: { getElementById: el, createElement: el, querySelectorAll: () => [], addEventListener() {} }, window: {},
      socket: { emit: (e, p) => emis.push([e, p]) }, CAMPAIGN_ID: 'c', gameTokens: [], selectedToken: null, campaign: null, myChars: [], esc: String });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'js', 'game', 'map-settings.js'), 'utf8'), ctx);
    vm.runInContext("conditionMenuToken = { id: 't1', label: 'Orc' }; deleteSelectedToken();", ctx);
    assert.equal(emis[0][0], 'token_delete');
    assert.equal(emis[0][1].token_id, 't1');
    vm.runInContext("conditionMenuToken = { id: 't2', label: 'Orc' }; openCombatAttack();", ctx);
    assert.equal(vm.runInContext('_combatTarget.id', ctx), 't2');
  });
});

// En dernier : supprime le compte du MJ.
describe('Transfert de campagne', () => {
  test('destinataire non membre : rien n\'est supprimé', async () => {
    const r = await gm.del('/account', { password: H.PASSWORD, campaign_actions: [{ campaign_id: camp.id, action: 'transfer', transfer_to: users['admin@test.local'].id }] });
    assert.equal(r.status, 400);
    assert.equal((await gm.get(`/campaigns/${camp.id}`)).data.role, 'gm');
  });

  test('le nouveau propriétaire devient MJ, aussitôt, et garde le journal', async () => {
    await gm.post(`/campaigns/${camp.id}/handouts`, { title: 'Lettre' });
    const j = await join(J1);
    const r = await gm.del('/account', { password: H.PASSWORD, campaign_actions: [{ campaign_id: camp.id, action: 'transfer', transfer_to: users[J1].id }] });
    assert.equal(r.status, 200);
    assert.equal((await player.get(`/campaigns/${camp.id}`)).data.role, 'gm');
    assert.equal((await player.get(`/campaigns/${camp.id}/handouts`)).data.length, 1);
    const nuit = H.once(j, 'night_mode_state');
    j.emit('night_mode_set', { enabled: true });
    assert.equal((await nuit).enabled, true);
  });
});
