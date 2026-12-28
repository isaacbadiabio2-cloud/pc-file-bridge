#!/usr/bin/env python3
"""
File Bridge - un mini serveur de transfert de fichiers, sans aucune bibliothèque externe.

Lancer :  python server.py
Puis ouvrir sur le PC ET sur le téléphone l'adresse affichée dans le terminal.

Ce que fait ce fichier :
  1. Il sert l'application web (index.html, style.css, app.js, bluetooth-spp.js).
  2. Il propose une petite API pour envoyer un fichier par "morceaux" (chunks).
  3. Il enregistre les fichiers dans ./received/ SANS jamais écraser un fichier existant.

Pourquoi découper en morceaux ?
  Envoyer un fichier de 100 Mo d'un seul coup peut échouer sur le Wi-Fi du téléphone
  et consommer beaucoup de mémoire. Des morceaux de 512 Ko rendent l'envoi fiable,
  reprenable et économe en mémoire.
"""

import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

# ---------------------------------------------------------------------------
# Réglages (tous modifiables avec des options en ligne de commande)
# ---------------------------------------------------------------------------
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
CHUNK_SIZE = 512 * 1024             # 512 Ko par morceau
MIN_CHUNK_SIZE = 16 * 1024
MAX_CHUNK_SIZE = 1024 * 1024        # on n'accepte jamais un morceau > 1 Mo
MAX_FILE_SIZE = 0                   # 0 = aucune limite de taille (espace disque uniquement)
CODE_TTL_SECONDS = 24 * 60 * 60     # le code d'accès expire après 24 heures
SESSION_TTL_SECONDS = 10 * 60       # un envoi abandonné expire après 10 minutes
CLEANUP_INTERVAL_SECONDS = 30

# Liste blanche : seules ces adresses peuvent être servies (bloque "../" etc.).
STATIC_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/style.css": "style.css",
    "/app.js": "app.js",
    "/bluetooth-spp.js": "bluetooth-spp.js",
}

# État global partagé par tous les threads HTTP.
STATE_LOCK = threading.Lock()
SESSIONS = {}          # identifiant d'envoi -> objet UploadSession
CONFIG = {}            # rempli dans main()


class ApiError(Exception):
    """Erreur attendue, que l'on peut expliquer proprement au navigateur."""

    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.payload = {"error": message}
        self.payload.update(extra)


class UploadSession:
    """Représente un fichier en cours de transfert."""

    def __init__(self, upload_id, filename, size, chunk_size, dest_dir):
        self.id = upload_id
        self.filename = filename
        self.size = size
        self.chunk_size = chunk_size
        self.dest_dir = dest_dir
        # Un fichier temporaire caché ".part", dans le même dossier que le
        # fichier final : la fin du transfert est alors un renommage instantané.
        self.part_path = os.path.join(dest_dir, "." + upload_id + ".part")
        self.file = open(self.part_path, "w+b")
        self.lock = threading.Lock()
        self.digest = hashlib.sha256()
        self.received = 0
        self.last_activity = time.time()
        self.closed = False

    def close(self, delete_part=True):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            try:
                self.file.close()
            except OSError:
                pass
            if delete_part:
                try:
                    os.remove(self.part_path)
                except OSError:
                    pass


def safe_filename(raw_name):
    """Nettoie un nom de fichier venant du navigateur (jamais fiable).

    Un nom peut contenir "../", des slashs, des caractères de contrôle ou être vide.
    On ne garde que le dernier morceau du chemin et des caractères sans danger.
    """
    if not isinstance(raw_name, str):
        raise ApiError(400, "Nom de fichier manquant.")

    # Les séparateurs Windows "\" et Unix "/" sont tous deux traités.
    name = raw_name.replace("\\", "/").split("/")[-1].strip()
    # On supprime les caractères de contrôle et ceux interdits dans les chemins.
    name = "".join(ch for ch in name if ord(ch) >= 32 and ch not in '<>:"/\\|?*')
    name = re.sub(r"\s+", " ", name).strip(" .")
    # On bloque les fichiers cachés (.bashrc) et les noms réservés Windows.
    if not name or name.startswith("."):
        raise ApiError(400, "Ce nom de fichier n'est pas autorisé.")
    stem, dot, ext = name.rpartition(".")
    reserved = {"CON", "PRN", "AUX", "NUL", "COM1", "COM2", "LPT1", "LPT2"}
    if dot and stem.upper() in reserved:
        name = "_" + stem + "." + ext
    elif not dot and name.upper() in reserved:
        name = "_" + name
    # On limite la longueur pour ne jamais dépasser la limite du système.
    if len(name) > 120:
        if dot and len(ext) <= 20:
            name = name[: 120 - len(ext) - 1] + "." + ext
        else:
            name = name[:120]
    return name


def unique_destination(dest_dir, filename):
    """Choisit un nom libre pour NE JAMAIS écraser un fichier existant.

    "photo.jpg" -> "photo_1.jpg" -> "photo_2.jpg" ...
    À appeler en détenant STATE_LOCK.
    """
    candidate = os.path.join(dest_dir, filename)
    if not os.path.exists(candidate):
        return candidate
    stem, dot, ext = filename.rpartition(".")
    if not dot:
        stem, ext = filename, ""
    counter = 1
    while True:
        suffix = ("." + ext) if ext else ""
        candidate = os.path.join(dest_dir, f"{stem}_{counter}{suffix}")
        if not os.path.exists(candidate):
            return candidate
        counter += 1


def get_local_ips():
    """Cherche les adresses IP locales du PC pour les afficher au démarrage."""
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))  # aucun paquet n'est réellement envoyé
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


def cleanup_stale():
    """Supprime les envois abandonnés (onglet fermé, téléphone déconnecté...)."""
    now = time.time()
    with STATE_LOCK:
        for upload_id in list(SESSIONS):
            session = SESSIONS[upload_id]
            if now - session.last_activity > SESSION_TTL_SECONDS:
                print(f"[nettoyage] Envoi expiré : {upload_id} ({session.filename})")
                session.close(delete_part=True)
                del SESSIONS[upload_id]
        # On supprime aussi les fichiers .part orphelins d'un précédent lancement.
        dest_dir = CONFIG["dest_dir"]
        if os.path.isdir(dest_dir):
            for entry in os.listdir(dest_dir):
                if entry.startswith(".") and entry.endswith(".part"):
                    path = os.path.join(dest_dir, entry)
                    try:
                        if now - os.path.getmtime(path) > SESSION_TTL_SECONDS:
                            os.remove(path)
                            print(f"[nettoyage] Fichier temporaire supprimé : {entry}")
                    except OSError:
                        pass


def cleanup_loop():
    while True:
        time.sleep(CLEANUP_INTERVAL_SECONDS)
        try:
            cleanup_stale()
        except Exception as exc:  # le thread ne doit jamais s'arrêter
            print(f"[nettoyage] Erreur inattendue : {exc}", file=sys.stderr)


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "FileBridge/1.0"

    def setup(self):
        super().setup()
        # Évite qu'une connexion à moitié ouverte bloque un thread indéfiniment.
        self.connection.settimeout(60)

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            # Le téléphone a mis en pause ou fermé l'onglet : pas de traceback.
            self.close_connection = True

    def log_message(self, fmt, *args):
        # On masque les sondes automatiques de l'environnement de développement
        # (/health, /v1/models) pour ne pas remplir le terminal de faux 404.
        message = fmt % args
        if "/v1/models" in message or '"GET /health' in message:
            return
        print(f"[{self.address_string()}] {message}")

    # ---------------------- petites fonctions de réponse ----------------------
    def send_bytes(self, status, body, content_type, extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # le navigateur a fermé l'onglet pendant le téléchargement

    def send_json(self, status, payload, extra_headers=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_bytes(status, body, "application/json; charset=utf-8", extra_headers)

    def handle_api(self, func):
        """Exécute une route API et transforme ApiError en réponse JSON propre."""
        try:
            func()
        except ApiError as err:
            self.send_json(err.status, err.payload)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            pass  # l'utilisateur a annulé ou fermé son navigateur
        except Exception as exc:
            print(f"[erreur] {type(exc).__name__} : {exc}", file=sys.stderr)
            self.send_json(500, {"error": "Erreur inattendue du serveur."})

    def read_json_body(self, max_bytes=64 * 1024):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ApiError(400, "Content-Length invalide.")
        if length < 0 or length > max_bytes:
            raise ApiError(413, "Requête trop volumineuse.")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "Le corps de la requête n'est pas du JSON valide.")

    def require_token(self):
        """Vérifie le code PIN (protection contre les autres appareils du Wi-Fi)."""
        expected = CONFIG.get("pin")
        if not expected:
            return
        if time.time() >= CONFIG.get("pin_expires_at", 0):
            raise ApiError(
                401,
                "Code d'accès expiré. Redémarrez server.py pour générer un nouveau code.",
                codeExpired=True,
            )
        provided = self.headers.get("X-Bridge-Token", "")
        if not hmac.compare_digest(provided, expected):
            raise ApiError(401, "Mauvais PIN. Vérifiez le code affiché dans le terminal.")

    def get_session(self, upload_id):
        with STATE_LOCK:
            session = SESSIONS.get(upload_id)
        if session is None or session.closed:
            raise ApiError(404, "Session introuvable (elle a peut-être expiré). "
                                "Cliquez sur « Reprendre » pour recommencer.")
        return session

    # --------------------------- routes GET ---------------------------
    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            self.send_json(200, {"ok": True})
        elif path == "/api/info":
            self.handle_api(self.api_info)
        elif path in ("/api/status", "/api/upload/status"):
            self.handle_api(self.api_status)
        elif path == "/api/received":
            self.handle_api(self.api_received_list)
        elif path == "/api/download":
            self.handle_api(self.api_download)
        elif path in STATIC_FILES:
            self.serve_static(STATIC_FILES[path])
        else:
            self.send_json(404, {"error": "Introuvable."})

    def serve_static(self, filename):
        full_path = os.path.join(ROOT_DIR, filename)
        try:
            with open(full_path, "rb") as f:
                body = f.read()
        except OSError:
            self.send_json(404, {"error": "Fichier manquant."})
            return
        mime = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
        }[os.path.splitext(filename)[1]]
        self.send_bytes(200, body, mime)

    def api_info(self):
        """Donne au navigateur les règles et l'adresse du serveur."""
        self.send_json(200, {
            "name": "File Bridge",
            "pinRequired": bool(CONFIG.get("pin")),
            "maxFileSize": CONFIG["max_file_size"],
            "chunkSize": CHUNK_SIZE,
            "sessionTtlSeconds": SESSION_TTL_SECONDS,
            "pinExpiresAt": CONFIG.get("pin_expires_at", 0),
            "pinTtlSeconds": CODE_TTL_SECONDS,
            "serverIps": get_local_ips(),
            "port": CONFIG["port"],
        })

    def api_status(self):
        """Utilisé par le bouton « Reprendre » pour savoir où le serveur en est."""
        query = parse_qs(urlparse(self.path).query)
        upload_id = query.get("uploadId", [None])[0]
        if upload_id:
            session = self.get_session(upload_id)
            with session.lock:
                self.send_json(200, {
                    "uploadId": session.id,
                    "filename": session.filename,
                    "received": session.received,
                    "total": session.size,
                    "chunkSize": session.chunk_size,
                })
            return
        with STATE_LOCK:
            self.send_json(200, {
                "activeUploads": len(SESSIONS),
                "sessions": [
                    {"filename": s.filename, "received": s.received, "total": s.size}
                    for s in SESSIONS.values()
                ],
            })

    def safe_received_path(self, raw_name):
        """Vérifie qu'un nom désigne bien un fichier existant du dossier reçu."""
        name = safe_filename(raw_name)
        dest_dir = CONFIG["dest_dir"]
        full = os.path.realpath(os.path.join(dest_dir, name))
        if os.path.dirname(full) != os.path.realpath(dest_dir):
            raise ApiError(400, "Chemin refusé.")
        if not os.path.isfile(full):
            raise ApiError(404, "Fichier introuvable.")
        return name, full

    def api_received_list(self):
        """Liste les fichiers déjà reçus (pour l'onglet « Fichiers reçus »)."""
        self.require_token()
        dest_dir = CONFIG["dest_dir"]
        files = []
        if os.path.isdir(dest_dir):
            for name in os.listdir(dest_dir):
                if name.startswith("."):
                    continue  # on cache les fichiers temporaires .part
                full = os.path.join(dest_dir, name)
                if os.path.isfile(full) and not os.path.islink(full):
                    st = os.stat(full)
                    files.append({"name": name, "size": st.st_size,
                                  "modified": int(st.st_mtime)})
        files.sort(key=lambda f: f["modified"], reverse=True)
        self.send_json(200, {"files": files})

    def api_download(self):
        """Télécharge un fichier reçu sur un autre appareil."""
        self.require_token()
        name = parse_qs(urlparse(self.path).query).get("name", [""])[0]
        _, full = self.safe_received_path(name)
        with open(full, "rb") as f:
            body = f.read()
        self.send_bytes(200, body, "application/octet-stream", {
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name),
        })

    # --------------------------- routes POST ---------------------------
    def check_origin(self):
        """Bloque les requêtes POST venant d'un autre site web (protection CSRF)."""
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "")
            if urlparse(origin).netloc != host:
                raise ApiError(403, "Origine refusée : utilisez la page File Bridge.")

    def do_POST(self):
        path = urlparse(self.path).path
        routes = {
            "/api/verify": self.api_verify,
            "/api/settings": self.api_settings,
            "/api/cleanup": self.api_cleanup,
            "/api/upload/start": self.api_start,
            "/api/upload/chunk": self.api_chunk,
            "/api/upload/finish": self.api_finish,
            "/api/upload/cancel": self.api_cancel,
        }
        handler = routes.get(path)
        if handler is None:
            self.send_json(404, {"error": "Introuvable."})
            return
        self.handle_api(lambda: (self.check_origin(), handler()))

    def api_verify(self):
        """Vérifie que le PIN saisi est le bon (bouton « Tester »)."""
        self.require_token()
        self.send_json(200, {"ok": True})

    def api_settings(self):
        """Change le PIN à chaud depuis l'onglet Paramètres."""
        self.require_token()
        data = self.read_json_body()
        new_pin = str(data.get("pin", "")).strip()
        if not re.fullmatch(r"\d{4,12}", new_pin):
            raise ApiError(400, "Le PIN doit contenir entre 4 et 12 chiffres.")
        CONFIG["pin"] = new_pin
        CONFIG["pin_expires_at"] = time.time() + CODE_TTL_SECONDS
        print(f"[paramètres] Nouveau PIN : {new_pin}")
        self.send_json(200, {
            "ok": True,
            "pin": new_pin,
            "pinExpiresAt": CONFIG["pin_expires_at"],
        })

    def api_cleanup(self):
        """Supprime manuellement les sessions expirées / fichiers .part orphelins."""
        self.require_token()
        cleanup_stale()
        with STATE_LOCK:
            count = len(SESSIONS)
        self.send_json(200, {"activeUploads": count})

    def api_start(self):
        self.require_token()
        data = self.read_json_body()
        filename = safe_filename(data.get("name"))
        try:
            size = int(data.get("size", -1))
            chunk_size = int(data.get("chunkSize", CHUNK_SIZE))
        except (TypeError, ValueError):
            raise ApiError(400, "Taille ou taille de morceau invalide.")
        if size <= 0:
            raise ApiError(400, "Les fichiers vides ne peuvent pas être envoyés.")
        if CONFIG["max_file_size"] and size > CONFIG["max_file_size"]:
            raise ApiError(413, f"Fichier trop volumineux (limite : "
                                f"{CONFIG['max_file_size'] // (1024 * 1024)} Mo).")
        chunk_size = max(MIN_CHUNK_SIZE, min(chunk_size, MAX_CHUNK_SIZE))

        upload_id = uuid.uuid4().hex
        session = UploadSession(upload_id, filename, size, chunk_size,
                                CONFIG["dest_dir"])
        with STATE_LOCK:
            SESSIONS[upload_id] = session
        self.send_json(200, {
            "uploadId": upload_id,
            "filename": filename,
            "chunkSize": chunk_size,
            "received": 0,
            "total": size,
        })

    def api_chunk(self):
        self.require_token()
        upload_id = self.headers.get("X-Upload-Id", "")
        try:
            index = int(self.headers.get("X-Chunk-Index", "-1"))
        except ValueError:
            raise ApiError(400, "Index de morceau invalide.")
        session = self.get_session(upload_id)

        try:
            length = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            raise ApiError(400, "Content-Length invalide.")
        if length < 0 or length > MAX_CHUNK_SIZE + 1024:
            raise ApiError(413, "Morceau trop volumineux.")

        # On lit les octets AVANT de prendre le verrou, pour ne pas bloquer
        # les autres envois pendant que le téléphone termine d'envoyer ce morceau.
        body = self.rfile.read(length)
        if len(body) != length:
            raise ApiError(408, "Morceau incomplet (connexion interrompue).")

        with session.lock:
            expected_offset = index * session.chunk_size
            if expected_offset != session.received:
                # Le navigateur a renvoyé un ancien morceau : on lui dit
                # exactement où le serveur en est pour qu'il se resynchronise.
                raise ApiError(409, "Morceau dans le mauvais ordre.",
                               received=session.received,
                               expectedIndex=session.received // session.chunk_size)
            if session.received + len(body) > session.size:
                raise ApiError(400, "Le morceau dépasse la taille annoncée.")
            if not body:
                raise ApiError(400, "Morceau vide.")

            session.file.seek(expected_offset)
            session.file.write(body)
            session.file.flush()
            session.digest.update(body)
            session.received += len(body)
            session.last_activity = time.time()
            self.send_json(200, {
                "received": session.received,
                "total": session.size,
                "nextIndex": session.received // session.chunk_size,
            })

    def api_finish(self):
        self.require_token()
        data = self.read_json_body()
        session = self.get_session(data.get("uploadId", ""))

        with STATE_LOCK:
            with session.lock:
                if session.received != session.size:
                    raise ApiError(409, "Envoi incomplet.",
                                   received=session.received, total=session.size)
                try:
                    session.file.flush()
                    os.fsync(session.file.fileno())
                except OSError as exc:
                    raise ApiError(500, f"Impossible de finaliser le fichier : {exc}")

                digest = session.digest.hexdigest()
                expected_hash = data.get("sha256")
                # Si le navigateur a envoyé une empreinte, on vérifie que
                # tous les octets sont bien arrivés intactement AVANT de
                # fermer la session (ainsi il reste possible de nettoyer).
                if expected_hash and not hmac.compare_digest(str(expected_hash).lower(), digest):
                    raise ApiError(422, "Le contenu ne correspond pas à l'empreinte. "
                                        "Le fichier n'a pas été enregistré ; renvoyez-le.",
                                   sha256=digest)

                try:
                    session.file.close()
                    session.closed = True
                    # On revérifie les collisions sous le verrou global, puis
                    # on renomme le fichier temporaire en fichier définitif.
                    dest = unique_destination(session.dest_dir, session.filename)
                    os.replace(session.part_path, dest)
                except OSError as exc:
                    raise ApiError(500, f"Impossible d'enregistrer le fichier : {exc}")
                del SESSIONS[session.id]

        print(f"[enregistré] {os.path.basename(dest)} ({session.size} octets)")
        self.send_json(200, {
            "filename": os.path.basename(dest),
            "size": session.size,
            "sha256": digest,
        })

    def api_cancel(self):
        self.require_token()
        data = self.read_json_body()
        upload_id = data.get("uploadId", "")
        with STATE_LOCK:
            session = SESSIONS.pop(upload_id, None)
        if session:
            session.close(delete_part=True)
        self.send_json(200, {"cancelled": True})

    def do_DELETE(self):
        path = urlparse(self.path).path
        if path != "/api/received":
            self.send_json(404, {"error": "Introuvable."})
            return

        def action():
            self.check_origin()
            self.require_token()
            name = parse_qs(urlparse(self.path).query).get("name", [""])[0]
            _, full = self.safe_received_path(name)
            os.remove(full)
            print(f"[supprimé] {name}")
            self.send_json(200, {"deleted": name})

        self.handle_api(action)


def main():
    parser = argparse.ArgumentParser(description="Serveur de transfert File Bridge")
    parser.add_argument("--port", type=int, default=8000,
                        help="Port d'écoute (défaut : 8000)")
    parser.add_argument("--bind", default="0.0.0.0",
                        help="Interface réseau (défaut : 0.0.0.0 = accessible depuis le téléphone)")
    parser.add_argument("--pin", default=None,
                        help="Code PIN à 6 chiffres (défaut : généré au hasard)")
    parser.add_argument("--no-pin", action="store_true",
                        help="Désactive le PIN (uniquement sur un réseau privé de confiance)")
    parser.add_argument("--dir", default=os.path.join(ROOT_DIR, "received"),
                        help="Dossier de destination des fichiers")
    parser.add_argument("--max-mb", type=int, default=0,
                        help="Taille maximale en Mo (0 = aucune limite, défaut)")
    args = parser.parse_args()

    dest_dir = os.path.abspath(args.dir)
    # On refuse un lien symbolique pour éviter d'écrire ailleurs que prévu.
    if os.path.islink(dest_dir):
        sys.exit("ERREUR : le dossier de réception ne doit pas être un lien symbolique.")
    os.makedirs(dest_dir, exist_ok=True)

    CONFIG.update({
        "port": args.port,
        "dest_dir": dest_dir,
        "pin": None if args.no_pin else (args.pin or f"{secrets.randbelow(900000) + 100000}"),
        "pin_expires_at": time.time() + CODE_TTL_SECONDS,
        "max_file_size": max(0, args.max_mb) * 1024 * 1024,
    })

    # Nettoyage des restes d'une précédente exécution avant d'accepter des envois.
    cleanup_stale()
    threading.Thread(target=cleanup_loop, daemon=True).start()

    server = ThreadingHTTPServer((args.bind, args.port), BridgeHandler)
    server.daemon_threads = True

    print("\n" + "=" * 62)
    print("  FILE BRIDGE est démarré")
    print("=" * 62)
    if CONFIG["pin"]:
        expires = time.strftime("%d/%m/%Y à %H:%M", time.localtime(CONFIG["pin_expires_at"]))
        print(f"  Code d'accès (valable 24 h) :  {CONFIG['pin']}")
        print(f"  Expire le : {expires}")
    else:
        print("  PIN : désactivé (--no-pin)")
    print(f"  Dossier de réception : {dest_dir}")
    limit_txt = "illimitée" if args.max_mb <= 0 else f"{args.max_mb} Mo"
    print(f"  Taille max : {limit_txt}   Taille des morceaux : {CHUNK_SIZE // 1024} Ko")
    print("-" * 62)
    print("  Sur ce PC :      http://localhost:" + str(args.port))
    for ip in get_local_ips():
        print(f"  Sur le téléphone (même Wi-Fi / partage USB) : http://{ip}:{args.port}")
    print("-" * 62)
    print("  Ctrl+C pour arrêter.")
    print("=" * 62 + "\n")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nArrêt de File Bridge...")
    finally:
        with STATE_LOCK:
            for session in SESSIONS.values():
                session.close(delete_part=True)
        server.server_close()


if __name__ == "__main__":
    main()
