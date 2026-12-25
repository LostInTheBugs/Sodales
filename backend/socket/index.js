const jwt = require('jsonwebtoken');
const db = require('../db');
const {
  DEFAULT_HP_DISPLAY, hpDisplayStates, getHpDisplay, masquerPv, tokenPourJoueur, combatPourJoueur,
} = require('./hp-display');
const partie = require('./etat-partie');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'change-me-in-production') {
  console.error('[FATAL] JWT_SECRET manquant ou valeur par défaut — démarrage refusé (socket)');
  process.exit(1);
}

// campaignId → Set of socket ids
const campaignRooms = new Map();

// ── État audio en mémoire ──────────────────────────────────────
// campaignId → { type, preset?, url?, track_name, loop, volume }
const audioStates = new Map();

// fogStates: `${campaignId}:${mapId}` → { circles: [{x,y,r}], allRevealed: bool }
const fogStates = new Map();

// ── Helper d'autorisation : scope les handlers à la campagne rejointe ──
// Ignore le campaign_id fourni par le client et utilise socket.campaignId.
// Option gmOnly : refuse si le socket n'est pas MJ de cette campagne.
function scoped(handler, { gmOnly = false } = {}) {
  return async function (payload = {}) {
    const cid = this.campaignId;
    if (!cid) return;                    // join_campaign n'a pas été appelé
    if (gmOnly && this.data?.role !== 'gm') return;
    // Remplace le campaign_id du payload par celui du socket pour que
    // les handlers existants continuent de fonctionner sans modification
    return handler.call(this, { ...payload, campaign_id: cid }, cid);
  };
}

const NIVEAU_MAX = 20; // D&D 5e

/**
 * Le lobby enregistre les sorts en tableau, la table de jeu en { list, slots, slots_used }.
 * Fusionner un tableau dans un objet transformait la liste en clés « 0 », « 1 »…
 */
function normaliserSorts(spells) {
  if (!Array.isArray(spells)) return spells || {};
  return {
    list: spells.map((s) => {
      if (typeof s !== 'string') return s;
      const m = s.match(/^(.+?)\s*\((?:niv\.?\s*(\d+)|cantrip)\)$/i);
      return m ? { name: m[1].trim(), level: Number(m[2] || 0) } : { name: s, level: 0 };
    }),
  };
}

/** Réglage changé pendant la partie : gardé avec ceux de la campagne. */
async function enregistrerReglage(cid, cle, valeur) {
  await db.query(
    "UPDATE campaigns SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1",
    [cid, cle, JSON.stringify(valeur)]);
}

/** Ajoute un combattant à sa place sans changer celui dont c'est le tour. */
function insererCombattant(state, combatant) {
  const actif = state.combatants[state.current_turn];
  const commence = state.round > 1 || state.current_turn > 0;
  state.combatants.push(combatant);
  state.combatants.sort((a, b) => b.initiative - a.initiative);
  // Au tout premier tour, le plus rapide passe devant : les jets arrivent encore.
  if (commence && actif) state.current_turn = state.combatants.indexOf(actif);
}

const estObjet = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Enveloppe socket.on : le contenu des messages vient du client et peut être
 * n'importe quoi. Socket.io n'attrape pas les erreurs des handlers — une seule
 * exception (ou promesse rejetée) arrêterait le processus pour tout le monde.
 *   - un message qui n'est pas un objet est remplacé par {} ;
 *   - toute erreur est journalisée et reste limitée à ce message.
 */
function securiserHandlers(socket) {
  const on = socket.on.bind(socket);
  socket.on = (event, handler) => on(event, async function (payload, ...rest) {
    try {
      const arg = event === 'disconnect' || estObjet(payload) ? payload : {};
      await handler.call(this, arg, ...rest);
    } catch (err) {
      console.error(`[WS] ${event} — message rejeté :`, err.message);
    }
  });
}

module.exports = function setupSocket(io) {

  /** Cibles : le MJ les voit toutes, un joueur les siennes et celles révélées. */
  function ciblesPour(dest, cibles) {
    if (dest.data?.role === 'gm') return cibles;
    return cibles.filter((t) => t.revealed || t.player_id === dest.data?.userId);
  }
  async function majCibles(campaignId, cibles) {
    partie.ecrire(campaignId, 'targets', cibles);
    for (const dest of await io.in(campaignId).fetchSockets()) dest.emit('targets_state', ciblesPour(dest, cibles));
  }

  /** Brouillard d'une carte : mémoire, sinon base. null = jamais activé par le MJ. */
  function lireBrouillard(campaignId, map) {
    const cle = `${campaignId}:${map.id}`;
    const enMemoire = fogStates.get(cle);
    if (enMemoire) return enMemoire;
    const f = map.fog_of_war;
    if (!estObjet(f) || !(f.circles || f.allRevealed)) return null;
    const etat = { circles: f.circles || [], allRevealed: !!f.allRevealed };
    fogStates.set(cle, etat);
    return etat;
  }

  /** Envoie à chaque membre la version qui correspond à son rôle. */
  async function emitParRole(campaignId, event, pourMj, pourJoueur) {
    for (const dest of await io.in(campaignId).fetchSockets()) {
      dest.emit(event, dest.data?.role === 'gm' ? pourMj : pourJoueur);
    }
  }

  /** État du combat : les PV des PNJ suivent le réglage du MJ. */
  async function majCombat(campaignId, state) {
    partie.ecrire(campaignId, 'combat', state);
    const { npc_mode } = await getHpDisplay(campaignId);
    await emitParRole(campaignId, 'combat_state', state, combatPourJoueur(state, npc_mode));
  }

  /**
   * Émission liée à un jeton, filtrée selon sa visibilité : un jeton invisible
   * ne part QUE vers les MJ — les joueurs ne doivent ni le voir, ni recevoir
   * son identifiant ou sa position. Centralisé ici pour que tout nouvel
   * événement concernant un jeton passe par la même règle.
   *
   * @param {string} campaignId
   * @param {{visible?: boolean}} token  ligne du jeton (visible:false → MJ seuls)
   * @param {string} event
   * @param {object} payload
   * @param {{excludeSender?: import('socket.io').Socket}} [opts] exclure l'émetteur
   *        (équivalent de l'ancien socket.to(room), l'émetteur a déjà l'état local)
   *        ou pourJoueur : contenu à envoyer aux joueurs à la place de payload
   */
  async function emitToken(campaignId, token, event, payload, opts = {}) {
    const { excludeSender = null, pourJoueur = null } = opts;
    if (token && token.visible === false) {
      for (const dest of await io.in(campaignId).fetchSockets()) {
        if (excludeSender && dest.id === excludeSender.id) continue;
        // data.role (et non role) : un adaptateur multi-nœuds ne transmet que socket.data
        if (dest.data?.role === 'gm') dest.emit(event, payload);
      }
    } else if (pourJoueur) {
      await emitParRole(campaignId, event, payload, pourJoueur);
    } else if (excludeSender) {
      excludeSender.to(campaignId).emit(event, payload);
    } else {
      io.to(campaignId).emit(event, payload);
    }
  }

  // ── Auth middleware Socket.io ──────────────────────────────
  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Token manquant'));
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      // Révocation : même contrôle que l'API (users.token_version).
      const r = await db.query('SELECT COALESCE(token_version, 0) AS tv FROM users WHERE id = $1', [payload.id]);
      if (!r.rows[0] || (payload.tv || 0) !== Number(r.rows[0].tv)) {
        return next(new Error('Session révoquée'));
      }
      socket.user = payload;
      socket.data.userId = payload.id;
      socket.join('user:' + socket.user.id); // room par utilisateur (révocation à chaud)
      next();
    } catch {
      next(new Error('Token invalide'));
    }
  });

  io.on('connection', (socket) => {
    securiserHandlers(socket);
    console.log(`[WS] Connecté : ${socket.user.username} (${socket.id})`);

    // ── Rejoindre une campagne ─────────────────────────────
    socket.on('join_campaign', async ({ campaign_id }) => {
      try {
        const m = await db.query(
          'SELECT role FROM campaign_members WHERE campaign_id = $1 AND user_id = $2',
          [campaign_id, socket.user.id]
        );
        if (!m.rows[0]) return socket.emit('error', { message: 'Accès refusé' });

        await partie.charger(campaign_id);
        socket.join(campaign_id);
        socket.campaignId = campaign_id;
        socket.role = m.rows[0].role;
        socket.data.role = m.rows[0].role; // lisible via fetchSockets() (adaptateurs multi-nœuds)

        // Charger les 50 derniers messages
        const msgs = await db.query(
          `SELECT m.*, u.username FROM messages m
           LEFT JOIN users u ON u.id = m.user_id
           WHERE m.campaign_id = $1
           ORDER BY m.created_at DESC LIMIT 50`,
          [campaign_id]
        );

        // Carte active + tokens
        const map = await db.query(
          'SELECT id,name,background_url,grid_size,width,height,is_active,fog_of_war,walls,lights,objects,drawings FROM maps WHERE campaign_id = $1 AND is_active = TRUE LIMIT 1',
          [campaign_id]
        );
        let tokens = [];
        if (map.rows[0]) {
          const t = await db.query(
            `SELECT t.*, c.name AS char_name, c.portrait_url AS char_portrait,
                    c.user_id AS char_user_id, c.vision_radius AS char_vision_radius,
                    c.vision_angle AS char_vision_angle,
                    COALESCE(t.hp_max, c.hp_max) AS hp_max
             FROM tokens t LEFT JOIN characters c ON c.id = t.character_id
             WHERE t.map_id = $1 AND (t.visible = TRUE OR $2 = 'gm')`,
            [map.rows[0].id, socket.data?.role]
          );
          tokens = t.rows;
          if (socket.data?.role !== 'gm') {
            const { npc_mode } = await getHpDisplay(campaign_id);
            tokens = tokens.map((tok) => tokenPourJoueur(tok, npc_mode));
          }
        }

        socket.emit('campaign_state', {
          messages: msgs.rows.reverse(),
          map: map.rows[0] || null,
          tokens,
          fog: map.rows[0] ? lireBrouillard(campaign_id, map.rows[0]) : null,
        });
        const cibles = partie.lire(campaign_id, 'targets');
        if (cibles) socket.emit('targets_state', ciblesPour(socket, cibles));

        // Envoyer l'état du combat actif si existant
        const existingCombat = partie.lire(campaign_id, 'combat');
        if (existingCombat) {
          socket.emit('combat_state', socket.data?.role === 'gm'
            ? existingCombat
            : combatPourJoueur(existingCombat, (await getHpDisplay(campaign_id)).npc_mode));
          // Page rechargée avant d'avoir lancé son initiative : la redemander.
          if (existingCombat.round === 1 && socket.data?.role !== 'gm') {
            const dejaLa = existingCombat.combatants.map((c) => c.char_id);
            const persos = await db.query(
              'SELECT id, name, user_id, hp_current, hp_max, stats FROM characters WHERE campaign_id = $1 AND user_id = $2',
              [campaign_id, socket.user.id]);
            const attendus = persos.rows.filter((c) => !dejaLa.includes(c.id));
            if (attendus.length) socket.emit('combat_roll_needed', { characters: attendus });
          }
        }

        // Envoyer l'état audio actif si existant
        const existingAudio = audioStates.get(campaign_id);
        if (existingAudio) socket.emit('audio_state', existingAudio);

        // Charger les réglages persistés depuis la DB et initialiser la mémoire
        const campRow  = await db.query('SELECT settings FROM campaigns WHERE id = $1', [campaign_id]);
        const dbSetting = campRow.rows[0]?.settings || {};

        if (dbSetting.hp_display && !hpDisplayStates.has(campaign_id))
          hpDisplayStates.set(campaign_id, dbSetting.hp_display);

        socket.emit('vision_mode', { mode: dbSetting.vision_mode || 'all' });

        // Envoyer l'état météo actif si existant
        const existingWeather = partie.lire(campaign_id, 'weather');
        if (existingWeather) socket.emit('weather_state', existingWeather);

        // Envoyer l'état mode nuit
        const existingNight = partie.lire(campaign_id, 'night');
        if (existingNight) socket.emit('night_mode_state', { enabled: true });

        // Envoyer les réglages d'affichage des PV
        const hpState = hpDisplayStates.get(campaign_id)
          || dbSetting.hp_display
          || DEFAULT_HP_DISPLAY;
        hpDisplayStates.set(campaign_id, hpState); // évite une lecture en base à chaque diffusion
        socket.emit('hp_display_state', hpState);

        // Envoyer la liste des utilisateurs déjà connectés au nouveau venu
        const roomSockets = await io.in(campaign_id).fetchSockets();
        const onlineUsers = roomSockets
          .filter(s => s.id !== socket.id)
          .map(s => ({ id: s.user.id, username: s.user.username }));
        socket.emit('online_users', onlineUsers);

        // Informer les autres
        socket.to(campaign_id).emit('user_joined', {
          id: socket.user.id,
          username: socket.user.username,
        });

        console.log(`[WS] ${socket.user.username} a rejoint la campagne ${campaign_id}`);
      } catch (err) {
        console.error('[WS] join_campaign error:', err);
        socket.emit('error', { message: 'Erreur serveur' });
      }
    });

    // ── Message chat ──────────────────────────────────────
    socket.on('chat_message', scoped(async ({ campaign_id, content, character_name }) => {
      if (!content?.trim()) return;
      try {
        const r = await db.query(
          `INSERT INTO messages (campaign_id, user_id, character_name, content, type)
           VALUES ($1, $2, $3, $4, 'chat') RETURNING *`,
          [campaign_id, socket.user.id, character_name || socket.user.username, content.trim()]
        );
        const msg = { ...r.rows[0], username: socket.user.username };
        io.to(campaign_id).emit('message_received', msg);
      } catch (err) {
        console.error('[WS] chat_message error:', err);
      }
    }));

    // ── Annonce de combat (MJ) ───────────────────────────
    socket.on('combat_announce', scoped(({ campaign_id, text }) => {
      if (!text?.trim()) return;
      io.to(campaign_id).emit('message_received', {
        type: 'combat',
        content: text.trim(),
        username: socket.user.username,
        created_at: new Date(),
      });
    }, { gmOnly: true }));

    // ── Chuchotement (message privé) ─────────────────────
    socket.on('whisper', scoped(async ({ campaign_id, to_username, content, character_name }) => {
      if (!content?.trim() || !to_username) return;
      try {
        // Trouver le socket destinataire dans la campagne
        const roomSockets = await io.in(campaign_id).fetchSockets();
        const targetSocket = roomSockets.find(s => s.user.username.toLowerCase() === to_username.toLowerCase());
        const now = new Date();
        const whisperData = {
          type: 'whisper',
          content: content.trim(),
          username: socket.user.username,
          character_name: character_name || socket.user.username,
          to_username: targetSocket?.user?.username || to_username,
          created_at: now,
        };
        // Envoyer à l'expéditeur (vue "envoyé")
        socket.emit('whisper_received', { ...whisperData, from_me: true });
        // Envoyer au destinataire si connecté
        if (targetSocket) {
          targetSocket.emit('whisper_received', { ...whisperData, from_me: false });
        }
        // MJ voit tous les chuchotements (sauf si c'est lui l'expéditeur ou destinataire)
        roomSockets.forEach(s => {
          if (s.data?.role === 'gm' && s.id !== socket.id && s.id !== targetSocket?.id) {
            s.emit('whisper_received', { ...whisperData, from_me: false });
          }
        });
      } catch (err) { console.error('[WS] whisper error:', err); }
    }));

    // ── Lancer de dés ─────────────────────────────────────
    socket.on('dice_roll', scoped(async ({ campaign_id, dice, character_name, modifier, macro_name, label }) => {
      try {
        if (typeof dice !== 'string') return;
        modifier = Math.trunc(Number(modifier)) || 0; // jamais de texte : il serait diffusé tel quel
        const result = rollDice(dice, modifier);
        if (result.invalid) return; // expression invalide ou hors limites — ignorée
        const displayLabel = label || macro_name || null;
        const roll_data = { dice, modifier: modifier || 0, rolls: result.rolls, total: result.total, macro_name: macro_name || null, label: displayLabel };
        const content = `🎲 ${displayLabel ? `[${displayLabel}] ` : ''}${dice}${modifier ? (modifier > 0 ? `+${modifier}` : modifier) : ''} → **${result.total}**`;

        const r = await db.query(
          `INSERT INTO messages (campaign_id, user_id, character_name, content, type, roll_data)
           VALUES ($1, $2, $3, $4, 'roll', $5) RETURNING *`,
          [campaign_id, socket.user.id, character_name || socket.user.username,
           content, JSON.stringify(roll_data)]
        );
        const msg = { ...r.rows[0], username: socket.user.username };
        io.to(campaign_id).emit('message_received', msg);
        io.to(campaign_id).emit('dice_rolled', {
          ...roll_data,
          character_name: character_name || socket.user.username,
          username: socket.user.username,
        });
      } catch (err) {
        console.error('[WS] dice_roll error:', err);
      }
    }));

    // ── Déplacer un token ─────────────────────────────────
    socket.on('token_move', scoped(async ({ campaign_id, map_id, token_id, x, y, facing }, cid) => {
      try {
        // Ownership check : le MJ peut tout bouger, un joueur seulement son token
        if (socket.data?.role !== 'gm') {
          const check = await db.query(
            `SELECT c.user_id AS char_user_id
             FROM tokens t LEFT JOIN characters c ON c.id = t.character_id
             WHERE t.id = $1`,
            [token_id]
          );
          const row = check.rows[0];
          // Token sans personnage (PNJ) ou personnage d'un autre joueur → refus silencieux
          if (!row || !row.char_user_id || row.char_user_id !== socket.user.id) return;
        }
        const moved = await db.query(
          `UPDATE tokens SET x = $1, y = $2, facing = COALESCE($4, facing)
           FROM maps WHERE tokens.id = $3 AND tokens.map_id = maps.id AND maps.campaign_id = $5
           RETURNING tokens.visible`,
          [x, y, token_id, facing ?? null, cid]);
        if (!moved.rows[0]) return; // jeton inexistant dans cette campagne : rien à diffuser
        await emitToken(cid, moved.rows[0], 'token_moved',
          { token_id, x, y, facing, moved_by: socket.user.id }, { excludeSender: socket });
      } catch (err) {
        console.error('[WS] token_move error:', err);
      }
    }));

    // ── Réassigner un personnage à un autre joueur (MJ uniquement) ─
    socket.on('token_reassign', scoped(async ({ campaign_id, character_id, new_user_id }, cid) => {
      try {
        await db.query('UPDATE characters SET user_id = $1 WHERE id = $2 AND campaign_id = $3',
          [new_user_id, character_id, cid]);
        // Mettre à jour char_user_id sur tous les tokens liés à ce personnage
        io.to(campaign_id).emit('character_reassigned', { character_id, new_user_id });
      } catch (err) {
        console.error('[WS] token_reassign error:', err);
      }
    }, { gmOnly: true }));

    // ── Créer un token (MJ) ───────────────────────────────
    socket.on('token_create', scoped(async ({ campaign_id, map_id, label, x, y, color, character_id, size, image_url, hp_current, hp_max, visible }, cid) => {
      try {
        // Vérifier que la carte appartient bien à la campagne du socket
        const mapCheck = await db.query('SELECT id FROM maps WHERE id = $1 AND campaign_id = $2', [map_id, cid]);
        if (!mapCheck.rows[0]) return;

        const r = await db.query(
          `INSERT INTO tokens (map_id, character_id, label, x, y, color, size, image_url, hp_current, hp_max, visible)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [map_id, character_id || null, label || 'Token', x, y, color || '#c9a227', size || 1,
           image_url || null, hp_current ?? null, hp_max ?? hp_current ?? null, visible === false ? false : true]
        );
        const token = r.rows[0];
        if (character_id) {
          const c = await db.query('SELECT name, portrait_url, user_id, vision_radius, vision_angle FROM characters WHERE id = $1 AND campaign_id = $2', [character_id, cid]);
          if (c.rows[0]) {
            token.char_name    = c.rows[0].name;
            token.char_portrait = c.rows[0].portrait_url;
            token.char_user_id  = c.rows[0].user_id;
            token.char_vision_radius = c.rows[0].vision_radius || 0;
            token.char_vision_angle  = c.rows[0].vision_angle  || 360;
          }
        }
        // Jeton invisible (visible:false) : diffusion réservée aux MJ (emitToken)
        const { npc_mode } = await getHpDisplay(cid);
        await emitToken(cid, token, 'token_created', token, { pourJoueur: tokenPourJoueur(token, npc_mode) });
      } catch (err) {
        console.error('[WS] token_create error:', err);
      }
    }, { gmOnly: true }));

    // ── Supprimer un token (MJ) ───────────────────────────
    socket.on('token_delete', scoped(async ({ campaign_id, token_id }, cid) => {
      try {
        const del = await db.query(
          'DELETE FROM tokens USING maps WHERE tokens.id = $1 AND tokens.map_id = maps.id AND maps.campaign_id = $2 RETURNING tokens.visible',
          [token_id, cid]);
        if (!del.rows[0]) return;
        await emitToken(cid, del.rows[0], 'token_deleted', { token_id });
        const cibles = partie.lire(cid, 'targets');
        if (cibles?.some((t) => t.from_token_id === token_id || t.to_token_id === token_id)) {
          await majCibles(cid, cibles.filter((t) => t.from_token_id !== token_id && t.to_token_id !== token_id));
        }
      } catch (err) {
        console.error('[WS] token_delete error:', err);
      }
    }, { gmOnly: true }));

    // ── Changer la carte active (MJ) ──────────────────────
    socket.on('map_change', scoped(async ({ campaign_id, map_id }, cid) => {
      try {
        // Une seule requête : une carte inconnue ne désactive plus la carte en cours.
        const change = await db.query(
          `UPDATE maps SET is_active = (id = $2)
           WHERE campaign_id = $1 AND EXISTS (SELECT 1 FROM maps WHERE id = $2 AND campaign_id = $1)`,
          [cid, map_id]);
        if (!change.rowCount) return;
        partie.ecrire(cid, 'targets', null); // les cibles désignent des jetons de l'ancienne carte
        const map = await db.query(
          'SELECT id,name,background_url,grid_size,width,height,is_active,fog_of_war,walls,lights,objects,drawings FROM maps WHERE id = $1 AND campaign_id = $2',
          [map_id, cid]);
        const fog = lireBrouillard(cid, map.rows[0]);
        // Tokens : les jetons invisibles (point 4 du rapport d'audit) ne
        // doivent partir QUE vers les MJ. L'envoi est donc filtré par
        // destinataire — filtrer sur le rôle de l'émetteur (toujours MJ ici,
        // map_change est gmOnly) diffusait les jetons invisibles à tout le monde.
        const tokens = await db.query(
          `SELECT t.*, c.name AS char_name, c.portrait_url AS char_portrait,
                  c.user_id AS char_user_id, c.vision_radius AS char_vision_radius,
                  c.vision_angle AS char_vision_angle,
                  COALESCE(t.hp_max, c.hp_max) AS hp_max
           FROM tokens t LEFT JOIN characters c ON c.id = t.character_id
           WHERE t.map_id = $1`, [map_id]
        );
        const { npc_mode } = await getHpDisplay(cid);
        await emitParRole(cid, 'map_changed',
          { map: map.rows[0], fog, tokens: tokens.rows },
          { map: map.rows[0], fog, tokens: tokens.rows.filter((t) => t.visible).map((t) => tokenPourJoueur(t, npc_mode)) });
      } catch (err) {
        console.error('[WS] map_change error:', err);
      }
    }, { gmOnly: true }));

    // ── AUDIO : Jouer ─────────────────────────────────────────
    socket.on('audio_play', scoped(({ campaign_id, type, preset, url, track_name, loop, volume }) => {
      const state = { type, preset, url, track_name, loop: loop !== false, volume: volume ?? 0.7, playing: true };
      audioStates.set(campaign_id, state);
      io.to(campaign_id).emit('audio_state', state);
    }, { gmOnly: true }));

    // ── AUDIO : Stop ──────────────────────────────────────────
    socket.on('audio_stop', scoped(({ campaign_id }) => {
      audioStates.delete(campaign_id);
      io.to(campaign_id).emit('audio_stopped');
    }, { gmOnly: true }));

    // ── AUDIO : Volume (MJ ajuste le volume global) ───────────
    socket.on('audio_volume', scoped(({ campaign_id, volume }) => {
      const state = audioStates.get(campaign_id);
      if (state) state.volume = volume;
      io.to(campaign_id).emit('audio_volume', { volume });
    }, { gmOnly: true }));

    // ── MODE NUIT ─────────────────────────────────────────────
    socket.on('night_mode_set', scoped(({ campaign_id, enabled }) => {
      partie.ecrire(campaign_id, 'night', !!enabled);
      io.to(campaign_id).emit('night_mode_state', { enabled: !!enabled });
    }, { gmOnly: true }));

    // ── AFFICHAGE PV ─────────────────────────────────────────
    socket.on('hp_display_update', scoped(async ({ campaign_id, pc_mode, npc_mode, threshold_high, threshold_low }, cid) => {
      const state = {
        pc_mode:         ['none','bar','exact'].includes(pc_mode)  ? pc_mode  : 'bar',
        npc_mode:        ['none','bar','exact'].includes(npc_mode) ? npc_mode : 'none',
        threshold_high:  Math.max(1, Math.min(99, parseInt(threshold_high)  || 70)),
        threshold_low:   Math.max(1, Math.min(99, parseInt(threshold_low)   || 30)),
      };
      hpDisplayStates.set(campaign_id, state);
      io.to(campaign_id).emit('hp_display_state', state);
      await enregistrerReglage(cid, 'hp_display', state);
      // Les PV des PNJ sont masqués à l'envoi : un nouveau réglage doit donc
      // renvoyer aux joueurs les valeurs qu'ils ont désormais le droit de voir.
      const toks = await db.query(
        `SELECT t.id, t.hp_current, COALESCE(t.hp_max, c.hp_max) AS hp_max, c.user_id AS char_user_id
         FROM tokens t JOIN maps m ON m.id = t.map_id LEFT JOIN characters c ON c.id = t.character_id
         WHERE m.campaign_id = $1 AND m.is_active = TRUE AND t.visible = TRUE`, [cid]);
      const joueurs = (await io.in(cid).fetchSockets()).filter((dest) => dest.data?.role !== 'gm');
      for (const t of toks.rows.filter((t) => !t.char_user_id)) {
        const pv = { token_id: t.id, ...masquerPv(t.hp_current, t.hp_max, state.npc_mode) };
        joueurs.forEach((dest) => dest.emit('token_hp_updated', pv));
      }
      const combat = partie.lire(cid, 'combat');
      if (combat) await majCombat(cid, combat);
    }, { gmOnly: true }));

    // ── MÉTÉO / AMBIANCE ──────────────────────────────────────
    socket.on('weather_set', scoped(({ campaign_id, type, intensity }) => {
      const state = { type: type || 'none', intensity: intensity ?? 5 };
      partie.ecrire(campaign_id, 'weather', state);
      io.to(campaign_id).emit('weather_state', state);
    }, { gmOnly: true }));

    // ── BROUILLARD DE GUERRE ──────────────────────────────────
    socket.on('fog_reveal', scoped(async ({ campaign_id, map_id, circles }, cid) => {
      if (!Array.isArray(circles)) return;
      const carte = (await db.query('SELECT id, fog_of_war FROM maps WHERE id=$1 AND campaign_id=$2', [map_id, cid])).rows[0];
      if (!carte) return;
      const key = `${cid}:${map_id}`;
      // Repartir de l'état enregistré : après un redémarrage, les zones déjà révélées étaient perdues.
      const state = lireBrouillard(cid, carte) || { circles: [], allRevealed: false };
      state.circles.push(...circles);
      fogStates.set(key, state);
      io.to(campaign_id).emit('fog_update', { map_id, circles: state.circles, allRevealed: state.allRevealed });
      try { await db.query('UPDATE maps SET fog_of_war=$1 WHERE id=$2 AND campaign_id=$3', [JSON.stringify(state), map_id, cid]); } catch {}
    }, { gmOnly: true }));

    socket.on('fog_clear', scoped(async ({ campaign_id, map_id }, cid) => {
      const key = `${cid}:${map_id}`;
      const state = { circles: [], allRevealed: true };
      fogStates.set(key, state);
      io.to(campaign_id).emit('fog_update', { map_id, circles: [], allRevealed: true });
      try { await db.query('UPDATE maps SET fog_of_war=$1 WHERE id=$2 AND campaign_id=$3', [JSON.stringify(state), map_id, cid]); } catch {}
    }, { gmOnly: true }));

    socket.on('fog_reset', scoped(async ({ campaign_id, map_id }, cid) => {
      const key = `${cid}:${map_id}`;
      const state = { circles: [], allRevealed: false };
      fogStates.set(key, state);
      io.to(campaign_id).emit('fog_update', { map_id, circles: [], allRevealed: false });
      try { await db.query('UPDATE maps SET fog_of_war=$1 WHERE id=$2 AND campaign_id=$3', [JSON.stringify(state), map_id, cid]); } catch {}
    }, { gmOnly: true }));

    // ── CONDITIONS DE STATUT ──────────────────────────────────
    socket.on('token_conditions', scoped(async ({ campaign_id, token_id, conditions }, cid) => {
      const t = await db.query(
        'SELECT t.visible FROM tokens t JOIN maps m ON m.id = t.map_id WHERE t.id = $1 AND m.campaign_id = $2',
        [token_id, cid]);
      if (!t.rows[0]) return;
      await emitToken(cid, t.rows[0], 'token_conditions_updated', { token_id, conditions });
    }, { gmOnly: true }));

    // ── PING DE CARTE ─────────────────────────────────────────
    // N'importe quel membre peut pinger un endroit sur la carte
    socket.on('map_ping', scoped(({ campaign_id, x, y }) => {
      // Broadcaster à tous les autres (pas l'émetteur — déjà affiché localement)
      socket.to(campaign_id).emit('map_ping', {
        x, y,
        username: socket.user.username,
      });
    }));

    // ── MESURE DE DISTANCE (partagée) ────────────────────────
    socket.on('measure_show', scoped(({ campaign_id, points }) => {
      socket.to(campaign_id).emit('measure_show', {
        points,
        username: socket.user.username,
      });
    }));

    socket.on('measure_clear', scoped(({ campaign_id }) => {
      socket.to(campaign_id).emit('measure_clear', {
        username: socket.user.username,
      });
    }));

    // ── DESSIN SUR LA CARTE ──────────────────────────────────
    // Ajout et retrait en une requête : deux dessins simultanés ne s'écrasent plus.
    socket.on('draw_stroke', scoped(async ({ map_id, stroke }, cid) => {
      if (!estObjet(stroke) || !Array.isArray(stroke.points)) return;
      const r = await db.query(
        `UPDATE maps SET drawings = COALESCE(drawings, '[]'::jsonb) || jsonb_build_array($1::jsonb)
         WHERE id = $2 AND campaign_id = $3`, [JSON.stringify(stroke), map_id, cid]);
      if (r.rowCount) socket.to(cid).emit('draw_stroke', { map_id, stroke });
    }));

    socket.on('draw_undo', scoped(async ({ map_id }, cid) => {
      const r = await db.query(
        `UPDATE maps SET drawings = drawings - -1
         WHERE id = $1 AND campaign_id = $2 AND jsonb_array_length(drawings) > 0`, [map_id, cid]);
      if (r.rowCount) socket.to(cid).emit('draw_undo', { map_id });
    }));

    socket.on('draw_clear', scoped(async ({ campaign_id, map_id }, cid) => {
      try {
        await db.query('UPDATE maps SET drawings = $1 WHERE id = $2 AND campaign_id = $3', ['[]', map_id, cid]);
        socket.to(campaign_id).emit('draw_clear', { map_id });
      } catch (err) {
        console.error('[WS] draw_clear error:', err);
      }
    }));

    // ── CIBLAGE ──────────────────────────────────────────────
    socket.on('set_target', scoped(async ({ from_token_id, to_token_id, to_token_name }, cid) => {
      if (!from_token_id || !to_token_id) return;
      // Une seule cible par joueur et par jeton attaquant
      const autres = (partie.lire(cid, 'targets') || [])
        .filter((t) => !(t.player_id === socket.user.id && t.from_token_id === from_token_id));
      await majCibles(cid, [...autres, {
        from_token_id, to_token_id, to_token_name: to_token_name || 'Inconnu',
        player_id: socket.user.id, player_name: socket.user.username, revealed: false,
      }]);
    }));

    socket.on('clear_target', scoped(async ({ from_token_id }, cid) => {
      const cibles = partie.lire(cid, 'targets');
      if (!cibles) return;
      await majCibles(cid, cibles.filter((t) => !(t.player_id === socket.user.id && t.from_token_id === from_token_id)));
    }));

    // La présence d'ennemis adjacents est vérifiée côté client avant l'envoi.
    socket.on('reveal_targets_on_roll', scoped(async ({ from_token_id }, cid) => {
      const cibles = partie.lire(cid, 'targets');
      if (!cibles) return;
      for (const t of cibles) {
        if (t.player_id === socket.user.id && t.from_token_id === from_token_id) t.revealed = true;
      }
      await majCibles(cid, cibles);
    }));

    // ── HANDOUTS (broadcast partage) ─────────────────────────
    socket.on('handout_share_broadcast', scoped(({ campaign_id, handout }) => {
      socket.to(campaign_id).emit('handout_shared', { handout });
    }, { gmOnly: true }));

    socket.on('handout_unshare_broadcast', scoped(({ campaign_id, handout_id }) => {
      socket.to(campaign_id).emit('handout_unshared', { handout_id });
    }, { gmOnly: true }));

    socket.on('handout_deleted_broadcast', scoped(({ campaign_id, handout_id }) => {
      socket.to(campaign_id).emit('handout_deleted', { handout_id });
    }, { gmOnly: true }));

    // ── ZONES DE SORTS ────────────────────────────────────────
    socket.on('zone_add', scoped(({ campaign_id, zone }) => {
      io.to(campaign_id).emit('zone_added', { zone });
    }));

    socket.on('zone_remove', scoped(({ campaign_id, zone_id }) => {
      io.to(campaign_id).emit('zone_removed', { zone_id });
    }));

    socket.on('zones_clear', scoped(({ campaign_id }) => {
      io.to(campaign_id).emit('zones_cleared');
    }));

    socket.on('zone_move', scoped(({ campaign_id, zone }) => {
      io.to(campaign_id).emit('zone_moved', { zone });
    }));

    // ── HP token (MJ) ────────────────────────────────────────
    socket.on('token_hp', scoped(async ({ campaign_id, token_id, hp_current }, cid) => {
      try {
        const hp = await db.query(
          `UPDATE tokens SET hp_current=$1 FROM maps
           WHERE tokens.id=$2 AND tokens.map_id = maps.id AND maps.campaign_id = $3
           RETURNING tokens.visible, tokens.hp_current, tokens.hp_max,
             (SELECT c.user_id FROM characters c WHERE c.id = tokens.character_id) AS char_user_id,
             (SELECT c.hp_max  FROM characters c WHERE c.id = tokens.character_id) AS char_hp_max`,
          [hp_current, token_id, cid]);
        if (!hp.rows[0]) return;
        const tok = hp.rows[0];
        const pourMj = { token_id, hp_current: tok.hp_current };
        const { npc_mode } = await getHpDisplay(cid);
        await emitToken(cid, tok, 'token_hp_updated', pourMj, {
          pourJoueur: tok.char_user_id
            ? pourMj
            : { token_id, ...masquerPv(tok.hp_current, tok.hp_max ?? tok.char_hp_max, npc_mode) },
        });
      } catch (err) { console.error('[WS] token_hp error:', err); }
    }, { gmOnly: true }));

    // ── COMBAT : Démarrer (MJ envoie uniquement les ennemis) ──
    socket.on('combat_start', scoped(async ({ campaign_id, combatants }) => {
      if (!Array.isArray(combatants)) return;
      const sorted = combatants.filter(estObjet).sort((a, b) => b.initiative - a.initiative);
      const state = { combatants: sorted, current_turn: 0, round: 1 };
      await majCombat(campaign_id, state);

      // Récupérer les personnages de la campagne pour savoir qui doit lancer son initiative
      try {
        const chars = await db.query(
          `SELECT c.id, c.name, c.user_id, c.hp_current, c.hp_max, c.stats
           FROM characters c
           JOIN campaign_members cm ON cm.campaign_id = c.campaign_id AND cm.user_id = c.user_id
           WHERE c.campaign_id = $1`,
          [campaign_id]
        );
        io.to(campaign_id).emit('combat_roll_needed', { characters: chars.rows });
      } catch {}

      io.to(campaign_id).emit('message_received', {
        type: 'system', content: '⚔ Le combat commence ! Chaque joueur doit lancer son initiative.', created_at: new Date()
      });
    }, { gmOnly: true }));

    // ── COMBAT : Joueur soumet son initiative ─────────────
    socket.on('combat_roll_initiative', scoped(async ({ campaign_id, combatant }) => {
      if (!estObjet(combatant)) return;
      const state = partie.lire(campaign_id, 'combat');
      if (!state) return;
      // Seuls le jet et la couleur viennent du joueur : le reste est lu en base.
      const perso = (await db.query(
        'SELECT id, name, user_id, hp_current, hp_max FROM characters WHERE id = $1 AND campaign_id = $2',
        [combatant.char_id, campaign_id])).rows[0];
      if (!perso || (perso.user_id !== socket.user.id && socket.data?.role !== 'gm')) return;
      combatant = {
        id: String(combatant.id || perso.id).slice(0, 60),
        char_id: perso.id,
        name: perso.name,
        initiative: Math.max(-20, Math.min(60, Math.trunc(Number(combatant.initiative)) || 0)),
        hp: perso.hp_current ?? perso.hp_max,
        hp_max: perso.hp_max,
        color: /^(#[0-9a-f]{3,8}|hsl\([\d.,% ]+\))$/i.test(combatant.color) ? combatant.color : '#888',
        is_pc: true,
      };
      // Vérifier que ce perso n'est pas déjà dans la liste
      if (state.combatants.find(c => c.char_id === combatant.char_id)) return;
      insererCombattant(state, combatant);
      await majCombat(campaign_id, state);
      io.to(campaign_id).emit('message_received', {
        type: 'system',
        content: `🎲 ${combatant.name} — Initiative : ${combatant.initiative}`,
        created_at: new Date()
      });
    }));

    // ── COMBAT : Tour suivant ─────────────────────────────
    socket.on('combat_next', scoped(async ({ campaign_id }) => {
      const state = partie.lire(campaign_id, 'combat');
      if (!state?.combatants.length) return;
      state.current_turn++;
      if (state.current_turn >= state.combatants.length) {
        state.current_turn = 0;
        state.round++;
        io.to(campaign_id).emit('message_received', {
          type: 'system', content: `🔄 Round ${state.round}`, created_at: new Date()
        });
      }
      const cur = state.combatants[state.current_turn];
      await majCombat(campaign_id, state);
      io.to(campaign_id).emit('message_received', {
        type: 'system', content: `▶ Tour de ${cur.name}`, created_at: new Date()
      });
    }, { gmOnly: true }));

    // ── COMBAT : Tour précédent ───────────────────────────
    socket.on('combat_prev', scoped(async ({ campaign_id }) => {
      const state = partie.lire(campaign_id, 'combat');
      if (!state?.combatants.length) return;
      state.current_turn--;
      if (state.current_turn < 0) {
        state.current_turn = state.combatants.length - 1;
        state.round = Math.max(1, state.round - 1);
      }
      await majCombat(campaign_id, state);
    }, { gmOnly: true }));

    // ── COMBAT : Mise à jour HP ───────────────────────────
    socket.on('combat_hp', scoped(async ({ campaign_id, combatant_id, hp }, cid) => {
      const state = partie.lire(campaign_id, 'combat');
      if (!state) return;
      const c = state.combatants.find(c => c.id === combatant_id);
      if (!c) return;
      // Ownership : le MJ peut tout modifier, un joueur seulement les PV de son personnage
      if (socket.data?.role !== 'gm') {
        if (!c.char_id) return; // PNJ sans fiche → réservé au MJ
        try {
          const own = await db.query(
            'SELECT user_id FROM characters WHERE id = $1 AND campaign_id = $2',
            [c.char_id, cid]
          );
          if (!own.rows[0] || own.rows[0].user_id !== socket.user.id) return;
        } catch { return; }
      }
      c.hp = Math.max(0, Math.min(c.hp_max, hp));
      await majCombat(campaign_id, state);
      // Sync DB si c'est un vrai personnage
      if (c?.char_id) {
        db.query('UPDATE characters SET hp_current = $1 WHERE id = $2 AND campaign_id = $3', [c.hp, c.char_id, cid]).catch(() => {});
      }
    }));

    // ── COMBAT : Ajouter un combattant (mid-fight) ────────
    socket.on('combat_add', scoped(async ({ campaign_id, combatant }) => {
      if (!estObjet(combatant)) return;
      const state = partie.lire(campaign_id, 'combat');
      if (!state) return;
      insererCombattant(state, combatant);
      await majCombat(campaign_id, state);
    }, { gmOnly: true }));

    // ── COMBAT : Retirer un combattant ────────────────────
    socket.on('combat_remove', scoped(async ({ campaign_id, combatant_id }) => {
      const state = partie.lire(campaign_id, 'combat');
      if (!state) return;
      const idx = state.combatants.findIndex(c => c.id === combatant_id);
      if (idx >= 0) {
        state.combatants.splice(idx, 1);
        if (idx < state.current_turn) state.current_turn--; // le tour reste au même combattant
        if (state.current_turn >= state.combatants.length) state.current_turn = 0;
      }
      await majCombat(campaign_id, state);
    }, { gmOnly: true }));

    // ── COMBAT : Terminer ─────────────────────────────────
    socket.on('combat_end', scoped(({ campaign_id }) => {
      partie.ecrire(campaign_id, 'combat', null);
      io.to(campaign_id).emit('combat_ended');
      io.to(campaign_id).emit('message_received', {
        type: 'system', content: '🏳 Le combat est terminé.', created_at: new Date()
      });
    }, { gmOnly: true }));

    // ── MURS : Sauvegarder les segments de mur ────────────────────
    socket.on('walls_save', scoped(async ({ campaign_id, map_id, walls }, cid) => {
      try {
        await db.query('UPDATE maps SET walls = $1 WHERE id = $2 AND campaign_id = $3',
          [JSON.stringify(walls), map_id, cid]);
        io.to(campaign_id).emit('walls_updated', { map_id, walls });
      } catch (err) { console.error('[WS] walls_save error:', err); }
    }, { gmOnly: true }));

    // ── LUMIÈRES : rétrocompatibilité ────────────────────────────
    socket.on('lights_save', scoped(async ({ campaign_id, map_id, lights }, cid) => {
      try {
        await db.query('UPDATE maps SET lights = $1 WHERE id = $2 AND campaign_id = $3',
          [JSON.stringify(lights), map_id, cid]);
        io.to(campaign_id).emit('lights_updated', { map_id, lights });
      } catch (err) { console.error('[WS] lights_save error:', err); }
    }, { gmOnly: true }));

    // ── OBJETS : Sauvegarder les objets de la carte ───────────────
    socket.on('objects_save', scoped(async ({ campaign_id, map_id, objects }, cid) => {
      try {
        await db.query('UPDATE maps SET objects = $1 WHERE id = $2 AND campaign_id = $3',
          [JSON.stringify(objects), map_id, cid]);
        io.to(campaign_id).emit('objects_updated', { map_id, objects });
      } catch (err) { console.error('[WS] objects_save error:', err); }
    }, { gmOnly: true }));

    // ── VISION : Changer le mode ('all' | 'character' | 'none') ──
    socket.on('vision_mode_set', scoped(async ({ campaign_id, mode }, cid) => {
      const validModes = ['all', 'character', 'none'];
      if (!validModes.includes(mode)) return;
      await enregistrerReglage(cid, 'vision_mode', mode);
      io.to(campaign_id).emit('vision_mode', { mode });
    }, { gmOnly: true }));

    // ── VISION : Mettre à jour la vision d'un personnage ──────────
    socket.on('character_vision_set', scoped(async ({ campaign_id, char_id, vision_radius }, cid) => {
      try {
        await db.query('UPDATE characters SET vision_radius = $1 WHERE id = $2 AND campaign_id = $3',
          [vision_radius, char_id, cid]);
        // Mettre à jour les tokens qui utilisent ce personnage sur la carte active
        const activeMap = await db.query(
          'SELECT id FROM maps WHERE campaign_id = $1 AND is_active = TRUE LIMIT 1',
          [cid]
        );
        if (activeMap.rows[0]) {
          await db.query(
            'UPDATE tokens SET char_vision_radius_cache = $1 WHERE character_id = $2 AND map_id = $3',
            [vision_radius, char_id, activeMap.rows[0].id]
          ).catch(() => {}); // colonne cache optionnelle — ignore si inexistante
        }
        io.to(campaign_id).emit('character_vision_updated', { char_id, vision_radius });
      } catch (err) {
        console.error('[WS] character_vision_set error:', err);
      }
    }, { gmOnly: true }));

    // ── Montée de niveau (D&D 5e) ─────────────────────────────

    // ── Tables D&D 5e (12 classes officielles) ────────────────
    // Dés de vie par classe (français normalisé NFD → ASCII)
    const DND5E_HIT_DICE = {
      // d12
      'barbare': 12, 'barbarian': 12,
      // d10
      'guerrier': 10, 'fighter': 10,
      'paladin':  10,
      'rodeur':   10, 'ranger': 10,      // rôdeur → rodeur après NFD
      // d8
      'barde':      8, 'bard':    8,
      'clerc':      8, 'cleric':  8,
      'druide':     8, 'druid':   8,
      'moine':      8, 'monk':    8,
      'occultiste': 8, 'warlock': 8,
      'roublard':   8, 'rogue':   8,
      // d6
      'ensorceleur': 6, 'sorcerer': 6,
      'magicien':    6, 'wizard':   6,
    };

    // Emplacements de sorts — Full Casters
    // (Barde, Clerc, Druide, Ensorceleur, Magicien)
    const FULL_CASTER_SLOTS = [
      null,
      {1:2},                                          // niv 1
      {1:3},                                          // niv 2
      {1:4, 2:2},                                     // niv 3
      {1:4, 2:3},                                     // niv 4
      {1:4, 2:3, 3:2},                                // niv 5
      {1:4, 2:3, 3:3},                                // niv 6
      {1:4, 2:3, 3:3, 4:1},                           // niv 7
      {1:4, 2:3, 3:3, 4:2},                           // niv 8
      {1:4, 2:3, 3:3, 4:3, 5:1},                      // niv 9
      {1:4, 2:3, 3:3, 4:3, 5:2},                      // niv 10
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1},                 // niv 11
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1},                 // niv 12
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1, 7:1},            // niv 13
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1, 7:1},            // niv 14
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1, 7:1, 8:1},       // niv 15
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1, 7:1, 8:1},       // niv 16
      {1:4, 2:3, 3:3, 4:3, 5:2, 6:1, 7:1, 8:1, 9:1},  // niv 17
      {1:4, 2:3, 3:3, 4:3, 5:3, 6:1, 7:1, 8:1, 9:1},  // niv 18
      {1:4, 2:3, 3:3, 4:3, 5:3, 6:2, 7:1, 8:1, 9:1},  // niv 19
      {1:4, 2:3, 3:3, 4:3, 5:3, 6:2, 7:2, 8:1, 9:1},  // niv 20
    ];

    // Half Casters (Paladin, Rôdeur)
    const HALF_CASTER_SLOTS = [
      null,
      {},                         // niv 1 — aucun slot
      {1:2},                      // niv 2
      {1:3},                      // niv 3
      {1:3},                      // niv 4
      {1:4, 2:2},                 // niv 5
      {1:4, 2:2},                 // niv 6
      {1:4, 2:3},                 // niv 7
      {1:4, 2:3},                 // niv 8
      {1:4, 2:3, 3:2},            // niv 9
      {1:4, 2:3, 3:2},            // niv 10
      {1:4, 2:3, 3:3},            // niv 11
      {1:4, 2:3, 3:3},            // niv 12
      {1:4, 2:3, 3:3, 4:1},       // niv 13
      {1:4, 2:3, 3:3, 4:1},       // niv 14
      {1:4, 2:3, 3:3, 4:2},       // niv 15
      {1:4, 2:3, 3:3, 4:2},       // niv 16
      {1:4, 2:3, 3:3, 4:3, 5:1},  // niv 17
      {1:4, 2:3, 3:3, 4:3, 5:1},  // niv 18
      {1:4, 2:3, 3:3, 4:3, 5:2},  // niv 19
      {1:4, 2:3, 3:3, 4:3, 5:2},  // niv 20
    ];

    // Third Casters (Chevalier des Runes/Eldritch Knight, Archer Arcanique/Arcane Trickster)
    // Slots débloqués à partir du niv 3 de personnage
    const THIRD_CASTER_SLOTS = [
      null,
      {}, {},                       // niv 1-2
      {1:2},                        // niv 3
      {1:3},                        // niv 4
      {1:3},                        // niv 5
      {1:3},                        // niv 6
      {1:4, 2:2},                   // niv 7
      {1:4, 2:2},                   // niv 8
      {1:4, 2:2},                   // niv 9
      {1:4, 2:3},                   // niv 10
      {1:4, 2:3},                   // niv 11
      {1:4, 2:3},                   // niv 12
      {1:4, 2:3, 3:2},              // niv 13
      {1:4, 2:3, 3:2},              // niv 14
      {1:4, 2:3, 3:2},              // niv 15
      {1:4, 2:3, 3:3},              // niv 16
      {1:4, 2:3, 3:3},              // niv 17
      {1:4, 2:3, 3:3},              // niv 18
      {1:4, 2:3, 3:3, 4:1},         // niv 19
      {1:4, 2:3, 3:3, 4:1},         // niv 20
    ];

    // Occultiste — Magie des Pactes (récupération sur repos court)
    // { s: nombre de slots, l: niveau des slots }
    const WARLOCK_PACT = [
      null,
      {s:1, l:1}, {s:2, l:1},                       // niv 1-2
      {s:2, l:2}, {s:2, l:2},                        // niv 3-4
      {s:2, l:3}, {s:2, l:3},                        // niv 5-6
      {s:2, l:4}, {s:2, l:4},                        // niv 7-8
      {s:2, l:5}, {s:2, l:5},                        // niv 9-10
      {s:3, l:5}, {s:3, l:5}, {s:3, l:5}, {s:3, l:5}, // niv 11-14
      {s:3, l:5}, {s:3, l:5},                        // niv 15-16
      {s:4, l:5}, {s:4, l:5}, {s:4, l:5}, {s:4, l:5}, // niv 17-20
    ];

    // Norme ASCII pour comparaison de noms de classe/sous-classe
    function dnd5eNorm(s) {
      return (s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'');
    }

    // Type de lanceur selon classe ET sous-classe
    function dnd5eClassType(cls, subclass) {
      const c  = dnd5eNorm(cls);
      const sc = dnd5eNorm(subclass);
      // Full casters
      if (['barde','bard','clerc','cleric','druide','druid',
           'ensorceleur','sorcerer','magicien','wizard'].some(x => c.includes(x)))
        return 'full';
      // Half casters
      if (['paladin','rodeur','ranger'].some(x => c.includes(x)))
        return 'half';
      // Occultiste — Pact Magic
      if (['occultiste','warlock'].some(x => c.includes(x)))
        return 'warlock';
      // Tiers-lanceurs via sous-classe
      if (['chevalier des runes','eldritch knight',
           'archer arcanique','arcane trickster'].some(x => sc.includes(x)))
        return 'third';
      return 'none';
    }

    function dnd5eSpellSlots(cls, subclass, level) {
      const lvl  = Math.min(20, Math.max(1, level));
      const type = dnd5eClassType(cls, subclass);
      if (type === 'full')    return { ...(FULL_CASTER_SLOTS[lvl]  || {}) };
      if (type === 'half')    return { ...(HALF_CASTER_SLOTS[lvl]  || {}) };
      if (type === 'third')   return { ...(THIRD_CASTER_SLOTS[lvl] || {}) };
      if (type === 'warlock') {
        const w = WARLOCK_PACT[lvl];
        return w ? { [w.l]: w.s } : {};
      }
      return {};
    }

    function dnd5eHitDie(cls) {
      const c = dnd5eNorm(cls);
      for (const [k, v] of Object.entries(DND5E_HIT_DICE)) {
        if (c.includes(k)) return v;
      }
      return 8; // défaut
    }

    function dnd5eProfBonus(level) {
      return Math.ceil(level / 4) + 1;
    }

    function dnd5eConMod(stats) {
      return Math.floor(((stats?.con ?? 10) - 10) / 2);
    }

    // Calcule et retourne les PV gagnés côté serveur
    function dnd5eRollHp(cls, stats, method) {
      const hitDie = dnd5eHitDie(cls);
      const conmod = dnd5eConMod(stats);
      let base;
      if (method === 'roll') {
        base = Math.floor(Math.random() * hitDie) + 1;
      } else {
        base = Math.floor(hitDie / 2) + 1; // valeur moyenne officielle D&D 5e
      }
      return { roll: method === 'roll' ? base : null, gained: Math.max(1, base + conmod), hitDie, conmod };
    }

    // Capacités spéciales notables par niveau (pour message d'information)
    function dnd5eLevelNotes(cls, level) {
      const c = dnd5eNorm(cls);
      const notes = [];
      // ASI pour la plupart des classes (niveaux 4, 8, 12, 16, 19)
      const asiLevels = { default: [4,8,12,16,19], guerrier: [4,6,8,12,14,16,19], roublard: [4,8,10,12,16,19] };
      let asiList = asiLevels.default;
      if (c.includes('guerrier') || c.includes('fighter')) asiList = asiLevels.guerrier;
      if (c.includes('roublard') || c.includes('rogue'))   asiList = asiLevels.roublard;
      if (asiList.includes(level)) notes.push('Amélioration de Caractéristique (ASI) — à saisir manuellement dans la fiche');
      // Bonus de maîtrise
      const newProf = dnd5eProfBonus(level);
      const oldProf = dnd5eProfBonus(level - 1);
      if (newProf > oldProf) notes.push(`Bonus de maîtrise augmente : +${newProf}`);
      return notes;
    }

    // Joueur → demande montée de niveau (hp_method seulement, PAS de jet ici)
    socket.on('level_up_request', scoped(async ({ campaign_id, character_id, hp_method }) => {
      try {
        const m = await db.query(
          'SELECT role FROM campaign_members WHERE campaign_id=$1 AND user_id=$2',
          [campaign_id, socket.user.id]
        );
        if (!m.rows[0]) return;

        const charQ = await db.query(
          'SELECT id, name, class, subclass, level, stats, user_id FROM characters WHERE id=$1 AND campaign_id=$2',
          [character_id, campaign_id]
        );
        const char = charQ.rows[0];
        if (!char) return;
        if (char.user_id !== socket.user.id && m.rows[0].role !== 'gm') return;

        // Vérifie qu'il n'y a pas déjà une demande en attente
        const existing = await db.query(
          "SELECT id FROM level_up_requests WHERE character_id=$1 AND status='pending'",
          [character_id]
        );
        if (existing.rows.length > 0) {
          return socket.emit('level_up_error', { message: 'Une demande est déjà en attente pour ce personnage.' });
        }

        const method  = hp_method === 'roll' ? 'roll' : 'average';
        const hitDie  = dnd5eHitDie(char.class);
        const conmod  = dnd5eConMod(char.stats);
        const oldLvl  = char.level;
        if (oldLvl >= NIVEAU_MAX) {
          return socket.emit('level_up_error', { message: `${char.name} est déjà au niveau maximum (${NIVEAU_MAX}).` });
        }
        const newLvl  = oldLvl + 1;
        const avgHp   = Math.max(1, Math.floor(hitDie / 2) + 1 + conmod);

        // On stocke la méthode mais PAS le résultat — le jet se fait à l'approbation
        const req = await db.query(
          `INSERT INTO level_up_requests
             (campaign_id, character_id, requested_by, status, hp_method, old_level, new_level)
           VALUES ($1,$2,$3,'pending',$4,$5,$6) RETURNING *`,
          [campaign_id, character_id, socket.user.id, method, oldLvl, newLvl]
        );

        socket.emit('level_up_requested', { request_id: req.rows[0].id, character_name: char.name, new_level: newLvl });

        // Notifier tous les MJ de la campagne
        const sockets = await io.in(campaign_id).fetchSockets();
        for (const s of sockets) {
          if (s.data?.role === 'gm') {
            s.emit('level_up_pending', {
              request_id: req.rows[0].id,
              character_id,
              character_name: char.name,
              character_class: char.class,
              character_subclass: char.subclass,
              player: socket.user.username,
              old_level: oldLvl,
              new_level: newLvl,
              hp_method: method,
              hit_die: hitDie,
              con_mod: conmod,
              avg_hp: avgHp,
            });
          }
        }
      } catch (err) {
        console.error('[WS] level_up_request error:', err);
      }
    }));

    // MJ → liste des demandes en attente
    socket.on('level_up_requests_list', scoped(async ({ campaign_id }) => {
      try {
        const m = await db.query(
          'SELECT role FROM campaign_members WHERE campaign_id=$1 AND user_id=$2',
          [campaign_id, socket.user.id]
        );
        if (!m.rows[0] || m.rows[0].role !== 'gm') return;

        const rows = await db.query(
          `SELECT r.*,
                  c.name     AS character_name,
                  c.class    AS character_class,
                  c.subclass AS character_subclass,
                  c.race     AS character_race,
                  c.stats    AS character_stats,
                  u.username AS player_name
           FROM level_up_requests r
           JOIN characters c ON c.id = r.character_id
           JOIN users u      ON u.id = r.requested_by
           WHERE r.campaign_id=$1 AND r.status='pending'
           ORDER BY r.created_at`,
          [campaign_id]
        );
        // Enrichir avec hit_die et con_mod (calculés à la volée)
        const requests = rows.rows.map(r => {
          const hitDie = dnd5eHitDie(r.character_class);
          const conmod = dnd5eConMod(r.character_stats);
          const avg    = Math.max(1, Math.floor(hitDie / 2) + 1 + conmod);
          return { ...r, hit_die: hitDie, con_mod: conmod, avg_hp: avg };
        });
        socket.emit('level_up_requests_list', { requests });
      } catch (err) {
        console.error('[WS] level_up_requests_list error:', err);
      }
    }, { gmOnly: true }));

    // MJ → approuve ou refuse
    socket.on('level_up_resolve', scoped(async ({ campaign_id, request_id, approved, reject_reason }, cid) => {
      try {
        const m = await db.query(
          'SELECT role FROM campaign_members WHERE campaign_id=$1 AND user_id=$2',
          [campaign_id, socket.user.id]
        );
        if (!m.rows[0] || m.rows[0].role !== 'gm') return;

        const reqQ = await db.query(
          "SELECT * FROM level_up_requests WHERE id=$1 AND campaign_id=$2 AND status='pending'",
          [request_id, campaign_id]
        );
        if (!reqQ.rows[0]) return socket.emit('level_up_error', { message: 'Demande introuvable ou déjà traitée.' });
        const req = reqQ.rows[0];

        if (!approved) {
          await db.query(
            "UPDATE level_up_requests SET status='rejected', reject_reason=$1, resolved_at=NOW() WHERE id=$2",
            [reject_reason || null, request_id]
          );
          io.to(campaign_id).emit('level_up_resolved_broadcast', { request_id, approved: false, character_id: req.character_id, reject_reason: reject_reason || null });
          return;
        }

        // ── Approbation : on récupère le perso et on calcule MAINTENANT ──
        const charQ = await db.query('SELECT * FROM characters WHERE id=$1 AND campaign_id=$2', [req.character_id, cid]);
        const char = charQ.rows[0];
        if (!char) return;

        // Jet de dés côté serveur — résultat vierge de toute triche
        const { roll, gained: hpGained, hitDie, conmod } = dnd5eRollHp(char.class, char.stats, req.hp_method);

        const newLevel  = req.new_level;
        const newHpMax  = (char.hp_max || 10) + hpGained;
        const newHpCurr = (char.hp_current || 10) + hpGained;
        const newProf   = dnd5eProfBonus(newLevel);

        // Emplacements de sorts recalculés
        const newSlots = dnd5eSpellSlots(char.class, char.subclass, newLevel);
        const currentSpells    = normaliserSorts(char.spells);
        const currentSlotsUsed = currentSpells.slots_used || {};
        const newSlotsUsed     = {};
        for (const [lvl, max] of Object.entries(newSlots)) {
          newSlotsUsed[lvl] = Math.min(currentSlotsUsed[lvl] || 0, max);
        }
        const updatedSpells = { ...currentSpells, slots: newSlots, slots_used: newSlotsUsed };

        await db.query(
          `UPDATE characters SET level=$1, hp_max=$2, hp_current=$3, proficiency_bonus=$4, spells=$5 WHERE id=$6 AND campaign_id=$7`,
          [newLevel, newHpMax, newHpCurr, newProf, JSON.stringify(updatedSpells), char.id, cid]
        );
        await db.query(
          "UPDATE level_up_requests SET status='approved', hp_roll=$1, hp_gained=$2, resolved_at=NOW() WHERE id=$3",
          [roll, hpGained, request_id]
        );

        const notes = dnd5eLevelNotes(char.class, newLevel);

        io.to(campaign_id).emit('level_up_resolved_broadcast', {
          request_id,
          approved: true,
          character_id:   char.id,
          character_name: char.name,
          new_level:      newLevel,
          hp_method:      req.hp_method,
          hp_roll:        roll,
          hp_gained:      hpGained,
          hit_die:        hitDie,
          con_mod:        conmod,
          new_hp_max:     newHpMax,
          new_prof:       newProf,
          new_slots:      newSlots,
          notes,
          updated_char: { ...char, level: newLevel, hp_max: newHpMax, hp_current: newHpCurr, proficiency_bonus: newProf, spells: updatedSpells },
        });
      } catch (err) {
        console.error('[WS] level_up_resolve error:', err);
      }
    }, { gmOnly: true }));

    // ── Déconnexion ───────────────────────────────────────
    socket.on('disconnect', () => {
      if (socket.campaignId) {
        socket.to(socket.campaignId).emit('user_left', { id: socket.user.id, username: socket.user.username });
      }
      console.log(`[WS] Déconnecté : ${socket.user.username}`);
    });
  });
};

// ── Utilitaire dés ────────────────────────────────────────────
// Limites anti-DoS : 100 dés max, 1000 faces max par lancer
const MAX_DICE  = 100;
const MAX_FACES = 1000;

function rollDice(diceExpr, modifier) {
  // Supporte "2d6", "d20", "4d6"
  const m = diceExpr.toLowerCase().match(/^(\d*)d(\d+)$/);
  if (!m) return { invalid: true };
  let count = parseInt(m[1] || '1', 10);
  let faces = parseInt(m[2], 10);
  if (count < 1 || faces < 2) return { invalid: true };
  if (count > MAX_DICE)  count  = MAX_DICE;
  if (faces > MAX_FACES) faces  = MAX_FACES;
  const rolls = Array.from({ length: count }, () => Math.floor(Math.random() * faces) + 1);
  const total = rolls.reduce((a, b) => a + b, 0) + modifier;
  return { rolls, total };
}
