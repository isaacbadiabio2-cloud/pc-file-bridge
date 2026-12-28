/*
 * PC File Bridge - logique de l'interface (JavaScript pur, aucune bibliothèque).
 *
 * Parcours d'un envoi :
 *   1. /api/info     -> le navigateur apprend les limites du serveur.
 *   2. /api/verify   -> le code PIN est vérifié (route protégée).
 *   3. /api/upload/start -> ouverture d'une session avec un identifiant unique.
 *   4. /api/upload/chunk -> envoi des morceaux de 512 Ko, un par un.
 *   5. /api/upload/finish -> vérification + renommage sécurisé du fichier.
 *
 * Pause / Reprendre : on garde l'identifiant de session ; au retour, on demande
 * au serveur (/api/status) le nombre exact d'octets déjà enregistrés.
 */

(() => {
  "use strict";

  const MAX_CLIENT_HASH_SIZE = 64 * 1024 * 1024;  // au-delà, pas de SHA-256 côté téléphone
  const RETRY_DELAYS_MS = [500, 1200, 2500];
  const PIN_STORAGE_KEY = "pc-file-bridge-pin";

  const state = {
    info: null,       // réponse de /api/info
    token: "",        // code PIN
    mode: "wifi",     // wifi | usb | bluetooth
    pending: [],      // fichiers sélectionnés, en attente du clic « Envoyer »
    items: [],        // fichiers en cours / terminés
    sppRunning: false,
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    pill: $("connection-pill"),
    statusBox: $("sidebar-status"),
    statusText: $("sidebar-status-text"),
    statusIp: $("sidebar-status-ip"),
    linkType: $("link-type"),
    linkHint: $("link-hint"),
    ipList: $("ip-list"),
    pin: $("pin-input"),
    test: $("btn-test"),
    testResult: $("test-result"),
    capabilities: $("capabilities"),
    capabilities2: $("devices-capabilities"),
    modeHint: $("mode-hint"),
    sppStatus: $("spp-status"),
    dropzone: $("dropzone"),
    fileInput: $("file-input"),
    staging: $("staging"),
    stagingCount: $("staging-count"),
    stagingSize: $("staging-size"),
    stagingList: $("staging-list"),
    btnSend: $("btn-send"),
    btnClearStaging: $("btn-clear-staging"),
    limitHint: $("limit-hint"),
    transfersPanel: $("transfers-panel"),
    homeSlot: $("home-transfers-slot"),
    transfersSlot: $("transfers-view-slot"),
    queue: $("queue"),
    queueEmpty: $("queue-empty"),
    navCount: $("nav-count"),
    accessCode: $("access-code"),
    accessExpiry: $("access-expiry"),
    btnCopyCode: $("btn-copy-code"),
    receivedList: $("received-list"),
    receivedEmpty: $("received-empty"),
    settingsPin: $("settings-pin"),
    settingsLimit: $("settings-limit"),
    settingsChunk: $("settings-chunk"),
    settingsTtl: $("settings-ttl"),
    newPin: $("new-pin"),
    btnSavePin: $("btn-save-pin"),
    settingsResult: $("settings-result"),
    btnSettingsTest: $("btn-settings-test"),
    btnSettingsCleanup: $("btn-settings-cleanup"),
    btnRefreshDevices: $("btn-refresh-devices"),
    activeSessions: $("active-sessions"),
    activeSessionsEmpty: $("active-sessions-empty"),
    modal: $("modal"),
    modalTitle: $("modal-title"),
    modalBody: $("modal-body"),
    modalClose: $("modal-close"),
    log: $("log"),
  };

  // -------------------------------------------------------------------------
  // Utilitaires
  // -------------------------------------------------------------------------
  function log(message) {
    const now = new Date().toLocaleTimeString("fr-FR");
    els.log.textContent += `[${now}] ${message}\n`;
    els.log.scrollTop = els.log.scrollHeight;
  }

  function setStatus(element, text, kind = "") {
    element.textContent = text;
    element.className = "status-line" + (kind ? " is-" + kind : "");
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} o`;
    const units = ["Ko", "Mo", "Go"];
    let value = bytes / 1024;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "—";
    if (seconds < 60) return `${Math.ceil(seconds)} s`;
    return `${Math.floor(seconds / 60)} min ${Math.ceil(seconds % 60)} s`;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uniqueId = () => (crypto.randomUUID && crypto.randomUUID()) ||
                         `f${Date.now()}-${Math.random().toString(36).slice(2)}`;

  function friendlyError(err) {
    if (!err) return "Erreur inconnue.";
    if (err.name === "NotFoundError") {
      return "Aucun port série sélectionné. Appairez d'abord l'appareil en Bluetooth SPP, puis réessayez.";
    }
    if (err.name === "SecurityError") {
      return "Accès au port série refusé par le navigateur (Chrome/Edge sur PC en localhost ou HTTPS).";
    }
    if (err.name === "NotSupportedError") {
      return "Web Serial n'est pas pris en charge par ce navigateur.";
    }
    return err.message || "Erreur inconnue.";
  }

  function setOnline(online, ipText) {
    els.pill.textContent = online ? "En ligne" : "Hors ligne";
    els.pill.className = "pill pill--" + (online ? "ok" : "err");
    els.statusBox.classList.toggle("is-offline", !online);
    els.statusText.textContent = online ? "En ligne" : "Hors ligne";
    els.statusIp.textContent = ipText || (online ? "Serveur local" : "Vérifiez server.py");
  }

  // Petit fabricant d'éléments DOM (sûr : toujours textContent, jamais innerHTML).
  function el(tag, cls, ...contents) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    for (const content of contents) {
      if (content instanceof Node) node.appendChild(content);
      else if (content !== undefined && content !== null) {
        node.appendChild(document.createTextNode(String(content)));
      }
    }
    return node;
  }

  function btn(label, cls, onClick) {
    const b = el("button", "btn " + cls, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  async function copyText(text, feedback) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        // Repli sur les réseaux locaux en HTTP (clipboard API parfois bloquée).
        const ta = el("textarea", "", text);
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      if (feedback) feedback.textContent = "✓ Copié !";
      log("Copié : " + text);
    } catch (_) {
      if (feedback) feedback.textContent = "✕ Copie impossible : sélectionnez le texte manuellement.";
    }
  }

  function openModal(title, children) {
    els.modalTitle.textContent = title;
    els.modalBody.replaceChildren(...children);
    els.modal.hidden = false;
    els.modalClose.focus();
  }

  function closeModal() { els.modal.hidden = true; }

  // -------------------------------------------------------------------------
  // Requêtes API : le PIN est ajouté automatiquement à chaque appel
  // -------------------------------------------------------------------------
  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (state.token) headers.set("X-Bridge-Token", state.token);

    let response;
    try {
      response = await fetch(path, { ...options, headers });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      const e = new Error("Serveur injoignable. Vérifiez que python server.py tourne " +
                          "et que les appareils sont sur le même réseau.");
      e.status = 0;
      throw e;
    }
    let data = {};
    try { data = await response.json(); } catch (_) { /* réponse vide */ }
    if (!response.ok) {
      const err = new Error(data.error || `Erreur du serveur (${response.status}).`);
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function detectLink() {
    const host = location.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
      return { type: "PC local",
        hint: "Vous êtes sur le PC qui héberge le serveur. Ouvrez l'adresse IP affichée " +
              "dans le terminal sur votre téléphone (Wi-Fi ou partage USB)." };
    }
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
      return { type: "Wi-Fi ou câble USB",
        hint: "Adresse privée détectée : les deux appareils sont sur le même réseau local." };
    }
    return { type: "Autre réseau",
      hint: "Vérifiez le Wi-Fi ou activez le partage de connexion USB." };
  }

  function renderCapabilities() {
    const secure = window.isSecureContext;
    const checks = [
      ["Fichiers / Blob", typeof File !== "undefined" && typeof Blob !== "undefined"],
      ["Contexte sécurisé", secure],
      ["SHA-256", secure && !!(window.crypto && crypto.subtle)],
      ["Web Serial (Bluetooth SPP)", secure && "serial" in navigator],
      ["Web Bluetooth (GATT)", secure && "bluetooth" in navigator],
    ];
    for (const container of [els.capabilities, els.capabilities2]) {
      container.replaceChildren();
      for (const [label, ok] of checks) {
        const chip = document.createElement("span");
        chip.className = "chip " + (ok ? "chip--yes" : "chip--no");
        chip.textContent = (ok ? "✓ " : "✕ ") + label;
        container.appendChild(chip);
      }
    }
  }

  async function refreshInfo() {
    try {
      state.info = await api("/api/info");
      const ip = (state.info.serverIps && state.info.serverIps[0]) || location.hostname;
      setOnline(true, ip);
      const link = detectLink();
      els.linkType.textContent = link.type;
      els.linkHint.textContent = link.hint;
      const limit = state.info.maxFileSize;
      els.limitHint.textContent = (limit ? `${formatBytes(limit)} max · ` : "Taille illimitée · ") +
                                  `morceaux de ${formatBytes(state.info.chunkSize)}`;
      els.settingsLimit.textContent = limit ? formatBytes(limit) : "Illimitée (espace disque du PC)";
      els.settingsChunk.textContent = formatBytes(state.info.chunkSize);
      els.settingsTtl.textContent = `${Math.round(state.info.sessionTtlSeconds / 60)} min`;
      els.settingsPin.textContent = state.info.pinRequired ? "Activé (6 chiffres)" : "Désactivé";

      els.ipList.replaceChildren();
      const addresses = [`http://localhost:${state.info.port}`,
        ...state.info.serverIps.map((x) => `http://${x}:${state.info.port}`)];
      for (const addr of addresses) {
        const li = document.createElement("li");
        const code = document.createElement("code");
        code.textContent = addr;
        li.appendChild(code);
        els.ipList.appendChild(li);
      }
      if (!state.info.pinRequired) {
        els.pin.disabled = true;
        els.pin.placeholder = "PIN désactivé";
      }
      renderCapabilities();
      if (state.token) {
        renderAccessCode();
        loadReceived();
        loadActiveSessions();
      }
      return true;
    } catch (err) {
      setOnline(false);
      setStatus(els.testResult, err.message, "error");
      renderCapabilities();
      return false;
    }
  }

  async function testConnection() {
    state.token = els.pin.value.trim();
    if (state.token) sessionStorage.setItem(PIN_STORAGE_KEY, state.token);
    els.pin.classList.remove("is-invalid");
    setStatus(els.testResult, "Vérification…");
    try {
      // /api/info est public : on appelle une route protégée pour valider le PIN.
      await api("/api/verify", { method: "POST" });
      state.info = await api("/api/info");
      setOnline(true, (state.info.serverIps && state.info.serverIps[0]) || location.hostname);
      setStatus(els.testResult, "✓ Connexion et PIN valides.", "ok");
      log("Connexion et PIN vérifiés.");
      renderAccessCode();
      loadReceived();
      return true;
    } catch (err) {
      if (err.status === 401) {
        els.pin.classList.add("is-invalid");
        els.pin.focus();
      }
      setOnline(false);
      setStatus(els.testResult, "✕ " + err.message, "error");
      log("Échec de connexion : " + err.message);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Code temporaire : valable 24 heures
  // -------------------------------------------------------------------------
  function renderAccessCode() {
    els.accessCode.textContent = state.token || "—";
    const expires = state.info && state.info.pinExpiresAt;
    if (!expires) {
      els.accessExpiry.textContent = "Code valable 24 heures";
      return;
    }
    const date = new Date(expires * 1000);
    els.accessExpiry.textContent = "Expire le " +
      date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
  }

  // -------------------------------------------------------------------------
  // Modes de connexion : chaque carte déclenche une action réelle
  // -------------------------------------------------------------------------
  const MODE_HINTS = {
    wifi: "Wi‑Fi : connectez le téléphone au même réseau, puis ouvrez l'adresse " +
          "affichée dans la fenêtre, puis saisissez le code temporaire.",
    usb: "USB : branchez le câble et activez « Partage de connexion USB » sur Android, " +
         "ou utilisez « adb reverse » puis ouvrez localhost:8000.",
    bluetooth: "Bluetooth : sur le PC, ouvre le port série d'un appareil appairé (SPP). " +
               "Depuis le téléphone, les navigateurs ne savent pas émettre de fichiers en Bluetooth.",
  };

  // Le récepteur Web Serial n'existe que dans Chrome/Edge sur le PC qui héberge
  // le serveur (localhost). Depuis le téléphone, aucun navigateur ne peut émettre
  // un fichier en Bluetooth : on l'explique au lieu d'afficher une erreur.
  const isPcHost = () => ["localhost", "127.0.0.1", "[::1]"]
    .includes(location.hostname.toLowerCase());

  const lanAddress = () =>
    (state.info && state.info.serverIps && state.info.serverIps[0]) || location.hostname;
  const lanUrl = () =>
    `http://${lanAddress()}:${(state.info && state.info.port) || location.port || 8000}/`;
  const bluetoothButton = () => document.querySelector('[data-connect="bluetooth"]');

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll(".mode-card").forEach((card) =>
      card.classList.toggle("is-selected", card.dataset.mode === mode));
    els.modeHint.className = "mode-hint";
    els.modeHint.textContent = MODE_HINTS[mode];
  }

  function step(text) { return el("p", "hint", text); }

  function openWifiModal() {
    setMode("wifi");
    const addr = lanUrl();
    const feedback = el("p", "status-line");
    const actions = el("div", "modal__actions");
    actions.append(
      btn("Copier l'adresse", "btn--neon", () => copyText(addr, feedback)),
      btn("Tester la connexion", "btn--secondary", async () => {
        closeModal();
        await testConnection();
      }),
      btn("Fermer", "btn--ghost", closeModal)
    );
    openModal("Connexion Wi‑Fi", [
      step("1. Connectez le téléphone au même Wi‑Fi que ce PC."),
      step("2. Ouvrez cette adresse dans le navigateur du téléphone :"),
      el("p", "", el("code", "", addr)),
      step("3. Saisissez le code affiché dans le terminal du PC."),
      el("p", "", "PIN actuel : ", el("code", "", state.token || els.pin.value.trim() || "à saisir")),
      feedback, actions,
    ]);
  }

  function openUsbModal() {
    setMode("usb");
    const feedback = el("p", "status-line");
    const adb = "adb reverse tcp:8000 tcp:8000";
    const actions = el("div", "modal__actions");
    actions.append(
      btn("Copier la commande adb", "btn--neon", () => copyText(adb, feedback)),
      btn("Tester la connexion", "btn--secondary", async () => {
        closeModal();
        await testConnection();
      })
    );
    openModal("Connexion par câble USB", [
      step("Méthode 1 (sans outil) : branchez le câble USB, puis activez « Partage de connexion USB » dans les paramètres réseau du téléphone."),
      step("Le PC obtient une nouvelle adresse IP (souvent 192.168.42.x) : relancez « python server.py » pour la voir, puis ouvrez-la sur le téléphone."),
      step("Méthode 2 (avec Android Debug Bridge / adb installé sur le PC) :"),
      el("p", "", el("code", "", adb)),
      step("Puis ouvrez http://localhost:8000 dans le navigateur du téléphone."),
      feedback, actions,
    ]);
  }

  function openBluetoothModal() {
    setMode("bluetooth");
    const actions = el("div", "modal__actions");
    actions.append(btn("Fermer", "btn--ghost", closeModal));
    if (window.BridgeSpp && window.BridgeSpp.supported()) {
      actions.prepend(btn("Ouvrir le port série", "btn--neon", () => {
        closeModal();
        startSpp();
      }));
    }
    openModal("Bluetooth (port série SPP)", [
      step("Les navigateurs ne peuvent pas émettre des fichiers en Bluetooth : Web Bluetooth ne gère que de petits messages GATT."),
      step("Ce bouton utilise Web Serial (Chrome/Edge sur PC) pour lire le port série Bluetooth d'un appareil déjà appairé dans Windows."),
      step("Appairez le téléphone avec le PC en profil « port série / SPP », puis choisissez le port COM associé."),
      step("Pour tester sans téléphone : sur un PC Windows appairé, lancez « python bt_sender.py --list » puis « python bt_sender.py --port COMx --file photo.jpg »."),
      step("Le format de trame est : FILE <nom_base64> <taille>\\n + octets + END\\n (voir bluetooth-spp.js)."),
      actions,
    ]);
  }

  async function toggleSpp() {
    if (state.sppRunning) {
      if (window.BridgeSpp) window.BridgeSpp.stop();
      return;
    }
    if (!window.BridgeSpp || !window.BridgeSpp.supported()) {
      openBluetoothModal();
      return;
    }
    setMode("bluetooth");
    await startSpp();
  }

  async function startSpp() {
    if (!window.BridgeSpp || !window.BridgeSpp.supported()) {
      els.sppStatus.className = "mode-hint is-error";
      els.sppStatus.textContent = "✕ Web Serial indisponible : utilisez Chrome/Edge sur PC " +
                                  "(localhost ou HTTPS) avec un appareil appairé en SPP.";
      return;
    }
    if (state.sppRunning) return;
    state.sppRunning = true;
    bluetoothButton().textContent = "Arrêter l'écoute";
    els.sppStatus.className = "mode-hint";
    els.sppStatus.textContent = "En attente du port série Bluetooth…";
    try {
      await window.BridgeSpp.receive({
        getToken: () => state.token || els.pin.value.trim(),
        onLog: log,
        onFile: (blob, name) => {
          log(`📥 Trame Bluetooth reçue : ${name} (${formatBytes(blob.size)})`);
          uploadItem(createItem(blob, name));
        },
        onStatus: (text) => { els.sppStatus.textContent = text; },
      });
    } catch (err) {
      const message = friendlyError(err);
      els.sppStatus.className = "mode-hint is-error";
      els.sppStatus.textContent = "✕ " + message;
      log("Bluetooth SPP : " + message);
    } finally {
      state.sppRunning = false;
      bluetoothButton().textContent = "Se connecter";
    }
  }

  // -------------------------------------------------------------------------
  // Navigation entre les vues de la barre latérale
  // -------------------------------------------------------------------------
  function switchView(name) {
    document.querySelectorAll(".view").forEach((v) =>
      v.classList.toggle("is-active", v.id === "view-" + name));
    document.querySelectorAll(".nav__item").forEach((b) =>
      b.classList.toggle("is-active", b.dataset.view === name));

    // Le panneau de transferts est un seul élément DOM déplacé selon l'onglet :
    // ainsi les barres de progression et les boutons restent intactes.
    if (name === "home") {
      els.homeSlot.appendChild(els.transfersPanel);
      els.transfersPanel.hidden = false;
    } else if (name === "transfers") {
      els.transfersSlot.appendChild(els.transfersPanel);
      els.transfersPanel.hidden = false;
    } else {
      els.transfersPanel.hidden = true;
    }
    if (name === "received") loadReceived();
    if (name === "devices") loadActiveSessions();
  }

  // -------------------------------------------------------------------------
  // File d'attente et affichage des fichiers
  // -------------------------------------------------------------------------
  function createItem(blob, name) {
    const item = {
      id: uniqueId(),
      blob, name,
      uploadId: null,
      chunkSize: (state.info && state.info.chunkSize) || 512 * 1024,
      received: 0,
      status: "queued",     // queued | running | paused | done | error | blocked | cancelled
      error: "",
      savedName: "",
      sha256: null,
      controller: null,
      lastSampleBytes: 0,
      lastSampleTime: Date.now(),
      speed: 0,
      dom: null,
    };
    state.items.push(item);
    buildItemDom(item);
    renderItem(item);
    updateCounters();
    return item;
  }

  function buildItemDom(item) {
    // textContent uniquement : un nom de fichier ne peut jamais injecter du HTML.
    const li = document.createElement("li");
    li.className = "item";

    const head = document.createElement("div");
    head.className = "item__head";
    const name = document.createElement("span");
    name.className = "item__name";
    name.textContent = item.name;
    const size = document.createElement("span");
    size.className = "item__size";
    size.textContent = formatBytes(item.blob.size);
    head.append(name, size);

    const bar = document.createElement("div");
    bar.className = "bar";
    const fill = document.createElement("div");
    fill.className = "bar__fill";
    bar.appendChild(fill);

    const foot = document.createElement("div");
    foot.className = "item__foot";
    const status = document.createElement("span");
    status.className = "item__status";
    const actions = document.createElement("div");
    actions.className = "item__actions";

    const makeBtn = (label, cls, title, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = cls;
      b.textContent = label;
      b.title = title;
      b.setAttribute("aria-label", title);
      b.addEventListener("click", fn);
      return b;
    };
    const btnPause = makeBtn("⏸", "icon-btn", "Mettre en pause", () => pauseItem(item));
    const btnResume = makeBtn("▶", "icon-btn", "Reprendre", () => resumeItem(item));
    const btnCancel = makeBtn("✕", "icon-btn icon-btn--red", "Annuler", () => cancelItem(item));
    const btnRemove = makeBtn("Retirer", "btn btn--ghost", "Retirer de la liste", () => removeItem(item));

    actions.append(btnPause, btnResume, btnCancel, btnRemove);
    foot.append(status, actions);
    li.append(head, bar, foot);
    els.queue.appendChild(li);
    item.dom = { li, fill, status, btnPause, btnResume, btnCancel, btnRemove };
  }

  function renderItem(item) {
    const d = item.dom;
    d.li.className = "item item--" + item.status;
    const percent = item.blob.size
      ? Math.min(100, Math.round((item.received / item.blob.size) * 100)) : 0;
    d.fill.style.width = percent + "%";

    let text = `${percent} % · ${formatBytes(item.received)} / ${formatBytes(item.blob.size)}`;
    if (item.status === "running" && item.speed > 0) {
      const eta = (item.blob.size - item.received) / item.speed;
      text += ` · ${formatBytes(item.speed)}/s · reste ${formatDuration(eta)}`;
    }
    const labels = {
      queued: "En attente…",
      paused: "⏸ En pause",
      done: `✓ Enregistré sous « ${item.savedName} »`,
      error: "✕ " + item.error,
      blocked: "🔒 " + item.error,
      cancelled: "Annulé",
    };
    d.status.textContent = labels[item.status] || text;

    const active = item.status === "running" || item.status === "queued";
    d.btnPause.hidden = !active;
    d.btnResume.hidden = !(item.status === "paused" || item.status === "error" ||
                           item.status === "cancelled");
    d.btnCancel.hidden = !active;
    d.btnRemove.hidden = active;
    d.btnResume.disabled = item.status === "blocked";
  }

  function updateCounters() {
    const active = state.items.filter((i) => i.status === "running" || i.status === "queued").length;
    els.navCount.textContent = String(active);
    els.queueEmpty.hidden = state.items.length > 0;
  }

  function removeItem(item) {
    cancelItem(item);
    item.dom.li.remove();
    state.items = state.items.filter((x) => x !== item);
    updateCounters();
  }

  // -------------------------------------------------------------------------
  // Moteur d'envoi par morceaux
  // -------------------------------------------------------------------------
  function updateProgress(item) {
    const now = Date.now();
    const dt = (now - item.lastSampleTime) / 1000;
    if (dt >= 0.4) {
      const instant = (item.received - item.lastSampleBytes) / dt;
      item.speed = item.speed ? item.speed * 0.6 + instant * 0.4 : instant;
      item.lastSampleBytes = item.received;
      item.lastSampleTime = now;
    }
    renderItem(item);
  }

  async function computeSha256(blob) {
    if (blob.size > MAX_CLIENT_HASH_SIZE || !window.crypto || !crypto.subtle) return null;
    try {
      const buffer = await blob.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch (_) { return null; }
  }

  async function sendChunkWithRetry(item, index, slice) {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        return await api("/api/upload/chunk", {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Upload-Id": item.uploadId,
            "X-Chunk-Index": String(index),
          },
          body: slice,
          signal: item.controller.signal,
        });
      } catch (err) {
        if (err.name === "AbortError") throw err;
        if (err.status === 409) {
          const st = await api("/api/status?uploadId=" +
                               encodeURIComponent(item.uploadId));
          item.received = st.received;
          item.chunkSize = st.chunkSize;
          updateProgress(item);
          log(`↻ ${item.name} : resynchronisation à ${formatBytes(item.received)}`);
          return { resynced: true };
        }
        if ([401, 400, 404, 413, 422].includes(err.status)) throw err;
        if (attempt === RETRY_DELAYS_MS.length) throw err;
        log(`↻ ${item.name} : morceau ${index + 1}, essai ${attempt + 2}…`);
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw new Error("Impossible d'envoyer ce morceau.");
  }

  async function uploadItem(item) {
    if (item.status === "running") return;
    item.status = "running";
    item.error = "";
    item.controller = new AbortController();
    item.lastSampleTime = Date.now();
    item.lastSampleBytes = item.received;
    item.speed = 0;
    renderItem(item);
    updateCounters();

    try {
      if (!state.info) await refreshInfo();

      if (!item.uploadId) {
        const started = await api("/api/upload/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: item.name, size: item.blob.size,
            chunkSize: (state.info && state.info.chunkSize) || 512 * 1024,
          }),
          signal: item.controller.signal,
        });
        item.uploadId = started.uploadId;
        item.chunkSize = started.chunkSize;
        item.received = started.received;
      }

      if (item.sha256 === null) item.sha256 = await computeSha256(item.blob);

      const total = item.blob.size;
      let stalled = 0;
      while (item.received < total) {
        const index = Math.floor(item.received / item.chunkSize);
        const start = item.received;
        const end = Math.min(start + item.chunkSize, total);
        const result = await sendChunkWithRetry(item, index, item.blob.slice(start, end));
        if (result.resynced) {
          if (++stalled > 6) throw new Error("Trop de désynchronisations : reprenez l'envoi.");
          continue;
        }
        stalled = 0;
        item.received = result.received;
        updateProgress(item);
      }

      const finished = await api("/api/upload/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId: item.uploadId, sha256: item.sha256 }),
        signal: item.controller.signal,
      });
      item.status = "done";
      item.savedName = finished.filename;
      item.uploadId = null;
      log(`✓ ${item.name} → ${finished.filename} (${formatBytes(finished.size)})`);
      renderItem(item);
      updateCounters();
      if (document.getElementById("view-received").classList.contains("is-active")) loadReceived();
    } catch (err) {
      const stopped = err.name === "AbortError" || item.status === "paused" ||
                      item.status === "cancelled";
      if (stopped) {
        // Une pause ou une annulation n'est pas une erreur : on garde le statut
        // choisi et on ne pollue pas le journal avec un faux "✕".
      } else if (err.status === 401) {
        item.status = "blocked";
        els.pin.classList.add("is-invalid");
        els.pin.focus();
      } else if (err.status === 422) {
        item.status = "error";
        if (item.uploadId) {
          const badId = item.uploadId;
          item.uploadId = null;
          item.received = 0;
          api("/api/upload/cancel", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ uploadId: badId }),
          }).catch(() => {});
        }
      } else {
        item.status = "error";
      }
      if (!stopped) {
        item.error = err.message;
        log(`✕ ${item.name} : ${item.error}`);
      }
      renderItem(item);
      updateCounters();
    } finally {
      item.controller = null;
    }
  }

  function pauseItem(item) {
    item.status = "paused";
    if (item.controller) item.controller.abort();
    log(`⏸ Pause : ${item.name} (reprise possible)`);
    renderItem(item);
    updateCounters();
  }

  async function cancelItem(item) {
    item.status = "cancelled";
    if (item.controller) item.controller.abort();
    if (item.uploadId) {
      const uploadId = item.uploadId;
      item.uploadId = null;
      try {
        await api("/api/upload/cancel", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uploadId }),
        });
      } catch (_) { /* session déjà expirée */ }
    }
    item.received = 0;
    log(`Annulation : ${item.name} (temporaire supprimé)`);
    renderItem(item);
    updateCounters();
  }

  async function resumeItem(item) {
    item.error = "";
    try {
      if (item.uploadId) {
        const st = await api("/api/status?uploadId=" +
                             encodeURIComponent(item.uploadId));
        item.received = st.received;
        item.chunkSize = st.chunkSize;
        log(`↻ Reprise de ${item.name} à ${formatBytes(item.received)}`);
      }
      uploadItem(item);
    } catch (err) {
      if (err.status === 404) {
        item.uploadId = null;
        item.received = 0;
        log("Session expirée : nouvel envoi depuis le début.");
        uploadItem(item);
      } else {
        item.status = "error";
        item.error = err.message;
        renderItem(item);
      }
    }
  }

  // Les fichiers choisis sont d'abord mis en attente : l'envoi ne démarre
  // que lorsque l'utilisateur clique sur le bouton « 📤 Envoyer ».
  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const limit = state.info ? state.info.maxFileSize : Infinity;
    for (const file of files) {
      if (file.size === 0) { log(`✕ ${file.name} : fichier vide, ignoré.`); continue; }
      if (limit && file.size > limit) {
        log(`✕ ${file.name} : dépasse ${formatBytes(limit)}, ignoré.`);
        continue;
      }
      state.pending.push({ id: uniqueId(), file });
      log(`Sélectionné : ${file.name} (${formatBytes(file.size)})`);
    }
    renderStaging();
  }

  function renderStaging() {
    els.staging.hidden = state.pending.length === 0;
    els.stagingCount.textContent = String(state.pending.length);
    const total = state.pending.reduce((sum, p) => sum + p.file.size, 0);
    els.stagingSize.textContent = formatBytes(total);
    els.btnSend.textContent = `📤 Envoyer ${state.pending.length} fichier` +
                              (state.pending.length > 1 ? "s" : "") + ` (${formatBytes(total)})`;
    els.stagingList.replaceChildren();
    for (const p of state.pending) {
      const li = el("li", "");
      li.append(el("span", "item__name", p.file.name),
                el("span", "item__size", formatBytes(p.file.size)));
      const remove = btn("✕", "btn--ghost", () => {
        state.pending = state.pending.filter((x) => x.id !== p.id);
        renderStaging();
      });
      remove.title = "Retirer de la sélection";
      remove.setAttribute("aria-label", "Retirer " + p.file.name);
      li.appendChild(remove);
      els.stagingList.appendChild(li);
    }
  }

  async function sendPending() {
    if (!state.pending.length) return;
    // Si le PIN n'est pas encore validé, on le vérifie avant de lancer les envois.
    if (!state.token) {
      const ok = await testConnection();
      if (!ok) return;
    }
    const batch = state.pending.splice(0);
    renderStaging();
    for (const p of batch) {
      log(`Envoi : ${p.file.name} (${formatBytes(p.file.size)})`);
      uploadItem(createItem(p.file, p.file.name));
    }
  }

  // -------------------------------------------------------------------------
  // Fichiers reçus : liste, téléchargement, suppression
  // -------------------------------------------------------------------------
  async function loadReceived() {
    if (!state.token) {
      els.receivedEmpty.hidden = false;
      els.receivedEmpty.textContent = "Validez le PIN pour voir les fichiers reçus.";
      return;
    }
    try {
      const data = await api("/api/received");
      els.receivedList.replaceChildren();
      for (const file of data.files) {
        const li = document.createElement("li");
        li.className = "received-row";
        const info = document.createElement("div");
        const strong = document.createElement("strong");
        strong.textContent = file.name;
        const small = document.createElement("small");
        small.textContent = `${formatBytes(file.size)} · ` +
                            new Date(file.modified * 1000).toLocaleString("fr-FR");
        info.append(strong, small);

        const actions = document.createElement("div");
        actions.className = "row";
        const dl = document.createElement("button");
        dl.className = "btn btn--secondary";
        dl.textContent = "Télécharger";
        dl.addEventListener("click", () => downloadReceived(file.name));
        const del = document.createElement("button");
        del.className = "btn btn--danger";
        del.textContent = "Supprimer";
        del.addEventListener("click", () => deleteReceived(file.name));
        actions.append(dl, del);
        li.append(info, actions);
        els.receivedList.appendChild(li);
      }
      els.receivedEmpty.hidden = data.files.length > 0;
      els.receivedEmpty.textContent = "Aucun fichier reçu pour l'instant.";
    } catch (err) {
      els.receivedList.replaceChildren();
      els.receivedEmpty.hidden = false;
      els.receivedEmpty.textContent = "✕ " + err.message;
    }
  }

  async function downloadReceived(name) {
    try {
      // On passe par fetch() pour joindre l'en-tête du PIN, puis on déclenche
      // un téléchargement local via une URL temporaire.
      const response = await fetch("/api/download?name=" + encodeURIComponent(name),
                                   { headers: { "X-Bridge-Token": state.token } });
      if (!response.ok) throw new Error("Téléchargement refusé (" + response.status + ").");
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { log("✕ Téléchargement : " + err.message); }
  }

  async function deleteReceived(name) {
    try {
      await api("/api/received?name=" + encodeURIComponent(name), { method: "DELETE" });
      log(`🗑 Supprimé : ${name}`);
      loadReceived();
    } catch (err) { log("✕ Suppression : " + err.message); }
  }

  async function loadActiveSessions() {
    try {
      const data = await api("/api/status");
      els.activeSessions.replaceChildren();
      for (const s of data.sessions) {
        const li = el("li", "", `${s.filename} — ${formatBytes(s.received)} / ${formatBytes(s.total)}`);
        els.activeSessions.appendChild(li);
      }
      els.activeSessionsEmpty.hidden = data.sessions.length > 0;
      els.activeSessionsEmpty.textContent = "Aucun envoi actif.";
    } catch (_) {
      els.activeSessions.replaceChildren();
      els.activeSessionsEmpty.hidden = false;
      els.activeSessionsEmpty.textContent = "Validez le PIN pour voir les envois actifs.";
    }
  }

  // -------------------------------------------------------------------------
  // Événements de l'interface
  // -------------------------------------------------------------------------
  document.querySelectorAll(".nav__item").forEach((b) =>
    b.addEventListener("click", () => switchView(b.dataset.view)));
  document.querySelectorAll(".mode-card").forEach((card) => {
    const mode = card.dataset.mode;
    card.querySelector("[data-connect]").addEventListener("click", () => {
      if (mode === "wifi") openWifiModal();
      else if (mode === "usb") openUsbModal();
      else toggleSpp();
    });
  });
  document.querySelectorAll("[data-go]").forEach((b) =>
    b.addEventListener("click", () => switchView(b.dataset.go)));

  // Fenêtre modale : fermeture par bouton, fond ou touche Échap.
  els.modalClose.addEventListener("click", closeModal);
  els.modal.querySelector("[data-close-modal]").addEventListener("click", closeModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.modal.hidden) closeModal();
  });

  els.dropzone.addEventListener("click", () => els.fileInput.click());
  els.dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.fileInput.click(); }
  });
  els.fileInput.addEventListener("change", () => {
    addFiles(els.fileInput.files);
    els.fileInput.value = "";
  });
  ["dragenter", "dragover"].forEach((t) => els.dropzone.addEventListener(t, (e) => {
    e.preventDefault();
    els.dropzone.classList.add("is-dragover");
  }));
  ["dragleave", "drop"].forEach((t) => els.dropzone.addEventListener(t, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("is-dragover");
  }));
  els.dropzone.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));

  els.btnSend.addEventListener("click", sendPending);
  els.btnClearStaging.addEventListener("click", () => {
    state.pending = [];
    renderStaging();
    log("Sélection vidée.");
  });

  els.test.addEventListener("click", testConnection);
  els.pin.addEventListener("keydown", (e) => { if (e.key === "Enter") testConnection(); });
  els.btnCopyCode.addEventListener("click", () => {
    copyText(state.token, els.accessExpiry);
  });
  $("btn-refresh-received").addEventListener("click", loadReceived);
  els.btnRefreshDevices.addEventListener("click", () => {
    refreshInfo();
    loadActiveSessions();
    setStatus(els.testResult, "État actualisé.", "ok");
  });

  // Paramètres : changement de PIN, test, nettoyage des sessions expirées.
  els.btnSavePin.addEventListener("click", async () => {
    const pin = els.newPin.value.trim();
    setStatus(els.settingsResult, "Enregistrement…");
    try {
      const res = await api("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      state.token = res.pin;
      if (state.info) state.info.pinExpiresAt = res.pinExpiresAt;
      els.pin.value = res.pin;
      els.newPin.value = "";
      sessionStorage.setItem(PIN_STORAGE_KEY, res.pin);
      setStatus(els.settingsResult, "✓ Nouveau PIN enregistré.", "ok");
      log("PIN modifié depuis les paramètres.");
      renderAccessCode();
      loadReceived();
      loadActiveSessions();
    } catch (err) {
      setStatus(els.settingsResult, "✕ " + err.message, "error");
    }
  });
  els.btnSettingsTest.addEventListener("click", testConnection);
  els.btnSettingsCleanup.addEventListener("click", async () => {
    try {
      const res = await api("/api/cleanup", { method: "POST" });
      setStatus(els.settingsResult, `✓ Nettoyage terminé (${res.activeUploads} envoi(s) actif(s)).`, "ok");
      log("Nettoyage des sessions expirées effectué.");
      loadActiveSessions();
    } catch (err) {
      setStatus(els.settingsResult, "✕ " + err.message, "error");
    }
  });

  $("btn-clear-done").addEventListener("click", () => {
    state.items.filter((i) => ["done", "cancelled", "error"].includes(i.status))
      .forEach((i) => i.dom.li.remove());
    state.items = state.items.filter((i) => !["done", "cancelled", "error"].includes(i.status));
    updateCounters();
  });

  // API minimale exposée au module Bluetooth SPP.
  window.BridgeApp = {
    uploadBlob: (blob, name) => uploadItem(createItem(blob, name)),
    log, formatBytes,
    getToken: () => state.token || els.pin.value.trim(),
  };

  // On affiche aussi les erreurs inattendues dans le Journal au lieu de les
  // laisser invisibles dans la console du navigateur.
  window.addEventListener("error", (e) => log("⚠ Erreur JavaScript : " + (e.message || "inconnue")));
  window.addEventListener("unhandledrejection", (e) =>
    log("⚠ Promesse échouée : " + friendlyError(e.reason)));

  // Démarrage : code mémorisé, puis état du serveur.
  const urlPin = new URLSearchParams(location.search).get("pin");
  const savedPin = urlPin || sessionStorage.getItem(PIN_STORAGE_KEY);
  if (savedPin) {
    els.pin.value = savedPin;
    state.token = savedPin.trim();
  }
  switchView("home");
  setMode("wifi");
  refreshInfo().then(() => {
    log("PC File Bridge prêt.");
    if (state.token) testConnection();
  });
})();
