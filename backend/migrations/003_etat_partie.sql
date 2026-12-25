-- État de la partie en cours (combat, cibles, météo, nuit) : gardé seulement
-- en mémoire, il disparaissait à chaque redémarrage du serveur.
CREATE TABLE IF NOT EXISTS campaign_live_state (
  campaign_id  UUID PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
  state        JSONB NOT NULL DEFAULT '{}',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
