/* Infinite Arms — Drop-in Support Ticket Widget (Shadow DOM, zero dependencies) */
(function (global) {
  "use strict";

  var TAG_NAME = "infinite-arms-support";
  var MOBILE_BREAKPOINT = 640;

  function sanitizeRoute(raw) {
    try {
      var pathname = raw ? String(raw) : (global.location ? global.location.pathname : "/");
      if (/^https?:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
      pathname = pathname.split(/[?#]/)[0] || "/";
      if (!pathname.startsWith("/") || pathname.startsWith("//")) return "/";
      return pathname.replace(/\/{2,}/g, "/").slice(0, 200);
    } catch (_) {
      return "/";
    }
  }

  function detectPlatform() {
    var ua = (global.navigator && global.navigator.userAgent) || "";
    var os = /iPhone|iPad|iPod/i.test(ua)
      ? "iOS"
      : /Android/i.test(ua)
        ? "Android"
        : /Mac OS X/i.test(ua)
          ? "macOS"
          : /Windows/i.test(ua)
            ? "Windows"
            : /Linux/i.test(ua)
              ? "Linux"
              : "Web";
    var browser = /Edg\//i.test(ua)
      ? "Edge"
      : /Firefox\//i.test(ua)
        ? "Firefox"
        : /Chrome\//i.test(ua)
          ? "Chrome"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Browser";
    return os + " / " + browser;
  }

  function collectContext(appVersion) {
    var w = global.innerWidth || 0;
    var h = global.innerHeight || 0;
    var dpr = Math.round(((global.devicePixelRatio || 1) + Number.EPSILON) * 10) / 10;
    var coarse = false;
    try {
      coarse = Boolean(global.matchMedia && global.matchMedia("(pointer: coarse)").matches);
    } catch (_) {
      coarse = false;
    }
    return {
      route: sanitizeRoute(global.location && global.location.pathname),
      viewport: w && h ? w + "x" + h + " @" + dpr + "x" : null,
      pointer: coarse ? "coarse" : "fine",
      platform: detectPlatform(),
      appVersion: appVersion || null
    };
  }

  function randomKey() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return global.crypto.randomUUID();
    }
    return "ia-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  var STYLES = [
    ":host{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483000;",
    "font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;",
    "--ia-bg:#fffcf7;--ia-muted:#f4f1ea;--ia-ink:#1c1917;--ia-ink-soft:#5c564e;",
    "--ia-hairline:#e4ddd2;--ia-accent:#1f4d3a;--ia-accent-ink:#fffcf7;--ia-accent-soft:#e6efe9;",
    "--ia-danger-bg:#f0d2c8;--ia-danger-ink:#6e281d;--ia-shadow:0 18px 46px rgba(28,25,23,.18),0 2px 8px rgba(28,25,23,.08);",
    "--ia-radius:12px;color:var(--ia-ink);font-size:14px;line-height:1.45;-webkit-font-smoothing:antialiased;}",
    ":host([data-resolved-theme='dark']){",
    "--ia-bg:#1c1b19;--ia-muted:#24221e;--ia-ink:#f3efe6;--ia-ink-soft:#a39b90;",
    "--ia-hairline:#2e2b26;--ia-accent:#8fbfa4;--ia-accent-ink:#111814;--ia-accent-soft:#1d2b24;",
    "--ia-danger-bg:#5a3330;--ia-danger-ink:#f7d8d3;--ia-shadow:0 22px 54px rgba(0,0,0,.55),0 2px 10px rgba(0,0,0,.35);}",
    "*,*::before,*::after{box-sizing:border-box;}",
    ".launcher{position:fixed;pointer-events:auto;display:inline-flex;align-items:center;gap:8px;",
    "min-height:44px;padding:0 16px;border-radius:999px;border:1px solid var(--ia-hairline);",
    "background:var(--ia-bg);color:var(--ia-ink);font-family:inherit;font-weight:500;font-size:14px;line-height:1;cursor:pointer;",
    "box-shadow:var(--ia-shadow);transition:transform .16s ease,border-color .16s ease,background-color .16s ease;}",
    ".launcher:hover{border-color:var(--ia-accent);transform:translateY(-1px);}",
    ".launcher:focus-visible{outline:2px solid var(--ia-accent);outline-offset:2px;}",
    ".launcher-dot{width:8px;height:8px;border-radius:50%;background:var(--ia-accent);flex:none;}",
    ".launcher[data-pos='bottom-right']{right:max(16px,env(safe-area-inset-right));bottom:calc(max(16px,env(safe-area-inset-bottom)) + var(--ia-bottom-offset,0px));}",
    ".launcher[data-pos='bottom-left']{left:max(16px,env(safe-area-inset-left));bottom:calc(max(16px,env(safe-area-inset-bottom)) + var(--ia-bottom-offset,0px));}",
    ".launcher[data-pos='top-right']{right:max(16px,env(safe-area-inset-right));top:max(16px,env(safe-area-inset-top));}",
    ".backdrop{position:fixed;inset:0;pointer-events:auto;background:rgba(20,19,17,.36);opacity:0;transition:opacity .16s ease;}",
    ".backdrop.open{opacity:1;}",
    ".backdrop.transparent{background:transparent;}",
    ".panel{position:fixed;pointer-events:auto;width:380px;max-width:calc(100vw - 24px);max-height:min(620px,calc(100dvh - 32px));",
    "display:flex;flex-direction:column;background:var(--ia-bg);color:var(--ia-ink);",
    "border:1px solid var(--ia-hairline);border-radius:var(--ia-radius);box-shadow:var(--ia-shadow);",
    "overflow:hidden;opacity:0;transform:translateY(6px) scale(.985);transition:opacity .16s ease,transform .16s ease;}",
    ".panel.open{opacity:1;transform:translateY(0) scale(1);}",
    ".panel.mobile{left:0!important;right:0!important;top:auto!important;bottom:0!important;width:100%!important;max-width:100%!important;",
    "border-radius:16px 16px 0 0;border-left:0;border-right:0;border-bottom:0;",
    "max-height:calc(var(--ia-vvh,100dvh) - 16px);padding-bottom:env(safe-area-inset-bottom);transform:translateY(16px);}",
    ".panel.mobile.open{transform:translateY(0);}",
    "@media(prefers-reduced-motion:reduce){.launcher,.backdrop,.panel{transition:none!important;}}",
    ".grabber{display:none;width:36px;height:4px;border-radius:99px;background:var(--ia-hairline);margin:8px auto 0;}",
    ".panel.mobile .grabber{display:block;}",
    ".head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:14px 16px 10px;border-bottom:1px solid var(--ia-hairline);}",
    ".title{margin:0;font-family:'Iowan Old Style',Palatino,Georgia,serif;font-size:17px;font-weight:600;line-height:1.25;color:var(--ia-ink);}",
    ".sub{margin:3px 0 0;font-size:12px;color:var(--ia-ink-soft);}",
    ".close{appearance:none;border:1px solid transparent;background:transparent;color:var(--ia-ink-soft);",
    "min-width:36px;min-height:36px;border-radius:8px;cursor:pointer;font-size:18px;line-height:1;display:inline-flex;align-items:center;justify-content:center;}",
    ".close:hover{background:var(--ia-muted);color:var(--ia-ink);}",
    ".close:focus-visible{outline:2px solid var(--ia-accent);outline-offset:1px;}",
    ".body{padding:14px 16px;overflow-y:auto;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:12px;}",
    ".kinds{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}",
    ".kind-btn{min-height:38px;border:1px solid var(--ia-hairline);background:var(--ia-muted);color:var(--ia-ink-soft);",
    "border-radius:8px;font-family:inherit;font-weight:500;font-size:13px;line-height:1;cursor:pointer;padding:6px 8px;}",
    ".kind-btn[aria-pressed='true']{background:var(--ia-accent-soft);border-color:var(--ia-accent);color:var(--ia-accent);}",
    ".kind-btn:focus-visible{outline:2px solid var(--ia-accent);outline-offset:1px;}",
    ".field{display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:500;color:var(--ia-ink-soft);}",
    ".input,.textarea{width:100%;border:1px solid var(--ia-hairline);background:var(--ia-bg);color:var(--ia-ink);",
    "border-radius:8px;padding:9px 11px;font-family:inherit;font-weight:400;font-size:16px;line-height:1.4;}",
    "@media(min-width:640px){.input,.textarea{font-size:14px;padding:8px 10px;}}",
    ".textarea{resize:vertical;min-height:84px;}",
    ".input:focus-visible,.textarea:focus-visible{outline:2px solid var(--ia-accent);outline-offset:1px;border-color:var(--ia-accent);}",
    ".details-toggle{align-self:flex-start;appearance:none;border:0;background:transparent;color:var(--ia-accent);",
    "font-family:inherit;font-weight:500;font-size:12px;line-height:1.2;padding:2px 0;cursor:pointer;text-decoration:underline;text-underline-offset:2px;}",
    ".hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;}",
    ".warn{margin:0;font-size:11.5px;color:var(--ia-ink-soft);}",
    ".error{padding:9px 11px;border-radius:8px;background:var(--ia-danger-bg);color:var(--ia-danger-ink);font-size:12.5px;}",
    ".submit{min-height:44px;width:100%;border:1px solid var(--ia-accent);background:var(--ia-accent);color:var(--ia-accent-ink);",
    "border-radius:8px;font-family:inherit;font-weight:500;font-size:14px;line-height:1;cursor:pointer;padding:10px 14px;}",
    ".submit:disabled{opacity:.55;cursor:not-allowed;}",
    ".submit:focus-visible{outline:2px solid var(--ia-accent);outline-offset:2px;}",
    ".done-box{display:flex;flex-direction:column;gap:10px;padding:6px 0;}",
    ".done-badge{display:inline-flex;align-self:flex-start;padding:3px 9px;border-radius:999px;background:var(--ia-accent-soft);color:var(--ia-accent);font-size:12px;font-weight:600;}",
    ".done-actions{display:flex;gap:8px;}",
    ".secondary{min-height:40px;flex:1;border:1px solid var(--ia-hairline);background:var(--ia-muted);color:var(--ia-ink);border-radius:8px;font-family:inherit;font-weight:500;font-size:13px;line-height:1;cursor:pointer;}",
    ".foot{padding:8px 16px 10px;border-top:1px solid var(--ia-hairline);display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--ia-ink-soft);background:var(--ia-muted);}",
    ".brand{color:var(--ia-ink-soft);text-decoration:none;font-weight:500;letter-spacing:.01em;}",
    ".brand strong{color:var(--ia-ink);font-weight:600;}",
    ".ctx-pill{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px;}",
    ".hidden{display:none!important;}"
  ].join("");

  class InfiniteArmsSupportElement extends HTMLElement {
    constructor() {
      super();
      this._shadow = this.attachShadow({ mode: "open" });
      this._open = false;
      this._kind = "bug";
      this._showMore = false;
      this._busy = false;
      this._anchor = null;
      this._lastFocus = null;
      this._reporter = null;
      this._submitKey = randomKey();
      this._onKeyDown = this._handleKeyDown.bind(this);
      this._onViewportChange = this._syncLayout.bind(this);
      this._onDocClick = this._handleDocumentTrigger.bind(this);
    }

    static get observedAttributes() {
      return ["endpoint", "product", "trigger", "position", "branding", "label", "theme", "accent", "bottom-offset", "app-version", "target"];
    }

    connectedCallback() {
      this._render();
      this._applyTheme();
      this._applyAccent();
      if (global.document) {
        global.document.addEventListener("click", this._onDocClick);
      }
      if (global.visualViewport) {
        global.visualViewport.addEventListener("resize", this._onViewportChange);
      }
      global.addEventListener("resize", this._onViewportChange);
    }

    disconnectedCallback() {
      if (global.document) {
        global.document.removeEventListener("click", this._onDocClick);
        global.document.removeEventListener("keydown", this._onKeyDown);
      }
      if (global.visualViewport) {
        global.visualViewport.removeEventListener("resize", this._onViewportChange);
      }
      global.removeEventListener("resize", this._onViewportChange);
    }

    attributeChangedCallback() {
      if (!this._shadow.firstChild) return;
      this._applyTheme();
      this._applyAccent();
      this._syncLauncher();
    }

    setReporter(reporter) {
      this._reporter = reporter || null;
    }

    open(anchorEl) {
      this._anchor = anchorEl || null;
      this._lastFocus = (global.document && global.document.activeElement) || null;
      this._open = true;
      this._showDone(null);
      this._loadDraft();
      this._els.backdrop.classList.remove("hidden");
      this._els.panel.classList.remove("hidden");
      this._els.routePill.textContent = sanitizeRoute(global.location && global.location.pathname);
      this._syncLayout();
      requestAnimationFrame(() => {
        this._els.backdrop.classList.add("open");
        this._els.panel.classList.add("open");
        if (this._els.titleInput) this._els.titleInput.focus();
      });
      if (global.document) {
        global.document.addEventListener("keydown", this._onKeyDown);
      }
    }

    close() {
      if (!this._open) return;
      this._open = false;
      this._els.backdrop.classList.remove("open");
      this._els.panel.classList.remove("open");
      this._els.backdrop.classList.add("hidden");
      this._els.panel.classList.add("hidden");
      if (global.document) {
        global.document.removeEventListener("keydown", this._onKeyDown);
      }
      if (this._lastFocus && typeof this._lastFocus.focus === "function") {
        this._lastFocus.focus();
      }
    }

    _cfg(name, fallback) {
      return this.getAttribute(name) || fallback;
    }

    _applyTheme() {
      var mode = this._cfg("theme", "auto");
      var resolved = mode;
      if (mode === "auto") {
        var dark = false;
        try {
          dark = Boolean(global.matchMedia && global.matchMedia("(prefers-color-scheme: dark)").matches);
        } catch (_) {
          dark = false;
        }
        resolved = dark ? "dark" : "light";
      }
      this.setAttribute("data-resolved-theme", resolved === "dark" ? "dark" : "light");
    }

    _applyAccent() {
      var accent = this.getAttribute("accent");
      if (accent && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(accent.trim())) {
        this.style.setProperty("--ia-accent", accent.trim());
      }
      var bottomOffset = this.getAttribute("bottom-offset");
      if (bottomOffset) {
        this.style.setProperty("--ia-bottom-offset", /^\d+$/.test(bottomOffset) ? bottomOffset + "px" : bottomOffset);
      }
    }

    _draftKey() {
      return "ia-support-draft:" + this._cfg("endpoint", "/api/support") + ":" + sanitizeRoute(global.location && global.location.pathname);
    }

    _saveDraft() {
      try {
        if (!global.sessionStorage) return;
        global.sessionStorage.setItem(this._draftKey(), JSON.stringify({
          kind: this._kind,
          title: this._els.titleInput.value,
          currentState: this._els.descInput.value,
          expectedOutcome: this._els.expectedInput.value
        }));
      } catch (_) {
        /* ignore private mode */
      }
    }

    _loadDraft() {
      try {
        if (!global.sessionStorage) return;
        var raw = global.sessionStorage.getItem(this._draftKey());
        if (!raw) return;
        var draft = JSON.parse(raw);
        if (draft.kind === "bug" || draft.kind === "feature" || draft.kind === "question") {
          this._setKind(draft.kind);
        }
        if (typeof draft.title === "string") this._els.titleInput.value = draft.title;
        if (typeof draft.currentState === "string") this._els.descInput.value = draft.currentState;
        if (typeof draft.expectedOutcome === "string") this._els.expectedInput.value = draft.expectedOutcome;
      } catch (_) {
        /* ignore */
      }
    }

    _clearDraft() {
      try {
        if (global.sessionStorage) global.sessionStorage.removeItem(this._draftKey());
      } catch (_) {
        /* ignore */
      }
      this._els.titleInput.value = "";
      this._els.descInput.value = "";
      this._els.expectedInput.value = "";
      this._submitKey = randomKey();
    }

    _handleDocumentTrigger(event) {
      var selector = this.getAttribute("target") || "[data-ia-support]";
      var target = event.target && event.target.closest ? event.target.closest(selector) : null;
      if (!target) return;
      event.preventDefault();
      if (this._open && this._anchor === target) {
        this.close();
      } else {
        this.open(target);
      }
    }

    _handleKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.close();
      }
    }

    _syncLauncher() {
      var trigger = this._cfg("trigger", "floating");
      var pos = this._cfg("position", "bottom-right");
      var label = this._cfg("label", "Support");
      this._els.launcherLabel.textContent = label;
      this._els.launcher.setAttribute("data-pos", pos);
      this._els.launcher.classList.toggle("hidden", trigger === "dropdown");
      var branding = this._cfg("branding", "subtle");
      this._els.brand.classList.toggle("hidden", branding === "off");
      var product = this._cfg("product", "");
      this._els.heading.textContent = product ? product + " support" : "Send support ticket";
    }

    _syncLayout() {
      if (!this._open) return;
      var vw = global.innerWidth || 1024;
      var vh = (global.visualViewport && global.visualViewport.height) || global.innerHeight || 768;
      var isMobile = vw < MOBILE_BREAKPOINT;
      var panel = this._els.panel;
      panel.style.setProperty("--ia-vvh", Math.round(vh) + "px");
      panel.classList.toggle("mobile", isMobile);
      this._els.backdrop.classList.toggle("transparent", !isMobile);

      if (isMobile) {
        panel.style.left = "";
        panel.style.right = "";
        panel.style.top = "";
        panel.style.bottom = "";
        return;
      }

      var panelW = Math.min(380, vw - 24);
      var pad = 12;
      if (this._anchor && typeof this._anchor.getBoundingClientRect === "function") {
        var rect = this._anchor.getBoundingClientRect();
        var left = Math.max(pad, Math.min(rect.right - panelW, vw - panelW - pad));
        var spaceBelow = vh - rect.bottom - pad;
        var preferBelow = spaceBelow >= 340 || rect.top < 260;
        panel.style.left = Math.round(left) + "px";
        panel.style.right = "auto";
        if (preferBelow) {
          panel.style.top = Math.round(Math.min(rect.bottom + 8, vh - 220)) + "px";
          panel.style.bottom = "auto";
        } else {
          panel.style.top = "auto";
          panel.style.bottom = Math.round(Math.max(pad, vh - rect.top + 8)) + "px";
        }
        return;
      }

      var pos = this._cfg("position", "bottom-right");
      panel.style.left = pos === "bottom-left" ? "16px" : "auto";
      panel.style.right = pos === "bottom-left" ? "auto" : "16px";
      if (pos === "top-right") {
        panel.style.top = "68px";
        panel.style.bottom = "auto";
      } else {
        panel.style.top = "auto";
        panel.style.bottom = "72px";
      }
    }

    _setKind(kind) {
      this._kind = kind;
      this._els.kindBtns.forEach(function (btn) {
        btn.setAttribute("aria-pressed", btn.getAttribute("data-kind") === kind ? "true" : "false");
      });
      this._els.descLabel.textContent =
        kind === "bug" ? "What happened" : kind === "feature" ? "What would help" : "Your question";
      this._els.expectedLabel.textContent =
        kind === "bug" ? "Expected outcome (optional)" : "Context or goal (optional)";
    }

    _setError(msg) {
      this._els.error.textContent = msg || "";
      this._els.error.classList.toggle("hidden", !msg);
    }

    _showDone(info) {
      var isDone = Boolean(info);
      this._els.form.classList.toggle("hidden", isDone);
      this._els.doneBox.classList.toggle("hidden", !isDone);
      if (info) {
        this._els.doneBadge.textContent = info.grouped ? "Added to an active report" : "Ticket received";
        this._els.doneText.textContent = info.message;
      }
    }

    async _submit(event) {
      event.preventDefault();
      if (this._busy) return;
      var title = this._els.titleInput.value.trim();
      var currentState = this._els.descInput.value.trim();
      if (title.length < 4 || currentState.length < 6) {
        this._setError("Please add a short title and a few words describing what happened.");
        return;
      }
      this._busy = true;
      this._setError(null);
      this._els.submitBtn.disabled = true;
      this._els.submitBtn.textContent = "Sending\u2026";
      try {
        var payload = {
          kind: this._kind,
          title: title,
          currentState: currentState,
          expectedOutcome: this._els.expectedInput.value.trim() || undefined,
          honeypot: this._els.hpInput.value || undefined,
          context: collectContext(this.getAttribute("app-version")),
          reporter: this._reporter || undefined
        };
        var endpoint = this._cfg("endpoint", "/api/support");
        var res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": this._submitKey
          },
          body: JSON.stringify(payload)
        });
        var data = {};
        try {
          data = await res.json();
        } catch (_) {
          data = {};
        }
        if (!res.ok) {
          throw new Error(data.error || "Could not send your ticket right now.");
        }
        this._clearDraft();
        var issueNum = data.issueNumber || (data.card && data.card.issue && data.card.issue.number);
        var grouped = Boolean(data.grouped);
        var message = grouped
          ? "Thanks \u2014 we grouped your report with an existing ticket so it gets prioritized faster."
          : issueNum
            ? "Thanks \u2014 your ticket (#" + issueNum + ") is in the queue for triage."
            : "Thanks \u2014 your ticket is in the queue for triage.";
        this._showDone({ grouped: grouped, message: message });
      } catch (err) {
        this._setError((err && err.message) || "Could not send your ticket right now.");
      } finally {
        this._busy = false;
        this._els.submitBtn.disabled = false;
        this._els.submitBtn.textContent = "Send ticket";
      }
    }

    _render() {
      var root = this._shadow;
      root.innerHTML =
        "<style>" + STYLES + "</style>" +
        "<button type='button' class='launcher' part='launcher' aria-haspopup='dialog'>" +
          "<span class='launcher-dot' aria-hidden='true'></span>" +
          "<span class='launcher-label'>Support</span>" +
        "</button>" +
        "<div class='backdrop hidden' part='backdrop'></div>" +
        "<section class='panel hidden' part='panel' role='dialog' aria-modal='true' aria-labelledby='ia-head'>" +
          "<div class='grabber' aria-hidden='true'></div>" +
          "<header class='head'>" +
            "<div>" +
              "<h2 id='ia-head' class='title'>Send support ticket</h2>" +
              "<p class='sub'>Goes straight to the team's intake queue.</p>" +
            "</div>" +
            "<button type='button' class='close' aria-label='Close support panel'>&times;</button>" +
          "</header>" +
          "<div class='body'>" +
            "<form class='form' novalidate>" +
              "<div class='kinds' role='group' aria-label='Ticket type'>" +
                "<button type='button' class='kind-btn' data-kind='bug' aria-pressed='true'>Bug</button>" +
                "<button type='button' class='kind-btn' data-kind='feature' aria-pressed='false'>Idea</button>" +
                "<button type='button' class='kind-btn' data-kind='question' aria-pressed='false'>Question</button>" +
              "</div>" +
              "<label class='field' style='margin-top:10px'>Title" +
                "<input class='input' name='title' type='text' maxlength='160' required placeholder='Short summary of the issue' />" +
              "</label>" +
              "<label class='field' style='margin-top:10px'><span class='desc-label'>What happened</span>" +
                "<textarea class='textarea' name='currentState' maxlength='4000' required placeholder='What did you see or try?'></textarea>" +
              "</label>" +
              "<button type='button' class='details-toggle' style='margin-top:6px'>+ Add expected outcome</button>" +
              "<label class='field expected-wrap hidden' style='margin-top:8px'><span class='expected-label'>Expected outcome (optional)</span>" +
                "<textarea class='textarea' style='min-height:64px' name='expectedOutcome' maxlength='2000' placeholder='What should happen instead?'></textarea>" +
              "</label>" +
              "<input class='hp' name='website' tabindex='-1' autocomplete='off' aria-hidden='true' />" +
              "<p class='warn' style='margin-top:10px'>Don't paste passwords, API keys, or private customer data.</p>" +
              "<div class='error hidden' role='alert' style='margin-top:8px'></div>" +
              "<button type='submit' class='submit' style='margin-top:10px'>Send ticket</button>" +
            "</form>" +
            "<div class='done-box hidden'>" +
              "<span class='done-badge'>Ticket received</span>" +
              "<p class='done-text' style='margin:0'></p>" +
              "<div class='done-actions'>" +
                "<button type='button' class='secondary again-btn'>Send another</button>" +
                "<button type='button' class='submit done-close-btn' style='flex:1'>Done</button>" +
              "</div>" +
            "</div>" +
          "</div>" +
          "<footer class='foot'>" +
            "<span class='ctx-pill' title='Current route attached automatically'>/</span>" +
            "<span class='brand'>Powered by <strong>Infinite Arms</strong></span>" +
          "</footer>" +
        "</section>";

      this._els = {
        launcher: root.querySelector(".launcher"),
        launcherLabel: root.querySelector(".launcher-label"),
        backdrop: root.querySelector(".backdrop"),
        panel: root.querySelector(".panel"),
        heading: root.querySelector("#ia-head"),
        closeBtn: root.querySelector(".close"),
        form: root.querySelector(".form"),
        kindBtns: Array.prototype.slice.call(root.querySelectorAll(".kind-btn")),
        titleInput: root.querySelector("input[name='title']"),
        descLabel: root.querySelector(".desc-label"),
        descInput: root.querySelector("textarea[name='currentState']"),
        detailsToggle: root.querySelector(".details-toggle"),
        expectedWrap: root.querySelector(".expected-wrap"),
        expectedLabel: root.querySelector(".expected-label"),
        expectedInput: root.querySelector("textarea[name='expectedOutcome']"),
        hpInput: root.querySelector("input[name='website']"),
        error: root.querySelector(".error"),
        submitBtn: root.querySelector(".submit"),
        doneBox: root.querySelector(".done-box"),
        doneBadge: root.querySelector(".done-badge"),
        doneText: root.querySelector(".done-text"),
        againBtn: root.querySelector(".again-btn"),
        doneCloseBtn: root.querySelector(".done-close-btn"),
        routePill: root.querySelector(".ctx-pill"),
        brand: root.querySelector(".brand")
      };

      var self = this;
      this._els.launcher.addEventListener("click", function () {
        if (self._open) self.close();
        else self.open(null);
      });
      this._els.backdrop.addEventListener("click", function () { self.close(); });
      this._els.closeBtn.addEventListener("click", function () { self.close(); });
      this._els.doneCloseBtn.addEventListener("click", function () { self.close(); });
      this._els.againBtn.addEventListener("click", function () {
        self._showDone(null);
        self._els.titleInput.focus();
      });
      this._els.detailsToggle.addEventListener("click", function () {
        self._showMore = !self._showMore;
        self._els.expectedWrap.classList.toggle("hidden", !self._showMore);
        self._els.detailsToggle.textContent = self._showMore ? "\u2212 Hide expected outcome" : "+ Add expected outcome";
      });
      this._els.kindBtns.forEach(function (btn) {
        btn.addEventListener("click", function () {
          self._setKind(btn.getAttribute("data-kind") || "bug");
          self._saveDraft();
        });
      });
      ["input", "change"].forEach(function (ev) {
        self._els.titleInput.addEventListener(ev, function () { self._saveDraft(); });
        self._els.descInput.addEventListener(ev, function () { self._saveDraft(); });
        self._els.expectedInput.addEventListener(ev, function () { self._saveDraft(); });
      });
      this._els.form.addEventListener("submit", function (e) { void self._submit(e); });
      this._syncLauncher();
    }
  }

  if (global.customElements && !global.customElements.get(TAG_NAME)) {
    global.customElements.define(TAG_NAME, InfiniteArmsSupportElement);
  }

  function mountFromScript() {
    var doc = global.document;
    if (!doc) return null;
    var existing = doc.querySelector(TAG_NAME);
    if (existing) return existing;
    var script = doc.currentScript || doc.querySelector("script[src*='support.js'][data-endpoint]");
    if (!script) return null;
    var el = doc.createElement(TAG_NAME);
    var map = {
      "data-endpoint": "endpoint",
      "data-product": "product",
      "data-trigger": "trigger",
      "data-position": "position",
      "data-branding": "branding",
      "data-label": "label",
      "data-theme": "theme",
      "data-accent": "accent",
      "data-bottom-offset": "bottom-offset",
      "data-app-version": "app-version",
      "data-target": "target"
    };
    Object.keys(map).forEach(function (attr) {
      var val = script.getAttribute(attr);
      if (val !== null) el.setAttribute(map[attr], val);
    });
    if (doc.body) doc.body.appendChild(el);
    else doc.addEventListener("DOMContentLoaded", function () { doc.body.appendChild(el); }, { once: true });
    return el;
  }

  var instance = mountFromScript();
  global.InfiniteArmsSupport = {
    open: function (anchorEl) {
      var el = instance || (global.document && global.document.querySelector(TAG_NAME));
      if (el) el.open(anchorEl);
    },
    close: function () {
      var el = instance || (global.document && global.document.querySelector(TAG_NAME));
      if (el) el.close();
    },
    setReporter: function (reporter) {
      var el = instance || (global.document && global.document.querySelector(TAG_NAME));
      if (el) el.setReporter(reporter);
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
