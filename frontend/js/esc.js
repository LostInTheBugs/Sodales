/**
 * Sodales — échappement HTML, seule définition de l'application.
 * Sûr dans le texte ET dans les attributs (guillemets simples et doubles).
 * Toute donnée venant du serveur ou d'un joueur passe par ici avant innerHTML :
 * la CSP bloque les scripts injectés, mais pas un attribut data-act injecté,
 * que csp-actions.js exécuterait.
 * Pour un tableau d'arguments : data-a="${esc(JSON.stringify([...]))}".
 */
function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
