'use strict';
/**
 * Moteur d'actions (csp-actions.js) : un élément ne réagit qu'à son événement.
 * De 2026.09.012 à 2026.12.002, chaque frappe dans le formulaire de connexion
 * le soumettait et survoler un bouton l'actionnait.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FE = path.join(__dirname, '..', '..', 'frontend');

/** Mini-DOM : juste ce que le moteur utilise. */
function el(tagName, attrs = {}, parent = null) {
  const e = {
    tagName: tagName.toUpperCase(), type: attrs.type, value: attrs.value, parentElement: parent,
    getAttribute: (a) => (a in attrs ? attrs[a] : null),
    hasAttribute: (a) => a in attrs,
    closest(sel) {
      const a = sel.slice(1, -1);
      for (let x = e; x; x = x.parentElement) if (x.hasAttribute(a)) return x;
      return null;
    },
  };
  return e;
}

function moteur() {
  const ecoute = {};
  const window = { addEventListener: (t, f) => { ecoute[t] = f; } };
  const document = { addEventListener: (t, f) => { ecoute[t] = f; } };
  vm.runInContext(fs.readFileSync(path.join(FE, 'js', 'csp-actions.js'), 'utf8'), vm.createContext({ window, document, console }));
  const appels = [];
  for (const n of ['a', 'b', 'c']) window.CSP_ACT[n] = (...x) => { appels.push([n, ...x.slice(0, -1)]); };
  const env = (type, target, plus = {}) => {
    const ev = { type, target, stopPropagation() {}, preventDefault() { ev.annule = true; }, ...plus };
    if (ecoute[type]) ecoute[type](ev);
    return ev;
  };
  return { appels, env };
}

const TOUS = ['click', 'input', 'change', 'submit', 'keydown', 'keyup', 'dblclick', 'mouseover', 'mouseout', 'contextmenu', 'error'];

describe('Moteur d\'actions', () => {
  for (const [nom, tag, attrs, attendu] of [
    ['formulaire', 'form', {}, 'submit'], ['bouton', 'button', {}, 'click'], ['bloc', 'div', {}, 'click'],
    ['champ texte', 'input', { type: 'text' }, 'input'], ['curseur', 'input', { type: 'range' }, 'input'],
    ['fichier', 'input', { type: 'file' }, 'change'], ['liste', 'select', {}, 'change'],
    ['data-on', 'input', { type: 'number', 'data-on': 'change' }, 'change'],
  ]) {
    test(`${nom} : réagit à « ${attendu} » uniquement`, () => {
      const { appels, env } = moteur();
      const e = el(tag, { ...attrs, 'data-act': 'a' });
      for (const t of TOUS) env(t, e);
      assert.equal(appels.length, 1);
      env(attendu, e);
      assert.equal(appels.length, 2);
    });
  }

  test('taper dans un champ ne soumet pas le formulaire et n\'annule pas la frappe', () => {
    const { appels, env } = moteur();
    const champ = el('input', { type: 'email' }, el('form', { 'data-act': 'a' }));
    for (const t of ['click', 'keydown', 'input', 'keyup', 'change']) assert.equal(env(t, champ).annule, undefined);
    assert.deepEqual(appels, []);
  });

  test('champ dans un bloc cliquable : chacun garde son action', () => {
    const { appels, env } = moteur();
    const champ = el('input', { type: 'text', 'data-act': 'b', value: 'x', 'data-a': '["$value"]' }, el('div', { 'data-act': 'a' }));
    env('input', champ); env('click', champ);
    assert.deepEqual(appels, [['b', 'x'], ['a']]);
  });

  test('double-clic et touche dédiée', () => {
    const { appels, env } = moteur();
    env('dblclick', el('div', { 'data-act': 'a', 'data-dbl': 'b', 'data-dbl-a': '[3]' }));
    const champ = el('input', { type: 'text', 'data-act': 'c', 'data-key': 'Enter' });
    env('keydown', champ, { key: 'a' }); env('keydown', champ, { key: 'Enter' }); env('input', champ);
    assert.deepEqual(appels, [['b', 3], ['c']]);
  });
});

test('aucune balise ne porte deux fois le même attribut data-* (le second est ignoré)', () => {
  const fautes = [];
  const lire = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    (e.name === 'vendor' || e.name === 'uploads' ? [] : e.isDirectory() ? lire(path.join(d, e.name)) : /\.(html|js)$/.test(e.name) ? [path.join(d, e.name)] : []));
  for (const f of lire(FE)) {
    for (const [balise] of fs.readFileSync(f, 'utf8').matchAll(/<[a-zA-Z][^>]*>/g)) {
      const noms = [...balise.matchAll(/\s(data-[a-z-]+)=/g)].map((m) => m[1]);
      if (new Set(noms).size !== noms.length) fautes.push(`${path.relative(FE, f)} ${balise.slice(0, 120)}`);
    }
  }
  assert.deepEqual(fautes, []);
});

test('connexion et inscription ont chacune leur captcha', () => {
  const s = fs.readFileSync(path.join(FE, 'js', 'page', 'index.js'), 'utf8');
  assert.match(s, /validateCaptcha\('l-captcha', 'loginCaptcha'\)/);
  assert.match(s, /validateCaptcha\('r-captcha', 'registerCaptcha'\)/);
});
