/**
 * Sodales — moteur d'actions inline (remplace les attributs onclick=… pour la CSP)
 * Un seul écouteur par type d'événement, délégation via [data-act].
 * Attributs :
 *   data-act="nomFonction"  → action enregistrée dans window.CSP_ACT
 *   data-a='["arg1", 2]'    → arguments JSON ; jetons spéciaux :
 *                             "$el", "$value", "$checked", "$files", "$event", "$target"
 *   data-self               → n'exécute que si event.target === l'élément
 *   data-stop               → event.stopPropagation() avant l'action
 *   data-prevent            → event.preventDefault() avant l'action
 *   data-key="Enter"        → n'exécute (keydown) que pour cette touche
 *   data-on="change"        → événement écouté, s'il diffère du défaut :
 *                             formulaire = submit, image = error, liste/fichier/case = change,
 *                             champ de saisie = input, tout le reste = click
 *   data-dbl / data-dbl-a   → action et arguments du double-clic
 * Chargé en premier sur chaque page.
 */
(function () {
  'use strict';
  const ACT = window.CSP_ACT = window.CSP_ACT || {};
  window.ACT = ACT;   // alias global : les modules enregistrent leurs helpers via ACT.x

  // ── Actions intégrées (sans code applicatif) ──
  ACT.goto = (url) => { window.location.href = url; };
  ACT.open = (url, target) => { window.open(url, target || '_blank'); };
  ACT.hideSelf = (el) => { el.style.display = 'none'; };
  ACT.hideSelfShowNext = (el) => {
    el.style.display = 'none';
    if (el.nextElementSibling) el.nextElementSibling.style.display = 'flex';
  };
  ACT.parentFallback = (el, txt) => { if (el.parentElement) el.parentElement.innerHTML = txt; };
  ACT.removeClassById = (id, cls) => { const n = document.getElementById(id); if (n) n.classList.remove(cls); };
  ACT.removeClassSelf = (el, cls) => { el.classList.remove(cls); };
  ACT.removeParent = (el) => { if (el.parentElement) el.parentElement.remove(); };
  ACT.removeClosest = (el, sel) => { const n = el.closest(sel); if (n) n.remove(); };
  ACT.toUpperCaseSelf = (el) => { el.value = el.value.toUpperCase(); };
  ACT.confirmRun = (msg, name) => {
    if (window.confirm(msg) && typeof ACT[name] === 'function') ACT[name]();
  };
  ACT.setValueById = (id, v) => { const n = document.getElementById(id); if (n) n.value = v; };
  ACT.requestSubmitById = (id) => { const n = document.getElementById(id); if (n) n.requestSubmit(); };
  ACT.showInviteToggle = () => {
    if (typeof window.showInviteCode === 'function') window.showInviteCode();
    if (typeof window.toggleDropdown === 'function') window.toggleDropdown();
  };
  ACT.avatarFallback = function () {
    if (this.parentElement) {
      this.parentElement.innerHTML = (window.currentUser && currentUser.username)
        ? currentUser.username[0].toUpperCase() : '?';
    }
  };
  function resolve(token, el, ev) {
    if (typeof token === 'string') {
      if (token.indexOf('$fn:') === 0) return window[token.slice(4)];
      if (token.indexOf('$cb:') === 0) {
        const n = token.slice(4);
        return () => { if (typeof window[n] === 'function') window[n](); };
      }
    }
    switch (token) {
      case '$el': return el;
      case '$value': return el.value;
      case '$numValue': return Number(el.value);
      case '$checked': return el.checked;
      case '$files': return el.files;
      case '$event': return ev;
      case '$target': return ev.target;
      default: return token;
    }
  }

  // L'événement 'error' part tout seul, sans geste de l'utilisateur : seules les
  // actions de repli d'image y sont admises. Sinon une balise <img> injectée
  // suffirait à déclencher n'importe quelle action.
  const ERROR_ACTIONS = new Set(['hideSelf', 'hideSelfShowNext', 'parentFallback', 'avatarFallback']);

  // Un élément ne réagit qu'à SON événement. Sans ce filtre, tout ce qui se
  // passait dans un formulaire (clic, frappe…) déclenchait sa soumission, et
  // survoler un bouton suffisait à l'actionner.
  function evenementDe(el) {
    if (el.hasAttribute('data-on')) return el.getAttribute('data-on');
    if (el.hasAttribute('data-key')) return 'keydown';
    switch (el.tagName) {
      case 'FORM': return 'submit';
      case 'IMG': return 'error';
      case 'SELECT': return 'change';
      case 'TEXTAREA': return 'input';
      case 'INPUT':
        if (['file', 'checkbox', 'radio'].includes(el.type)) return 'change';
        return ['button', 'submit', 'image', 'reset'].includes(el.type) ? 'click' : 'input';
      default: return 'click';
    }
  }

  // Élément concerné le plus proche, avec l'action et les arguments à utiliser.
  function trouver(cible, type) {
    if (!cible || !cible.closest) return null;
    if (type === 'dblclick') {
      const el = cible.closest('[data-dbl]');
      if (el) return { el, nom: el.getAttribute('data-dbl'), args: el.getAttribute('data-dbl-a') };
    }
    for (let el = cible.closest('[data-act]'); el; el = el.parentElement && el.parentElement.closest('[data-act]')) {
      if (evenementDe(el) === type) return { el, nom: el.getAttribute('data-act'), args: el.getAttribute('data-a') };
    }
    return null;
  }

  function run(ev) {
    const t = trouver(ev.target, ev.type);
    if (!t) return;
    const { el, nom } = t;
    if (ev.type === 'error' && !ERROR_ACTIONS.has(nom)) return;
    if (el.hasAttribute('data-self') && ev.target !== el) return;
    const key = el.getAttribute('data-key');
    if (key && ev.key !== key) return;
    if (el.hasAttribute('data-stop')) ev.stopPropagation();
    if (el.hasAttribute('data-prevent')) ev.preventDefault();
    const fn = ACT[nom];
    if (typeof fn !== 'function') { console.warn('[CSP] action inconnue :', nom); return; }
    let args = [];
    if (t.args) {
      try { args = JSON.parse(t.args).map((v) => resolve(v, el, ev)); }
      catch (e) { console.warn('[CSP] arguments invalides :', t.args, e); }
    }
    const res = fn.apply(el, args.concat([ev]));
    if (res === false) ev.preventDefault();
  }

  ['click', 'input', 'change', 'submit', 'keydown', 'dblclick']
    .forEach((type) => document.addEventListener(type, run));

  // 'error' ne bulle pas → capture
  window.addEventListener('error', run, true);
})();
