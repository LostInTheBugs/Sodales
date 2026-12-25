const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const { authMiddleware, generateToken } = require('../middleware/auth');

// Toutes les routes compte requièrent auth
router.use(authMiddleware);

// ── GET /rpg/api/account/me ───────────────────────────────────
// Profil complet de l'utilisateur connecté
router.get('/me', async (req, res) => {
  try {
    const r = await db.query(
      'SELECT id, username, email, avatar_url, invite_code, created_at, last_login FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable' });
    res.json(r.rows[0]);
  } catch (err) {
    console.error('[ACCOUNT] me error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── PUT /rpg/api/account/profile ──────────────────────────────
// Modifier username / email / avatar_url
router.put('/profile', async (req, res) => {
  const { username, email, avatar_url } = req.body;
  const sets = [];
  const vals = [];

  if (username !== undefined) {
    if (username.trim().length < 3) return res.status(400).json({ error: 'Nom d\'utilisateur trop court (min 3 caractères)' });
    sets.push(`username = $${sets.length + 1}`); vals.push(username.trim());
  }
  if (email !== undefined) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: 'Email invalide' });
    sets.push(`email = $${sets.length + 1}`); vals.push(email.toLowerCase().trim());
  }
  if (avatar_url !== undefined) {
    sets.push(`avatar_url = $${sets.length + 1}`); vals.push(avatar_url || null);
  }

  if (sets.length === 0) return res.status(400).json({ error: 'Rien à modifier' });

  vals.push(req.user.id);
  try {
    const r = await db.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length}
       RETURNING id, username, email, avatar_url, invite_code`,
      vals
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable' });
    res.json(r.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      const field = err.constraint?.includes('email') ? 'email' : 'username';
      return res.status(409).json({ error: `Ce ${field} est déjà utilisé` });
    }
    console.error('[ACCOUNT] profile error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── PUT /rpg/api/account/password ─────────────────────────────
// Changer le mot de passe (nécessite le mot de passe actuel)
router.put('/password', async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password)
    return res.status(400).json({ error: 'Champs requis manquants' });
  if (new_password.length < 8)
    return res.status(400).json({ error: 'Nouveau mot de passe trop court (min 8 caractères)' });

  try {
    const r = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable' });

    const valid = await bcrypt.compare(current_password, r.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Mot de passe actuel incorrect' });

    const hash = await bcrypt.hash(new_password, 12);
    // Changer le mot de passe révoque toutes les sessions existantes
    // (token_version++ vérifié par l'API et le socket), puis en émet une neuve.
    const up = await db.query(
      'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 0) + 1 WHERE id = $2 RETURNING COALESCE(token_version, 0) AS token_version',
      [hash, req.user.id]
    );
    const token = generateToken({ ...req.user, token_version: up.rows[0].token_version });
    // Coupe les sockets ouverts de ce compte (sessions de jeu en cours)
    const io = req.app.get('io');
    if (io) io.in('user:' + req.user.id).disconnectSockets(true);
    res.json({ ok: true, token });
  } catch (err) {
    console.error('[ACCOUNT] password error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── GET /rpg/api/account/owned-campaigns ─────────────────────
// Campagnes dont l'utilisateur est MJ, avec liste des membres pour transfert
router.get('/owned-campaigns', async (req, res) => {
  try {
    const campaigns = await db.query(
      `SELECT ca.id, ca.name,
              COUNT(DISTINCT cm.user_id) AS member_count
       FROM campaigns ca
       LEFT JOIN campaign_members cm ON cm.campaign_id = ca.id
       WHERE ca.owner_id = $1
       GROUP BY ca.id
       ORDER BY ca.name`,
      [req.user.id]
    );

    // Pour chaque campagne, récupérer les membres (hors soi-même) pour le transfert
    const result = [];
    for (const camp of campaigns.rows) {
      const members = await db.query(
        `SELECT u.id, u.username
         FROM campaign_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.campaign_id = $1 AND u.id != $2
         ORDER BY u.username`,
        [camp.id, req.user.id]
      );
      result.push({ ...camp, members: members.rows });
    }
    res.json(result);
  } catch (err) {
    console.error('[ACCOUNT] owned-campaigns error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ── DELETE /rpg/api/account ───────────────────────────────────
// Supprimer son propre compte
// Body: {
//   password: string,                     // confirmation mot de passe
//   keep_characters: bool,                // true = mettre user_id à NULL, false = cascade
//   campaign_actions: [                   // une entrée par campagne possédée
//     { campaign_id, action: 'transfer' | 'delete', transfer_to?: userId }
//   ]
// }
// ── POST /logout-others ───────────────────────────────────────
// Révoque les autres sessions (jetons + sockets) sans changer le mot de
// passe : incrémente token_version, coupe les sockets et émet un jeton neuf
// pour la session courante.
router.post('/logout-others', authMiddleware, async (req, res) => {
  try {
    const up = await db.query(
      'UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1 RETURNING COALESCE(token_version, 0) AS token_version',
      [req.user.id]
    );
    const token = generateToken({ ...req.user, token_version: up.rows[0].token_version });
    const io = req.app.get('io');
    if (io) io.in('user:' + req.user.id).disconnectSockets(true);
    res.json({ ok: true, token });
  } catch (err) {
    console.error('[ACCOUNT] logout-others error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/', async (req, res) => {
  const { password, keep_characters, campaign_actions = [] } = req.body;

  if (!password) return res.status(400).json({ error: 'Mot de passe requis pour confirmer la suppression' });

  try {
    // 1. Vérifier le mot de passe
    const r = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable' });
    const valid = await bcrypt.compare(password, r.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Mot de passe incorrect' });

    // 2. Vérifier les campagnes possédées
    const ownedResult = await db.query(
      'SELECT id FROM campaigns WHERE owner_id = $1', [req.user.id]
    );
    const ownedIds = ownedResult.rows.map(r => r.id);

    // Valider que chaque campagne possédée a une action fournie
    for (const cid of ownedIds) {
      const action = campaign_actions.find(a => a.campaign_id === cid);
      if (!action) return res.status(400).json({ error: `Action requise pour la campagne ${cid}` });
      if (action.action === 'transfer' && !action.transfer_to)
        return res.status(400).json({ error: `Destinataire requis pour le transfert de la campagne ${cid}` });
    }

    // 3. Tout ou rien : un échec en cours de route ne laisse pas un compte à moitié supprimé
    const nouveauxMj = [];
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      for (const action of campaign_actions) {
        if (!ownedIds.includes(action.campaign_id)) continue; // ignorer les campagnes non possédées

        if (action.action === 'delete') {
          await client.query('DELETE FROM campaigns WHERE id = $1 AND owner_id = $2',
            [action.campaign_id, req.user.id]);
        } else if (action.action === 'transfer') {
          // Le destinataire doit être membre ; il devient MJ, sinon la campagne n'en a plus.
          const membre = await client.query(
            "UPDATE campaign_members SET role = 'gm' WHERE campaign_id = $1 AND user_id = $2 AND user_id <> $3",
            [action.campaign_id, action.transfer_to, req.user.id]
          );
          if (!membre.rowCount) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Le destinataire n\'est pas membre de la campagne' });
          }
          await client.query('UPDATE campaigns SET owner_id = $1 WHERE id = $2 AND owner_id = $3',
            [action.transfer_to, action.campaign_id, req.user.id]);
          // Le journal appartient à la campagne : sans cela il serait supprimé avec le compte.
          await client.query('UPDATE handouts SET created_by = $1 WHERE campaign_id = $2 AND created_by = $3',
            [action.transfer_to, action.campaign_id, req.user.id]);
          nouveauxMj.push(action);
        }
      }

      // 4. Personnages : détachés si demandé, sinon supprimés en cascade
      if (keep_characters) {
        await client.query('UPDATE characters SET user_id = NULL WHERE user_id = $1', [req.user.id]);
      }

      // 5. Supprimer l'utilisateur
      await client.query('DELETE FROM users WHERE id = $1', [req.user.id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const io = req.app.get('io');
    if (io) {
      io.in('user:' + req.user.id).disconnectSockets(true);
      // Nouveau MJ déjà en partie : ses droits s'appliquent sans attendre une reconnexion
      for (const { campaign_id, transfer_to } of nouveauxMj) {
        for (const s of await io.in('user:' + transfer_to).fetchSockets()) {
          if (s.rooms.has(campaign_id)) s.data.role = 'gm';
        }
      }
    }

    console.info(`[ACCOUNT] Compte supprimé : ${req.user.username} (${req.user.email})`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[ACCOUNT] delete error:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
