'use strict';
/**
 * État de la partie en cours : { combat, targets, weather, night }.
 *
 * La mémoire fait foi pendant le jeu ; chaque changement est recopié en base
 * pour survivre à un redémarrage. join_campaign attend charger() avant de
 * rattacher le socket : aucun handler ne travaille sur un état non chargé.
 */
const db = require('../db');

const REESSAI_MS = 5000;
const parties = new Map();     // campaignId → Promise<état> puis état
const enCours = new Set();     // écritures en vol, une seule par campagne
const aEcrire = new Set();     // campagnes modifiées depuis leur dernière écriture

async function charger(cid) {
  if (!parties.has(cid)) {
    const lecture = db.query('SELECT state FROM campaign_live_state WHERE campaign_id = $1', [cid])
      .then((r) => { const etat = r.rows[0]?.state || {}; parties.set(cid, etat); return etat; })
      .catch((err) => { parties.delete(cid); throw err; }); // le prochain join réessaiera
    parties.set(cid, lecture);
  }
  return parties.get(cid);
}

const lire = (cid, champ) => parties.get(cid)?.[champ];

/** Remplace un champ (null = effacé) et enregistre. */
function ecrire(cid, champ, valeur) {
  const etat = parties.get(cid);
  if (valeur == null) delete etat[champ]; else etat[champ] = valeur;
  enregistrer(cid);
}

/** Écritures d'une même campagne l'une après l'autre : la dernière version gagne. */
async function enregistrer(cid) {
  aEcrire.add(cid);
  if (enCours.has(cid)) return;
  enCours.add(cid);
  try {
    while (aEcrire.delete(cid)) {
      // SELECT … FROM campaigns : sans effet si la campagne vient d'être supprimée
      await db.query(
        `INSERT INTO campaign_live_state (campaign_id, state)
         SELECT id, $2::jsonb FROM campaigns WHERE id = $1
         ON CONFLICT (campaign_id) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
        [cid, JSON.stringify(parties.get(cid))]);
    }
  } catch (err) {
    console.error('[WS] état de la partie non enregistré, nouvel essai :', err.message);
    setTimeout(() => enregistrer(cid), REESSAI_MS).unref();
  } finally {
    enCours.delete(cid);
  }
}

module.exports = { charger, lire, ecrire };
