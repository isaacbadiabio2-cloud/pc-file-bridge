/*
 * File Bridge - réception Bluetooth série (SPP) via l'API Web Serial.
 *
 * IMPORTANT (à savoir avant de coder) :
 *   - Web Bluetooth (navigator.bluetooth) ne parle qu'en GATT : c'est fait pour
 *     de petits messages (capteurs), pas pour envoyer des fichiers.
 *   - Web Serial (navigator.serial), sur Chrome/Edge PC, peut lire un « port
 *     série Bluetooth » créé par l'OS après appairage d'un téléphone en SPP.
 *     Côté téléphone, il faut donc une application émettrice SPP (ou votre
 *     future version native). Le navigateur ne peut pas émettre en SPP.
 *
 * Format très simple (texte + octets bruts), pensé pour être facile à écrire :
 *
 *   FILE <nom_encodé_en_base64> <taille_en_octets>\n
 *   <exactement "taille" octets du fichier>
 *   END\n
 *
 * Exemple en Python pour un émetteur :
 *   import base64
 *   name = base64.b64encode("photo.jpg".encode()).decode()
 *   ser.write(f"FILE {name} 12345\n".encode())
 *   ser.write(open("photo.jpg", "rb").read())
 *   ser.write(b"END\n")
 *
 * Les octets reçus sont transformés en Blob puis transmis à BridgeApp.uploadBlob,
 * ce qui réutilise le même envoi par morceaux, le PIN et la sécurité du Wi-Fi/USB.
 */

window.BridgeSpp = (() => {
  "use strict";

  const MAX_SIZE = Number.MAX_SAFE_INTEGER; // aucune limite de taille (espace disque uniquement)
  let reader = null;
  let port = null;
  let stopping = false;

  function supported() {
    // navigator.serial exige un « contexte sécurisé » : localhost ou HTTPS.
    return typeof navigator !== "undefined" &&
           "serial" in navigator &&
           window.isSecureContext;
  }

  function decodeBase64Utf8(text) {
    // accepte aussi le base64 "URL-safe" ('-' et '_')
    const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  async function receive({ onLog, onFile, onStatus }) {
    if (!supported()) {
      throw new Error("Web Serial non disponible sur ce navigateur.");
    }
    stopping = false;

    // Le navigateur affiche un sélecteur : l'utilisateur choisit le port
    // série Bluetooth correspondant à son téléphone appairé.
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    onStatus("Port série ouvert. En attente d'une trame FILE…");
    onLog("Port série Bluetooth ouvert (115200 bauds).");

    reader = port.readable.getReader();
    const textDecoder = new TextDecoder();

    let state = "HEADER";   // HEADER -> DATA -> END -> HEADER
    let headerBytes = [];
    let endBytes = [];
    let fileName = "";
    let remaining = 0;
    let parts = [];

    try {
      while (!stopping) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;

        // Petite machine à états : le flux série peut couper une ligne ou un
        // fichier n'importe où, on avance donc index par index dans le tampon.
        let pos = 0;
        while (pos < value.length && !stopping) {
          if (state === "HEADER") {
            // Cherche le '\n' (0x0A) qui termine la ligne d'en-tête.
            let nl = -1;
            for (let i = pos; i < value.length; i++) {
              if (value[i] === 0x0A) { nl = i; break; }
            }
            const stopAt = nl === -1 ? value.length : nl;
            if (headerBytes.length + (stopAt - pos) > 4096) {
              headerBytes = [];
              onLog("Ligne d'en-tête trop longue, ignorée.");
            } else {
              for (let i = pos; i < stopAt; i++) headerBytes.push(value[i]);
            }
            pos = nl === -1 ? value.length : nl + 1;
            if (nl === -1) continue; // ligne incomplète : on attend le prochain paquet

            const line = textDecoder.decode(new Uint8Array(headerBytes)).trim();
            headerBytes = [];
            const match = /^FILE\s+([A-Za-z0-9+/=_-]+)\s+(\d+)$/.exec(line);
            if (!match) {
              onLog(`Trame ignorée (en-tête invalide) : ${line.slice(0, 80)}`);
              continue;
            }
            try {
              fileName = decodeBase64Utf8(match[1]).split(/[\\/]/).pop().trim();
              remaining = Number(match[2]);
            } catch (_) {
              onLog("Nom de fichier base64 invalide.");
              continue;
            }
            if (!fileName || remaining <= 0 || remaining > MAX_SIZE) {
              onLog(`Taille ou nom refusé : ${fileName} (${remaining} octets).`);
              continue;
            }
            parts = [];
            state = "DATA";
            onStatus(`Réception de « ${fileName} » (${remaining} octets)…`);
          } else if (state === "DATA") {
            // On ne prend que les octets nécessaires : le reste appartient à "END".
            const take = Math.min(remaining, value.length - pos);
            parts.push(value.slice(pos, pos + take)); // copie : le tampon est réutilisé
            pos += take;
            remaining -= take;
            if (remaining === 0) {
              const blob = new Blob(parts, { type: "application/octet-stream" });
              parts = [];
              state = "END";
              endBytes = [];
              onFile(blob, fileName);
            }
          } else if (state === "END") {
            const byte = value[pos++];
            endBytes.push(byte);
            if (endBytes.length > 16) {
              onLog("Fin de trame inattendue, retour à l'écoute.");
              state = "HEADER";
              endBytes = [];
            } else if (byte === 0x0A) {
              const tail = textDecoder.decode(new Uint8Array(endBytes)).trim();
              if (tail === "END") {
                onStatus("Trame complète reçue. En attente du fichier suivant…");
              } else {
                onLog(`Marqueur de fin inattendu : « ${tail} »`);
              }
              state = "HEADER";
              endBytes = [];
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
      reader = null;
      if (port) {
        try { await port.close(); } catch (_) { /* déjà fermé */ }
        port = null;
      }
    }
    if (stopping) {
      onStatus("Écoute Bluetooth arrêtée.");
      onLog("Écoute du port série arrêtée.");
    } else {
      onStatus("Port série déconnecté.");
      onLog("Appareil série déconnecté.");
    }
  }

  function stop() {
    stopping = true;
    if (reader) {
      try { reader.cancel(); } catch (_) { /* lecture déjà terminée */ }
    }
  }

  return { supported, receive, stop };
})();
