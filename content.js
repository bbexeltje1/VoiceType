/**
 * VoiceType — content script
 * ===========================================================================
 *
 *  A single, self-contained dictation surface for any text field on the web.
 *
 *      IDLE ──focus field──▶ VISIBLE ──mic──▶ RECORDING ──stop──▶ FINISHING
 *        ▲                                                          │
 *        └──────────────  transcript inserted, pill morphs back  ───┘
 *
 *  Ground rules this file is built around
 *  ───────────────────────────────────────
 *  1. Focus is sacred. Every pointer interaction with the pill runs on
 *     `mousedown` + preventDefault(), so the caret never leaves the text field.
 *  2. The page is a hostile host. All UI lives in one shadow root; no page
 *     stylesheet reaches it and no selector of ours reaches the page.
 *  3. Recognition is unreliable by design. It auto-restarts after silence,
 *     survives transient network errors, and falls back to speech-cadence
 *     animation when the microphone stream cannot run alongside it.
 *  4. Rendering is cheap. One rAF loop, one CSS custom property per bar,
 *     and no work at all while the pill is idle.
 */

(() => {
  'use strict';

  /* ======================================================================= *
   *  0. Re-entry guard
   *     A content script can be executed twice in one document (bfcache
   *     restore, extension reload). Bail out early.
   * ======================================================================= */
  if (window.__voiceTypeLoaded) return;
  window.__voiceTypeLoaded = true;

  /* ======================================================================= *
   *  1. Constants
   * ======================================================================= */

  const HOST_ID = 'voicetype-root';
  const Z_INDEX = '2147483647';

  /** Mirrored by content.css so JS and CSS never disagree about geometry. */
  const SIZE = Object.freeze({ idle: 32, capsule: 96, height: 32 });

  const ENVELOPE = [0.45, 0.75, 1.0, 0.85, 1.0, 0.75, 0.45];
  const BAR_MIN = 3;
  const BAR_MAX = 18;

  const MIN_FIELD_HEIGHT = 28;
  const MIN_EDITABLE_HEIGHT = 22;
  const MIN_WIDTH = 40;
  const INSET = 8;
  const EDGE = 4;

  const STOP_CEILING = 350;
  /**
   * Used when stop is pressed before anything has been heard. Chrome can take
   * well over a second to flush a phrase, so a short ceiling here would discard
   * the very words the user just spoke.
   */
  const STOP_CEILING_PATIENT = 4000;
  /** Extra time before a silent stop is declared stuck. */
  const STALL_GRACE = 1500;
  /** Restart delay after a normal engine end; keep the gap inaudible. */
  const RESTART_DELAY = 40;
  /** Minimum spacing between start() calls, only to avoid a state race. */
  const RESTART_FLOOR = 150;
  /** Consecutive network failures tolerated before a session is declared dead. */
  const NETWORK_FAILURE_LIMIT = 3;

  const COPY = Object.freeze({
    unsupported: 'Voice input is not available in this browser.',
    denied: 'Microphone access is blocked for this site.',
    network: 'Speech service unreachable — retrying…',
    networkDead: 'No speech service in this browser — Chrome or Edge both work.',
    offline: 'You appear to be offline — dictation needs a connection.',
    insertFailed: 'Couldn’t insert text into that field.',
    heardNothing: 'Heard nothing that time — try again.',
    fieldGone: 'That text field was closed before the text arrived.',
    language: 'That language is unavailable — using the browser default.',
    restarting: 'Language changed — restarting dictation…',
    noField: 'Click into a text field first.',
    failed: 'Dictation stopped: %s',
    noSpeech: 'This browser has no speech service. Try Chrome or Edge.',
    braveNoSpeech: 'Brave has no speech service. Chrome and Edge both do.',
    localReady: 'Using on-device speech — nothing leaves this computer.',
    localNeeded: 'On-device speech is not set up yet — open VoiceType settings.',
    localUnavailable: 'On-device speech is unavailable for this language.',
    localPrompt: 'Allow the speech model. Open VoiceType settings.',
    localDownloading: 'Speech model downloading. Try again in a minute.'
  });

  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  /*
   * On-device speech (Chrome 139+, rolled out in Brave 1.100.58+). It runs on
   * the user's own machine and never contacts a speech server, which is the
   * only thing that works in a browser with no speech backend - the exact
   * situation Brave users were in. Detection is deliberately conservative:
   *
   *  - available() can answer 'downloadable' and install() can then hang for
   *    ever because the build has no model pipeline (brave-browser#55414 says
   *    this outright). So a pack is only trusted once available() returns
   *    'available'; 'downloadable' is offered as a deliberate opt-in.
   *  - processLocally must be a real prototype member, or the assignment is
   *    silently ignored and audio goes to the network instead.
   */
  const AVAILABLE_FN = Recognition && (Recognition.available || Recognition.webkitAvailable);
  const INSTALL_FN = Recognition && (Recognition.install || Recognition.webkitInstall);
  const supportsLocal = Boolean(
    Recognition &&
    AVAILABLE_FN &&
    INSTALL_FN &&
    ('processLocally' in (Recognition.prototype || {}))
  );

  /* ======================================================================= *
   *  2. State
   * ======================================================================= */

  const State = Object.freeze({
    IDLE: 'idle',
    VISIBLE: 'visible',
    RECORDING: 'recording',
    FINISHING: 'finishing'
  });

  let state = State.IDLE;
  let finalizing = false;

  /* --- The field we are attached to ------------------------------------- */
  let target = null;
  let lastField = null;
  let lastFocusAt = 0;
  let lastPlacementKey = '';

  /**
   * Caret snapshot taken the instant recording starts. Everything the
   * insertion path needs is captured here, because by the time the user has
   * finished speaking the field may have been re-rendered, scrolled or
   * re-focused by the host application.
   */
  const anchor = {
    range: null,      // contenteditable: caret snapped onto a text node
    liveRange: null,  // contenteditable: exact caret at session start
    start: null,      // input / textarea selectionStart
    end: null,        // input / textarea selectionEnd
    before: '',       // character immediately before the caret
    after: ''         // character immediately after the caret
  };

  /* --- Preferences ------------------------------------------------------- */
  let preference = 'auto';
  let sessionLanguage = '';

  /* --- Recognition ------------------------------------------------------- */
  let recognition = null;
  let transcript = '';     // finished phrases accumulated across restarts
  /** The phrase still marked interim; kept so a session that never finalises still inserts. */
  let interimTranscript = '';
  /** Finalized phrases of this session, in order, for the live display. */
  let finalPhrases = [];
  /** The phrase currently being recognized, replaced on every interim event. */
  let draftPhrase = '';
  let lastEndAt = 0;
  let lastStartAt = 0;
  let restartTimer = 0;
  let restartDelay = RESTART_DELAY;
  let stallTimer = 0;
  let flushTimer = 0;
  let audioFallbackNoticed = false;
  let networkFailures = 0;
  /** Set once the speech service has failed conclusively on this page. */
  let serviceProvenDead = false;
  /** Last recognizer error code, so the console names the real cause. */
  let lastErrorName = '';
  /** 'unknown' | 'available' | 'downloadable' | 'downloading' | 'unavailable' */
  let localSpeech = 'unknown';
  /** Words required for an on-device install, kept so the popup can offer it. */
  let localLang = '';
  /** Set by the popup after the user installs a pack. Sticky across sessions. */
  let preferLocal = false;
  let releasedMicForNetwork = false;

  /* --- Audio ------------------------------------------------------------- */
  let stream = null;
  let audioContext = null;
  let sourceNode = null;
  let analyser = null;
  let levelData = null;
  let rafId = 0;
  let lastFrameAt = 0;
  let cadence = 0;         // 0…1 fallback amplitude
  const smoothed = ENVELOPE.map(() => 0);

  /* --- UI ---------------------------------------------------------------- */
  let host = null;
  let shadow = null;
  let shell = null;
  let micButton = null;
  let stopButton = null;
  let bars = [];
  let noticeEl = null;
  let liveEl = null;
  let noticeTimer = 0;
  let lastNoticeAt = 0;
  let lastPointerDownAt = 0;
  let resizeObserver = null;
  let dockQueued = false;

  /* ======================================================================= *
   *  3. Utilities
   * ======================================================================= */

  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const now = () => performance.now();

  /** Leading + trailing throttle: scroll storms become at most one dock/frame. */
  function throttle(fn, wait) {
    let last = 0;
    let timer = 0;
    return (...args) => {
      const remaining = wait - (now() - last);
      if (remaining <= 0) {
        last = now();
        clearTimeout(timer);
        timer = 0;
        fn(...args);
        return;
      }
      if (!timer) {
        timer = setTimeout(() => {
          last = now();
          timer = 0;
          fn(...args);
        }, remaining);
      }
    };
  }

  const isElement = (node) => !!node && node.nodeType === 1;
  const isEditable = (el) => isElement(el) && el.isContentEditable === true;

  function editableHostOf(node) {
    if (!isElement(node)) {
      if (!node || node.nodeType !== 3) return null;
      node = node.parentElement;
    }
    if (!node || !node.isContentEditable) return null;
    return node.closest('[contenteditable]') || node;
  }

  /* ======================================================================= *
   *  4. Preferences (popup ⇄ content)
   * ======================================================================= */

  /**
   * The stored preference is read synchronously when Chrome returns a Promise
   * (MV3), so a popup change is honoured by the very next session even if the
   * onChanged event was missed; the callback form keeps older builds working.
   */
  function readPersistedPreference() {
    try {
      const read = chrome.storage.local.get({ language: 'auto', preferLocal: false }, (items) => {
        if (chrome.runtime.lastError || !items) return;
        applyStoredLanguage(items.language);
        preferLocal = items.preferLocal === true;
      });
      if (read && typeof read.then === 'function') {
        read.then((items) => {
          if (!items) return;
          applyStoredLanguage(items.language);
          preferLocal = items.preferLocal === true;
        }, () => {});
      }
    } catch {
      /* Extension context invalidated — keep the default. */
    }
  }

  function applyStoredLanguage(value) {
    preference =
      typeof value === 'string' && value.trim() ? value.trim() : 'auto';
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.preferLocal) {
        preferLocal = changes.preferLocal.newValue === true;
        // Re-probe so the next session knows whether the pack really landed.
        if (preferLocal && supportsLocal) probeLocalSpeech();
        return;
      }
      if (!changes.language) return;
      preference = changes.language.newValue || 'auto';
      if (state === State.RECORDING) {
        sessionLanguage = resolveLanguage();
        notice(COPY.restarting);
        restartRecognition();
      }
    });
  } catch {
    /* storage unavailable */
  }

  readPersistedPreference();

  function canonical(tag) {
    try {
      const [first] = Intl.getCanonicalLocales(tag);
      return first || '';
    } catch {
      return '';
    }
  }

  /**
   * The tag handed to SpeechRecognition. '' means "let Chrome use the
   * browser/OS default", which is what the "Auto" option promises.
   */
  function resolveLanguage() {
    if (preference === 'auto') return '';
    return canonical(preference);
  }

  /* ======================================================================= *
   *  5. Shadow DOM construction
   * ======================================================================= */

  const MIC_SVG = `
    <svg class="vt-glyph vt-glyph-mic" viewBox="0 0 24 24" width="18" height="18"
         fill="none" stroke="currentColor" stroke-width="1.85"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <rect x="8.75" y="2.2" width="6.5" height="11.6" rx="3.25"></rect>
      <path d="M5.3 11a6.7 6.7 0 0 0 13.4 0"></path>
      <path d="M12 17.7v3.2"></path>
      <path d="M8.6 21h6.8"></path>
    </svg>`;

  const STOP_SVG = `
    <svg class="vt-glyph vt-glyph-stop" viewBox="0 0 20 20" width="13" height="13"
         aria-hidden="true" focusable="false">
      <rect x="3.1" y="3.1" width="13.8" height="13.8" rx="3.7" fill="currentColor"></rect>
    </svg>`;

  /**
   * Mounts the shadow root and wires the two buttons. Split into three named
   * steps so each piece can be read (and reasoned about) on its own:
   * mountHost → buildSurface → bindPillEvents.
   */
  function buildUi() {
    mountHost();
    buildSurface();
    bindPillEvents();
    (document.body || document.documentElement).appendChild(host);
  }

  function mountHost() {
    host = document.createElement('voicetype-pill');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    host.dataset.state = State.IDLE;

    // Inline geometry so the anchor is correct before content.css resolves.
    Object.assign(host.style, {
      position: 'fixed',
      top: '0px',
      left: '0px',
      width: '0px',
      height: '0px',
      margin: '0',
      padding: '0',
      border: '0',
      display: 'block',
      overflow: 'visible',
      zIndex: Z_INDEX,
      pointerEvents: 'none',
      direction: 'ltr',
      opacity: '0',
      transition: 'opacity 140ms ease-out'
    });

    shadow = host.attachShadow({ mode: 'open' });
  }

  /** Builds the capsule: stylesheet link, mic, waveform, stop button, live region. */
  function buildSurface() {
    /*
     * Stylesheet inside a shadow root without exposing anything to the page:
     * the href is a chrome-extension:// URL, which Chrome exempts from the
     * page's style-src policy for content-script-owned DOM. A <link> keeps
     * content.css a real, cacheable file — no fetch, no inlined CSS blob.
     */
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('content.css');
    const reveal = () => { if (host) host.style.opacity = '1'; };
    link.addEventListener('load', reveal, { once: true });
    link.addEventListener('error', reveal, { once: true });

    shell = document.createElement('div');
    shell.className = 'vt-shell';

    micButton = document.createElement('button');
    micButton.type = 'button';
    micButton.className = 'vt-mic';
    micButton.tabIndex = -1;
    micButton.setAttribute('aria-label', 'Start dictation');
    micButton.title = 'VoiceType — dictate';
    micButton.innerHTML = MIC_SVG;

    const capsule = document.createElement('div');
    capsule.className = 'vt-capsule';

    const wave = document.createElement('div');
    wave.className = 'vt-wave';
    wave.setAttribute('aria-hidden', 'true');
    bars = ENVELOPE.map((_, index) => {
      const bar = document.createElement('span');
      bar.className = 'vt-bar';
      bar.style.setProperty('--i', String(index));
      wave.appendChild(bar);
      return bar;
    });

    stopButton = document.createElement('button');
    stopButton.type = 'button';
    stopButton.className = 'vt-stop';
    stopButton.tabIndex = -1;
    stopButton.setAttribute('aria-label', 'Stop dictation and insert text');
    stopButton.title = 'Stop and insert text';
    stopButton.innerHTML = STOP_SVG;

    const status = document.createElement('span');
    status.className = 'vt-sr';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    capsule.append(wave, stopButton);
    shell.append(micButton, capsule);
    shadow.append(link, shell, status);
  }

  /** All pointer handling for the pill. Focus is the invariant defended here. */
  function bindPillEvents() {
    shell.addEventListener('mousedown', onPillPointerDown);
    micButton.addEventListener('mousedown', onPillPointerDown);
    stopButton.addEventListener('mousedown', onPillPointerDown);

    micButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (stalePointer()) return;
      if (state === State.VISIBLE || state === State.IDLE) startSession();
    });

    stopButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (stalePointer()) return;
      if (state === State.RECORDING) stopSession();
    });

    // A double click must not select or zoom the control.
    shell.addEventListener('dblclick', (event) => event.preventDefault());
    shell.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  /**
   * True when a click arrived without a mousedown on the pill — e.g. a drag
   * that began in the page and happened to end over the capsule.
   */
  function stalePointer() {
    return now() - lastPointerDownAt > 650;
  }

  function onPillPointerDown(event) {
    // The one rule that keeps dictation seamless: never take focus.
    event.preventDefault();
    event.stopPropagation();
    lastPointerDownAt = now();
  }

  function ensureUi() {
    if (!host || !host.isConnected) {
      resizeObserver = null;
      buildUi();
    }
  }

  /**
   * Everything heard so far in this session, oldest first. FINAL phrases are
   * committed words; the draft is the phrase still being recognized.
   *
   * The previous version showed only the last 90 characters of the interim
   * phrase, which is why long dictation appeared to show "a part of it, then
   * dots": it was literally truncating, and it discarded every finalized word
   * the moment the next phrase began.
   */
  function liveText() {
    return appendPhrase(finalPhrases.join(' '), draftPhrase).trim();
  }

  /**
   * Draw what has been heard. The element scrolls to keep the newest words in
   * view; the text is never truncated, because someone dictating a paragraph
   * wants to watch it grow.
   */
  function showLiveWords() {
    if (!shadow) return;
    if (!liveEl) {
      liveEl = document.createElement('span');
      liveEl.className = 'vt-live';
      liveEl.setAttribute('aria-hidden', 'true');
      shadow.appendChild(liveEl);
    }
    const text = liveText();
    liveEl.textContent = text;
    liveEl.classList.toggle('is-on', Boolean(text));
    if (text) liveEl.scrollTop = liveEl.scrollHeight;
  }

  function setStatus(text) {
    const live = shadow && shadow.querySelector('.vt-sr');
    if (live) live.textContent = text;
  }

  /* ======================================================================= *
   *  6. Inline notices
   * ======================================================================= */

  function notice(message, ttl = 3200) {
    if (!shadow) return;
    if (now() - lastNoticeAt < 700) return; // never spam
    lastNoticeAt = now();
    if (!noticeEl) {
      noticeEl = document.createElement('span');
      noticeEl.className = 'vt-notice';
      noticeEl.setAttribute('role', 'status');
      shadow.appendChild(noticeEl);
    }
    noticeEl.textContent = message;
    noticeEl.classList.add('is-on');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      if (noticeEl) noticeEl.classList.remove('is-on');
    }, ttl);
  }

  /* ======================================================================= *
   *  7. Field detection
   * ======================================================================= */

  const NON_TEXT_INPUTS = new Set([
    'button', 'checkbox', 'color', 'date', 'datetime-local', 'file', 'hidden',
    'image', 'month', 'number', 'password', 'radio', 'range', 'reset',
    'submit', 'time', 'week'
  ]);

  const NON_TEXT_TAGS = new Set([
    'BUTTON', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'OUTPUT', 'PROGRESS',
    'METER', 'FIELDSET', 'FORM', 'LABEL', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME',
    'OBJECT', 'EMBED', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'IMG', 'TEMPLATE'
  ]);

  function isTextField(el) {
    if (!isElement(el)) return false;
    if (NON_TEXT_TAGS.has(el.tagName)) return false;
    if (el.closest(`#${HOST_ID}`)) return false;

    if (el.tagName === 'TEXTAREA') {
      if (el.disabled || el.readOnly) return false;
      return el.getClientRects().length > 0 &&
        el.getBoundingClientRect().height >= MIN_FIELD_HEIGHT;
    }

    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (NON_TEXT_INPUTS.has(type)) return false;
      if (el.disabled || el.readOnly) return false;
      return el.getClientRects().length > 0 &&
        el.getBoundingClientRect().height >= MIN_FIELD_HEIGHT;
    }

    if (isEditable(el)) {
      const rect = el.getBoundingClientRect();
      if (rect.width < MIN_WIDTH || rect.height < MIN_EDITABLE_HEIGHT) return false;
      if (el.closest('[aria-hidden="true"]')) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    }

    return false;
  }

  function isOnScreen(el) {
    const rect = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    return rect.width >= MIN_WIDTH && rect.height >= MIN_EDITABLE_HEIGHT &&
      rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
  }

  const isSingleLine = (el) =>
    el.tagName === 'INPUT' ||
    (el.tagName === 'TEXTAREA' && el.getBoundingClientRect().height < 44);

  /* ======================================================================= *
   *  8. Focus & selection tracking
   * ======================================================================= */

  function selectionFor(el) {
    const active = document.activeElement;
    if (!active) return null;
    if (active === el) return window.getSelection();
    if (!el.contains(active)) return null;
    const root = active.getRootNode && active.getRootNode();
    if (root && root.host === el && typeof root.getSelection === 'function') {
      return root.getSelection();
    }
    return null;
  }

  function previousTextNode(node) {
    const walker = document.createTreeWalker(node.ownerDocument.body, NodeFilter.SHOW_TEXT);
    let previous = null;
    let current = walker.nextNode();
    while (current && current !== node) {
      if (current.data) previous = current;
      current = walker.nextNode();
    }
    return previous;
  }

  function nextTextNode(node) {
    const walker = document.createTreeWalker(node.ownerDocument.body, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current && current !== node) current = walker.nextNode();
    return current ? walker.nextNode() : null;
  }

  function firstCharOf(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.data.charAt(0);
    if (!isElement(node)) return '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    return text ? text.data.charAt(0) : '';
  }

  function lastCharOf(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.data.slice(-1);
    if (!isElement(node)) return '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let last = null;
    let current = walker.nextNode();
    while (current) {
      last = current;
      current = walker.nextNode();
    }
    return last ? last.data.slice(-1) : '';
  }

  /** The character immediately before / after a collapsed caret. */
  function textAt(range, direction) {
    try {
      const probe = range.cloneRange();
      probe.collapse(true);
      const node = probe.startContainer;

      if (node.nodeType === Node.TEXT_NODE) {
        if (direction === 'before') {
          return probe.startOffset > 0
            ? node.data.charAt(probe.startOffset - 1)
            : (previousTextNode(node)?.data.slice(-1) || '');
        }
        return probe.startOffset < node.data.length
          ? node.data.charAt(probe.startOffset)
          : (nextTextNode(node)?.data.charAt(0) || '');
      }

      const children = Array.from(node.childNodes || []);
      if (direction === 'before') {
        const before = children.slice(0, probe.startOffset).reverse()
          .find((child) => lastCharOf(child) !== '');
        return before ? lastCharOf(before) : '';
      }
      const after = children.slice(probe.startOffset)
        .find((child) => firstCharOf(child) !== '');
      return after ? firstCharOf(after) : '';
    } catch {
      return '';
    }
  }

  /** A collapsed caret at the very end of an editable region. */
  function caretAtEnd(root) {
    const range = document.createRange();
    let last = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      last = current;
      current = walker.nextNode();
    }
    if (last) {
      range.setStart(last, last.data.length);
    } else {
      range.setStart(root, root.childNodes.length);
    }
    range.collapse(true);
    return range;
  }

  /**
   * Snap a selection to a *text node* caret. Editors often park the caret on
   * an element boundary (e.g. `(p, 0)`); restoring that exact range later can
   * land before a <br> or an emoji span and split a paragraph, so we resolve
   * it to the nearest character position instead.
   */
  function snapRange(root, range) {
    try {
      if (range.startContainer.nodeType === Node.TEXT_NODE) {
        const snapped = document.createRange();
        snapped.setStart(range.startContainer, range.startOffset);
        snapped.collapse(true);
        return snapped;
      }

      const children = Array.from(range.startContainer.childNodes || []);
      for (const child of children.slice(range.startOffset)) {
        const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
        const text = walker.nextNode();
        if (text) {
          const snapped = document.createRange();
          snapped.setStart(text, 0);
          snapped.collapse(true);
          return snapped;
        }
      }
      for (let i = range.startOffset - 1; i >= 0; i -= 1) {
        const walker = document.createTreeWalker(children[i], NodeFilter.SHOW_TEXT);
        let last = null;
        let current = walker.nextNode();
        while (current) {
          last = current;
          current = walker.nextNode();
        }
        if (last) {
          const snapped = document.createRange();
          snapped.setStart(last, last.data.length);
          snapped.collapse(true);
          return snapped;
        }
      }
      return caretAtEnd(root);
    } catch {
      return caretAtEnd(root);
    }
  }

  function captureAnchor() {
    anchor.range = null;
    anchor.liveRange = null;
    anchor.start = null;
    anchor.end = null;
    anchor.before = '';
    anchor.after = '';

    if (!target) return;

    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      const start = target.selectionStart;
      const end = target.selectionEnd;
      if (typeof start === 'number' && typeof end === 'number') {
        anchor.start = start;
        anchor.end = end;
      } else {
        // Some input types (email, url…) do not expose a selection.
        anchor.start = target.value.length;
        anchor.end = target.value.length;
      }
      anchor.before = anchor.start > 0 ? target.value.charAt(anchor.start - 1) : '';
      anchor.after = target.value.charAt(anchor.end);
      return;
    }

    const selection = selectionFor(target);
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      try {
        if (target.contains(range.startContainer) && target.contains(range.endContainer)) {
          anchor.liveRange = range.cloneRange();
          anchor.range = snapRange(target, range);
        }
      } catch {
        anchor.liveRange = null;
        anchor.range = null;
      }
    }
    if (!anchor.range) anchor.range = caretAtEnd(target);

    anchor.before = textAt(anchor.range, 'before');
    anchor.after = textAt(anchor.range, 'after');
  }

  /** While the pill is visible but idle, follow the user's live caret. */
  function refreshAnchorWhileVisible() {
    if (state !== State.VISIBLE || !target) return;

    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      if (document.activeElement !== target) return;
      const start = target.selectionStart;
      if (typeof start !== 'number') return;
      anchor.start = start;
      anchor.end = target.selectionEnd;
      anchor.before = start > 0 ? target.value.charAt(start - 1) : '';
      anchor.after = target.value.charAt(target.selectionEnd);
      return;
    }

    const selection = selectionFor(target);
    if (!selection || selection.rangeCount === 0) return;
    try {
      const range = selection.getRangeAt(0);
      if (!target.contains(range.startContainer)) return;
      anchor.liveRange = range.cloneRange();
      anchor.range = snapRange(target, range);
      anchor.before = textAt(anchor.range, 'before');
      anchor.after = textAt(anchor.range, 'after');
    } catch {
      /* the page replaced the selection mid-read */
    }
  }

  /**
   * When dictation is started by shortcut rather than by a caret the user
   * placed, land the insertion at the end of the draft instead of its start.
   */
  function focusFieldForSession() {
    const alreadyActive = document.activeElement === target ||
      (document.activeElement && target.contains(document.activeElement));
    if (alreadyActive) return;

    try {
      target.focus({ preventScroll: true });
    } catch {
      return;
    }

    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      try {
        const end = target.value.length;
        target.setSelectionRange(end, end);
      } catch { /* selection unsupported */ }
      return;
    }

    if (isEditable(target)) {
      try {
        const range = caretAtEnd(target);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } catch { /* no selection available */ }
    }
  }

  /* ======================================================================= *
   *  9. Positioning
   * ======================================================================= */

  function dock() {
    if (!host || !target) return;

    if (!target.isConnected) {
      if (state === State.RECORDING || state === State.FINISHING) finalizeSession();
      else hidePill(true);
      return;
    }
    if (!isOnScreen(target)) {
      if (state === State.VISIBLE) hidePill();
      return;
    }

    const rect = target.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    const w = state === State.RECORDING || state === State.FINISHING ? SIZE.capsule : SIZE.idle;
    const h = SIZE.height;

    /*
     * All candidates are expressed as "x = the capsule's right edge; y = the
     * edge the capsule is pinned to". The first candidate that fits the
     * viewport wins, which keeps the placement declarative and testable.
     */
    const anchorX = clamp(rect.right - INSET, EDGE + w, vw - EDGE);
    const nearBottomEdge = rect.bottom > vh * 0.6;
    const singleLine = isSingleLine(target);
    const candidates = [];

    /*
     * Docking rules, in priority order. Each candidate states which edge of
     * the capsule is pinned to the anchor point, so "above the field" can never
     * be misread as "inside it":
     *
     *   primary   above-left of the field's top-right corner (never covers the
     *             text, never covers an inline send icon)
     *   fallback  below the field, when there is no room above
     *   last      the field's own bottom-right inset corner, for tall editors
     *             where both outside placements would leave the viewport
     */
    if (singleLine || nearBottomEdge) {
      candidates.push({ x: anchorX, y: rect.top - INSET, edge: 'bottom', dock: 'above' });
      candidates.push({ x: anchorX, y: rect.bottom + INSET, edge: 'top', dock: 'below' });
    }

    candidates.push({ x: anchorX, y: rect.bottom - INSET, edge: 'bottom', dock: 'inside' });

    if (!singleLine && !nearBottomEdge) {
      candidates.push({ x: anchorX, y: rect.top - INSET, edge: 'bottom', dock: 'above' });
      candidates.push({ x: anchorX, y: rect.bottom + INSET, edge: 'top', dock: 'below' });
    }

    const geometry = (c) => ({
      left: c.x - w,
      top: c.edge === 'bottom' ? c.y - h : c.y
    });
    const fits = (c) => {
      const { left, top } = geometry(c);
      return left >= EDGE && top >= EDGE && left + w <= vw - EDGE && top + h <= vh - EDGE;
    };

    let chosen = candidates.find(fits);
    if (!chosen) {
      // Nothing fits (tiny viewport, field filling the screen). Clamp the
      // preferred placement so the control stays reachable.
      const preferred = candidates[0];
      const box = geometry(preferred);
      const left = clamp(box.left, EDGE, vw - w - EDGE);
      const top = clamp(box.top, EDGE, vh - h - EDGE);
      chosen = { ...preferred, ...geometry(preferred) };
      chosen.left = left;
      chosen.top = top;
    } else {
      chosen = { ...chosen, ...geometry(chosen) };
    }

    const left = Math.round(chosen.left);
    const top = Math.round(chosen.top);

    host.dataset.edge = chosen.edge;
    host.dataset.dock = chosen.dock;
    host.style.transform = `translate3d(${left}px, ${top}px, 0)`;

    const key = `${chosen.dock}|${left}|${top}`;
    if (key !== lastPlacementKey) {
      lastPlacementKey = key;
      updateTheme();
    }
  }

  function queueDock() {
    if (dockQueued) return;
    dockQueued = true;
    requestAnimationFrame(() => {
      dockQueued = false;
      if (target) dock();
    });
  }

  const scheduleDock = throttle(queueDock, 16);
  const scheduleDockSlow = throttle(queueDock, 32);

  function observeTarget(el) {
    unobserveTarget();
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => scheduleDock());
      resizeObserver.observe(el);
    }
  }

  function unobserveTarget() {
    if (!resizeObserver) return;
    resizeObserver.disconnect();
    resizeObserver = null;
  }

  /* ======================================================================= *
   *  10. Theme adaptation (the page's colour, not just the OS setting)
   * ======================================================================= */

  function parseColor(value) {
    if (!value) return null;
    const match = value.match(/rgba?\(([^)]+)\)/i);
    if (!match) return null;
    const parts = match[1].split(',').map((part) => parseFloat(part));
    if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
    return {
      r: parts[0],
      g: parts[1],
      b: parts[2],
      a: parts.length > 3 ? clamp(parts[3], 0, 1) : 1
    };
  }

  /** Composite the ancestor background stack down to one opaque colour. */
  function backgroundLuminance(el) {
    const layers = [];
    let node = el;
    while (node && node !== document.documentElement) {
      const color = parseColor(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0.01) layers.push(color);
      if (color && color.a >= 0.99) break;
      node = node.parentElement;
    }
    layers.push({ r: 255, g: 255, b: 255, a: 1 }); // default canvas

    let r = 255;
    let g = 255;
    let b = 255;
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const layer = layers[i];
      r = layer.r * layer.a + r * (1 - layer.a);
      g = layer.g * layer.a + g * (1 - layer.a);
      b = layer.b * layer.a + b * (1 - layer.a);
    }
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; // Rec. 709
  }

  function updateTheme() {
    if (!host) return;
    if (!target) {
      host.removeAttribute('data-theme');
      return;
    }
    try {
      host.dataset.theme = backgroundLuminance(target) < 0.42 ? 'dark' : 'light';
    } catch {
      host.removeAttribute('data-theme');
    }
  }

  /* ======================================================================= *
   *  11. Show / hide
   * ======================================================================= */

  function showPillFor(el) {
    if (!isTextField(el) || !isOnScreen(el)) return;
    if (state === State.RECORDING || state === State.FINISHING) return;

    ensureUi();
    target = el;
    lastField = el;
    lastPlacementKey = '';
    observeTarget(el);

    if (state === State.IDLE) {
      state = State.VISIBLE;
      host.dataset.state = State.VISIBLE;
      smoothed.fill(0);
      renderBars(ENVELOPE.map(() => 0));
    }

    host.setAttribute('aria-hidden', 'false');
    dock();
    setStatus('VoiceType is ready.');
  }

  function hidePill(force = false) {
    if (!host) return;
    if (!force) lastFocusAt = 0; // a forced hide must not suppress the next show
    if (!force && (state === State.RECORDING || state === State.FINISHING)) return;
    if (state !== State.VISIBLE && state !== State.IDLE) return;

    host.setAttribute('aria-hidden', 'true');
    target = null;
    lastPlacementKey = '';
    unobserveTarget();
    state = State.IDLE;
    host.dataset.state = State.IDLE;
  }

  /** Runs after a focus change; deferred so pill clicks and re-renders settle. */
  function maybeHide() {
    if (state !== State.VISIBLE) return;
    if (now() - lastPointerDownAt < 450) return;

    const active = document.activeElement;
    const focusInsidePill = active && (active === host || host.contains(active));
    const focusInTarget = active && target && (active === target || target.contains(active));
    const focusOnField = active && isTextField(active) && isOnScreen(active);
    const focusOnBody = active === document.body || active === document.documentElement;

    if (focusInsidePill || focusInTarget || focusOnField) return;

    /*
     * Some frameworks blur the composer for a frame while they re-render it,
     * and modals bounce focus through <body> before handing it on. In exactly
     * that situation — focus landed on <body> *just now* — keep the pill. Any
     * other destination (a password box, a tiny search field, a button) means
     * the user moved on, and the pill retires immediately.
     */
    if (focusOnBody && target && target.isConnected && isTextField(target) &&
        now() - lastFocusAt < 400) {
      return;
    }
    hidePill();
  }

  /* ======================================================================= *
   *  12. Waveform rendering
   * ======================================================================= */

  function applyEnvelope(level) {
    // A slight ease-out keeps quiet speech visible without letting room tone
    // pin the bars to the ceiling.
    const shaped = Math.pow(clamp(level, 0, 1), 0.72);
    return ENVELOPE.map((weight) => shaped * weight);
  }

  function renderBars(levels) {
    for (let i = 0; i < bars.length; i += 1) {
      const next = Number.isFinite(levels[i]) ? levels[i] : 0;
      smoothed[i] += (next - smoothed[i]) * 0.42;
      const height = BAR_MIN + smoothed[i] * (BAR_MAX - BAR_MIN);
      bars[i].style.setProperty('--h', `${height.toFixed(2)}px`);
    }
  }

  function startWaveLoop() {
    if (rafId) return;
    lastFrameAt = 0;

    const tick = (timestamp) => {
      rafId = requestAnimationFrame(tick);
      if (state !== State.RECORDING) return;
      if (timestamp - lastFrameAt < 15) return; // ≈60fps ceiling
      lastFrameAt = timestamp;

      if (analyser && levelData) {
        analyser.getByteFrequencyData(levelData);
        let sum = 0;
        for (let i = 0; i < levelData.length; i += 1) sum += levelData[i];
        const raw = clamp(sum / (levelData.length * 255), 0, 1);
        // Noise gate: silence settles to 3px dots rather than twitching.
        const gated = raw < 0.045 ? 0 : (raw - 0.045) / 0.955;
        cadence = gated;
        renderBars(applyEnvelope(gated));
        return;
      }

      // Cadence fallback: decay from the last speech event.
      cadence = Math.max(0, cadence - 0.075);
      renderBars(applyEnvelope(cadence * 0.8));
    };

    rafId = requestAnimationFrame(tick);
  }

  function stopWaveLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    cadence = 0;
    smoothed.fill(0);
  }

  /* ======================================================================= *
   *  13. Microphone analyser (with graceful refusal)
   * ======================================================================= */

  async function openMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;

    let localStream = null;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });

      // The session may have been stopped while the permission prompt was open.
      if (state !== State.RECORDING) {
        localStream.getTracks().forEach((track) => track.stop());
        return;
      }

      stream = localStream;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioContext = new Ctx();
      if (audioContext.state === 'suspended') await audioContext.resume();

      analyser = audioContext.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.8;
      levelData = new Uint8Array(analyser.frequencyBinCount);

      sourceNode = audioContext.createMediaStreamSource(stream);
      sourceNode.connect(analyser);
      // Nothing is connected to audioContext.destination: no monitoring, no echo.
    } catch {
      // Chrome on Windows can reject a second capture client while
      // SpeechRecognition owns the microphone. Expected, not fatal: the
      // capsule then breathes from speech-cadence events instead.
      closeMicrophone();
      if (localStream) localStream.getTracks().forEach((track) => track.stop());
    }
  }

  function closeMicrophone() {
    try {
      if (sourceNode) sourceNode.disconnect();
    } catch { /* already detached */ }
    if (stream) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* noop */ }
      });
    }
    if (audioContext && audioContext.state !== 'closed') {
      audioContext.close().catch(() => {});
    }
    stream = null;
    sourceNode = null;
    analyser = null;
    levelData = null;
    audioContext = null;
  }

  /* ======================================================================= *
   *  14. Speech recognition
   * ======================================================================= */

  function appendPhrase(existing, phrase) {
    return existing ? `${existing} ${phrase}` : phrase;
  }

  /**
   * Chrome raises `network` when it cannot reach its own speech service. Two
   * very different situations produce it, and they need different responses:
   *
   *   • Our microphone stream is competing with the recognizer. Chrome on
   *     Windows has been observed to surface that as `network` rather than
   *     `audio-capture`, so the first failure releases our own capture and
   *     retries with cadence-driven animation before blaming the network.
   *   • The service is genuinely unreachable (offline, VPN, firewall, hostile
   *     DNS, or a transient Chrome bug). Retrying forever would leave a
   *     listening UI that never produces a word, so after a bounded number of
   *     failures with nothing to show for them the session ends with guidance
   *     instead of an infinite loop.
   */
  function handleNetworkFailure() {
    networkFailures += 1;

    if (!navigator.onLine) {
      notice(COPY.offline, 5000);
      stopSession({ silent: true });
      return;
    }

    if (!releasedMicForNetwork && analyser) {
      releasedMicForNetwork = true;
      closeMicrophone();
      return; // onend owns the restart
    }

    if (networkFailures >= NETWORK_FAILURE_LIMIT && !transcript) {
      /*
       * A browser can expose this API and have no speech service behind it.
       * Brave, Vivaldi, Opera and plain Chromium all do: recognition starts and
       * fails immediately with `network`, every time, while the machine is
       * online. That is not a flaky connection, so advising a VPN check hides
       * the one fact that matters: nothing in this browser can transcribe.
       * navigator.brave names the common case; an instant, repeated failure
       * with a live connection covers the rest.
       */
      const likelyNoService = Boolean(navigator.brave) || networkFailures >= NETWORK_FAILURE_LIMIT;
      console.warn(
        '[VoiceType] Speech service unavailable after %d attempts (last error: %s). ' +
        'Recognition lang: %s. Online: %s. Brave: %s. ' +
        'If that error is instant and repeats, this browser has no speech backend: ' +
        'use Chrome or Edge, which do. Otherwise check VPN, firewall or DNS filtering.',
        networkFailures, lastErrorName || 'network', sessionLanguage || '(browser default)',
        navigator.onLine, String(Boolean(navigator.brave))
      );
      serviceProvenDead = true;
      // What to say depends on whether this build HAS on-device speech.
      if (supportsLocal && localSpeech === 'downloadable') {
        notice(COPY.localPrompt, 6500);       // Brave can offer a model to install
      }
      else if (supportsLocal && localSpeech === 'downloading') {
        notice(COPY.localDownloading, 6500);
      }
      else if (supportsLocal && !preferLocal) {
        notice(COPY.localNeeded, 6500);       // the model exists but is not on disk
      }
      else if (navigator.brave) {
        notice(COPY.braveNoSpeech, 6500);
      }
      else {
        notice(COPY.networkDead, 6000);
      }
      stopSession({ silent: true });
      return;
    }

    notice(COPY.network, 2600);
    restartDelay = Math.min(restartDelay * 2, 8000);
  }

  /**
   * Asks the browser whether on-device speech is ready for a language, and
   * caches the answer. Never throws: an unsupported build simply reports
   * 'unavailable', and a slow answer cannot be allowed to block dictation, so
   * callers must treat 'unknown' as "not ready yet".
   */
  function probeLocalSpeech(lang) {
    if (!supportsLocal) {
      localSpeech = 'unavailable';
      return Promise.resolve(localSpeech);
    }
    /*
     * Brave's on-device policy serves English only, and it refuses a tag it
     * cannot serve. Asking for nl-NL or en-GB there returns 'unavailable' even
     * when the English model is installed, which would look exactly like
     * "no on-device speech" and silently disable the one path that works.
     * Ask for the model's own language instead.
     */
    const wanted = resolveLocalLanguage(lang);
    localLang = wanted;
    let probe;
    try {
      probe = AVAILABLE_FN.call(Recognition, { langs: [wanted], processLocally: true });
    } catch {
      localSpeech = 'unavailable';
      return Promise.resolve(localSpeech);
    }
    return Promise.resolve(probe).then(
      (status) => {
        // The spec's enum, plus a defensive default for an unexpected value.
        localSpeech = ['available', 'downloadable', 'downloading', 'unavailable'].includes(status)
          ? status
          : 'unavailable';
        return localSpeech;
      },
      () => {
        localSpeech = 'unavailable';
        return localSpeech;
      }
    );
  }

  /**
   * The tag to request on-device speech for. Brave ships an English model, so
   * English is requested there whatever the page language is. Chrome has
   * per-language packs, so its own tag is used.
   */
  function resolveLocalLanguage(lang) {
    if (navigator.brave) return 'en-US';
    return lang || sessionLanguage || navigator.language || 'en-US';
  }

  /**
   * Whether this session should ask the recognizer to stay on the device.
   *
   * In Brave the route is: the popup calls install() for a pack, Brave shows its
   * permission prompt, and on Allow the ~636 MB model downloads. The page-side
   * probe can still read 'downloadable' while that settles, and a probe that
   * fails cannot be allowed to veto the only working path. So an explicit
   * opt-in, stored by the popup, keeps on-device on until it is turned off.
   */
  function shouldUseLocal() {
    if (!supportsLocal) return false;
    return localSpeech === 'available' || preferLocal;
  }

  function buildRecognition() {
    let rec;
    try {
      rec = new Recognition();
    } catch {
      return null;
    }

    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    if (sessionLanguage) rec.lang = sessionLanguage; // '' → browser default

    /*
     * Stay on the device when a pack is installed. Without this, a browser with
     * no speech backend (Brave before its on-device rollout) starts the
     * recognizer and instantly fails with 'network'. With it, audio is
     * transcribed locally and no service is involved at all.
     */
    if (shouldUseLocal()) {
      try {
        rec.processLocally = true;
      } catch {
        /* a build that rejects the property simply uses its default */
      }
    }

    rec.onstart = () => {
      restartDelay = RESTART_DELAY; // a clean start resets the backoff
    };

    /*
     * Speech-cadence fallback. These are the four lifecycle events every
     * Chrome build emits; `onsoundstart` is deliberately absent because it is
     * not part of the Web Speech API (the spec event is `soundstart`, and
     * reading that as a property would silently do nothing).
     */
    rec.onspeechstart = () => { cadence = Math.max(cadence, 0.62); };
    rec.onspeechend = () => { cadence = 0; };
    rec.onaudioend = () => { cadence = 0; };

    rec.onresult = (event) => {
      let burst = 0;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const alternative = result[0];
        if (!alternative) continue;
        if (result.isFinal) {
          const phrase = alternative.transcript.trim();
          if (phrase) {
            finalPhrases.push(phrase);
            transcript = appendPhrase(transcript, phrase);
          }
          draftPhrase = '';   // committed: the next phrase starts clean
          burst += 0.55;
        } else {
          /*
           * Interim results are kept, not just counted.
           *
           * The on-device recognizer frequently ends a session with everything
           * still marked interim: stop(), abort(), a restart or a page event
           * can all end the phrase before it is finalised. Discarding interim
           * text meant the words existed, were displayed as rhythm, and were
           * then thrown away - "I spoke nine times and got nothing".
           */
          const draft = alternative.transcript.trim();
          if (draft) {
            draftPhrase = draft;
            interimTranscript = draft;   // last resort if the engine never finalizes
          }
          burst += 0.18;
        }
      }
      if (burst) {
        networkFailures = 0;   // the service answered: it is reachable
        serviceProvenDead = false;
      }
      if (state === State.RECORDING) showLiveWords();
      if (burst && state === State.RECORDING) cadence = Math.min(1, cadence + burst);
    };

    rec.onerror = (event) => {
      lastErrorName = event.error || '';
      switch (event.error || '') {
        case 'not-allowed':
          notice(COPY.denied, 4200);
          stopSession({ silent: true });
          break;

        case 'service-not-allowed':
          /*
           * Not a microphone problem. The browser refused to use the speech
           * service itself - typical on Brave (online recognition is disabled
           * by default) and on builds pointed at a speech endpoint that is
           * blocked. Reporting it as "mic blocked" sends people to the wrong
           * settings page, so name the real cause.
           */
          notice(navigator.brave ? COPY.braveNoSpeech : COPY.noSpeech, 5200);
          stopSession({ silent: true });
          break;

        case 'audio-capture':
          /*
           * Windows/Chrome (and some other configurations) cannot share the
           * microphone between our AnalyserNode and the recognizer. Release
           * our tracks at once so the recognizer keeps the device and animate
           * from speech cadence. Dictation must never stall.
           */
          closeMicrophone();
          if (!audioFallbackNoticed) {
            audioFallbackNoticed = true;
            console.info('[VoiceType] Microphone stream unavailable — animating from speech cadence.');
          }
          break;

        case 'network':
          handleNetworkFailure();
          break;

        case 'language-not-supported':
          sessionLanguage = '';
          notice(COPY.language);
          restartRecognition();
          break;

        case 'aborted':
        case 'no-speech':
          break; // onend owns the restart

        default:
          break;
      }
    };

    rec.onend = () => {
      lastEndAt = now();
      if (state === State.FINISHING) {
        finalizeSession(); // final transcript flushed — insert now
        return;
      }
      if (state === State.RECORDING) scheduleRestart();
    };

    return rec;
  }

  function startRecognizer() {
    if (state !== State.RECORDING) return;

    if (!recognition) {
      recognition = buildRecognition();
      if (!recognition) {
        notice(COPY.unsupported, 4200);
        finalizeSession();
        return;
      }
    }

    try {
      if (sessionLanguage && recognition.lang !== sessionLanguage) {
        recognition.lang = sessionLanguage;
      }
      recognition.start();
      lastStartAt = now();
    } catch (error) {
      // InvalidStateError = a start/stop transition is in flight; its onend
      // (or the restart timer) brings us back. Anything else is terminal.
      if (error && error.name !== 'InvalidStateError') {
        notice(COPY.unsupported, 4200);
        finalizeSession();
      }
    }
  }

  /**
   * Restart immediately after an engine-initiated end.
   *
   * The only reason to wait is to avoid a start/stop race (InvalidStateError).
   * The old code always waited at least 260 ms, plus a 600 ms floor measured
   * from the previous start, plus exponential backoff after any failure - and
   * across a long dictation those gaps are minutes of silence that the engine
   * never heard. That is why text arrived in fragments and then lagged behind.
   */
  function scheduleRestart() {
    clearTimeout(restartTimer);
    // A floor only guards the race; it must stay far below the old 600 ms.
    const spacing = Math.max(0, RESTART_FLOOR - (now() - lastStartAt));
    const backoff = Math.max(0, restartDelay - (now() - lastEndAt));
    const delay = backoff > RESTART_DELAY ? Math.max(backoff, spacing) : Math.min(RESTART_DELAY, Math.max(spacing, 40));

    restartTimer = setTimeout(() => {
      restartTimer = 0;
      if (state === State.RECORDING) startRecognizer();
    }, delay);
  }

  function restartRecognition() {
    clearTimeout(restartTimer);
    restartTimer = 0;
    teardownRecognition();
    startRecognizer();
  }

  function teardownRecognition() {
    clearTimeout(restartTimer);
    restartTimer = 0;
    if (!recognition) return;
    try { recognition.abort(); } catch { /* already ended */ }
    recognition = null;
  }

  /* ======================================================================= *
   *  15. Session state machine
   * ======================================================================= */

  function startSession() {
    if (state === State.RECORDING || state === State.FINISHING) return;
    if (!target || !target.isConnected) return;

    ensureUi();

    if (!Recognition) {
      notice(COPY.unsupported, 4200);
      return;
    }

    // Once the service has proved dead on this page, do not make the user sit
    // through three more instant failures to be told the same thing again.
    if (serviceProvenDead) {
      notice(navigator.brave ? COPY.braveNoSpeech : COPY.networkDead, 6000);
      return;
    }

    /*
     * Kick off the on-device probe, but never wait for it: it is a promise and
     * dictation must start on the click. A fast answer is used by this session;
     * a slow one applies from the next, which is why probeLocalSpeech runs on
     * load as well.
     */
    if (supportsLocal && localSpeech === 'unknown') probeLocalSpeech();

    focusFieldForSession();
    captureAnchor();

    transcript = '';
    interimTranscript = '';
    finalPhrases = [];
    draftPhrase = '';
    audioFallbackNoticed = false;
    networkFailures = 0;
    releasedMicForNetwork = false;
    restartDelay = RESTART_DELAY;
    readPersistedPreference(); // authoritative, asynchronous, applies next tick
    sessionLanguage = resolveLanguage();

    state = State.RECORDING;
    host.dataset.state = State.RECORDING;
    host.setAttribute('aria-hidden', 'false');
    smoothed.fill(0);
    renderBars(ENVELOPE.map(() => 0));
    startWaveLoop();
    queueDock();
    setStatus('Listening. Speak now, then press stop.');

    openMicrophone();
    startRecognizer();
  }

  function stopSession({ silent = false } = {}) {
    if (state !== State.RECORDING) return;

    state = State.FINISHING;
    host.dataset.state = State.FINISHING;
    setStatus('Finishing…');
    clearTimeout(restartTimer);
    restartTimer = 0;

    /*
     * Ask the recognizer to stop and let it flush the phrase in flight.
     *
     * The short ceiling exists so the interaction feels instant, but it must
     * never throw away speech. `onend` after stop() means the engine has
     * finished delivering results, so that is the real signal; the timers are
     * only a safety net. When nothing has been heard yet, wait much longer
     * before giving up, because the words are often still in flight.
     */
    const waitingForFirstWords = !transcript;
    const ceiling = waitingForFirstWords ? STOP_CEILING_PATIENT : STOP_CEILING;
    flushTimer = setTimeout(() => finalizeSession({ silent }), ceiling);

    // Hard stop: if the engine neither answered nor ended, do not leave the
    // capsule waiting. This never fires when onend arrives normally.
    clearTimeout(stallTimer);
    stallTimer = setTimeout(abandonStalledStop, ceiling + STALL_GRACE);

    if (recognition) {
      try {
        recognition.stop();
      } catch {
        finalizeSession({ silent });
      }
    } else {
      finalizeSession({ silent });
    }
  }

  /**
   * A stop that never produced words and never ended: end the session cleanly
   * rather than leaving a capsule that waits for ever.
   */
  function abandonStalledStop() {
    if (state !== State.FINISHING) return;
    finalizeSession({ silent: false });
  }

  function finalizeSession({ silent = false } = {}) {
    if (finalizing) return;
    if (state !== State.FINISHING && state !== State.RECORDING) return;
    finalizing = true;

    clearTimeout(flushTimer);
    flushTimer = 0;
    clearTimeout(stallTimer);
    stallTimer = 0;
    teardownRecognition();
    closeMicrophone();
    stopWaveLoop();

    /*
     * Prefer the finalized transcript. If the engine never finalized - which
     * happens routinely on-device - use the last interim phrase instead. Words
     * the user can see on screen must never be silently dropped.
     */
    const text = (transcript.trim() || interimTranscript.trim());
    transcript = '';
    interimTranscript = '';
    finalPhrases = [];
    draftPhrase = '';
    showLiveWords();   // now empty: clears the text from the pill

    let inserted = false;
    if (text) {
      inserted = insertTranscript(text);
      if (!inserted && !silent) notice(COPY.insertFailed);
    }

    renderBars(ENVELOPE.map(() => 0));
    state = State.VISIBLE;
    host.dataset.state = State.VISIBLE;
    setStatus(inserted ? 'Text inserted.' : text ? 'Nothing was inserted.' : 'Dictation stopped. No speech detected.');

    /*
     * A session that produced nothing used to be silent unless a screen reader
     * was running. That is how "I spoke three times and got nothing" happens
     * without the user ever learning that the words were not captured.
     */
    if (!inserted && !silent) {
      notice(text ? COPY.insertFailed : COPY.heardNothing, 3600);
    }
    queueDock();
    if (inserted) pulseInserted();

    finalizing = false;
  }

  function pulseInserted() {
    if (!host) return;
    host.classList.remove('vt-just-inserted');
    // Force a style flush so the animation restarts on back-to-back sessions.
    host.getBoundingClientRect();
    host.classList.add('vt-just-inserted');
    setTimeout(() => {
      if (host) host.classList.remove('vt-just-inserted');
    }, 520);
  }

  /* ======================================================================= *
   *  16. Insertion
   * ======================================================================= */

  /** Smart spacing: one space either side, only where the neighbour needs it. */
  function padded(text, before, after) {
    let payload = text;
    if (before && !/\s/.test(before)) payload = ` ${payload}`;
    if (after && !/\s/.test(after)) payload = `${payload} `;
    return payload;
  }

  function nativeValueSetter(el, value) {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function dispatchInsertionEvents(el, payload) {
    el.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      composed: true,
      inputType: 'insertText',
      data: payload
    }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function insertIntoField(el, payload) {
    const length = el.value.length;
    const start = clamp(anchor.start === null ? length : anchor.start, 0, length);
    const end = clamp(anchor.end === null ? start : anchor.end, start, length);

    try {
      if (typeof el.setRangeText === 'function') {
        // Keeps the browser's native undo stack intact.
        el.setRangeText(payload, start, end, 'end');
      } else {
        nativeValueSetter(el, el.value.slice(0, start) + payload + el.value.slice(end));
      }
    } catch {
      nativeValueSetter(el, el.value.slice(0, start) + payload + el.value.slice(end));
    }

    const caret = start + payload.length;
    try {
      el.focus({ preventScroll: true });
      el.setSelectionRange(caret, caret);
    } catch { /* input type without a selection API */ }

    dispatchInsertionEvents(el, payload);
    return true;
  }

  function insertIntoEditable(el, payload) {
    el.focus({ preventScroll: true });

    let range = null;
    if (anchor.range && anchor.range.startContainer && anchor.range.startContainer.isConnected) {
      range = anchor.range.cloneRange();
    } else if (anchor.liveRange && anchor.liveRange.startContainer.isConnected) {
      range = snapRange(el, anchor.liveRange);
    } else {
      range = caretAtEnd(el);
    }

    const selection = window.getSelection();
    if (selection && range) {
      try {
        selection.removeAllRanges();
        selection.addRange(range);
      } catch { /* the page re-rendered the range away */ }
    }

    /*
     * execCommand('insertText') remains the only API that participates fully
     * in an editor's native undo stack, fires beforeinput/input with the right
     * inputType, and keeps ProseMirror / Lexical / Slate models in sync. It is
     * deprecated on paper and irreplaceable in practice.
     */
    try {
      if (document.execCommand('insertText', false, payload)) return true;
    } catch { /* fall through to the manual path */ }

    // Fallback: insert the node directly and announce it with an InputEvent.
    try {
      const targetRange = range || caretAtEnd(el);
      targetRange.deleteContents();
      const node = document.createTextNode(payload);
      targetRange.insertNode(node);

      const caret = document.createRange();
      caret.setStart(node, node.length);
      caret.collapse(true);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(caret);
      }
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: payload
      }));
      return true;
    } catch {
      return false;
    }
  }

  function insertTranscript(text) {
    const el = target;

    if (!el || !el.isConnected) {
      if (lastField && lastField.isConnected && isTextField(lastField)) {
        target = lastField;
        return insertTranscript(text);
      }
      notice(COPY.fieldGone);
      return false;
    }

    let before = anchor.before;
    let after = anchor.after;

    // If the draft changed while we were listening, re-derive the neighbours
    // from the live value so spacing stays correct.
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const length = el.value.length;
      const start = clamp(anchor.start === null ? length : anchor.start, 0, length);
      const end = clamp(anchor.end === null ? start : anchor.end, start, length);
      anchor.start = start;
      anchor.end = end;
      before = start > 0 ? el.value.charAt(start - 1) : '';
      after = el.value.charAt(end);
    }

    const payload = padded(text, before, after);

    try {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        return insertIntoField(el, payload);
      }
      if (isEditable(el)) {
        return insertIntoEditable(el, payload);
      }
    } catch {
      return false;
    }
    return false;
  }

  /* ======================================================================= *
   *  17. Global listeners
   * ======================================================================= */

  function onFocusIn(event) {
    const el = event.target;
    if (!isElement(el)) return;
    if (el === host || (host && host.contains(el))) return;

    lastFocusAt = now();

    const candidate = isTextField(el) ? el : editableHostOf(el);
    if (!candidate || !isTextField(candidate)) {
      /*
       * Focus moved to something we cannot dictate into. If the pill is on
       * screen, retire it now — the focusout path alone would leave it
       * hovering over a password box or a tiny search field until the grace
       * period expires.
       */
      if (state === State.VISIBLE) {
        setTimeout(() => {
          const active = document.activeElement;
          if (active === el || el.contains(active)) maybeHide();
        }, 0);
      }
      return;
    }

    if (candidate === target && state === State.VISIBLE) {
      dock();
      return;
    }
    // Any real focus on a text field re-arms the pill, even if a heuristic
    // earlier decided to hide it (pointer drift, stale target, slow layout).
    if (lastFocusAt === 0) lastFocusAt = now();

    if (!isOnScreen(candidate)) {
      // Autofocused SPAs often focus before layout has settled.
      setTimeout(() => {
        const active = document.activeElement;
        if (active === candidate || (active && candidate.contains(active))) {
          showPillFor(candidate);
        }
      }, 140);
      return;
    }

    showPillFor(candidate);
  }

  function onFocusOut(event) {
    if (!isElement(event.target)) return;
    if (event.target === host || (host && host.contains(event.target))) return;
    setTimeout(maybeHide, 0); // focusout fires before focusin
  }

  function onSelectionChange() {
    refreshAnchorWhileVisible();
    if (state === State.VISIBLE) scheduleDockSlow();
  }

  function onPointerDown(event) {
    if (event.target === host || (host && host.contains(event.target))) return;
    lastPointerDownAt = now();
  }

  function onScroll() {
    if (target) scheduleDockSlow();
  }

  function onResize() {
    if (target) scheduleDock();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape' || event.isComposing) return;
    if (state === State.RECORDING) {
      // Escape finishes dictation and still inserts what was heard.
      stopSession();
      return;
    }
    if (state === State.VISIBLE) hidePill();
  }

  function onVisibilityChange() {
    if (document.visibilityState !== 'hidden') return;
    // Chrome suspends content scripts in hidden tabs and the recognizer can end
    // abruptly. Finish cleanly rather than losing the transcript.
    if (state === State.RECORDING) stopSession({ silent: true });
  }

  function bindGlobalListeners() {
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('selectionchange', onSelectionChange, true);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('pagehide', () => {
      teardownRecognition();
      closeMicrophone();
      stopWaveLoop();
    });
  }

  /* ======================================================================= *
   *  18. (Intentionally empty)
   *      There is no keyboard shortcut and no service worker. VoiceType has
   *      exactly one way in: focus a text field and use the pill. Keeping the
   *      extension free of `commands` means it never intercepts a keystroke
   *      from the page — Alt+Shift+S, Ctrl+Shift+S and friends stay yours.
   * ======================================================================= */

  /* ======================================================================= *
   *  19. Boot
   * ======================================================================= */

  function boot() {
    readPersistedPreference(); // also loaded early, before any focus event
    bindGlobalListeners();

    /*
     * Ask about on-device speech before the first click, so a ready pack is
     * used immediately and a downloadable one can be offered in the popup
     * instead of failing into a network error the user cannot act on.
     */
    if (supportsLocal) probeLocalSpeech();

    // A field may already be focused: autofocus, restored tab, SPA route.
    const active = document.activeElement;
    if (isTextField(active) && isOnScreen(active)) showPillFor(active);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
