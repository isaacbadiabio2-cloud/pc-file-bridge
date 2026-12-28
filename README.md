# PC File Bridge

Mini-application locale permettant d'envoyer des fichiers d'un téléphone vers
un PC avec Wi-Fi ou câble USB. Le projet est léger : **Python 3 et aucun
paquet externe** ne sont nécessaires.

## Installation Windows

1. Installez Python 3 depuis <https://www.python.org/downloads/>.
2. Ouvrez `install.bat`.
3. Lancez `start.bat`.
4. Notez le code d'accès temporaire affiché dans le terminal.
5. Ouvrez l'adresse `http://ADRESSE-DU-PC:8000` sur l'autre appareil.
6. Saisissez le code, choisissez les fichiers, puis cliquez sur **Envoyer**.

Le code d'accès expire automatiquement après 24 heures. Il est régénéré au
prochain lancement du serveur.

## Lancement en ligne de commande

```powershell
python server.py
```

Options :

```powershell
python server.py --port 8000
python server.py --pin CODE_TEMPORAIRE
python server.py --dir "D:\Receptions"
python server.py --max-mb 0
```

`--max-mb 0` signifie « aucune limite de taille imposée par l'application ».
La seule limite restante est l'espace disque disponible.

## Connexion

- **Wi-Fi** : les deux appareils doivent être sur le même réseau.
- **USB** : activez le partage de connexion USB sur Android, ou utilisez
  `adb reverse tcp:8000 tcp:8000`.
- **Bluetooth** : un navigateur mobile ne peut pas envoyer directement un
  fichier par Bluetooth. Le navigateur ne peut réceptionner qu'un flux série
  Bluetooth SPP sur le PC. Pour un vrai envoi Bluetooth depuis un téléphone,
  utilisez le partage Bluetooth natif de Windows ou une application mobile
  SPP compatible.

## Sécurité

Cette version est prévue pour un réseau local de confiance :

- code temporaire valable 24 heures ;
- validation des noms de fichiers ;
- fichiers temporaires et renommage final atomique ;
- aucune écriture en dehors de `received/` ;
- aucun écrasement automatique ;
- contrôle SHA-256 lorsque le navigateur peut le calculer ;
- aucune donnée envoyée dans le cloud.

**Ne publiez pas directement le serveur HTTP sur Internet.** Pour un usage
public, il faut ajouter HTTPS, authentification robuste, limitation de débit,
stockage isolé et un proxy inverse (Nginx, Caddy ou service équivalent).

## Arborescence

```text
file-bridge/
├── server.py          serveur Python et API
├── index.html         interface
├── style.css          design responsive
├── app.js             envoi par morceaux et interface
├── bluetooth-spp.js   réception Bluetooth SPP sur PC
├── bt_sender.py       émetteur SPP Windows optionnel
├── install.bat        préparation Windows
├── start.bat          lancement Windows
└── received/          fichiers reçus, vide au premier lancement
```
