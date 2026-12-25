-- Réparation de données abîmées par d'anciens bugs (corrigés en 2026.12.002).

-- 1. Campagnes sans MJ : un transfert de propriété laissait le nouveau
--    propriétaire simple joueur. Le propriétaire redevient MJ.
UPDATE campaign_members cm SET role = 'gm'
FROM campaigns c
WHERE c.id = cm.campaign_id AND c.owner_id = cm.user_id AND cm.role <> 'gm'
  AND NOT EXISTS (SELECT 1 FROM campaign_members x WHERE x.campaign_id = c.id AND x.role = 'gm');

-- 2. Sorts : une montée de niveau transformait la liste en clés « 0 », « 1 »…
UPDATE characters ch SET spells =
  (ch.spells - ARRAY(SELECT k FROM jsonb_object_keys(ch.spells) k WHERE k ~ '^[0-9]+$'))
  || jsonb_build_object('list', (
       SELECT jsonb_agg(CASE WHEN jsonb_typeof(e.value) = 'string'
                             THEN jsonb_build_object(
                                  'name',  regexp_replace(e.value #>> '{}', '\s*\((niv\.?\s*\d+|cantrip)\)$', '', 'i'),
                                  'level', COALESCE(substring(e.value #>> '{}' from '\(niv\.?\s*(\d+)\)$')::int, 0))
                             ELSE e.value END
                        ORDER BY e.key::int)
       FROM jsonb_each(ch.spells) e WHERE e.key ~ '^[0-9]+$'))
WHERE CASE WHEN jsonb_typeof(ch.spells) = 'object'
           THEN NOT ch.spells ? 'list'
                AND EXISTS (SELECT 1 FROM jsonb_object_keys(ch.spells) k WHERE k ~ '^[0-9]+$')
           ELSE FALSE END;
