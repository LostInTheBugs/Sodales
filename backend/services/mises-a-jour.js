'use strict';
/**
 * Mises à jour depuis l'interface d'administration.
 *
 * L'application ne redémarre jamais ses propres conteneurs : ni socket Docker,
 * ni privilège. Elle lit les versions publiées sur GitHub et DÉPOSE une demande ;
 * l'applicateur du serveur (deploy/appliquer-maj.py, minuterie systemd) sauvegarde,
 * met à jour, vérifie, et revient en arrière si la nouvelle version ne répond pas.
 *
 *   UPDATE_DIR/demande/  écrit par l'application : demande.json, reglages.json, versions.json
 *   UPDATE_DIR/etat/     écrit par l'applicateur (lecture seule ici) : applicateur.json
 */
const fs = require('fs');
const path = require('path');
const VERSION = require('../package.json').version;

const DOSSIER = process.env.UPDATE_DIR || '';
const DEPOT = process.env.UPDATE_REPO || 'LostInTheBugs/Sodales';
const API = process.env.UPDATE_API || 'https://api.github.com';
const FORMAT = /^\d{4}\.\d{2}\.\d{3}(-c\d+)?$/;
const INTERVALLES = [0, 3600, 21600, 43200, 86400]; // secondes ; 0 = jamais
const REGLAGES = { intervalle: 3600, auto: false, ignorer: '' };

const chemin = (sous, nom) => path.join(DOSSIER, sous, nom);
function lire(sous, nom) {
  try {
    const d = JSON.parse(fs.readFileSync(chemin(sous, nom), 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch { return {}; }
}
/** Écriture atomique : l'applicateur ne lit jamais un fichier à moitié écrit. */
function ecrire(nom, donnees) {
  const tmp = chemin('demande', `${nom}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(donnees));
  fs.renameSync(tmp, chemin('demande', nom));
}
function dossierPret() {
  try { fs.accessSync(chemin('demande', ''), fs.constants.W_OK); return !!DOSSIER; } catch { return false; }
}

/** « 2026.10.012-c3 » → [2026, 10, 12, 3] */
const cle = (v) => { const [base, c] = v.split('-c'); return [...base.split('.').map(Number), Number(c || 0)]; };
function comparer(a, b) {
  const [x, y] = [cle(a), cle(b)];
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function reglages() {
  const r = { ...REGLAGES, ...lire('demande', 'reglages.json') };
  return {
    intervalle: INTERVALLES.includes(r.intervalle) ? r.intervalle : REGLAGES.intervalle,
    auto: r.auto === true,
    ignorer: FORMAT.test(r.ignorer) ? r.ignorer : '',
  };
}
function regler(valeurs) {
  const r = reglages();
  if (valeurs.intervalle !== undefined) {
    if (!INTERVALLES.includes(valeurs.intervalle)) throw new Error('Intervalle invalide');
    r.intervalle = valeurs.intervalle;
  }
  if (valeurs.auto !== undefined) r.auto = valeurs.auto === true;
  if (valeurs.ignorer !== undefined) r.ignorer = valeurs.ignorer;
  ecrire('reglages.json', r);
}

/** Lit les versions publiées. ETag : une réponse 304 ne consomme pas le quota GitHub. */
let memoire = null; // versions connues, même si le dossier partagé n'est pas installé
async function verifier() {
  const cache = memoire || lire('demande', 'versions.json');
  const suite = { etag: cache.etag || '', versions: cache.versions || [], verifie: Date.now(), erreur: '' };
  try {
    const r = await fetch(`${API}/repos/${DEPOT}/releases?per_page=30`, {
      headers: {
        'User-Agent': `Sodales/${VERSION}`, Accept: 'application/vnd.github+json',
        ...(suite.etag ? { 'If-None-Match': suite.etag } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 403 || r.status === 429) throw new Error('limite de requêtes GitHub atteinte, réessayez plus tard');
    if (r.status !== 304) {
      if (!r.ok) throw new Error(`GitHub a répondu ${r.status}`);
      suite.versions = (await r.json())
        .filter((x) => !x.draft && !x.prerelease && FORMAT.test(x.tag_name))
        .map((x) => ({ version: x.tag_name, date: x.published_at, url: x.html_url, notes: String(x.body || '') }))
        .sort((a, b) => comparer(b.version, a.version));
      suite.etag = r.headers.get('etag') || '';
    }
  } catch (err) {
    suite.erreur = err.name === 'TimeoutError' || err.name === 'TypeError' ? 'GitHub injoignable' : err.message;
  }
  memoire = suite;
  if (dossierPret()) try { ecrire('versions.json', suite); } catch (err) { console.warn('[MAJ]', err.message); }
}

function etat() {
  const cache = memoire || lire('demande', 'versions.json');
  const versions = cache.versions || [];
  const nouvelles = versions.filter((v) => comparer(v.version, VERSION) > 0);
  const demande = lire('demande', 'demande.json');
  const a = lire('etat', 'applicateur.json');
  return {
    installee: VERSION,
    derniere: versions[0]?.version || null,
    nouvelles,
    verifie: cache.verifie || 0,
    erreur: cache.erreur || '',
    demande: demande.version ? { version: demande.version, action: demande.action, par: demande.par } : null,
    applicateur: {
      actif: dossierPret() && Date.now() / 1000 - (a.vu || 0) < 180 || !!a.en_cours,
      installe: !!a.vu,
      en_cours: a.en_cours || '',
      resultat: a.resultat || '',
      le: (a.le || 0) * 1000,
      sauvegarde: a.sauvegarde || '',
      echec: a.echec || '',
      precedente: FORMAT.test(a.precedente) && a.precedente !== VERSION ? a.precedente : '',
    },
    reglages: reglages(),
  };
}

function erreur(statut, message) { return Object.assign(new Error(message), { statut }); }

/** action : « installer » (dernière version) ou « revenir » (version précédente). */
function demander(action, par) {
  const e = etat();
  if (!e.applicateur.actif) throw erreur(409, 'Le programme de mise à jour du serveur n\'est pas actif');
  if (e.demande || e.applicateur.en_cours) throw erreur(409, 'Une mise à jour est déjà en cours');
  const version = action === 'installer' ? e.nouvelles[0]?.version : e.applicateur.precedente;
  if (!version) throw erreur(400, action === 'installer' ? 'Déjà à jour' : 'Aucune version précédente');
  // Après un retour arrière, l'automatique ne réinstalle pas la version quittée.
  regler({ ignorer: action === 'revenir' ? VERSION : '' });
  ecrire('demande.json', { action, version, par, le: Date.now() });
  return version;
}
function annuler() { fs.rmSync(chemin('demande', 'demande.json'), { force: true }); }

function prevenir(io) {
  io.emit('message_received', {
    type: 'system', created_at: new Date(),
    content: '🔧 Mise à jour du serveur dans un instant : courte coupure, puis la partie reprend où elle en était.',
  });
}

/** Toutes les 10 min : vérifier si l'intervalle est écoulé, installer si c'est permis. */
async function passage(io) {
  try {
    const r = reglages();
    if (r.intervalle && Date.now() - etat().verifie >= r.intervalle * 1000) await verifier();
    const e = etat();
    // Automatique : jamais pendant que quelqu'un est à une table.
    if (r.auto && e.nouvelles.length && ![r.ignorer, e.applicateur.echec].includes(e.nouvelles[0].version)
        && e.applicateur.actif && !e.demande && io.engine.clientsCount === 0) {
      demander('installer', 'mise à jour automatique');
    }
  } catch (err) { console.warn('[MAJ]', err.message); }
}
function planifier(io) {
  // Départ décalé : plusieurs applications d'un même serveur n'interrogent pas GitHub ensemble.
  setTimeout(() => { passage(io); setInterval(() => passage(io), 600000).unref(); }, 30000 + Math.random() * 60000).unref();
}

module.exports = { VERSION, etat, verifier, regler, demander, annuler, prevenir, planifier, passage };
