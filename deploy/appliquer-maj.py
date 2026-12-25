#!/usr/bin/env python3
"""Sodales — applique la mise à jour demandée depuis l'administration (côté serveur, root).

Lancé chaque minute par sodales-maj.timer. Le conteneur ne peut que déposer
`demande/demande.json` ; son contenu n'est pas digne de confiance : format, sens
(plus récente, ou exactement la version précédente) et existence du tag sont revérifiés.
Rien n'est jamais écrit dans `demande/` : un lien symbolique y ferait écrire root ailleurs.

  1. sauvegarde de la base ;
  2. installation de la version (update.sh --version X) ;
  3. attente de l'API dans cette version ; sinon retour à la version d'avant.

Les migrations n'enlèvent rien : une version précédente fonctionne sur une base plus récente.

Installation particulière : /etc/sodales-maj.conf
    SODALES_MAJ_DIR=/chemin/maj          dossier contenant demande/ et etat/
    SODALES_MAJ_COMMANDE=/chemin/script  appelé avec la version ; fait sauvegarde et installation
    SODALES_MAJ_URL=https://mon.site     pour lire la version en service
"""
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

APP = Path(__file__).resolve().parent.parent
MAJ = Path(os.environ.get("SODALES_MAJ_DIR") or APP / "data" / "maj")
COMMANDE = os.environ.get("SODALES_MAJ_COMMANDE", "")
URL = os.environ.get("SODALES_MAJ_URL", "").rstrip("/")
ATTENTE_S = int(os.environ.get("SODALES_MAJ_ATTENTE_S") or 120)
DEMANDE = MAJ / "demande" / "demande.json"
ETAT = MAJ / "etat" / "applicateur.json"
JOURNAL = MAJ / "etat" / "maj.log"
FORMAT = re.compile(r"\d{4}\.\d{2}\.\d{3}(-c\d+)?", re.ASCII)
LIBRE_MIN_GO = 1.5


def journal(texte):
    with JOURNAL.open("a", encoding="utf-8") as f:
        f.write(f"[{time.strftime('%F %T')}] {texte}\n")
    print(texte, flush=True)


def lire_etat():
    try:
        return json.loads(ETAT.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def noter(**champs):
    etat = {**lire_etat(), "vu": time.time(), **champs}
    tmp = ETAT.with_suffix(".tmp")
    tmp.write_text(json.dumps(etat, ensure_ascii=False), encoding="utf-8")
    os.chmod(tmp, 0o644)
    tmp.replace(ETAT)


def prendre_demande():
    """Lit puis retire la demande (fichier ordinaire, sans suivre de lien). None s'il n'y en a pas."""
    try:
        fd = os.open(DEMANDE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        os.unlink(DEMANDE)
        return {}
    with os.fdopen(fd, "rb") as f:
        texte = f.read(4096) if stat.S_ISREG(os.fstat(fd).st_mode) else b""
    os.unlink(DEMANDE)
    try:
        d = json.loads(texte)
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}


def lancer(cmd, **env):
    """Exécute dans le dossier de l'application ; la sortie va au journal."""
    journal("exécute : " + " ".join(cmd))
    with JOURNAL.open("ab") as f:
        code = subprocess.run(cmd, cwd=APP, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT,
                              env={**ENV, **env}).returncode
    if code:
        raise RuntimeError(f"{Path(cmd[1] if cmd[0] == 'bash' else cmd[0]).name} a échoué (code {code})")


def lire_env():
    """Variables utiles du .env (écrit par install.sh : CLE='valeur')."""
    out = {}
    try:
        for ligne in (APP / ".env").read_text(encoding="utf-8").splitlines():
            k, egal, v = ligne.partition("=")
            if egal and not k.startswith("#"):
                out[k.strip()] = v.strip().strip("'\"")
    except OSError:
        pass
    return out


def version_en_service():
    try:
        if URL:
            with urllib.request.urlopen(f"{URL}/rpg/api/version", timeout=10) as r:
                texte = r.read(200)
        else:
            port = lire_env().get("RPG_PORT") or "8007"
            texte = subprocess.run(["docker", "compose", "exec", "-T", "rpg", "wget", "-qO-",
                                    f"http://localhost:{port}/rpg/api/version"],
                                   cwd=APP, env=ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=20).stdout
        v = json.loads(texte)["version"]
        return v if FORMAT.fullmatch(v) else ""
    except Exception:  # noqa: BLE001 — pas de réponse exploitable = pas de version
        return ""


def attendre(version):
    fin = time.time() + ATTENTE_S
    while version_en_service() != version:
        if time.time() > fin:
            raise RuntimeError(f"le site ne répond pas en {version}")
        time.sleep(3)


def installer(version):
    if COMMANDE:
        lancer([COMMANDE, version])
    else:
        lancer(["bash", "update.sh", "--version", version])
    attendre(version)


def sauvegarder():
    libre = shutil.disk_usage(APP).free / 1024 ** 3
    if libre < LIBRE_MIN_GO:
        raise RuntimeError(f"espace disque insuffisant ({libre:.1f} Go libres, {LIBRE_MIN_GO} nécessaires)")
    lancer(["bash", "backup.sh", "--base-seule"], BACKUP_DIR=str(APP / "backups-maj"),
           DATABASE_URL=lire_env().get("DATABASE_URL", ""))
    return max((APP / "backups-maj").iterdir(), key=lambda p: p.name).name


def cle(v):
    base, _, c = v.partition("-c")
    return [int(x) for x in base.split(".")] + [int(c or 0)]


def main():
    demande = prendre_demande()
    if demande is None:
        # « en cours » sans processus : le serveur a été arrêté pendant l'opération.
        coupe = {"en_cours": "", "resultat": "opération interrompue", "le": time.time()} if lire_etat().get("en_cours") else {}
        noter(**coupe)
        return 0
    action, version = demande.get("action"), str(demande.get("version") or "")
    avant = version_en_service()
    precedente = lire_etat().get("precedente", "")
    refus = ("demande illisible" if action not in ("installer", "revenir") or not FORMAT.fullmatch(version)
             else "version en service inconnue" if not avant
             else f"{version} n'est pas plus récente que {avant}" if action == "installer" and cle(version) <= cle(avant)
             else f"{version} n'est pas la version précédente" if action == "revenir" and version != precedente else "")
    if refus:
        journal(f"refusé : {refus}")
        noter(resultat=f"refusé : {refus}", le=time.time())
        return 1

    journal(f"{action} {version} (en service : {avant}), demandé par {str(demande.get('par'))[:60]!r}")
    noter(en_cours=version)
    sauvegarde = ""
    try:
        if not COMMANDE:
            sauvegarde = sauvegarder()
        installer(version)
    except Exception as exc:  # noqa: BLE001 — tout échec mène au retour arrière
        resultat = f"échec : {exc}"
        journal(resultat)
        deplace = not COMMANDE and (APP / "VERSION").read_text(encoding="utf-8").strip() != avant
        if deplace or version_en_service() != avant:
            try:
                installer(avant)
                resultat += f" — {avant} remise en service"
            except Exception as exc2:  # noqa: BLE001
                resultat += f" — RETOUR À {avant} IMPOSSIBLE : {exc2}"
            journal(resultat)
        # echec : l'installation automatique ne retente pas cette version en boucle
        noter(en_cours="", resultat=resultat, le=time.time(), sauvegarde=sauvegarde, echec=version)
        return 1
    journal(f"{version} en service")
    noter(en_cours="", resultat=f"{version} installée", le=time.time(), sauvegarde=sauvegarde, precedente=avant, echec="")
    return 0


if __name__ == "__main__":
    os.umask(0o022)
    ETAT.parent.mkdir(parents=True, exist_ok=True)
    # Lancé par systemd, git refuserait un dépôt appartenant à un autre utilisateur que root.
    gitconfig = MAJ / "etat" / "gitconfig"
    gitconfig.write_text(f'[safe]\n\tdirectory = "{APP}"\n', encoding="utf-8")
    ENV = {**os.environ, "HOME": os.environ.get("HOME") or "/root", "GIT_CONFIG_GLOBAL": str(gitconfig)}
    sys.exit(main())
