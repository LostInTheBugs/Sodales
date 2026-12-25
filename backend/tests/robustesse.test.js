'use strict';
/**
 * Robustesse : une requête ou un message mal formé ne doit jamais arrêter le
 * serveur. Chaque cas de ce fichier provoquait un arrêt du processus avant
 * la version 2026.12.001 (dont un sans compte, par /auth/register).
 */
const { test, before, after, beforeEach, describe } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

let server, users, gm, player, campagne;
let arrete = false;
const sockets = [];

before(async () => {
  await H.resetDatabase();
  server = await H.startServer();
  server.on('exit', () => { arrete = true; });
  users = await H.seedUsers();
  gm = H.makeApi(users['gm@test.local'].token);
  player = H.makeApi(users['player@test.local'].token);
  campagne = (await gm.post('/campaigns', { name: 'Robustesse' })).data;
  await player.post('/campaigns/join', { invite_code: campagne.invite_code });
});
after(async () => {
  sockets.forEach((s) => s.close());
  server.kill('SIGKILL');
  await H.dropDatabase();
});
beforeEach(() => assert.equal(arrete, false, 'le serveur a été arrêté par un test précédent'));

async function vivant() {
  await H.wait(150);
  assert.equal(arrete, false, 'le serveur s\'est arrêté');
  assert.equal((await fetch(`${H.BASE}/health`)).status, 200);
}

async function join(email) {
  const s = H.connectSocket(users[email].token);
  sockets.push(s);
  await H.once(s, 'connect');
  const pret = H.once(s, 'online_users');
  s.emit('join_campaign', { campaign_id: campagne.id });
  await pret;
  return s;
}

describe('REST — entrées invalides', () => {
  const anonyme = H.makeApi();
  const base = { username: 'Quelquun', email: 'x@y.zz', password: '12345678', invite_code: 'GMCODE1' };

  // 3 essais au plus : au-delà, le limiteur d'inscription répond 429.
  for (const [nom, corps] of [
    ['code d\'invitation numérique', { ...base, invite_code: 12345 }],
    ['nom d\'utilisateur objet', { ...base, username: { a: 1 } }],
  ]) {
    test(`inscription sans compte : ${nom} → 400`, async () => {
      assert.equal((await anonyme.post('/auth/register', corps)).status, 400);
      await vivant();
    });
  }

  test('connexion avec un mot de passe non textuel → 400', async () => {
    assert.equal((await anonyme.post('/auth/login', { email: 'gm@test.local', password: 1 })).status, 400);
    await vivant();
  });

  for (const chemin of ['characters', 'maps', 'handouts', 'tables']) {
    test(`identifiant de campagne invalide (${chemin}) → 400`, async () => {
      assert.equal((await player.get(`/campaigns/pas-un-uuid/${chemin}`)).status, 400);
      await vivant();
    });
  }

  test('corps absent, tableau ou JSON cassé : refusés proprement', async () => {
    const envoyer = (body) => fetch(`${H.BASE}/campaigns`, {
      method: 'POST', body,
      headers: { Authorization: `Bearer ${users['gm@test.local'].token}`, 'Content-Type': 'application/json' },
    });
    for (const corps of [undefined, '[1]', '{cassé']) assert.equal((await envoyer(corps)).status, 400);
    await vivant();
  });
});

describe('Sockets — messages invalides', () => {
  const evenements = [
    'join_campaign', 'chat_message', 'whisper', 'dice_roll', 'token_move', 'map_ping', 'draw_stroke',
    'set_target', 'zone_add', 'level_up_request', 'combat_start', 'combat_roll_initiative', 'combat_add',
    'combat_next', 'combat_prev', 'combat_hp', 'combat_remove', 'combat_announce', 'fog_reveal',
    'token_create', 'token_hp', 'token_conditions', 'map_change', 'hp_display_update', 'walls_save',
  ];
  const contenus = [
    undefined, null, 42, 'texte', [], {},
    { content: 5, to_username: {} }, { content: 'a', to_username: 5 },
    { text: 5, dice: 5, combatant: 'x', combatants: 'x', token_id: 'x', map_id: 'x', circles: 5 },
  ];

  for (const email of ['player@test.local', 'gm@test.local']) {
    test(`${contenus.length} contenus × ${evenements.length} événements (${email})`, async () => {
      const s = await join(email);
      (await join('gm@test.local')).emit('combat_start', { combatants: [] });
      for (const ev of evenements) for (const c of contenus) s.emit(ev, c);
      await H.wait(800);
      await vivant();
    });
  }

  test('après ces messages, le chat fonctionne toujours', async () => {
    const a = await join('player@test.local');
    const b = await join('gm@test.local');
    const recu = H.once(b, 'message_received');
    a.emit('chat_message', { content: 'toujours là' });
    assert.equal((await recu).content, 'toujours là');
  });

  test('le modificateur d\'un jet est toujours un nombre', async () => {
    const s = await join('player@test.local');
    const recu = H.once(s, 'dice_rolled');
    s.emit('dice_roll', { dice: '1d6', modifier: '<img src=x>' });
    const jet = await recu;
    assert.equal(jet.modifier, 0);
    assert.equal(typeof jet.total, 'number');
  });
});
