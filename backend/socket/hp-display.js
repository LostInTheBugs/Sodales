'use strict';
/**
 * Affichage des PV — état partagé (sockets + REST) et masquage côté serveur.
 *
 * Le réglage npc_mode du MJ doit être appliqué AVANT l'envoi : masquer les PV
 * seulement dans le navigateur les laisse lisibles dans le trafic réseau.
 *   none  → aucun PV de PNJ n'est envoyé aux joueurs ;
 *   bar   → une proportion seulement (PV ramenés sur 100) ;
 *   exact → valeurs réelles.
 */
const db = require('../db');

const DEFAULT_HP_DISPLAY = { pc_mode: 'bar', npc_mode: 'none', threshold_high: 70, threshold_low: 30 };

// campaignId → { pc_mode, npc_mode, threshold_high, threshold_low }
const hpDisplayStates = new Map();

async function getHpDisplay(campaignId) {
  const enMemoire = hpDisplayStates.get(campaignId);
  if (enMemoire) return enMemoire;
  const r = await db.query('SELECT settings FROM campaigns WHERE id = $1', [campaignId]);
  return { ...DEFAULT_HP_DISPLAY, ...(r.rows[0]?.settings?.hp_display || {}) };
}

/** Champs PV d'un PNJ tels qu'un joueur a le droit de les recevoir. */
function masquerPv(courant, max, npcMode) {
  if (npcMode === 'exact') return { hp_current: courant, hp_max: max };
  if (npcMode === 'bar' && courant != null && max > 0) {
    const pct = Math.max(0, Math.min(100, (courant / max) * 100));
    // un PNJ encore debout ne doit pas s'afficher à 0
    return { hp_current: pct > 0 ? Math.max(1, Math.round(pct)) : 0, hp_max: 100, hp_hidden: true };
  }
  return { hp_current: null, hp_max: null, hp_hidden: true };
}

/** Jeton vu par un joueur. Un jeton lié au personnage d'un joueur n'est pas masqué. */
function tokenPourJoueur(token, npcMode) {
  if (token.char_user_id) return token;
  return { ...token, ...masquerPv(token.hp_current, token.hp_max, npcMode) };
}

/** État du combat vu par un joueur. */
function combatPourJoueur(state, npcMode) {
  return {
    ...state,
    combatants: state.combatants.map((c) => {
      if (c.is_pc || npcMode === 'exact') return c;
      const pv = masquerPv(c.hp, c.hp_max, npcMode);
      return { ...c, hp: pv.hp_current, hp_max: pv.hp_max, hp_hidden: true, down: c.hp <= 0 };
    }),
  };
}

module.exports = {
  DEFAULT_HP_DISPLAY, hpDisplayStates, getHpDisplay, masquerPv, tokenPourJoueur, combatPourJoueur,
};
