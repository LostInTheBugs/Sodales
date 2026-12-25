'use strict';
/**
 * Reprise après redémarrage : le serveur est tué net (SIGKILL) en plein combat,
 * relancé, et chacun doit retrouver la partie où elle en était.
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const H = require('./helpers');

let server, db, users, gm, camp, perso, perso2;
let sockets = [];
const MJ = 'gm@test.local', J1 = 'player@test.local', J2 = 'outsider@test.local';

before(async () => {
  await H.resetDatabase();
  server = await H.startServer();
  users = await H.seedUsers();
  gm = H.makeApi(users[MJ].token);
  camp = (await gm.post('/campaigns', { name: 'Reprise' })).data;
  const creer = async (j, name) => {
    const api = H.makeApi(users[j].token);
    await api.post('/campaigns/join', { invite_code: camp.invite_code });
    return (await api.post(`/campaigns/${camp.id}/characters`, { name, class: 'Magicien', hp_max: 12 })).data;
  };
  perso = await creer(J1, 'Héros');
  perso2 = await creer(J2, 'Retardataire');
  db = new Client({ connectionString: H.dbUrl() });
  await db.connect();
});
after(async () => {
  sockets.forEach((s) => s.close());
  await db.end();
  server.kill('SIGKILL');
  await H.dropDatabase();
});

/** Rejoint la partie ; s.recu = dernier message reçu par événement. */
async function join(email) {
  const s = H.connectSocket(users[email].token);
  sockets.push(s);
  s.recu = {};
  s.onAny((ev, d) => { s.recu[ev] = d; });
  await H.once(s, 'connect');
  const pret = H.once(s, 'online_users');
  s.emit('join_campaign', { campaign_id: camp.id });
  await pret;
  return s;
}
async function redemarrer() {
  await H.wait(300);
  sockets.forEach((s) => s.close());
  sockets = [];
  await new Promise((fin) => { server.once('exit', fin); server.kill('SIGKILL'); });
  server = await H.startServer();
}
const tour = (s) => s.recu.combat_state.combatants[s.recu.combat_state.current_turn].name;

describe('Reprise après redémarrage', () => {
  test('combat, cibles, météo, nuit, vision et affichage des PV sont conservés', async () => {
    let [m, a] = [await join(MJ), await join(J1)];
    m.emit('combat_start', { combatants: [
      { id: 'd', name: 'Dragon', initiative: 15, hp: 150, hp_max: 150 },
      { id: 'g', name: 'Gobelin', initiative: 5, hp: 7, hp_max: 7 }] });
    await H.once(a, 'combat_roll_needed');
    a.emit('combat_roll_initiative', { combatant: { char_id: perso.id, initiative: 10 } });
    await H.wait(200);
    m.emit('combat_next', {});
    m.emit('combat_hp', { combatant_id: 'd', hp: 99 });
    a.emit('set_target', { from_token_id: 'a1', to_token_id: 'x' });
    m.emit('weather_set', { type: 'rain', intensity: 8 });
    m.emit('night_mode_set', { enabled: true });
    m.emit('vision_mode_set', { mode: 'character' });
    m.emit('hp_display_update', { pc_mode: 'exact', npc_mode: 'bar', threshold_high: 60, threshold_low: 20 });
    await redemarrer();

    const b = await join(J2); // un joueur revient en premier
    [m, a] = [await join(MJ), await join(J1)];
    assert.deepEqual(m.recu.combat_state.combatants.map((c) => [c.name, c.hp]), [['Dragon', 99], ['Héros', 12], ['Gobelin', 7]]);
    assert.equal(tour(m), 'Héros');
    assert.equal(a.recu.combat_state.combatants[0].hp, 66, 'le joueur ne reçoit qu\'une proportion');
    assert.deepEqual([m, a, b].map((s) => s.recu.targets_state.length), [1, 1, 0], 'cible non révélée : MJ et auteur seulement');
    assert.deepEqual(a.recu.weather_state, { type: 'rain', intensity: 8 });
    assert.deepEqual(a.recu.night_mode_state, { enabled: true });
    assert.deepEqual(a.recu.vision_mode, { mode: 'character' });
    assert.equal(a.recu.hp_display_state.npc_mode, 'bar');
    // initiative redemandée à celui qui ne l'a pas lancée, et à lui seul
    assert.deepEqual(b.recu.combat_roll_needed.characters.map((c) => c.id), [perso2.id]);
    assert.equal(a.recu.combat_roll_needed, undefined);
    assert.equal(m.recu.combat_roll_needed, undefined);

    // le combat continue normalement
    m.emit('combat_next', {});
    await H.wait(200);
    assert.equal(tour(m), 'Gobelin');
  });

  test('un arrivant ou un départ ne change pas le tour en cours', async () => {
    const m = await join(MJ);
    assert.equal(tour(m), 'Gobelin');
    m.emit('combat_add', { combatant: { id: 'e', name: 'Elfe', initiative: 20, hp: 5, hp_max: 5 } });
    await H.wait(200);
    assert.equal(tour(m), 'Gobelin');
    m.emit('combat_remove', { combatant_id: 'd' });
    await H.wait(200);
    assert.equal(tour(m), 'Gobelin');
  });

  test('un combat terminé ne revient pas', async () => {
    let m = await join(MJ);
    m.emit('combat_end', {});
    await redemarrer();
    m = await join(MJ);
    assert.equal(m.recu.combat_state, undefined);
    assert.equal(m.recu.weather_state.type, 'rain');
  });

  test('rafale de changements : la dernière version est enregistrée', async () => {
    const m = await join(MJ);
    for (let i = 1; i <= 40; i++) m.emit('weather_set', { type: 'snow', intensity: i });
    await H.wait(500);
    const r = await db.query('SELECT state FROM campaign_live_state WHERE campaign_id = $1', [camp.id]);
    assert.equal(r.rows[0].state.weather.intensity, 40);
  });

  test('supprimer la campagne supprime son état, sans erreur au message suivant', async () => {
    const m = await join(MJ);
    assert.equal((await gm.del(`/campaigns/${camp.id}`)).status, 200);
    m.emit('weather_set', { type: 'fog', intensity: 1 });
    await H.wait(300);
    assert.equal((await db.query('SELECT 1 FROM campaign_live_state')).rowCount, 0);
  });
});
