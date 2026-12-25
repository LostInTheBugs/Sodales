'use strict';
/**
 * Une partie complète sur une installation NEUVE (install.sh, mode HTTP),
 * jouée au clavier et à la souris par un MJ et un joueur.
 *
 * Règle : ne jamais injecter de jeton ni appeler une fonction de la page à la
 * place de l'utilisateur. C'est ce raccourci qui a laissé passer trois mois
 * de connexion impossible au clavier (2026.09.012 → 2026.12.002).
 * Seules exceptions : lire la réponse du captcha (dessinée dans une image) et
 * l'état de la carte (dessinée dans un canvas).
 */
const { execSync } = require('child_process');
const { test, expect } = require('@playwright/test');

const CODE = process.env.SETUP_CODE;
const MJ = { nom: 'Meneuse', email: 'mj@exemple.fr', mdp: 'Braise-2026!' };
const JOUEUR = { nom: 'Aragorn42', email: 'joueur@exemple.fr', mdp: 'Epee-2026!' };

test.describe.configure({ mode: 'serial' });

/** Toute erreur JavaScript, violation de CSP ou action inconnue fait échouer le test. */
const incidents = [];
async function nouvellePage(browser) {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => incidents.push(`${page.url()} : ${e.message}`));
  page.on('console', (m) => {
    const t = m.text();
    if (/Content Security Policy|\[CSP\]/.test(t)) incidents.push(`${page.url()} : ${t}`);
  });
  return page;
}

async function taper(page, selecteur, texte) {
  await page.click(selecteur);
  await page.keyboard.type(texte);
}
const captcha = (page, formulaire) => page.evaluate((f) => String(_captchaAnswer[f]), formulaire); // eslint-disable-line no-undef

async function inscrire(page, { nom, email, mdp }, code) {
  await page.goto('/');
  await page.getByText('Inscription', { exact: true }).click();
  await taper(page, '#r-username', nom);
  await taper(page, '#r-email', email);
  await taper(page, '#r-password', mdp);
  await taper(page, '#r-invite', code);
  await taper(page, '#r-captcha', await captcha(page, 'registerCaptcha'));
  await page.click('#btn-register');
  await expect(page).toHaveURL(/lobby\.html/);
}

/** Position à l'écran d'un point de la carte. */
async function surCarte(page, x, y) {
  const p = await page.evaluate(([a, b]) => worldToScreen(a, b), [x, y]); // eslint-disable-line no-undef
  const c = await page.locator('#mapCanvas').boundingBox();
  return [c.x + p.x, c.y + p.y];
}
const jetons = (page) => page.evaluate(() => gameTokens.map((t) => t.label || t.char_name)); // eslint-disable-line no-undef

let mj, joueur, invitation;

test.beforeAll(async ({ browser }) => {
  expect(CODE, 'SETUP_CODE doit être fourni (voir e2e/lancer.sh)').toBeTruthy();
  mj = await nouvellePage(browser);
  joueur = await nouvellePage(browser);
});
test.afterEach(() => { expect(incidents.splice(0)).toEqual([]); });

test('le premier compte se crée au clavier et il est administrateur', async () => {
  await inscrire(mj, MJ, CODE);
  invitation = await mj.evaluate(() => JSON.parse(localStorage.rpg_user).invite_code);
});

test('déconnexion, captcha faux refusé, puis connexion au clavier avec Entrée', async () => {
  await mj.locator('[data-act="toggleDropdown"]').first().click();
  await mj.getByText('Déconnexion').click();
  await expect(mj).toHaveURL(/\/(index\.html)?$/);
  await taper(mj, '#l-email', MJ.email);
  await expect(mj.locator('#l-email')).toHaveValue(MJ.email);
  await taper(mj, '#l-password', MJ.mdp);
  await taper(mj, '#l-captcha', '999');
  await mj.keyboard.press('Enter');
  await expect(mj.locator('#alert')).toContainText('CAPTCHA incorrect');
  await expect(mj.locator('#l-email')).toHaveValue(MJ.email);
  await taper(mj, '#l-captcha', await captcha(mj, 'loginCaptcha'));
  await mj.keyboard.press('Enter');
  await expect(mj).toHaveURL(/lobby\.html/);
});

test('un joueur s\'inscrit avec l\'invitation d\'un membre', async () => {
  await inscrire(joueur, JOUEUR, invitation);
});

test('le MJ crée une campagne ; survoler les boutons ne fait rien', async () => {
  await mj.hover('#createBtn');
  await expect(mj.locator('#modal-create')).not.toHaveClass(/open/);
  await mj.click('#createBtn');
  await taper(mj, '#c-name', 'Les Brumes d\'"Ombreval" <1>');
  await mj.click('#btn-create');
  await expect(mj.locator('.detail-title')).toHaveText('Les Brumes d\'"Ombreval" <1>');
});

test('le joueur rejoint la campagne et crée son personnage', async () => {
  const code = (await mj.getByText(/^Code : /).textContent()).replace('Code : ', '').trim();
  await joueur.locator('[data-act="openModal"]').first().click();
  await taper(joueur, '#j-code', code);
  await joueur.keyboard.press('Enter');
  await expect(joueur.locator('.detail-title')).toContainText('Ombreval');
  await joueur.locator('[data-act="openCharModal"]').first().click();
  await taper(joueur, '#ch-name', 'Élanor');
  await joueur.click('#btn-save-char');
  await expect(joueur.locator('.char-card-name, .char-card').first()).toContainText('Élanor');
});

test('les deux entrent dans la partie', async () => {
  for (const p of [mj, joueur]) {
    if (p === mj) { await p.reload(); await p.locator('[data-act="selectCampaign"]').first().click(); }
    await p.locator('[data-act="enterGame"]').click();
    await expect(p).toHaveURL(/game\.html/);
    await expect(p.locator('#chatInput')).toBeVisible();
  }
  await expect(mj.locator('#onlineCount')).toContainText('2 en ligne');
});

test('chat au clavier : reçu par l\'autre, une seule fois, sans interpréter le HTML', async () => {
  await taper(joueur, '#chatInput', 'Bonjour <b>à tous</b> !');
  await joueur.keyboard.press('Enter');
  for (const p of [mj, joueur]) {
    await expect(p.locator('#chatMessages .msg-chat')).toHaveCount(1);
    await expect(p.locator('#chatMessages .msg-chat')).toContainText('Bonjour <b>à tous</b> !');
  }
  await expect(joueur.locator('#chatInput')).toHaveValue('');
});

test('dés : le survol ne lance rien, un clic lance une fois', async () => {
  const de = joueur.locator('[data-act="rollDie"]').nth(5);
  await de.hover();
  await joueur.waitForTimeout(400);
  await expect(joueur.locator('#chatMessages .msg-roll')).toHaveCount(0);
  await de.click();
  await expect(mj.locator('#chatMessages .msg-roll')).toHaveCount(1);
  await mj.waitForTimeout(400);
  await expect(mj.locator('#chatMessages .msg-roll')).toHaveCount(1);
});

test('fiche modifiée à la table, conservée après rechargement', async () => {
  await joueur.locator('[data-act="openCharSheetModal"]').click();
  await expect(joueur.locator('#mcs-name')).toHaveValue('Élanor');
  await joueur.fill('#mcs-name', '');
  await taper(joueur, '#mcs-name', 'Élanor la Brave');
  await joueur.click('#mcs-save-btn');
  await expect(joueur.locator('#modal-charsheet')).not.toHaveClass(/open|visible/);
  await joueur.reload();
  await expect(joueur.locator('#charSelector')).toContainText('Élanor la Brave');
});

test('nouvelle carte : le joueur suit ; jeton posé, PV masqués au joueur', async () => {
  await mj.locator('[data-act="openNewMapModal"]').click();
  await taper(mj, '#newmap-name', 'Donjon');
  await mj.locator('[data-act="createNewMap"]').click();
  await expect(joueur.locator('#chatMessages')).toContainText('La carte a changé');
  await mj.getByRole('button', { name: /Token/ }).first().click();
  await mj.mouse.click(...await surCarte(mj, 0, 0)); // le bouton arme la pose, le clic choisit la case
  await taper(mj, '#tk-label', 'Gobelin');
  await taper(mj, '#tk-hp', '7');
  await mj.locator('form[data-act="doPlaceToken"] button[type="submit"], [data-act="requestSubmitById"]:visible').first().click();
  await expect.poll(() => jetons(mj)).toEqual(['Gobelin']);
  await expect.poll(() => jetons(joueur)).toEqual(['Gobelin']);
  expect(await mj.evaluate(() => gameTokens[0].hp_current)).toBe(7);      // eslint-disable-line no-undef
  expect(await joueur.evaluate(() => gameTokens[0].hp_current)).toBe(null); // eslint-disable-line no-undef
});

test('dessin à la souris : visible par l\'autre et après rechargement', async () => {
  await mj.click('#tool-draw');
  const [x, y] = await surCarte(mj, 100, 100);
  await mj.mouse.move(x, y);
  await mj.mouse.down();
  await mj.mouse.move(x + 60, y + 30, { steps: 5 });
  await mj.mouse.up();
  const traits = (p) => p.evaluate(() => drawStrokes.length); // eslint-disable-line no-undef
  await expect.poll(() => traits(joueur)).toBe(1);
  await joueur.reload();
  await expect.poll(() => traits(joueur)).toBe(1);
});

test('brouillard peint à la souris : appliqué au joueur, gardé en changeant de carte', async () => {
  await mj.click('#tool-fog');
  const [x, y] = await surCarte(mj, 0, 0);
  await mj.mouse.move(x, y);
  await mj.mouse.down();
  await mj.mouse.move(x + 20, y + 10, { steps: 3 });
  await mj.mouse.up();
  const brouillard = () => joueur.evaluate(() => fogEnabled && fogState.circles.length > 0); // eslint-disable-line no-undef
  await expect.poll(brouillard).toBe(true);
  await mj.click('#tool-select');
  await mj.locator('#mapsList .map-item', { hasText: 'Carte principale' }).click();
  await expect.poll(brouillard).toBe(false);
  await mj.locator('#mapsList .map-item', { hasText: 'Donjon' }).click();
  await expect.poll(brouillard).toBe(true);
});

test('jeton supprimé par le menu contextuel : disparaît chez tous', async () => {
  await expect.poll(() => jetons(mj)).toEqual(['Gobelin']); // revenu avec la carte
  const { x, y } = await mj.evaluate(() => ({ x: gameTokens[0].x, y: gameTokens[0].y })); // eslint-disable-line no-undef
  await mj.mouse.click(...await surCarte(mj, x, y), { button: 'right' });
  await mj.getByText('Supprimer le token').click();
  await expect.poll(() => jetons(mj)).toEqual([]);
  await expect.poll(() => jetons(joueur)).toEqual([]);
});

test('combat : le serveur redémarre en plein tour, la partie reprend où elle en était', async () => {
  test.setTimeout(120_000);
  const tour = (p) => p.locator('#ctList .ct-row.current .ct-name');
  await mj.click('#btnCombat');
  await mj.locator('#modal-combat [data-act="addEnemyRow"]').first().click();
  const ennemi = mj.locator('#mc2-enemies .enemy-row').last();
  await ennemi.locator('input[type="text"]').fill('Dragon');
  await ennemi.locator('.ini-val').fill('39');
  await mj.locator('#modal-combat [data-act="startCombat"]').click();

  // La page rechargée avant le jet redemande l'initiative
  await expect(joueur.locator('#iniBanner')).toHaveClass(/visible/);
  await joueur.reload();
  await expect(joueur.locator('#iniBanner')).toHaveClass(/visible/);
  await joueur.locator('#ini-banner-val-0').fill('5');
  await joueur.click('#iniBannerSubmit');
  await expect(mj.locator('#ctList .ct-row')).toHaveCount(2);
  await mj.click('#ctNextBtn');
  for (const p of [mj, joueur]) await expect(tour(p)).toContainText('Élanor');

  execSync(process.env.E2E_REDEMARRER || 'docker restart rpg', { stdio: 'ignore' });
  await expect.poll(async () => (await mj.request.get('/rpg/api/health').catch(() => null))?.status(), { timeout: 60_000 }).toBe(200);

  // Joueur : page rechargée. MJ : page restée ouverte, reconnexion automatique.
  await joueur.reload();
  await expect(tour(joueur)).toContainText('Élanor');
  await expect(joueur.locator('#iniBanner')).not.toHaveClass(/visible/);
  await expect.poll(() => mj.evaluate(() => socket.connected), { timeout: 20_000 }).toBe(true); // eslint-disable-line no-undef
  await mj.waitForTimeout(500); // le temps de rejoindre la campagne
  await mj.click('#ctNextBtn');
  for (const p of [mj, joueur]) {
    await expect(tour(p)).toContainText('Dragon');
    await expect(p.locator('#ctRound')).toHaveText('R2');
  }
  mj.once('dialog', (d) => d.accept());
  await mj.click('#ctEndBtn');
  await expect(joueur.locator('#combatTracker')).not.toHaveClass(/visible/);
});

test('le MJ confie un personnage à un autre membre depuis le menu du jeton', async () => {
  await mj.getByRole('button', { name: /Token/ }).first().click();
  await mj.mouse.click(...await surCarte(mj, 0, 0));
  await mj.locator('#tk-char').selectOption({ index: 1 });
  await mj.locator('form[data-act="doPlaceToken"] button[type="submit"], [data-act="requestSubmitById"]:visible').first().click();
  await expect.poll(() => mj.evaluate(() => gameTokens.length)).toBe(1); // eslint-disable-line no-undef
  const jeton = () => mj.evaluate(() => ({ ...gameTokens[0] })); // eslint-disable-line no-undef
  const avant = await jeton();
  await mj.mouse.click(...await surCarte(mj, avant.x, avant.y), { button: 'right' });
  const liste = mj.locator('#assignPlayerSelect');
  await expect(liste).toHaveValue(avant.char_user_id); // le propriétaire actuel est présélectionné
  const autre = await liste.locator('option').evaluateAll((o, moi) => o.map((x) => x.value).find((v) => v && v !== moi), avant.char_user_id);
  await liste.selectOption(autre);
  await expect.poll(async () => (await jeton()).char_user_id).toBe(autre);
  await mj.reload();
  await expect.poll(() => mj.evaluate(() => gameTokens[0]?.char_user_id)).toBe(autre); // eslint-disable-line no-undef
});

test('administration : connexion au clavier, réservée à l\'administrateur', async () => {
  const connecter = async (page, { email, mdp }) => {
    await page.goto('/admin.html');
    await taper(page, '#loginEmail', email);
    await taper(page, '#loginPassword', mdp);
    await taper(page, '#loginCaptchaInput', await page.evaluate(() => String(_adminCaptchaAnswer))); // eslint-disable-line no-undef
    await page.click('#btnLogin');
  };
  await connecter(joueur, JOUEUR);
  await expect(joueur.locator('#loginErr')).toContainText('réservé aux administrateurs');
  await connecter(mj, MJ);
  await expect(mj.locator('#st-users')).toHaveText('2');
  await mj.click('#navMaj');
  await expect(mj.locator('#majVersion')).toHaveText(/^\d{4}\.\d{2}\.\d{3}/);
  await mj.locator('#majPanneau select').selectOption('86400');
  await mj.reload();
  await mj.click('#navMaj');
  await expect(mj.locator('#majPanneau select')).toHaveValue('86400'); // dossier partagé inscriptible
});

test('les autres pages s\'affichent sans erreur', async () => {
  for (const f of ['account', 'stats', 'features', 'releases', 'lobby']) {
    await mj.goto(`/${f}.html`);
    await mj.waitForLoadState('networkidle');
    await expect(mj).toHaveURL(new RegExp(`${f}\\.html`));
  }
});
