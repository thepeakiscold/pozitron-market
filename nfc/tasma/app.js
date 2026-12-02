(() => {
  "use strict";

  const appEl = document.getElementById("app");
  const modalRoot = document.getElementById("modal-root");
  const toastRoot = document.getElementById("toast-root");

  const BASE = "/nfc/tasma";
  const STORAGE_PREFIX = "pozitron_nfc_tasma_v1_";
  let legalCache = null;

  // ============================================================================
  // UTILITIES
  // ============================================================================
  function esc(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    toastRoot.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function _utcNowIso() {
    return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  function _normalizePhone(raw) {
    const s = String(raw || "").trim();
    if (!s) return ["", ""];
    let digits = s.replace(/[^\d+]/g, "");
    if (digits.startsWith("00")) digits = "+" + digits.slice(2);
    const onlyDigits = digits.replace(/\D/g, "");
    if (onlyDigits.length === 10 && onlyDigits.startsWith("5")) {
      return ["0" + onlyDigits, "+90" + onlyDigits];
    }
    if (onlyDigits.length === 11 && onlyDigits.startsWith("05")) {
      return [onlyDigits, "+90" + onlyDigits.slice(1)];
    }
    if (onlyDigits.length === 12 && onlyDigits.startsWith("905")) {
      return ["0" + onlyDigits.slice(2), "+" + onlyDigits];
    }
    return [s, digits.startsWith("+") ? digits : (onlyDigits ? "+" + onlyDigits : "")];
  }

  async function _hashPin(pin, salt) {
    const text = `${salt}:${pin}`;
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      const hex = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
      return `${salt}$${hex}`;
    }
    return `${salt}$${btoa(text)}`;
  }

  async function _verifyPin(pin, stored) {
    if (!stored || !stored.includes("$")) return false;
    const salt = stored.split("$")[0];
    return (await _hashPin(pin, salt)) === stored;
  }

  function _readTagRecord(tagId) {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + tagId);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return {
      id: tagId,
      status: "unclaimed",
      pet_name: "",
      pet_species: "kedi",
      pet_breed: "",
      pet_notes: "",
      microchip_no: "",
      photo_path: "",
      owner_name: "",
      phone_primary: "",
      phone_secondary: "",
      whatsapp_enabled: true,
      sms_enabled: true,
      district: "",
      reward_note: "",
      lost_mode: false,
      pin_hash: "",
      legal_version: "1.0",
      activated_at: null,
      updated_at: null,
      scan_count: 0,
      last_consent: null,
    };
  }

  function _writeTagRecord(tagId, rec) {
    localStorage.setItem(STORAGE_PREFIX + tagId, JSON.stringify(rec));
  }

  function _toPublicTag(rec) {
    const [dispP, e164P] = _normalizePhone(rec.phone_primary || "");
    const [dispS, e164S] = _normalizePhone(rec.phone_secondary || "");
    return {
      exists: true,
      id: rec.id,
      status: rec.status || "unclaimed",
      pet_name: rec.pet_name || "",
      pet_species: rec.pet_species || "kedi",
      pet_breed: rec.pet_breed || "",
      pet_notes: rec.pet_notes || "",
      microchip_no: rec.microchip_no || "",
      photo_path: rec.photo_path || "",
      owner_name: rec.owner_name || "",
      phone_primary: dispP || (rec.phone_primary || ""),
      phone_primary_e164: e164P || "",
      phone_secondary: dispS || (rec.phone_secondary || ""),
      phone_secondary_e164: e164S || "",
      whatsapp_enabled: Boolean(rec.whatsapp_enabled),
      sms_enabled: Boolean(rec.sms_enabled),
      district: rec.district || "",
      reward_note: rec.reward_note || "",
      lost_mode: Boolean(rec.lost_mode),
      legal_version: rec.legal_version || "1.0",
      activated_at: rec.activated_at || null,
      updated_at: rec.updated_at || null,
      scan_count: rec.scan_count || 0,
    };
  }

  function _apiErr(msg, status = 400) {
    const err = new Error(msg);
    err.status = status;
    err.data = { error: msg };
    throw err;
  }

  async function api(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const parsed = new URL(url, window.location.origin);
    const path = parsed.pathname;
    const body = options.body ? JSON.parse(options.body) : {};

    if (path === "/api/legal" && method === "GET") {
      const res = await fetch(`${BASE}/legal.json`);
      if (!res.ok) _apiErr("Yasal metinler yüklenemedi.", res.status);
      return await res.json();
    }

    // GET /api/tag/<id>
    let m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})$/);
    if (m && method === "GET") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      if (rec.status === "active" && parsed.searchParams.get("count") === "1") {
        rec.scan_count = (rec.scan_count || 0) + 1;
        _writeTagRecord(tagId, rec);
      }
      return _toPublicTag(rec);
    }

    // POST /api/tag/<id>/activate
    m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})\/activate$/);
    if (m && method === "POST") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      if (rec.status === "active") _apiErr("Bu tasma zaten aktive edilmiş.", 409);
      const pin = String(body.pin || "").trim();
      if (!/^\d{4,6}$/.test(pin)) _apiErr("PIN kodu 4 ile 6 rakam arasında olmalıdır.");
      if (!(body.consent_kvkk_aydinlatma && body.consent_acik_riza && body.consent_kullanim_kosullari)) {
        _apiErr("Tüm KVKK ve yasal onaylar zorunludur.");
      }
      const salt = Math.random().toString(36).slice(2, 12);
      const now = _utcNowIso();
      const legal = await getLegal().catch(() => ({ version: "1.0" }));
      rec.status = "active";
      rec.pet_name = String(body.pet_name || "").trim().slice(0, 80);
      rec.pet_species = String(body.pet_species || "kedi").trim();
      rec.pet_breed = String(body.pet_breed || "").trim().slice(0, 80);
      rec.pet_notes = String(body.pet_notes || "").trim().slice(0, 600);
      rec.microchip_no = String(body.microchip_no || "").trim().slice(0, 40);
      rec.photo_path = body.photo_data_url || "";
      rec.owner_name = String(body.owner_name || "").trim().slice(0, 80);
      rec.phone_primary = String(body.phone_primary || "").trim().slice(0, 30);
      rec.phone_secondary = String(body.phone_secondary || "").trim().slice(0, 30);
      rec.whatsapp_enabled = Boolean(body.whatsapp_enabled);
      rec.sms_enabled = Boolean(body.sms_enabled);
      rec.district = String(body.district || "").trim().slice(0, 80);
      rec.reward_note = String(body.reward_note || "").trim().slice(0, 200);
      rec.lost_mode = false;
      rec.pin_hash = await _hashPin(pin, salt);
      rec.legal_version = legal.version || "1.0";
      rec.activated_at = now;
      rec.updated_at = now;
      rec.scan_count = 0;
      rec.last_consent = {
        tag_id: tagId,
        action: "activate",
        legal_version: rec.legal_version,
        consented_at: now,
        kvkk_aydinlatma: true,
        acik_riza: true,
        kullanim_kosullari: true,
      };
      _writeTagRecord(tagId, rec);
      return { ok: true, tag: _toPublicTag(rec) };
    }

    // POST /api/tag/<id>/verify-pin
    m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})\/verify-pin$/);
    if (m && method === "POST") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      if (rec.status !== "active") _apiErr("Tasma henüz aktive edilmemiş.", 404);
      const ok = await _verifyPin(String(body.pin || "").trim(), rec.pin_hash);
      if (!ok) _apiErr("PIN kodu hatalı.", 403);
      return { ok: true, tag: _toPublicTag(rec), last_consent: rec.last_consent };
    }

    // PUT /api/tag/<id>
    m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})$/);
    if (m && method === "PUT") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      if (rec.status !== "active") _apiErr("Tasma bulunamadı.", 404);
      const ok = await _verifyPin(String(body.pin || "").trim(), rec.pin_hash);
      if (!ok) _apiErr("PIN kodu hatalı.", 403);
      const newPin = String(body.new_pin || "").trim();
      if (newPin) {
        if (!/^\d{4,6}$/.test(newPin)) _apiErr("Yeni PIN 4 ile 6 rakam arasında olmalıdır.");
        const salt = Math.random().toString(36).slice(2, 12);
        rec.pin_hash = await _hashPin(newPin, salt);
      }
      rec.lost_mode = Boolean(body.lost_mode);
      rec.pet_name = String(body.pet_name || rec.pet_name).trim().slice(0, 80);
      rec.pet_species = String(body.pet_species || rec.pet_species).trim();
      rec.pet_breed = String(body.pet_breed ?? rec.pet_breed).trim().slice(0, 80);
      rec.microchip_no = String(body.microchip_no ?? rec.microchip_no).trim().slice(0, 40);
      rec.pet_notes = String(body.pet_notes ?? rec.pet_notes).trim().slice(0, 600);
      rec.owner_name = String(body.owner_name || rec.owner_name).trim().slice(0, 80);
      rec.district = String(body.district ?? rec.district).trim().slice(0, 80);
      rec.phone_primary = String(body.phone_primary || rec.phone_primary).trim().slice(0, 30);
      rec.phone_secondary = String(body.phone_secondary ?? rec.phone_secondary).trim().slice(0, 30);
      rec.whatsapp_enabled = Boolean(body.whatsapp_enabled);
      rec.sms_enabled = Boolean(body.sms_enabled);
      rec.reward_note = String(body.reward_note ?? rec.reward_note).trim().slice(0, 200);
      if (body.remove_photo) rec.photo_path = "";
      else if (body.photo_data_url) rec.photo_path = body.photo_data_url;
      rec.updated_at = _utcNowIso();
      _writeTagRecord(tagId, rec);
      return { ok: true, tag: _toPublicTag(rec) };
    }

    // POST /api/tag/<id>/consent-receipt
    m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})\/consent-receipt$/);
    if (m && method === "POST") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      const ok = await _verifyPin(String(body.pin || "").trim(), rec.pin_hash);
      if (!ok) _apiErr("PIN kodu hatalı.", 403);
      return rec.last_consent || { tag_id: tagId, legal_version: rec.legal_version, consented_at: rec.activated_at };
    }

    // POST /api/tag/<id>/erase
    m = path.match(/^\/api\/tag\/([a-zA-Z0-9_-]{1,24})\/erase$/);
    if (m && method === "POST") {
      const tagId = decodeURIComponent(m[1]);
      const rec = _readTagRecord(tagId);
      const ok = await _verifyPin(String(body.pin || "").trim(), rec.pin_hash);
      if (!ok) _apiErr("PIN kodu hatalı.", 403);
      localStorage.removeItem(STORAGE_PREFIX + tagId);
      return { ok: true };
    }

    _apiErr("Bu özellik yalnızca sunucu modunda kullanılabilir.", 501);
  }

  async function getLegal() {
    if (!legalCache) {
      legalCache = await api("/api/legal");
    }
    return legalCache;
  }

  function speciesInfo(sp) {
    if (sp === "kopek") return { label: "Köpek", emoji: "🐶" };
    if (sp === "diger") return { label: "Evcil Dost", emoji: "🐾" };
    return { label: "Kedi", emoji: "🐱" };
  }

  function formatDateTR(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString("tr-TR", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  function navigate(path) {
    const clean = path.startsWith(BASE) ? path : (path === "/" ? BASE + "/" : BASE + path);
    window.history.pushState({}, "", clean);
    route();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  // ============================================================================
  // MODALS (LEGAL DOCS & PIN PROMPT)
  // ============================================================================
  function closeModal() {
    modalRoot.classList.add("hidden");
    modalRoot.setAttribute("aria-hidden", "true");
    modalRoot.innerHTML = "";
  }

  function openModal(title, bodyHtml, footerHtml = "") {
    modalRoot.innerHTML = `
      <div class="modal-box" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3>${esc(title)}</h3>
          <button type="button" class="modal-close" id="modal-close-btn" aria-label="Kapat">✕</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ""}
      </div>
    `;
    modalRoot.classList.remove("hidden");
    modalRoot.setAttribute("aria-hidden", "false");
    document.getElementById("modal-close-btn").onclick = closeModal;
    modalRoot.onclick = (e) => {
      if (e.target === modalRoot) closeModal();
    };
  }

  async function openLegalModal(docKey) {
    try {
      const legal = await getLegal();
      const doc = legal.docs[docKey];
      if (!doc) return;
      const body = `
        <p style="font-size:0.82rem;color:var(--text-muted);margin-bottom:14px;">
          Sürüm: <strong>v${esc(doc.version)}</strong> • Son güncelleme: ${esc(doc.updated_at)}
        </p>
        ${doc.sections.map((s) => `<h4>${esc(s.heading)}</h4><p>${esc(s.body)}</p>`).join("")}
      `;
      openModal(doc.title, body, `<button type="button" class="btn btn-primary btn-sm" id="modal-ok-btn">Okudum, Kapat</button>`);
      document.getElementById("modal-ok-btn").onclick = closeModal;
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  // ============================================================================
  // SHARED SHELL HEADER & FOOTER
  // ============================================================================
  function renderHeader(tagBadge = "", showAdminLogout = false) {
    return `
      <header class="topbar">
        <div class="topbar-inner">
          <a href="/" class="brand" rel="nofollow" data-nav>
            <span class="brand-mark">🐾</span>
            <span>PatiNFC</span>
          </a>
          <nav class="topbar-nav">
            ${tagBadge ? `<span class="badge badge-primary">${esc(tagBadge)}</span>` : ""}
            ${showAdminLogout ? `<button type="button" id="admin-logout-btn" class="nav-pill" style="cursor:pointer;">Çıkış</button>` : ""}
          </nav>
        </div>
      </header>
    `;
  }

  function renderFooter() {
    return `
      <footer class="site-footer">
        <div class="footer-links">
          <a href="/kvkk" rel="nofollow" data-nav>KVKK Aydınlatma Metni</a>
          <a href="/acik-riza" rel="nofollow" data-nav>Açık Rıza Metni</a>
          <a href="/kullanim-kosullari" rel="nofollow" data-nav>Kullanım Koşulları</a>
          <a href="/gizlilik" rel="nofollow" data-nav>Gizlilik Politikası</a>
        </div>
        <div>PatiNFC • 6698 Sayılı KVKK Uyumlu Akıllı Evcil Hayvan Tasma Sistemi</div>
      </footer>
    `;
  }

  function bindNavLinks() {
    document.querySelectorAll("a[data-nav]").forEach((a) => {
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        navigate(a.getAttribute("href"));
      });
    });
  }

  // ============================================================================
  // VIEW: HOME PAGE (/) — NO PUBLIC TAG DIRECTORY (PRIVACY PROTECTION)
  // ============================================================================
  async function renderHome() {
    document.title = "PatiNFC — Akıllı NFC Evcil Hayvan Tasması";

    appEl.innerHTML = `
      ${renderHeader()}
      <main class="container">
        <section class="card" style="text-align:center;padding:30px 22px;">
          <span class="badge badge-primary">📡 NFC Akıllı Evcil Hayvan Tasması</span>
          <h1 class="page-title" style="margin-top:12px;">Tasmadaki NFC Etiketini Okutun</h1>
          <p class="page-subtitle" style="max-width:480px;margin:8px auto 0;">
            Her PatiNFC tasma kendine özel gizli bağlantıya sahiptir. Evcil hayvanınızın tasmasını aktive etmek
            veya bulduğunuz bir evcil hayvanın sahibine ulaşmak için telefonunuzu doğrudan tasmadaki <strong>NFC</strong>
            bölgesine yaklaştırın.
          </p>
        </section>

        <section class="card">
          <h2 class="section-title">Nasıl Çalışır?</h2>
          <div class="detail-list">
            <div class="detail-item" style="justify-content:flex-start;text-align:left;">
              <span class="step-num">1</span>
              <div>
                <strong>İlk Okutma (Tasma Sahibi):</strong> Yasal KVKK ve açık rıza onayları verilerek evcil hayvan ve iletişim bilgileri kaydedilir.
              </div>
            </div>
            <div class="detail-item" style="justify-content:flex-start;text-align:left;">
              <span class="step-num">2</span>
              <div>
                <strong>Kayıp Durumunda (Bulan Kişi):</strong> Aynı tasma bağlantısı okutulduğunda tek dokunuşla arama, WhatsApp ve konum paylaşımı ekranı açılır.
              </div>
            </div>
            <div class="detail-item" style="justify-content:flex-start;text-align:left;">
              <span class="step-num">3</span>
              <div>
                <strong>Gizlilik & Arama Motoru Koruması:</strong> Tüm tasma sayfaları arama motorlarına kapalıdır (<code>noindex, nofollow</code>) ve başka kullanıcıların tasmaları listelenmez.
              </div>
            </div>
          </div>
        </section>
      </main>
      ${renderFooter()}
    `;
    bindNavLinks();
  }

  function bindCopyButtons() {
    document.querySelectorAll(".copy-url-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const url = btn.getAttribute("data-url");
        try {
          await navigator.clipboard.writeText(url);
          showToast(`Kopyalandı: ${url}`, "success");
        } catch {
          showToast(url);
        }
      });
    });
  }

  // ============================================================================
  // VIEW: ADMIN TAG MANAGEMENT (/admin) — PASSWORD PROTECTED
  // ============================================================================
  function getAdminKey() {
    return sessionStorage.getItem("patinfc_admin_key") || "";
  }

  function renderAdminLogin() {
    document.title = "Yönetici Girişi — PatiNFC";
    appEl.innerHTML = `
      ${renderHeader("Yönetici")}
      <main class="container">
        <section class="card" style="max-width:440px;margin:24px auto;">
          <span class="badge badge-primary">🔒 Korumalı Yönetim Paneli</span>
          <h1 class="page-title">Yönetici Girişi</h1>
          <p class="page-subtitle" style="margin-bottom:16px;">
            Başka kullanıcıların tasma bağlantılarının gizliliğini korumak için tasma listesi ve yeni kod üretimi şifre ile korunmaktadır.
          </p>
          <form id="admin-login-form" class="form-grid">
            <div class="field">
              <label for="admin-key-input">Yönetici Şifresi</label>
              <input id="admin-key-input" type="password" placeholder="Yönetici şifresini girin" required autofocus />
            </div>
            <button type="submit" class="btn btn-primary btn-full">Giriş Yap</button>
          </form>
        </section>
      </main>
      ${renderFooter()}
    `;
    bindNavLinks();
    document.getElementById("admin-login-form").onsubmit = async (e) => {
      e.preventDefault();
      const key = document.getElementById("admin-key-input").value.trim();
      try {
        await api("/api/admin/login", { method: "POST", body: JSON.stringify({ admin_key: key }) });
        sessionStorage.setItem("patinfc_admin_key", key);
        showToast("Yönetici girişi başarılı.", "success");
        renderAdmin();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  async function renderAdmin() {
    const adminKey = getAdminKey();
    if (!adminKey) {
      renderAdminLogin();
      return;
    }

    document.title = "Tasma Yönetimi — PatiNFC";
    let tags = [];
    try {
      const res = await api("/api/tags", { headers: { "X-Admin-Key": adminKey } });
      tags = res.tags;
    } catch (err) {
      if (err.status === 401) {
        sessionStorage.removeItem("patinfc_admin_key");
        renderAdminLogin();
        return;
      }
      showToast(err.message, "error");
      return;
    }

    const origin = window.location.origin;

    appEl.innerHTML = `
      ${renderHeader("Yönetim", true)}
      <main class="container-wide">
        <section class="card">
          <h1 class="page-title">NFC Tasma Kodları Yönetimi</h1>
          <p class="page-subtitle">
            Ürettiğiniz yeni 3D NFC tasmaları için kod oluşturun. Gerçek satışlarda başkalarının link tahmin edememesi için
            <strong>Rastgele Güvenli Kod</strong> (ör. <code>/k8p3m2x7</code>) seçeneğini kullanmanız önerilir.
          </p>
          <div class="form-row-2" style="margin-top:16px;">
            <form id="add-single-form" class="card-soft">
              <div class="field">
                <label for="new-tag-id">Özel Tasma Kodu Ekle</label>
                <div style="display:flex;gap:8px;">
                  <input id="new-tag-id" type="text" placeholder="ör. 5 veya pati-05" required maxlength="24" />
                  <button type="submit" class="btn btn-primary btn-sm">Ekle</button>
                </div>
              </div>
            </form>
            <form id="add-batch-form" class="card-soft">
              <div class="field">
                <label for="batch-count">Toplu Tasma Kodu Üret</label>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <input id="batch-count" type="number" min="1" max="50" value="4" style="width:74px;" required />
                  <select id="batch-mode" style="flex:1;min-width:130px;">
                    <option value="random">Rastgele Güvenli (Önerilen)</option>
                    <option value="sequential">Sıralı Sayı (5, 6, 7...)</option>
                  </select>
                  <button type="submit" class="btn btn-outline btn-sm">Üret</button>
                </div>
              </div>
            </form>
          </div>
        </section>

        <section class="card">
          <h2 class="section-title">Kayıtlı Tasmalar (${tags.length})</h2>
          <div class="tag-grid">
            ${tags
              .map((t) => {
                const isAct = t.status === "active";
                const sp = speciesInfo(t.pet_species);
                const fullUrl = `${origin}/${t.id}`;
                return `
                  <div class="tag-tile">
                    <div class="tag-tile-head">
                      <strong>Tasma #${esc(t.id)}</strong>
                      ${
                        isAct
                          ? t.lost_mode
                            ? `<span class="badge badge-danger">🚨 Kayıp</span>`
                            : `<span class="badge badge-success">✓ Aktif</span>`
                          : `<span class="badge badge-warn">Boş</span>`
                      }
                    </div>
                    <div style="font-size:0.86rem;color:var(--text-muted);">
                      ${isAct ? `${sp.emoji} ${esc(t.pet_name)} • ${t.scan_count} tarama` : "Henüz aktive edilmedi"}
                    </div>
                    <div class="tag-url-box">${esc(fullUrl)}</div>
                    <div style="display:flex;gap:8px;">
                      <a href="/${esc(t.id)}" rel="nofollow" class="btn btn-primary btn-sm" style="flex:1;" data-nav>Aç</a>
                      <button type="button" class="btn btn-outline btn-sm copy-url-btn" data-url="${esc(fullUrl)}">URL Kopyala</button>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </section>
      </main>
      ${renderFooter()}
    `;

    bindNavLinks();
    bindCopyButtons();

    document.getElementById("admin-logout-btn").onclick = () => {
      sessionStorage.removeItem("patinfc_admin_key");
      showToast("Yönetici oturumu kapatıldı.");
      renderAdminLogin();
    };

    document.getElementById("add-single-form").onsubmit = async (e) => {
      e.preventDefault();
      const id = document.getElementById("new-tag-id").value.trim();
      try {
        const res = await api("/api/tags", {
          method: "POST",
          headers: { "X-Admin-Key": adminKey },
          body: JSON.stringify({ id }),
        });
        if (res.created.length) {
          showToast(`Tasma #${res.created[0]} oluşturuldu.`, "success");
          renderAdmin();
        } else {
          showToast("Bu tasma kodu zaten mevcut.", "error");
        }
      } catch (err) {
        showToast(err.message, "error");
      }
    };

    document.getElementById("add-batch-form").onsubmit = async (e) => {
      e.preventDefault();
      const count = parseInt(document.getElementById("batch-count").value, 10);
      const mode = document.getElementById("batch-mode").value;
      try {
        const res = await api("/api/tags", {
          method: "POST",
          headers: { "X-Admin-Key": adminKey },
          body: JSON.stringify({ count, mode }),
        });
        showToast(`${res.created.length} yeni tasma kodu oluşturuldu.`, "success");
        renderAdmin();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  // ============================================================================
  // VIEW: LEGAL PAGES (/kvkk, /acik-riza, /kullanim-kosullari, /gizlilik)
  // ============================================================================
  async function renderLegalPage(docKey) {
    const legal = await getLegal();
    const doc = legal.docs[docKey];
    if (!doc) {
      renderNotFound();
      return;
    }
    document.title = `${doc.title} — PatiNFC`;
    appEl.innerHTML = `
      ${renderHeader("Yasal Bilgilendirme")}
      <main class="container">
        <article class="card">
          <span class="badge badge-primary">Sürüm v${esc(doc.version)} • ${esc(doc.updated_at)}</span>
          <h1 class="page-title">${esc(doc.title)}</h1>
          <div style="margin-top:18px;">
            ${doc.sections
              .map(
                (s) => `
                <h2 style="font-size:1.02rem;color:var(--primary);margin:18px 0 6px;">${esc(s.heading)}</h2>
                <p style="margin:0 0 10px;font-size:0.94rem;">${esc(s.body)}</p>
              `
              )
              .join("")}
          </div>
          <div style="margin-top:22px;">
            <a href="/" class="btn btn-outline btn-sm" data-nav>← Ana Sayfaya Dön</a>
          </div>
        </article>
      </main>
      ${renderFooter()}
    `;
    bindNavLinks();
  }

  // ============================================================================
  // VIEW: TAG ROUTE (/<tag_id>) — ACTIVATION OR PUBLIC LOST-PET CARD
  // ============================================================================
  async function renderTagRoute(tagId) {
    try {
      const tag = await api(`/api/tag/${encodeURIComponent(tagId)}?count=1`);
      if (tag.status === "unclaimed") {
        renderActivationForm(tag.id);
      } else {
        renderPublicPetCard(tag);
      }
    } catch (err) {
      if (err.status === 404) {
        renderUnknownTag(tagId);
      } else {
        appEl.innerHTML = `
          ${renderHeader()}
          <main class="container">
            <div class="card">
              <h1 class="page-title">Bir Hata Oluştu</h1>
              <p class="page-subtitle">${esc(err.message)}</p>
            </div>
          </main>
          ${renderFooter()}
        `;
        bindNavLinks();
      }
    }
  }

  function renderUnknownTag(tagId) {
    document.title = `Geçersiz Tasma Kodu — PatiNFC`;
    appEl.innerHTML = `
      ${renderHeader()}
      <main class="container">
        <div class="card" style="text-align:center;padding:34px 22px;">
          <div style="font-size:2.6rem;margin-bottom:8px;">🔎</div>
          <h1 class="page-title">Geçersiz veya Tanımsız Tasma Kodu</h1>
          <p class="page-subtitle" style="margin-bottom:18px;">
            Aradığınız tasma bağlantısı sistemde bulunamadı. Lütfen evcil hayvanın tasmasındaki NFC etiketini telefonunuza tekrar yaklaştırarak okutun.
          </p>
          <a href="/" rel="nofollow" class="btn btn-outline" data-nav>Ana Sayfaya Dön</a>
        </div>
      </main>
      ${renderFooter()}
    `;
    bindNavLinks();
  }

  // ============================================================================
  // STATE 1: FIRST-TIME ACTIVATION + KVKK CONSENT FORM
  // ============================================================================
  function renderActivationForm(tagId) {
    document.title = `Tasma #${tagId} Aktivasyon — PatiNFC`;
    let selectedSpecies = "kedi";
    let photoDataUrl = null;

    appEl.innerHTML = `
      ${renderHeader(`Tasma #${tagId}`)}
      <main class="container">
        <section class="card">
          <span class="badge badge-warn">✨ İlk Aktivasyon • Henüz Kayıtlı Değil</span>
          <h1 class="page-title">NFC Tasmanızı Aktive Edin</h1>
          <p class="page-subtitle">
            Bu tasma (<code>/${esc(tagId)}</code>) ilk kez okutuldu. Yasal onayları tamamlayıp iletişim bilgilerinizi kaydettiğinizde,
            evcil hayvanınız kaybolursa bu aynı NFC linkini okutan kişiler size doğrudan ulaşabilecektir.
          </p>
        </section>

        <form id="activation-form" novalidate>
          <!-- STEP 1: PET DETAILS -->
          <section class="card">
            <h2 class="section-title"><span class="step-num">1</span> Evcil Hayvan Bilgileri</h2>
            <div class="form-grid">
              <div class="field">
                <label>Türü <span class="req">*</span></label>
                <div class="species-group" id="species-group">
                  <button type="button" class="species-btn active" data-species="kedi"><span class="emoji">🐱</span>Kedi</button>
                  <button type="button" class="species-btn" data-species="kopek"><span class="emoji">🐶</span>Köpek</button>
                  <button type="button" class="species-btn" data-species="diger"><span class="emoji">🐾</span>Diğer</button>
                </div>
              </div>

              <div class="form-row-2">
                <div class="field">
                  <label for="pet_name">Evcil Hayvanın Adı <span class="req">*</span></label>
                  <input id="pet_name" name="pet_name" type="text" placeholder="ör. Pamuk, Tarçın" maxlength="60" required />
                </div>
                <div class="field">
                  <label for="pet_breed">Cins / Renk (İsteğe bağlı)</label>
                  <input id="pet_breed" name="pet_breed" type="text" placeholder="ör. Tekir, Golden" maxlength="60" />
                </div>
              </div>

              <div class="field">
                <label>Fotoğraf (İsteğe bağlı, maks. 3 MB)</label>
                <div class="photo-picker">
                  <div class="photo-preview" id="photo-preview">🐱</div>
                  <div style="display:flex;flex-direction:column;gap:6px;">
                    <input id="photo-input" type="file" accept="image/jpeg,image/png,image/webp" />
                    <span class="field-hint" style="margin:0;">JPG, PNG veya WebP yükleyebilirsiniz.</span>
                  </div>
                </div>
              </div>

              <div class="field">
                <label for="pet_notes">Sağlık, İlaç, Alerji veya Davranış Notu (İsteğe bağlı)</label>
                <textarea id="pet_notes" name="pet_notes" maxlength="500" placeholder="ör. Kısır, insülin kullanıyor, yabancılardan korkar, lütfen kovalamayın."></textarea>
              </div>

              <div class="field">
                <label for="microchip_no">Mikroçip Numarası (İsteğe bağlı)</label>
                <input id="microchip_no" name="microchip_no" type="text" maxlength="40" placeholder="ör. 900123456789012" />
              </div>
            </div>
          </section>

          <!-- STEP 2: OWNER CONTACT & PIN -->
          <section class="card">
            <h2 class="section-title"><span class="step-num">2</span> Sahip İletişim Bilgileri & Yönetim PIN'i</h2>
            <div class="form-grid">
              <div class="notice-box">
                <strong>KVKK Veri Minimizasyonu Uyarısı:</strong> Bu alana yazdığınız iletişim bilgileri tasmayı okutan herkes tarafından görülür.
                Kişisel güvenliğiniz için <strong>açık ev/daire adresi veya T.C. kimlik numarası girmeyiniz</strong>; yalnızca telefon ve ilçe/mahalle yeterlidir.
              </div>

              <div class="field">
                <label for="owner_name">Adınız veya Hitap <span class="req">*</span></label>
                <input id="owner_name" name="owner_name" type="text" placeholder="ör. Burak Y." maxlength="80" required />
              </div>

              <div class="form-row-2">
                <div class="field">
                  <label for="phone_primary">Ana Telefon Numarası <span class="req">*</span></label>
                  <input id="phone_primary" name="phone_primary" type="tel" placeholder="05XX XXX XX XX" maxlength="32" required />
                </div>
                <div class="field">
                  <label for="phone_secondary">Yedek Telefon (İsteğe bağlı)</label>
                  <input id="phone_secondary" name="phone_secondary" type="tel" placeholder="05XX XXX XX XX" maxlength="32" />
                </div>
              </div>

              <div class="form-row-2">
                <label class="toggle-row">
                  <span>💬 WhatsApp butonu göster</span>
                  <input id="whatsapp_enabled" type="checkbox" checked />
                </label>
                <label class="toggle-row">
                  <span>✉️ SMS butonu göster</span>
                  <input id="sms_enabled" type="checkbox" checked />
                </label>
              </div>

              <div class="form-row-2">
                <div class="field">
                  <label for="district">İl / İlçe / Mahalle (İsteğe bağlı)</label>
                  <input id="district" name="district" type="text" placeholder="ör. İstanbul / Kadıköy" maxlength="100" />
                </div>
                <div class="field">
                  <label for="reward_note">Bulan Kişiye Özel Not / Ödül</label>
                  <input id="reward_note" name="reward_note" type="text" placeholder="ör. Bulan kişiye ödül verilecektir" maxlength="160" />
                </div>
              </div>

              <div class="card-soft">
                <div class="form-row-2">
                  <div class="field">
                    <label for="pin">Yönetim PIN Kodu (4–6 rakam) <span class="req">*</span></label>
                    <input id="pin" name="pin" type="password" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="ör. 1923" required />
                  </div>
                  <div class="field">
                    <label for="pin_confirm">PIN Kodu Tekrar <span class="req">*</span></label>
                    <input id="pin_confirm" name="pin_confirm" type="password" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="Aynı PIN'i girin" required />
                  </div>
                </div>
                <div class="field-hint">
                  Bu PIN kodunu daha sonra bilgilerinizi düzenlemek, <strong>Kayıp Alarmı</strong> açmak veya <strong>KVKK m.11 kapsamında verilerinizi silmek</strong> için kullanacaksınız. PIN düz metin olarak saklanmaz.
                </div>
              </div>
            </div>
          </section>

          <!-- STEP 3: KVKK & LEGAL CONSENTS (UNBUNDLED, UNCHECKED BY DEFAULT) -->
          <section class="card">
            <h2 class="section-title"><span class="step-num">3</span> Yasal Bilgilendirme ve KVKK Onayları</h2>
            <p class="page-subtitle" style="margin-bottom:14px;">
              6698 sayılı Kişisel Verilerin Korunması Kanunu gereği aşağıdaki metinleri okuyup ayrı ayrı onaylamanız gerekmektedir. Onay zaman damganız hukuki ispat amacıyla kayıt altına alınır.
            </p>

            <div class="consent-list">
              <label class="consent-item" id="wrap-c1">
                <input type="checkbox" id="c_kvkk" />
                <span class="consent-text">
                  <button type="button" class="consent-link" data-doc="kvkk">6698 Sayılı KVKK Aydınlatma Metni</button>'ni okudum, kişisel verilerimin işlenme amaçları, saklama süresi ve KVKK m.11 kapsamındaki haklarım konusunda bilgilendirildim. <span class="req">*</span>
                </span>
              </label>

              <label class="consent-item" id="wrap-c2">
                <input type="checkbox" id="c_riza" />
                <span class="consent-text">
                  <strong>Açık Rıza (Alenileştirme):</strong>
                  <button type="button" class="consent-link" data-doc="acik_riza">Açık Rıza Metni</button>'ni okudum; 18 yaşından büyük olduğumu (veya yasal temsilci onayım bulunduğunu), paylaştığım iletişim ve profil bilgilerimin bu NFC bağlantısını okutan herkesçe görüntülenmesine özgür irademle <strong>açık rıza verdiğimi</strong> beyan ederim. <span class="req">*</span>
                </span>
              </label>

              <label class="consent-item" id="wrap-c3">
                <input type="checkbox" id="c_terms" />
                <span class="consent-text">
                  <button type="button" class="consent-link" data-doc="kullanim_kosullari">Kullanım Koşulları ve Sorumluluk Reddi</button> ile
                  <button type="button" class="consent-link" data-doc="gizlilik">Gizlilik Politikası</button>'nı okudum; girdiğim bilgilerin doğruluğundan ve hukuka uygunluğundan sorumlu olduğumu, platformun sorumluluk sınırları ile hizmet koşullarını kabul ediyorum. <span class="req">*</span>
                </span>
              </label>
            </div>

            <div style="margin-top:18px;">
              <button type="submit" id="activate-submit-btn" class="btn btn-primary btn-full">
                ✓ Yasal Metinleri Onayla ve Tasma #${esc(tagId)}'i Aktive Et
              </button>
            </div>

            <p style="margin:12px 2px 0;font-size:0.76rem;line-height:1.45;color:var(--text-muted);">
              Yasal bilgilendirme: Dijital tasma platformu ve NFC yönlendirme sisteminin aktif çalışma garantisi ilk aktivasyon tarihinden itibaren 1 (bir) yıl süreyle geçerlidir; 1 yıllık sürenin ardından hizmetin devamı veya yenilenmesi Platform koşullarına tabidir (Kullanım Koşulları m.6, KVKK Aydınlatma Metni m.7). Onaylarınız tarih, saat, IP ve metin sürümü (v1.1) ile hukuki ispat amacıyla kayıt altına alınır.
            </p>
          </section>
        </form>
      </main>
      ${renderFooter()}
    `;

    bindNavLinks();

    // Species buttons
    const previewEl = document.getElementById("photo-preview");
    document.querySelectorAll("#species-group .species-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#species-group .species-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        selectedSpecies = btn.getAttribute("data-species");
        if (!photoDataUrl) {
          previewEl.textContent = speciesInfo(selectedSpecies).emoji;
        }
      });
    });

    // Photo preview
    document.getElementById("photo-input").addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) {
        photoDataUrl = null;
        previewEl.textContent = speciesInfo(selectedSpecies).emoji;
        return;
      }
      if (file.size > 3 * 1024 * 1024) {
        showToast("Fotoğraf boyutu en fazla 3 MB olabilir.", "error");
        e.target.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        photoDataUrl = reader.result;
        previewEl.innerHTML = `<img src="${esc(photoDataUrl)}" alt="Önizleme" />`;
      };
      reader.readAsDataURL(file);
    });

    // Highlight checked consent items + bind legal document modals
    [["c_kvkk", "wrap-c1"], ["c_riza", "wrap-c2"], ["c_terms", "wrap-c3"]].forEach(([cid, wid]) => {
      const cb = document.getElementById(cid);
      const wrap = document.getElementById(wid);
      cb.addEventListener("change", () => wrap.classList.toggle("checked", cb.checked));
    });

    document.querySelectorAll(".consent-link").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openLegalModal(btn.getAttribute("data-doc"));
      });
    });

    // Form submit
    document.getElementById("activation-form").onsubmit = async (e) => {
      e.preventDefault();
      const petName = document.getElementById("pet_name").value.trim();
      const ownerName = document.getElementById("owner_name").value.trim();
      const phonePrimary = document.getElementById("phone_primary").value.trim();
      const pin = document.getElementById("pin").value.trim();
      const pinConfirm = document.getElementById("pin_confirm").value.trim();
      const cKvkk = document.getElementById("c_kvkk").checked;
      const cRiza = document.getElementById("c_riza").checked;
      const cTerms = document.getElementById("c_terms").checked;

      if (!petName) return showToast("Lütfen evcil hayvanınızın adını girin.", "error");
      if (ownerName.length < 2) return showToast("Lütfen adınızı veya hitap bilginizi girin.", "error");
      if (!phonePrimary) return showToast("Lütfen ana telefon numaranızı girin.", "error");
      if (!/^\d{4,6}$/.test(pin)) return showToast("Yönetim PIN kodu 4 ile 6 rakam arasında olmalıdır.", "error");
      if (pin !== pinConfirm) return showToast("Girdiğiniz iki PIN kodu birbiriyle eşleşmiyor.", "error");
      if (!(cKvkk && cRiza && cTerms)) {
        return showToast("Devam etmek için tüm KVKK ve yasal onay kutularını işaretlemeniz gerekir.", "error");
      }

      const btn = document.getElementById("activate-submit-btn");
      btn.disabled = true;
      btn.textContent = "Kaydediliyor...";

      try {
        const res = await api(`/api/tag/${encodeURIComponent(tagId)}/activate`, {
          method: "POST",
          body: JSON.stringify({
            pet_name: petName,
            pet_species: selectedSpecies,
            pet_breed: document.getElementById("pet_breed").value.trim(),
            pet_notes: document.getElementById("pet_notes").value.trim(),
            microchip_no: document.getElementById("microchip_no").value.trim(),
            photo_data_url: photoDataUrl,
            owner_name: ownerName,
            phone_primary: phonePrimary,
            phone_secondary: document.getElementById("phone_secondary").value.trim(),
            whatsapp_enabled: document.getElementById("whatsapp_enabled").checked,
            sms_enabled: document.getElementById("sms_enabled").checked,
            district: document.getElementById("district").value.trim(),
            reward_note: document.getElementById("reward_note").value.trim(),
            pin,
            consent_kvkk_aydinlatma: cKvkk,
            consent_acik_riza: cRiza,
            consent_kullanim_kosullari: cTerms,
          }),
        });
        showToast("Tasmanız aktive edildi! Artık bu linkte iletişim bilgileriniz görünür.", "success");
        renderPublicPetCard(res.tag);
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
        btn.textContent = `✓ Yasal Metinleri Onayla ve Tasma #${tagId}'i Aktive Et`;
      }
    };
  }

  // ============================================================================
  // STATE 2: PUBLIC LOST-PET CONTACT CARD (SUBSEQUENT SCANS)
  // ============================================================================
  function renderPublicPetCard(tag) {
    const sp = speciesInfo(tag.pet_species);
    document.title = `${tag.pet_name} — Acil İletişim | PatiNFC`;

    const waMsg = encodeURIComponent(
      `Merhaba ${tag.owner_name}, ${tag.pet_name} isimli evcil hayvanınızı buldum ve NFC tasmasını okuttum!`
    );
    const waHref = tag.phone_primary_e164 ? `https://wa.me/${tag.phone_primary_e164}?text=${waMsg}` : "";
    const telHref = tag.phone_primary_e164 ? `tel:+${tag.phone_primary_e164}` : "";
    const smsHref = tag.phone_primary_e164 ? `sms:+${tag.phone_primary_e164}` : "";
    const secTelHref = tag.phone_secondary_e164 ? `tel:+${tag.phone_secondary_e164}` : "";

    appEl.innerHTML = `
      ${renderHeader(`Tasma #${tag.id}`)}
      <main class="container">
        ${
          tag.lost_mode
            ? `
            <div class="lost-banner" role="alert">
              <h2>🚨 ACİL KAYIP BİLDİRİMİ</h2>
              <p><strong>${esc(tag.pet_name)}</strong> şu an kayıp! Beni bulduysanız lütfen aşağıdaki butonlardan hemen sahibime ulaşın.</p>
            </div>
          `
            : `
            <div class="info-box" style="margin-bottom:14px;text-align:center;">
              🐾 <strong>Beni bulduysanız</strong> lütfen aşağıdaki tek dokunuşlu butonlarla sahibime ulaşın.
            </div>
          `
        }

        <section class="card pet-hero">
          <div class="pet-avatar">
            ${tag.photo_path ? `<img src="${esc(tag.photo_path)}" alt="${esc(tag.pet_name)}" />` : sp.emoji}
          </div>
          <h1 class="pet-name">${esc(tag.pet_name)}</h1>
          <div class="chip-row">
            <span class="badge badge-primary">${sp.emoji} ${esc(sp.label)}</span>
            ${tag.pet_breed ? `<span class="badge badge-muted">${esc(tag.pet_breed)}</span>` : ""}
            ${tag.district ? `<span class="badge badge-muted">📍 ${esc(tag.district)}</span>` : ""}
          </div>

          <div class="action-stack">
            ${
              telHref
                ? `<a href="${esc(telHref)}" class="btn btn-call btn-full">📞 Sahibini Hemen Ara — ${esc(tag.phone_primary)}</a>`
                : ""
            }
            ${
              tag.whatsapp_enabled && waHref
                ? `<a href="${esc(waHref)}" target="_blank" rel="nofollow noopener noreferrer" class="btn btn-whatsapp btn-full">💬 WhatsApp'tan Mesaj Gönder</a>`
                : ""
            }
            <div class="action-row-2">
              ${
                tag.whatsapp_enabled && tag.phone_primary_e164
                  ? `<button type="button" id="share-gps-btn" class="btn btn-outline btn-full">📍 Konumumu Gönder</button>`
                  : ""
              }
              ${
                tag.sms_enabled && smsHref
                  ? `<a href="${esc(smsHref)}" class="btn btn-outline btn-full">✉️ SMS Gönder</a>`
                  : ""
              }
            </div>
          </div>

          ${
            tag.pet_notes
              ? `
              <div class="medical-card">
                <h3>⚠️ Sağlık, İlaç ve Bakım Bilgisi</h3>
                <p>${esc(tag.pet_notes)}</p>
              </div>
            `
              : ""
          }

          ${
            tag.reward_note
              ? `
              <div class="info-box" style="margin-top:12px;text-align:left;">
                <strong>💛 Sahibinin Notu:</strong> ${esc(tag.reward_note)}
              </div>
            `
              : ""
          }
        </section>

        <section class="card">
          <h2 class="section-title">Sahip & Kimlik Detayları</h2>
          <div class="detail-list">
            <div class="detail-item">
              <span class="detail-label">Sahibi</span>
              <span class="detail-value">${esc(tag.owner_name)}</span>
            </div>
            <div class="detail-item">
              <span class="detail-label">Ana Telefon</span>
              <span class="detail-value"><a href="${esc(telHref)}">${esc(tag.phone_primary)}</a></span>
            </div>
            ${
              tag.phone_secondary
                ? `
                <div class="detail-item">
                  <span class="detail-label">Yedek Telefon</span>
                  <span class="detail-value"><a href="${esc(secTelHref)}">${esc(tag.phone_secondary)}</a></span>
                </div>
              `
                : ""
            }
            ${
              tag.district
                ? `
                <div class="detail-item">
                  <span class="detail-label">Bölge</span>
                  <span class="detail-value">${esc(tag.district)}</span>
                </div>
              `
                : ""
            }
            ${
              tag.microchip_no
                ? `
                <div class="detail-item">
                  <span class="detail-label">Mikroçip No</span>
                  <span class="detail-value" style="font-family:monospace;">${esc(tag.microchip_no)}</span>
                </div>
              `
                : ""
            }
          </div>

          <div class="owner-bar">
            <button type="button" id="owner-manage-btn" class="btn btn-outline btn-sm">
              🔒 Sahibi misiniz? Bilgileri Düzenle / KVKK Veri Silme
            </button>
          </div>
        </section>
      </main>
      ${renderFooter()}
    `;

    bindNavLinks();

    // GPS location share via WhatsApp (client-side only, never stored on server)
    const gpsBtn = document.getElementById("share-gps-btn");
    if (gpsBtn) {
      gpsBtn.addEventListener("click", () => {
        if (!navigator.geolocation) {
          showToast("Tarayıcınız konum paylaşımını desteklemiyor.", "error");
          return;
        }
        gpsBtn.disabled = true;
        gpsBtn.textContent = "📍 Konum alınıyor...";
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const { latitude, longitude } = pos.coords;
            const mapsUrl = `https://maps.google.com/?q=${latitude.toFixed(6)},${longitude.toFixed(6)}`;
            const msg = encodeURIComponent(
              `Merhaba ${tag.owner_name}, ${tag.pet_name} isimli evcil hayvanınızı buldum! Şu an bulunduğum konum: ${mapsUrl}`
            );
            gpsBtn.disabled = false;
            gpsBtn.textContent = "📍 Konumumu Gönder";
            window.open(`https://wa.me/${tag.phone_primary_e164}?text=${msg}`, "_blank", "noopener");
          },
          () => {
            gpsBtn.disabled = false;
            gpsBtn.textContent = "📍 Konumumu Gönder";
            showToast("Konum izni alınamadı. Dilerseniz WhatsApp içinden konum paylaşabilirsiniz.", "error");
          },
          { enableHighAccuracy: true, timeout: 10000 }
        );
      });
    }

    // Owner PIN Modal
    document.getElementById("owner-manage-btn").addEventListener("click", () => {
      openPinPrompt(tag.id);
    });
  }

  // ============================================================================
  // OWNER MANAGEMENT PANEL (PIN PROTECTED: EDIT / LOST MODE / KVKK ERASURE)
  // ============================================================================
  function openPinPrompt(tagId) {
    openModal(
      `Tasma #${tagId} — Sahip Doğrulama`,
      `
        <p>Bilgileri güncellemek, Kayıp Alarmını açıp kapatmak veya <strong>KVKK m.11</strong> kapsamında tüm verilerinizi silmek için aktivasyonda belirlediğiniz PIN kodunu girin.</p>
        <form id="pin-verify-form" class="field" style="margin-top:12px;">
          <label for="verify-pin-input">Yönetim PIN Kodu</label>
          <input id="verify-pin-input" type="password" inputmode="numeric" maxlength="6" placeholder="4-6 haneli PIN" required autofocus />
        </form>
      `,
      `
        <button type="button" class="btn btn-outline btn-sm" id="pin-cancel-btn">İptal</button>
        <button type="submit" form="pin-verify-form" class="btn btn-primary btn-sm" id="pin-submit-btn">Doğrula</button>
      `
    );

    document.getElementById("pin-cancel-btn").onclick = closeModal;
    document.getElementById("pin-verify-form").onsubmit = async (e) => {
      e.preventDefault();
      const pin = document.getElementById("verify-pin-input").value.trim();
      const btn = document.getElementById("pin-submit-btn");
      btn.disabled = true;
      try {
        const res = await api(`/api/tag/${encodeURIComponent(tagId)}/verify-pin`, {
          method: "POST",
          body: JSON.stringify({ pin }),
        });
        closeModal();
        renderOwnerDashboard(res.tag, pin, res.last_consent);
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  }

  function renderOwnerDashboard(tag, pin, lastConsent) {
    document.title = `Tasma #${tag.id} Yönetimi — PatiNFC`;
    let newPhotoDataUrl = null;
    let removePhoto = false;

    appEl.innerHTML = `
      ${renderHeader(`Yönetim • #${tag.id}`)}
      <main class="container">
        <section class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <div>
              <span class="badge badge-success">🔓 Sahip Oturumu Açık</span>
              <h1 class="page-title" style="margin-top:8px;">Tasma #${esc(tag.id)} Ayarları</h1>
            </div>
            <button type="button" id="back-to-card-btn" class="btn btn-outline btn-sm">← Kart Görünümüne Dön</button>
          </div>
          <p class="page-subtitle">
            Aktivasyon: ${esc(formatDateTR(tag.activated_at))} • Toplam tarama: <strong>${tag.scan_count}</strong>
          </p>
        </section>

        <form id="owner-edit-form" class="card">
          <h2 class="section-title">Profil & Kayıp Alarmı</h2>
          <div class="form-grid">
            <label class="toggle-row" style="border-color:${tag.lost_mode ? "#dc2626" : "var(--border)"};background:${tag.lost_mode ? "#fef2f2" : "var(--surface-soft)"};">
              <span>🚨 <strong>KAYIP ALARMI MODU</strong> (Tasma sayfasında kırmızı acil uyarı gösterir)</span>
              <input id="ed_lost_mode" type="checkbox" ${tag.lost_mode ? "checked" : ""} />
            </label>

            <div class="form-row-2">
              <div class="field">
                <label for="ed_pet_name">Evcil Hayvan Adı</label>
                <input id="ed_pet_name" type="text" value="${esc(tag.pet_name)}" required maxlength="60" />
              </div>
              <div class="field">
                <label for="ed_pet_species">Türü</label>
                <select id="ed_pet_species">
                  <option value="kedi" ${tag.pet_species === "kedi" ? "selected" : ""}>🐱 Kedi</option>
                  <option value="kopek" ${tag.pet_species === "kopek" ? "selected" : ""}>🐶 Köpek</option>
                  <option value="diger" ${tag.pet_species === "diger" ? "selected" : ""}>🐾 Diğer</option>
                </select>
              </div>
            </div>

            <div class="form-row-2">
              <div class="field">
                <label for="ed_pet_breed">Cins / Renk</label>
                <input id="ed_pet_breed" type="text" value="${esc(tag.pet_breed)}" maxlength="60" />
              </div>
              <div class="field">
                <label for="ed_microchip">Mikroçip No</label>
                <input id="ed_microchip" type="text" value="${esc(tag.microchip_no)}" maxlength="40" />
              </div>
            </div>

            <div class="field">
              <label>Fotoğraf Güncelle</label>
              <div class="photo-picker">
                <div class="photo-preview" id="ed-photo-preview">
                  ${tag.photo_path ? `<img src="${esc(tag.photo_path)}" alt="Fotoğraf" />` : speciesInfo(tag.pet_species).emoji}
                </div>
                <div style="display:flex;flex-direction:column;gap:6px;">
                  <input id="ed-photo-input" type="file" accept="image/jpeg,image/png,image/webp" />
                  ${tag.photo_path ? `<button type="button" id="remove-photo-btn" class="btn btn-outline btn-sm" style="width:fit-content;">Fotoğrafı Kaldır</button>` : ""}
                </div>
              </div>
            </div>

            <div class="field">
              <label for="ed_pet_notes">Sağlık / İlaç / Davranış Notu</label>
              <textarea id="ed_pet_notes" maxlength="500">${esc(tag.pet_notes)}</textarea>
            </div>

            <div class="form-row-2">
              <div class="field">
                <label for="ed_owner_name">Sahip Adı / Hitap</label>
                <input id="ed_owner_name" type="text" value="${esc(tag.owner_name)}" required maxlength="80" />
              </div>
              <div class="field">
                <label for="ed_district">İl / İlçe / Mahalle</label>
                <input id="ed_district" type="text" value="${esc(tag.district)}" maxlength="100" />
              </div>
            </div>

            <div class="form-row-2">
              <div class="field">
                <label for="ed_phone_primary">Ana Telefon</label>
                <input id="ed_phone_primary" type="tel" value="${esc(tag.phone_primary)}" required maxlength="32" />
              </div>
              <div class="field">
                <label for="ed_phone_secondary">Yedek Telefon</label>
                <input id="ed_phone_secondary" type="tel" value="${esc(tag.phone_secondary)}" maxlength="32" />
              </div>
            </div>

            <div class="form-row-2">
              <label class="toggle-row">
                <span>💬 WhatsApp göster</span>
                <input id="ed_whatsapp" type="checkbox" ${tag.whatsapp_enabled ? "checked" : ""} />
              </label>
              <label class="toggle-row">
                <span>✉️ SMS göster</span>
                <input id="ed_sms" type="checkbox" ${tag.sms_enabled ? "checked" : ""} />
              </label>
            </div>

            <div class="field">
              <label for="ed_reward">Özel Not / Ödül</label>
              <input id="ed_reward" type="text" value="${esc(tag.reward_note)}" maxlength="160" />
            </div>

            <div class="field">
              <label for="ed_new_pin">Yeni PIN Belirle (Değiştirmek istemiyorsanız boş bırakın)</label>
              <input id="ed_new_pin" type="password" inputmode="numeric" maxlength="6" placeholder="İsteğe bağlı 4-6 rakam" />
            </div>

            <button type="submit" id="save-edit-btn" class="btn btn-primary btn-full">Değişiklikleri Kaydet</button>
          </div>
        </form>

        <section class="card">
          <h2 class="section-title">⚖️ KVKK Madde 11 Haklarınız</h2>
          <p class="page-subtitle" style="margin-bottom:14px;">
            Son yasal onay sürümü: <strong>v${esc(tag.legal_version)}</strong>
            ${lastConsent ? ` • Son işlem: ${esc(formatDateTR(lastConsent.created_at))}` : ""}
          </p>
          <button type="button" id="download-receipt-btn" class="btn btn-outline btn-sm">
            📄 KVKK Onay Kaydı Belgesini İndir (JSON)
          </button>

          <div class="danger-zone">
            <h4>Açık Rızayı Geri Çek ve Tüm Verileri Kalıcı Olarak Sil</h4>
            <p>
              KVKK m.11 uyarınca açık rızanızı dilediğiniz an geri çekebilirsiniz. Bu işlem adınızı, telefon numaralarınızı,
              fotoğrafı ve tüm profil verilerinizi kalıcı olarak siler ve <code>/${esc(tag.id)}</code> tasma bağlantısını tekrar ilk aktivasyon durumuna sıfırlar.
            </p>
            <button type="button" id="erase-tag-btn" class="btn btn-danger btn-sm">
              🗑️ Rızayı Geri Çek ve Tüm Verilerimi Sil
            </button>
          </div>
        </section>
      </main>
      ${renderFooter()}
    `;

    bindNavLinks();

    document.getElementById("back-to-card-btn").onclick = () => renderTagRoute(tag.id);

    const edPhotoInput = document.getElementById("ed-photo-input");
    const edPreview = document.getElementById("ed-photo-preview");
    edPhotoInput.addEventListener("change", (e) => {
      const f = e.target.files[0];
      if (!f) return;
      if (f.size > 3 * 1024 * 1024) {
        showToast("Fotoğraf en fazla 3 MB olabilir.", "error");
        e.target.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        newPhotoDataUrl = reader.result;
        removePhoto = false;
        edPreview.innerHTML = `<img src="${esc(newPhotoDataUrl)}" alt="Önizleme" />`;
      };
      reader.readAsDataURL(f);
    });

    const remBtn = document.getElementById("remove-photo-btn");
    if (remBtn) {
      remBtn.onclick = () => {
        removePhoto = true;
        newPhotoDataUrl = null;
        edPreview.textContent = speciesInfo(document.getElementById("ed_pet_species").value).emoji;
        showToast("Fotoğraf kaydettiğinizde kaldırılacak.");
      };
    }

    document.getElementById("owner-edit-form").onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("save-edit-btn");
      saveBtn.disabled = true;
      const newPinVal = document.getElementById("ed_new_pin").value.trim();
      try {
        const res = await api(`/api/tag/${encodeURIComponent(tag.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            pin,
            new_pin: newPinVal,
            lost_mode: document.getElementById("ed_lost_mode").checked,
            pet_name: document.getElementById("ed_pet_name").value.trim(),
            pet_species: document.getElementById("ed_pet_species").value,
            pet_breed: document.getElementById("ed_pet_breed").value.trim(),
            microchip_no: document.getElementById("ed_microchip").value.trim(),
            pet_notes: document.getElementById("ed_pet_notes").value.trim(),
            owner_name: document.getElementById("ed_owner_name").value.trim(),
            district: document.getElementById("ed_district").value.trim(),
            phone_primary: document.getElementById("ed_phone_primary").value.trim(),
            phone_secondary: document.getElementById("ed_phone_secondary").value.trim(),
            whatsapp_enabled: document.getElementById("ed_whatsapp").checked,
            sms_enabled: document.getElementById("ed_sms").checked,
            reward_note: document.getElementById("ed_reward").value.trim(),
            photo_data_url: newPhotoDataUrl,
            remove_photo: removePhoto,
          }),
        });
        showToast("Bilgileriniz güncellendi!", "success");
        renderPublicPetCard(res.tag);
      } catch (err) {
        showToast(err.message, "error");
        saveBtn.disabled = false;
      }
    };

    document.getElementById("download-receipt-btn").onclick = async () => {
      try {
        const receipt = await api(`/api/tag/${encodeURIComponent(tag.id)}/consent-receipt`, {
          method: "POST",
          body: JSON.stringify({ pin }),
        });
        const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `kvkk_onay_belgesi_tasma_${tag.id}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast("KVKK onay belgesi indirildi.", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    };

    document.getElementById("erase-tag-btn").onclick = () => {
      openModal(
        "KVKK Kalıcı Veri Silme Onayı",
        `<p><strong>${esc(tag.pet_name)}</strong> profiline ait tüm iletişim bilgileriniz, fotoğrafınız ve PIN kodunuz kalıcı olarak silinecek ve <code>/${esc(tag.id)}</code> tasma linki tekrar boş (aktivasyon bekliyor) durumuna dönecektir. Onaylıyor musunuz?</p>`,
        `
          <button type="button" class="btn btn-outline btn-sm" id="erase-cancel-btn">Vazgeç</button>
          <button type="button" class="btn btn-danger btn-sm" id="erase-confirm-btn">Evet, Tüm Verilerimi Sil</button>
        `
      );
      document.getElementById("erase-cancel-btn").onclick = closeModal;
      document.getElementById("erase-confirm-btn").onclick = async () => {
        try {
          await api(`/api/tag/${encodeURIComponent(tag.id)}/erase`, {
            method: "POST",
            body: JSON.stringify({ pin }),
          });
          closeModal();
          showToast("Açık rızanız geri çekildi ve tüm kişisel verileriniz silindi.", "success");
          renderActivationForm(tag.id);
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    };
  }

  function renderNotFound() {
    appEl.innerHTML = `
      ${renderHeader()}
      <main class="container">
        <div class="card" style="text-align:center;">
          <h1 class="page-title">Sayfa Bulunamadı</h1>
          <a href="/" class="btn btn-primary" data-nav>Ana Sayfaya Dön</a>
        </div>
      </main>
      ${renderFooter()}
    `;
    bindNavLinks();
  }

  // ============================================================================
  // ROUTER
  // ============================================================================
  function route() {
    const params = new URLSearchParams(window.location.search);
    const idParam = (params.get("id") || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (idParam) {
      try { window.history.replaceState({}, "", `${BASE}/${encodeURIComponent(idParam)}`); } catch (e) {}
      return renderTagRoute(idParam);
    }
    const pParam = (params.get("p") || "").replace(/^\/+/, "");
    if (pParam) {
      try { window.history.replaceState({}, "", `${BASE}/${pParam}`); } catch (e) {}
    }

    let rawPath = window.location.pathname.replace(/\/+$/, "") || "/";
    if (rawPath === BASE || rawPath === BASE + "/index.html" || rawPath === BASE + "/app" || rawPath === BASE + "/app.html") {
      rawPath = "/";
    } else if (rawPath.startsWith(BASE + "/")) {
      rawPath = rawPath.slice(BASE.length);
    }

    if (rawPath === "/") return renderHome();
    if (rawPath === "/admin") return renderAdmin();
    if (rawPath === "/kvkk") return renderLegalPage("kvkk");
    if (rawPath === "/acik-riza") return renderLegalPage("acik_riza");
    if (rawPath === "/kullanim-kosullari") return renderLegalPage("kullanim_kosullari");
    if (rawPath === "/gizlilik") return renderLegalPage("gizlilik");

    const m = rawPath.match(/^\/([a-zA-Z0-9_-]{1,24})$/);
    if (m) return renderTagRoute(m[1]);
    return renderNotFound();
  }

  window.addEventListener("popstate", route);
  route();
})();
