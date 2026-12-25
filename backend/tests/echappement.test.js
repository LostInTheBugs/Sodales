'use strict';
/**
 * Injection HTML et configuration nginx (tests statiques, sans base).
 *
 * La CSP bloque les scripts injectés, mais pas un attribut data-act : avec
 * <img src=x data-act="…">, un joueur déclenchait une action dans le
 * navigateur du MJ, sans clic.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RACINE = path.join(__dirname, '..', '..');
const FE = path.join(RACINE, 'frontend');
const lire = (...p) => fs.readFileSync(path.join(RACINE, ...p), 'utf8');

function scripts(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'vendor') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scripts(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

describe('esc() — définition unique', () => {
  const ctx = vm.createContext({});
  vm.runInContext(lire('frontend', 'js', 'esc.js'), ctx);

  test('neutralise balises et guillemets, conserve 0', () => {
    assert.equal(ctx.esc('<img src="x" a=\'1\'>&'), '&lt;img src=&quot;x&quot; a=&#39;1&#39;&gt;&amp;');
    assert.equal(ctx.esc(0), '0');
    assert.equal(ctx.esc(null), '');
  });

  test('aucun autre fichier ne la redéfinit', () => {
    const doublons = scripts(path.join(FE, 'js'))
      .filter((f) => !f.endsWith(`${path.sep}esc.js`))
      .filter((f) => /function (esc|escHtml|escapeHtml)\s*\(/.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(doublons, []);
  });

  test('chaque page qui charge des scripts applicatifs charge esc.js', () => {
    for (const f of fs.readdirSync(FE).filter((x) => x.endsWith('.html'))) {
      const s = lire('frontend', f);
      if (!s.includes('/js/csp-actions.js')) continue;
      const i = s.indexOf('/js/esc.js');
      assert.ok(i > 0, `${f} : esc.js absent`);
      const page = s.search(/\/js\/(page|game)\//);
      assert.ok(page < 0 || i < page, `${f} : esc.js doit être chargé avant les scripts de page`);
    }
  });
});

test('aucun champ saisi par un utilisateur n\'est inséré sans esc() dans du HTML', () => {
  const champ = '(?:name|username|character_name|label|title|description|content|message|avatar_url|portrait_url|image_url|race|class|color|notes)';
  // ${x.champ} seul, à l'intérieur d'un attribut ou juste après une balise
  const re = new RegExp(`(?:="[^"\`]*|>)\\$\\{(?:data|user|updated|u|m|c|h|msg|camp|char|it|tok|token)\\.${champ}(?:\\s*\\|\\|[^}]*)?\\}`, 'g');
  const fautes = [];
  for (const f of scripts(path.join(FE, 'js'))) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
      // CONDITIONS (map-settings) est une constante de l'application
      if (/c\.icon\}/.test(l)) return;
      for (const m of l.matchAll(re)) fautes.push(`${path.relative(FE, f)}:${i + 1} ${m[0]}`);
    });
  }
  assert.deepEqual(fautes, []);
});

test('le Markdown assaini n\'accepte pas les attributs data-*', () => {
  const s = lire('frontend', 'js', 'game', 'chat.js');
  const appels = s.match(/DOMPurify\.sanitize\([^\n]*/g);
  assert.ok(appels.length >= 2);
  appels.forEach((a) => assert.match(a, /ALLOW_DATA_ATTR: false/));
});

test('un événement « error » ne déclenche que les replis d\'image', () => {
  const ecoute = {};
  const window = { addEventListener: (t, fn) => { ecoute[t] = fn; } };
  const ctx = vm.createContext({ window, console, document: { addEventListener() {} } });
  vm.runInContext(lire('frontend', 'js', 'csp-actions.js'), ctx);
  const appels = [];
  for (const nom of ['goto', 'hideSelf']) window.CSP_ACT[nom] = () => { appels.push(nom); };
  for (const nom of ['goto', 'hideSelf']) {
    const el = { tagName: 'IMG', getAttribute: (a) => (a === 'data-act' ? nom : null), hasAttribute: () => false };
    el.closest = () => el;
    ecoute.error({ type: 'error', target: el });
  }
  assert.deepEqual(appels, ['hideSelf']);
});

describe('nginx — envoi et lecture des fichiers', () => {
  for (const f of ['default.conf.template', 'sodales.conf.example']) {
    test(f, () => {
      const s = lire('nginx', f);
      const taille = s.match(/client_max_body_size\s+(\d+)m;/);
      assert.ok(taille && Number(taille[1]) > 30, 'doit laisser passer les 30 Mo acceptés par l\'application');
      const bloc = s.match(/location \/uploads\/ \{([\s\S]*?)\n    \}/)[1];
      for (const h of ['X-Content-Type-Options nosniff', 'Content-Security-Policy', 'Strict-Transport-Security']) {
        assert.ok(bloc.includes(h), `/uploads/ : ${h} manquant (add_header n'est pas hérité)`);
      }
    });
  }
});
