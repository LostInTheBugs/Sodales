/** Mises à jour (/rpg/api/admin/updates) — administrateurs seulement. */
const router = require('express').Router();
const { authMiddleware, adminMiddleware } = require('../middleware/auth');
const maj = require('../services/mises-a-jour');

router.use(authMiddleware, adminMiddleware);

/** Exécute l'action puis renvoie l'état à jour. */
const repondre = (action) => async (req, res) => {
  try {
    await action(req);
    res.json(maj.etat());
  } catch (err) {
    if (err.statut) return res.status(err.statut).json({ error: err.message });
    console.error('[MAJ]', err.message);
    res.status(500).json({ error: 'Dossier des mises à jour inaccessible : voir README, « Updates »' });
  }
};
const demander = (action) => repondre((req) => {
  const version = maj.demander(action, req.user.username);
  console.log(`[MAJ] ${action} ${version} demandé par ${req.user.username}`);
  maj.prevenir(req.app.get('io'));
});

router.get('/', repondre(() => {}));
router.post('/check', repondre(() => maj.verifier()));
router.post('/apply', demander('installer'));
router.post('/rollback', demander('revenir'));
router.delete('/request', repondre(() => maj.annuler()));
router.put('/settings', repondre((req) => {
  const { intervalle, auto } = req.body;
  try { maj.regler({ intervalle, auto }); }
  catch (err) { if (err.message === 'Intervalle invalide') err.statut = 400; throw err; }
}));

module.exports = router;
