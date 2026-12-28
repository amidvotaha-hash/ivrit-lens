'use strict';

/* ==========================================================================
   IvritLens — Автономное PWA для изучения иврита (Vanilla JS)
   ========================================================================== */

const STORAGE_KEYS = {
  THEME: 'ivritlens_theme',
  SETTINGS: 'ivritlens_settings',
  PROGRESS: 'ivritlens_progress',
  CUSTOM_WORDS: 'ivritlens_custom_words',
  BASE_CACHE: 'ivritlens_base_cache',
  GEMINI_API_KEY: 'ivritlens_gemini_api_key'
};

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

const DEFAULT_CATEGORIES = [
  'Завод и безопасность (ICL)',
  'Дом и быт',
  'Авто и дорога',
  'Базовые глаголы'
];

const DEFAULT_SETTINGS = {
  nikudEnabled: true,
  testHintEnabled: true,
  testAutoNext: true,
  cardsCategory: 'all',
  testCategory: 'all',
  bestStreak: 0
};

const FINAL_LETTER_MAP = {
  'ך': 'כ',
  'ם': 'מ',
  'ן': 'נ',
  'ף': 'פ',
  'ץ': 'צ'
};

const DAY_MS = 24 * 60 * 60 * 1000;

const state = {
  activeTab: 'cards',
  baseWords: [],
  customWords: [],
  progress: {},
  settings: { ...DEFAULT_SETTINGS },

  // Состояние вкладки «Карточки»
  deck: [],
  deckIndex: 0,
  xrayOpen: false,
  peekTimer: null,

  // Состояние вкладки «Тест»
  testWord: null,
  testOptions: [],
  testAnswered: false,
  testStreak: 0,
  testCorrect: 0,
  testTotal: 0,
  testFocusIndex: -1,
  testAutoNextTimer: null,

  // Состояние формы «Добавить»
  draftPhotoBase64: '',
  hePlainManuallyEdited: false,
  aiLoading: false,
  aiAbortController: null,

  // Озвучка, WakeLock, Toast
  heVoice: null,
  wakeLock: null,
  toastTimer: null
};

const dom = {};

/* ==================== УТИЛИТЫ ХРАНИЛИЩА И ТЕКСТА ==================== */

function safeLoadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch (err) {
    return fallback;
  }
}

function safeSaveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return { ok: true };
  } catch (err) {
    const isQuota =
      err &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22);
    return {
      ok: false,
      quota: Boolean(isQuota),
      error: err
    };
  }
}

function stripNikud(text) {
  return String(text || '').replace(/[\u0591-\u05C7]/g, '');
}

function normalizeFinal(ch) {
  return FINAL_LETTER_MAP[ch] || ch;
}

function extractHebrewLetters(text) {
  const plain = stripNikud(text);
  const letters = [];
  for (const ch of plain) {
    if (ch >= '\u05D0' && ch <= '\u05EA') {
      letters.push(normalizeFinal(ch));
    }
  }
  return letters;
}

function normalizeRootString(raw) {
  const letters = extractHebrewLetters(raw).slice(0, 4);
  return letters.join('-');
}

function formatInterval(days) {
  if (!days || days <= 0) return 'сейчас';
  if (days === 1) return '1 дн';
  return `${days} дн`;
}

function showToast(message, type = '') {
  if (!dom.toast) return;
  clearTimeout(state.toastTimer);
  dom.toast.textContent = message;
  dom.toast.className = 'toast' + (type ? ` is-${type}` : '');
  dom.toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 3000);
}

function getAllWords() {
  const map = new Map();
  for (const w of state.baseWords) {
    map.set(w.id, { ...w, custom: false });
  }
  for (const w of state.customWords) {
    map.set(w.id, { ...w, custom: true });
  }
  return Array.from(map.values());
}

function getCategories() {
  const set = new Set(DEFAULT_CATEGORIES);
  for (const w of getAllWords()) {
    if (w.category && w.category.trim()) {
      set.add(w.category.trim());
    }
  }
  return Array.from(set);
}

function getWordProgress(id) {
  const p = state.progress[id];
  if (!p || typeof p !== 'object') {
    return {
      repetitions: 0,
      interval: 0,
      easeFactor: 2.5,
      dueDate: 0,
      lastRating: null,
      lapses: 0
    };
  }
  return {
    repetitions: Number(p.repetitions) || 0,
    interval: Number(p.interval) || 0,
    easeFactor: Number(p.easeFactor) || 2.5,
    dueDate: Number(p.dueDate) || 0,
    lastRating: p.lastRating || null,
    lapses: Number(p.lapses) || 0
  };
}

function isWordHard(id) {
  const p = getWordProgress(id);
  return (
    p.lastRating === 'again' ||
    p.lastRating === 'hard' ||
    (p.lapses > 0 && p.lastRating !== 'good')
  );
}

function computeNextSM2(prev, rating, now = Date.now()) {
  const ef = Math.max(1.3, Math.min(2.8, Number(prev.easeFactor) || 2.5));
  let repetitions = Number(prev.repetitions) || 0;
  let interval = Number(prev.interval) || 0;
  let lapses = Number(prev.lapses) || 0;
  let easeFactor = ef;
  let dueDate = now;

  if (rating === 'again') {
    repetitions = 0;
    interval = 0;
    lapses += 1;
    easeFactor = Math.max(1.3, +(ef - 0.2).toFixed(2));
    dueDate = now + 5 * 60 * 1000;
  } else if (rating === 'hard') {
    repetitions = Math.max(1, repetitions);
    interval = interval > 0 ? Math.max(1, Math.round(interval * 1.2)) : 1;
    easeFactor = Math.max(1.3, +(ef - 0.15).toFixed(2));
    dueDate = now + interval * DAY_MS;
  } else {
    repetitions += 1;
    if (repetitions === 1) {
      interval = 1;
    } else if (repetitions === 2) {
      interval = 6;
    } else {
      interval = Math.max(1, Math.round(interval * ef));
    }
    easeFactor = Math.min(2.8, +(ef + 0.1).toFixed(2));
    dueDate = now + interval * DAY_MS;
  }

  return {
    repetitions,
    interval,
    easeFactor,
    dueDate,
    lastRating: rating,
    lapses,
    updatedAt: now
  };
}

/* ==================== ПОДСВЕТКА КОРНЯ В СЛОВЕ ==================== */

function renderRootHighlight(container, hePlain, rootLetters) {
  container.textContent = '';
  if (!hePlain || rootLetters.length === 0) {
    container.hidden = true;
    return;
  }

  const chars = Array.from(hePlain);
  const matchedIndices = new Set();
  let searchFrom = 0;

  // Ищем последовательные вхождения букв корня (с учётом конечных букв софит)
  for (const rChar of rootLetters) {
    for (let i = searchFrom; i < chars.length; i++) {
      if (normalizeFinal(chars[i]) === rChar) {
        matchedIndices.add(i);
        searchFrom = i + 1;
        break;
      }
    }
  }

  if (matchedIndices.size < 2) {
    container.hidden = true;
    return;
  }

  container.hidden = false;
  chars.forEach((ch, idx) => {
    if (matchedIndices.has(idx)) {
      const span = document.createElement('span');
      span.className = 'root-char';
      span.textContent = ch;
      container.appendChild(span);
    } else {
      container.appendChild(document.createTextNode(ch));
    }
  });
}

/* ==================== ОЗВУЧКА (WEB SPEECH API) ==================== */

function initSpeechVoices() {
  if (!('speechSynthesis' in window)) return;
  const pickVoice = () => {
    const voices = window.speechSynthesis.getVoices() || [];
    state.heVoice =
      voices.find((v) => v.lang && v.lang.toLowerCase() === 'he-il') ||
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('he')) ||
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('iw')) ||
      null;
  };
  pickVoice();
  if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
    window.speechSynthesis.onvoiceschanged = pickVoice;
  }
}

function speakHebrew(text, rate = 1.0) {
  if (!text) return;
  if (!('speechSynthesis' in window)) {
    showToast('Озвучка не поддерживается в этом браузере', 'error');
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'he-IL';
    utter.rate = rate;
    if (state.heVoice) {
      utter.voice = state.heVoice;
    }
    utter.onerror = (ev) => {
      if (ev && ev.error !== 'interrupted' && ev.error !== 'canceled') {
        showToast('Не найден голос иврита (he-IL) на устройстве', 'error');
      }
    };
    window.speechSynthesis.speak(utter);
  } catch (err) {
    showToast('Ошибка запуска озвучки', 'error');
  }
}

/* ==================== WAKE LOCK (ЭКРАН НЕ ГАСНЕТ ПРИ УЧЁБЕ) ==================== */

async function syncWakeLock() {
  if (!('wakeLock' in navigator)) return;
  const shouldLock =
    document.visibilityState === 'visible' &&
    (state.activeTab === 'cards' || state.activeTab === 'test');

  if (shouldLock && !state.wakeLock) {
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    } catch (err) {
      state.wakeLock = null;
    }
  } else if (!shouldLock && state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch (err) {
      // Игнорируем на iOS Safari
    } finally {
      state.wakeLock = null;
    }
  }
}

/* ==================== ТЕМА И ОФЛАЙН-СТАТУС ==================== */

function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', normalized);
  if (dom.themeToggleLabel) {
    dom.themeToggleLabel.textContent = normalized === 'dark' ? 'Светлая' : 'Тёмная';
  }
  if (dom.metaThemeColor) {
    dom.metaThemeColor.setAttribute('content', normalized === 'dark' ? '#0f1115' : '#f3f4f6');
  }
  try {
    localStorage.setItem(STORAGE_KEYS.THEME, normalized);
  } catch (err) {
    // Приватный режим Safari
  }
}

function updateOnlineStatus() {
  if (!dom.offlineIndicator) return;
  const online = navigator.onLine !== false;
  dom.offlineIndicator.textContent = online ? 'Онлайн' : 'Офлайн';
  dom.offlineIndicator.classList.toggle('is-offline', !online);
}

/* ==================== ЗАГРУЗКА БАЗЫ СЛОВ ==================== */

function sanitizeWord(raw, index = 0, isCustom = false) {
  if (!raw || typeof raw !== 'object') return null;
  const rawNikud = String(raw.he_nikud || raw.he_plain || '').trim();
  const rawPlain = String(raw.he_plain || stripNikud(rawNikud)).trim();
  const ru = String(raw.ru || '').trim();
  if (!rawPlain || !ru) return null;

  const family = Array.isArray(raw.family)
    ? raw.family
        .filter((f) => f && typeof f === 'object' && String(f.he || '').trim())
        .slice(0, 6)
        .map((f) => ({
          he: String(f.he).trim(),
          ru: String(f.ru || '').trim()
        }))
    : [];

  let img = '';
  if (typeof raw.img === 'string' && raw.img.startsWith('data:image/')) {
    img = raw.img;
  }

  return {
    id: String(raw.id || `${isCustom ? 'usr' : 'base'}-${Date.now()}-${index}`).trim(),
    category: String(raw.category || DEFAULT_CATEGORIES[0]).trim(),
    he_nikud: rawNikud || rawPlain,
    he_plain: rawPlain,
    ru_translit: String(raw.ru_translit || '').trim(),
    ru,
    root: normalizeRootString(raw.root || ''),
    family,
    icon: String(raw.icon || '📌').trim().slice(0, 8),
    img
  };
}

async function loadWordsData() {
  const cachedBase = safeLoadJSON(STORAGE_KEYS.BASE_CACHE, []);
  const savedCustom = safeLoadJSON(STORAGE_KEYS.CUSTOM_WORDS, []);
  state.customWords = Array.isArray(savedCustom)
    ? savedCustom.map((w, i) => sanitizeWord(w, i, true)).filter(Boolean)
    : [];

  try {
    const resp = await fetch('./words.json', { cache: 'no-cache' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!Array.isArray(data)) throw new Error('Invalid words.json format');
    state.baseWords = data.map((w, i) => sanitizeWord(w, i, false)).filter(Boolean);
    safeSaveJSON(STORAGE_KEYS.BASE_CACHE, state.baseWords);
  } catch (err) {
    if (Array.isArray(cachedBase) && cachedBase.length > 0) {
      state.baseWords = cachedBase.map((w, i) => sanitizeWord(w, i, false)).filter(Boolean);
      showToast('База загружена из офлайн-кэша');
    } else {
      state.baseWords = [];
      showToast('Не удалось загрузить words.json. Запустите через локальный сервер или GitHub Pages.', 'error');
    }
  }
}

/* ==================== ЗАПОЛНЕНИЕ СЕЛЕКТОВ КАТЕГОРИЙ ==================== */

function populateCategorySelects() {
  const categories = getCategories();

  const buildOptions = (selectEl, presets, selectedValue) => {
    selectEl.textContent = '';
    for (const opt of presets) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      selectEl.appendChild(el);
    }
    for (const cat of categories) {
      const el = document.createElement('option');
      el.value = cat;
      el.textContent = cat;
      selectEl.appendChild(el);
    }
    const validValues = new Set(Array.from(selectEl.options).map((o) => o.value));
    selectEl.value = validValues.has(selectedValue) ? selectedValue : selectEl.options[0].value;
  };

  buildOptions(
    dom.cardsCategory,
    [
      { value: 'all', label: 'Все категории' },
      { value: 'hard', label: 'Только сложные' }
    ],
    state.settings.cardsCategory
  );

  buildOptions(
    dom.testCategory,
    [{ value: 'all', label: 'Все категории' }],
    state.settings.testCategory
  );

  buildOptions(
    dom.dictCategory,
    [{ value: 'all', label: 'Все категории' }],
    dom.dictCategory.value || 'all'
  );

  const prevAddCat = dom.inputCategory.value;
  dom.inputCategory.textContent = '';
  for (const cat of categories) {
    const el = document.createElement('option');
    el.value = cat;
    el.textContent = cat;
    dom.inputCategory.appendChild(el);
  }
  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '+ Своя категория…';
  dom.inputCategory.appendChild(customOpt);
  if (prevAddCat && Array.from(dom.inputCategory.options).some((o) => o.value === prevAddCat)) {
    dom.inputCategory.value = prevAddCat;
  }
}

/* ==================== ВКЛАДКА 1: КАРТОЧКИ ==================== */

function buildCardsDeck(keepWordId = null) {
  const all = getAllWords();
  const filter = state.settings.cardsCategory;
  let filtered = all;

  if (filter === 'hard') {
    filtered = all.filter((w) => isWordHard(w.id));
  } else if (filter !== 'all') {
    filtered = all.filter((w) => w.category === filter);
  }

  const now = Date.now();
  const priority = (word) => {
    const p = getWordProgress(word.id);
    if (p.lastRating === 'again') return 0;
    if (p.lastRating === 'hard' && p.dueDate <= now) return 1;
    if (p.lastRating && p.dueDate <= now) return 2;
    if (!p.lastRating) return 3;
    if (p.lastRating === 'hard') return 4;
    return 5;
  };

  filtered.sort((a, b) => {
    const pa = priority(a);
    const pb = priority(b);
    if (pa !== pb) return pa - pb;
    const da = getWordProgress(a.id).dueDate;
    const db = getWordProgress(b.id).dueDate;
    return da - db;
  });

  state.deck = filtered;
  if (keepWordId) {
    const idx = state.deck.findIndex((w) => w.id === keepWordId);
    state.deckIndex = idx >= 0 ? idx : 0;
  } else if (state.deckIndex >= state.deck.length) {
    state.deckIndex = 0;
  }

  state.xrayOpen = false;
  clearPeekTimer();
  renderCurrentCard();
}

function clearPeekTimer() {
  if (state.peekTimer) {
    clearTimeout(state.peekTimer);
    state.peekTimer = null;
  }
  if (dom.cardHebrewBtn) {
    dom.cardHebrewBtn.classList.remove('is-peeking');
  }
}

function renderNikudToggle() {
  const on = Boolean(state.settings.nikudEnabled);
  dom.nikudToggle.setAttribute('aria-pressed', String(on));
  dom.nikudToggleText.textContent = on ? 'Огласовки: ВКЛ' : 'Огласовки: ВЫКЛ';
}

function renderCurrentCard() {
  clearPeekTimer();
  renderNikudToggle();

  const total = state.deck.length;
  const now = Date.now();
  const dueCount = state.deck.filter((w) => {
    const p = getWordProgress(w.id);
    return !p.lastRating || p.dueDate <= now || p.lastRating === 'again';
  }).length;

  dom.cardsPosition.textContent = total > 0 ? `${state.deckIndex + 1} / ${total}` : '0 / 0';
  dom.cardsDueInfo.textContent = `К повтору: ${dueCount}`;

  if (total === 0) {
    dom.flashcard.hidden = true;
    dom.cardsNavRow.hidden = true;
    dom.cardsEmpty.hidden = false;
    return;
  }

  dom.cardsEmpty.hidden = true;
  dom.flashcard.hidden = false;
  dom.cardsNavRow.hidden = false;

  const word = state.deck[state.deckIndex];
  const prog = getWordProgress(word.id);

  // Шапка карточки
  dom.cardCategory.textContent = word.category;
  dom.cardStatus.className = 'badge badge-status';
  if (prog.lastRating === 'again') {
    dom.cardStatus.textContent = 'Не помню';
    dom.cardStatus.classList.add('status-again');
  } else if (prog.lastRating === 'hard') {
    dom.cardStatus.textContent = `Сложно · ${formatInterval(prog.interval)}`;
    dom.cardStatus.classList.add('status-hard');
  } else if (prog.lastRating === 'good') {
    dom.cardStatus.textContent = `Знаю · ${formatInterval(prog.interval)}`;
    dom.cardStatus.classList.add('status-good');
  } else {
    dom.cardStatus.textContent = 'Новое';
  }

  // Фото или иконка
  if (word.img) {
    dom.cardImg.src = word.img;
    dom.cardImg.hidden = false;
    dom.cardIcon.hidden = true;
  } else {
    dom.cardImg.hidden = true;
    dom.cardImg.removeAttribute('src');
    dom.cardIcon.textContent = word.icon || '📌';
    dom.cardIcon.hidden = false;
  }

  // Слово на иврите
  const showNikud = state.settings.nikudEnabled;
  dom.cardHebrewText.textContent = showNikud ? word.he_nikud : word.he_plain;
  dom.cardNikudHint.hidden = showNikud;

  // Рентген слова
  dom.xrayPanel.hidden = !state.xrayOpen;
  dom.xrayToggle.setAttribute('aria-expanded', String(state.xrayOpen));
  dom.xrayToggle.textContent = state.xrayOpen ? 'Скрыть рентген' : 'Рентген слова';

  dom.cardRu.textContent = word.ru;
  dom.cardTranslit.textContent = word.ru_translit ? `[${word.ru_translit}]` : '';
  dom.cardTranslit.hidden = !word.ru_translit;

  // Корень
  const rootLetters = extractHebrewLetters(word.root);
  dom.cardRootTiles.textContent = '';
  if (rootLetters.length > 0) {
    dom.xrayRootSection.hidden = false;
    for (const letter of rootLetters) {
      const tile = document.createElement('span');
      tile.className = 'root-tile';
      tile.textContent = letter;
      dom.cardRootTiles.appendChild(tile);
    }
    renderRootHighlight(dom.cardRootHighlight, word.he_plain, rootLetters);
  } else {
    dom.xrayRootSection.hidden = true;
  }

  // Семья слов
  dom.cardFamilyList.textContent = '';
  if (word.family && word.family.length > 0) {
    dom.xrayFamilySection.hidden = false;
    for (const member of word.family) {
      const li = document.createElement('li');
      li.className = 'family-item';

      const heSpan = document.createElement('span');
      heSpan.className = 'family-he';
      heSpan.dir = 'rtl';
      heSpan.lang = 'he';
      heSpan.textContent = state.settings.nikudEnabled ? member.he : stripNikud(member.he);

      const ruSpan = document.createElement('span');
      ruSpan.className = 'family-ru';
      ruSpan.textContent = member.ru;

      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'btn btn-ghost family-speak-btn';
      speakBtn.textContent = '🔊';
      speakBtn.title = 'Озвучить слово';
      speakBtn.addEventListener('click', () => speakHebrew(stripNikud(member.he), 1.0));

      li.appendChild(heSpan);
      li.appendChild(ruSpan);
      li.appendChild(speakBtn);
      dom.cardFamilyList.appendChild(li);
    }
  } else {
    dom.xrayFamilySection.hidden = true;
  }

  // Прогноз интервалов SM-2 на кнопках
  const nextHard = computeNextSM2(prog, 'hard');
  const nextGood = computeNextSM2(prog, 'good');
  dom.sm2SubAgain.textContent = 'сейчас · [1]';
  dom.sm2SubHard.textContent = `${formatInterval(nextHard.interval)} · [2]`;
  dom.sm2SubGood.textContent = `${formatInterval(nextGood.interval)} · [3]`;
}

function peekNikudOnCurrentCard() {
  const word = state.deck[state.deckIndex];
  if (!word) return;

  if (state.settings.nikudEnabled) {
    speakHebrew(word.he_plain, 1.0);
    return;
  }

  clearPeekTimer();
  dom.cardHebrewText.textContent = word.he_nikud;
  dom.cardHebrewBtn.classList.add('is-peeking');
  state.peekTimer = setTimeout(() => {
    if (state.deck[state.deckIndex] && state.deck[state.deckIndex].id === word.id && !state.settings.nikudEnabled) {
      dom.cardHebrewText.textContent = word.he_plain;
    }
    dom.cardHebrewBtn.classList.remove('is-peeking');
    state.peekTimer = null;
  }, 1500);
}

function rateCurrentCard(rating) {
  const word = state.deck[state.deckIndex];
  if (!word) return;

  const prev = getWordProgress(word.id);
  const next = computeNextSM2(prev, rating);
  state.progress[word.id] = next;

  const saved = safeSaveJSON(STORAGE_KEYS.PROGRESS, state.progress);
  if (!saved.ok) {
    showToast('Не удалось сохранить прогресс в localStorage', 'error');
  }

  // Если фильтр «Только сложные» и слово оценили «Знаю», убираем его из текущей колоды
  if (state.settings.cardsCategory === 'hard' && rating === 'good') {
    state.deck.splice(state.deckIndex, 1);
    if (state.deckIndex >= state.deck.length) state.deckIndex = 0;
  } else if (rating === 'again' && state.deck.length > 2) {
    // Повторить забытое слово через 2 карточки в этой же сессии
    const [current] = state.deck.splice(state.deckIndex, 1);
    const reinsertAt = Math.min(state.deck.length, state.deckIndex + 2);
    state.deck.splice(reinsertAt, 0, current);
    if (state.deckIndex >= state.deck.length) state.deckIndex = 0;
  } else {
    state.deckIndex = (state.deckIndex + 1) % state.deck.length;
  }

  state.xrayOpen = false;
  renderCurrentCard();
}

function stepCard(delta) {
  if (state.deck.length === 0) return;
  state.deckIndex = (state.deckIndex + delta + state.deck.length) % state.deck.length;
  state.xrayOpen = false;
  renderCurrentCard();
}

/* ==================== ВКЛАДКА 2: ТЕСТ БЕЗ ОГЛАСОВОК ==================== */

function clearTestAutoNextTimer() {
  if (state.testAutoNextTimer) {
    clearTimeout(state.testAutoNextTimer);
    state.testAutoNextTimer = null;
  }
}

function renderTestHintToggle() {
  const on = Boolean(state.settings.testHintEnabled);
  dom.testHintToggle.setAttribute('aria-pressed', String(on));
  dom.testHintText.textContent = on ? 'Подсказка: ВКЛ' : 'Подсказка: ВЫКЛ';
}

function renderTestAutoToggle() {
  if (!dom.testAutoToggle || !dom.testAutoText) return;
  const on = Boolean(state.settings.testAutoNext);
  dom.testAutoToggle.setAttribute('aria-pressed', String(on));
  dom.testAutoText.textContent = on ? 'Авто 1.2с: ВКЛ' : 'Авто 1.2с: ВЫКЛ';
}

function renderTestStats() {
  dom.testStreak.textContent = String(state.testStreak);
  dom.testBestStreak.textContent = String(state.settings.bestStreak || 0);
  dom.testScore.textContent = `${state.testCorrect} / ${state.testTotal}`;
}

function shuffleArray(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function nextTestQuestion() {
  clearTestAutoNextTimer();
  renderTestHintToggle();
  renderTestAutoToggle();
  renderTestStats();

  const all = getAllWords();
  const cat = state.settings.testCategory;
  const pool = cat === 'all' ? all : all.filter((w) => w.category === cat);

  if (pool.length < 4) {
    dom.testCard.hidden = true;
    dom.testEmpty.hidden = false;
    state.testWord = null;
    return;
  }

  dom.testEmpty.hidden = true;
  dom.testCard.hidden = false;

  // Избегаем повторения одного и того же слова два раза подряд
  const candidates =
    state.testWord && pool.length > 1
      ? pool.filter((w) => w.id !== state.testWord.id)
      : pool;
  const target = candidates[Math.floor(Math.random() * candidates.length)];

  // Подбираем 3 уникальных неправильных перевода
  const distractorsPool = shuffleArray(all.filter((w) => w.id !== target.id && w.ru !== target.ru));
  const seenRu = new Set([target.ru]);
  const distractors = [];
  for (const w of distractorsPool) {
    if (!seenRu.has(w.ru)) {
      seenRu.add(w.ru);
      distractors.push(w);
      if (distractors.length === 3) break;
    }
  }

  const options = shuffleArray([target, ...distractors]);
  state.testWord = target;
  state.testOptions = options;
  state.testAnswered = false;
  state.testFocusIndex = -1;

  renderTestCard();
}

function renderTestHintMedia() {
  const word = state.testWord;
  if (!word) return;
  const showHint = Boolean(state.settings.testHintEnabled);
  dom.testMedia.hidden = !showHint;
  if (showHint) {
    if (word.img) {
      dom.testImg.src = word.img;
      dom.testImg.hidden = false;
      dom.testIcon.hidden = true;
    } else {
      dom.testImg.hidden = true;
      dom.testImg.removeAttribute('src');
      dom.testIcon.textContent = word.icon || '📌';
      dom.testIcon.hidden = false;
    }
  }
}

function renderTestCard() {
  const word = state.testWord;
  if (!word) return;

  dom.testWordCategory.textContent = word.category;
  dom.testHebrewPlain.textContent = word.he_plain;

  // Подсказка (фото/иконка)
  renderTestHintMedia();

  // Варианты ответов
  dom.testOptions.textContent = '';
  state.testOptions.forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn test-opt-btn';
    btn.dataset.index = String(idx);

    const num = document.createElement('span');
    num.className = 'test-opt-num';
    num.textContent = String(idx + 1);

    const label = document.createElement('span');
    label.textContent = opt.ru;

    btn.appendChild(num);
    btn.appendChild(label);
    btn.addEventListener('click', () => handleTestAnswer(idx));
    dom.testOptions.appendChild(btn);
  });

  dom.testFeedback.hidden = true;
  if (dom.testNextBtn) {
    dom.testNextBtn.textContent = 'Следующее слово →';
  }
}

function handleTestAnswer(index) {
  if (state.testAnswered || !state.testWord) return;
  const chosen = state.testOptions[index];
  if (!chosen) return;

  clearTestAutoNextTimer();
  state.testAnswered = true;
  state.testTotal += 1;

  const currentWord = state.testWord;
  const isCorrect = chosen.id === currentWord.id;
  if (isCorrect) {
    state.testCorrect += 1;
    state.testStreak += 1;
    if (state.testStreak > (state.settings.bestStreak || 0)) {
      state.settings.bestStreak = state.testStreak;
      safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    }
  } else {
    state.testStreak = 0;
  }

  // Обновляем статистику SM-2 по результатам теста
  const prevProgress = getWordProgress(currentWord.id);
  const nextProgress = computeNextSM2(prevProgress, isCorrect ? 'good' : 'again');
  state.progress[currentWord.id] = nextProgress;
  safeSaveJSON(STORAGE_KEYS.PROGRESS, state.progress);

  const buttons = dom.testOptions.querySelectorAll('.test-opt-btn');
  buttons.forEach((btn, idx) => {
    btn.disabled = true;
    const opt = state.testOptions[idx];
    const numEl = btn.querySelector('.test-opt-num');
    if (opt && opt.id === currentWord.id) {
      btn.classList.add('is-correct');
      if (numEl) numEl.textContent = '✓';
    } else if (idx === index && !isCorrect) {
      btn.classList.add('is-wrong');
      if (numEl) numEl.textContent = '✕';
    }
  });

  if (dom.testResultBanner) {
    dom.testResultBanner.className = `test-result-banner ${isCorrect ? 'is-correct' : 'is-wrong'}`;
    dom.testResultBanner.textContent = isCorrect
      ? '✓ Верно!'
      : `✕ Ошибка — правильно: ${currentWord.ru}`;
  }

  dom.testFeedbackNikud.textContent = currentWord.he_nikud;
  dom.testFeedbackTranslit.textContent = currentWord.ru_translit
    ? `[${currentWord.ru_translit}]`
    : '';
  dom.testFeedbackRoot.textContent = currentWord.root || '';
  dom.testFeedbackRoot.hidden = !currentWord.root;
  dom.testFeedback.hidden = false;

  const autoNext = Boolean(state.settings.testAutoNext);
  if (dom.testNextBtn) {
    dom.testNextBtn.textContent = autoNext
      ? 'Следующее слово → (авто 1.2с)'
      : 'Следующее слово →';
  }

  renderTestStats();

  try {
    dom.testFeedback.scrollIntoView({ block: 'nearest' });
  } catch (err) {
    // Игнорируем в старых браузерах
  }

  if (autoNext) {
    state.testAutoNextTimer = setTimeout(() => {
      state.testAutoNextTimer = null;
      if (state.activeTab === 'test' && state.testAnswered) {
        nextTestQuestion();
      }
    }, 1200);
  } else if (dom.testNextBtn) {
    dom.testNextBtn.focus({ preventScroll: true });
  }
}

/* ==================== ВКЛАДКА 3: ДОБАВИТЬ СЛОВО / ФОТО ==================== */

function compressImageToBase64(file, maxWidth = 400, quality = 0.7) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('Файл не выбран'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        if (!srcW || !srcH) {
          throw new Error('Некорректное изображение');
        }
        let targetW = srcW;
        let targetH = srcH;
        if (targetW > maxWidth) {
          targetH = Math.round(targetH * (maxWidth / targetW));
          targetW = maxWidth;
        }
        // Страховка от экстремально вытянутых вертикальных фото
        const maxHeight = 520;
        if (targetH > maxHeight) {
          targetW = Math.round(targetW * (maxHeight / targetH));
          targetH = maxHeight;
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const approxKB = Math.max(1, Math.round((dataUrl.length * 3) / 4 / 1024));
        resolve({ dataUrl, width: targetW, height: targetH, approxKB });
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Не удалось прочитать изображение'));
    };
    img.src = url;
  });
}

async function handlePhotoSelected(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  dom.errPhoto.textContent = '';
  setAiStatus('', '');
  if (!file) return;

  try {
    const res = await compressImageToBase64(file, 400, 0.7);
    state.draftPhotoBase64 = res.dataUrl;
    dom.photoPreview.src = res.dataUrl;
    dom.photoMeta.textContent = `${res.width}×${res.height}px · ~${res.approxKB} КБ (JPEG 0.7)`;
    dom.photoPreviewWrap.hidden = false;
    dom.photoClearBtn.hidden = false;
    updateApiKeyIndicator();
  } catch (err) {
    dom.errPhoto.textContent = 'Не удалось обработать фото. Выберите изображение JPG/PNG/WebP.';
  }
}

function clearDraftPhoto() {
  if (state.aiAbortController) {
    state.aiAbortController.abort();
    state.aiAbortController = null;
  }
  state.draftPhotoBase64 = '';
  dom.photoPreview.removeAttribute('src');
  dom.photoPreviewWrap.hidden = true;
  dom.photoClearBtn.hidden = true;
  dom.errPhoto.textContent = '';
  setAiStatus('', '');
}

/* ==================== GEMINI AI: НАСТРОЙКИ И РАСПОЗНАВАНИЕ ФОТО ==================== */

function getGeminiApiKey() {
  try {
    return String(localStorage.getItem(STORAGE_KEYS.GEMINI_API_KEY) || '').trim();
  } catch (err) {
    return '';
  }
}

function updateApiKeyIndicator() {
  const hasKey = getGeminiApiKey().length > 0;
  if (dom.apiKeyIndicator) {
    dom.apiKeyIndicator.classList.toggle('is-set', hasKey);
  }
  if (dom.settingsToggle) {
    dom.settingsToggle.title = hasKey
      ? 'Настройки Gemini API (ключ сохранён)'
      : 'Настройки Gemini API (ключ не задан)';
  }
  if (dom.aiOpenSettingsBtn) {
    dom.aiOpenSettingsBtn.hidden = hasKey;
  }
}

function openSettingsModal() {
  if (!dom.settingsModal) return;
  dom.inputGeminiKey.type = 'password';
  dom.toggleKeyVisibility.textContent = 'Показать';
  dom.inputGeminiKey.value = getGeminiApiKey();
  dom.settingsModal.hidden = false;
  dom.inputGeminiKey.focus();
}

function closeSettingsModal() {
  if (!dom.settingsModal) return;
  dom.settingsModal.hidden = true;
  dom.inputGeminiKey.type = 'password';
  dom.toggleKeyVisibility.textContent = 'Показать';
}

function handleSaveApiKey(event) {
  event.preventDefault();
  const key = dom.inputGeminiKey.value.trim();
  if (!key) {
    showToast('Введите ключ или нажмите «Удалить ключ»', 'error');
    dom.inputGeminiKey.focus();
    return;
  }
  try {
    localStorage.setItem(STORAGE_KEYS.GEMINI_API_KEY, key);
  } catch (err) {
    showToast('Не удалось сохранить ключ в localStorage', 'error');
    return;
  }
  updateApiKeyIndicator();
  closeSettingsModal();
  showToast('Gemini API Key сохранён локально', 'success');
}

function handleClearApiKey() {
  try {
    localStorage.removeItem(STORAGE_KEYS.GEMINI_API_KEY);
  } catch (err) {
    // Игнорируем в приватном режиме
  }
  dom.inputGeminiKey.value = '';
  updateApiKeyIndicator();
  showToast('Gemini API Key удалён');
}

function setAiStatus(message, type = '') {
  if (!dom.aiStatus) return;
  if (!message) {
    dom.aiStatus.hidden = true;
    dom.aiStatus.textContent = '';
    dom.aiStatus.className = 'ai-status';
    return;
  }
  dom.aiStatus.textContent = message;
  dom.aiStatus.className = 'ai-status' + (type ? ` is-${type}` : '');
  dom.aiStatus.hidden = false;
}

function extractJsonFromModelText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) throw new Error('Пустой ответ от модели');
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch (firstErr) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw firstErr;
  }
}

function applyAiResultToForm(data) {
  const heNikud = String(data.he_nikud || data.he_plain || '').trim();
  const hePlain = String(data.he_plain || stripNikud(heNikud)).trim();
  const translit = String(data.ru_translit || '').trim();
  const ru = String(data.ru || '').trim();
  const root = normalizeRootString(data.root || '');
  const categoryRaw = String(data.category || '').trim();

  if (!hePlain && !heNikud) {
    throw new Error('Модель не вернула слово на иврите');
  }

  clearFormErrors();
  dom.inputHeNikud.value = heNikud || hePlain;
  dom.inputHePlain.value = hePlain;
  state.hePlainManuallyEdited = hePlain !== stripNikud(dom.inputHeNikud.value);
  dom.inputTranslit.value = translit;
  dom.inputRu.value = ru;
  dom.inputRoot.value = root;

  if (Array.isArray(data.family) && data.family.length > 0) {
    const lines = data.family
      .filter((item) => item && typeof item === 'object' && String(item.he || '').trim())
      .slice(0, 4)
      .map((item) => {
        const he = String(item.he).trim();
        const ruItem = String(item.ru || '').trim();
        return ruItem ? `${he} = ${ruItem}` : he;
      });
    dom.inputFamily.value = lines.join('\n');
  } else {
    dom.inputFamily.value = '';
  }

  if (categoryRaw) {
    const options = Array.from(dom.inputCategory.options).filter((o) => o.value !== '__custom__');
    const exact = options.find((o) => o.value.toLowerCase() === categoryRaw.toLowerCase());
    const partial =
      exact ||
      options.find(
        (o) =>
          o.value.toLowerCase().includes(categoryRaw.toLowerCase()) ||
          categoryRaw.toLowerCase().includes(o.value.toLowerCase())
      );

    if (partial) {
      dom.inputCategory.value = partial.value;
      dom.customCategoryWrap.hidden = true;
      dom.inputCustomCategory.value = '';
    } else {
      dom.inputCategory.value = '__custom__';
      dom.customCategoryWrap.hidden = false;
      dom.inputCustomCategory.value = categoryRaw;
    }
  }
}

async function recognizePhotoWithGemini() {
  if (state.aiLoading) return;

  if (!state.draftPhotoBase64 || !state.draftPhotoBase64.includes(',')) {
    setAiStatus('Сначала выберите или снимите фото.', 'error');
    return;
  }

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    setAiStatus('Не задан Gemini API Key. Введите ключ в настройках ⚙️.', 'error');
    openSettingsModal();
    return;
  }

  if (navigator.onLine === false) {
    setAiStatus('Нет подключения к интернету. Проверьте сеть и повторите попытку.', 'error');
    return;
  }

  const base64Data = state.draftPhotoBase64.split(',')[1];
  const categoriesList = getCategories().join(', ');

  const promptText = [
    'Проанализируй изображение и распознай главное слово или короткую фразу на иврите с фото (вывеска, табличка, этикетка, интерфейс).',
    'Если текста на иврите на фото нет, определи главный изображённый предмет и верни его точное разговорное название на иврите.',
    `Выбери наиболее подходящую категорию из списка: ${categoriesList}.`,
    'Верни СТРОГО JSON-объект без пояснений и markdown со следующими полями:',
    '- he_plain: слово/фраза на иврите без огласовок (ктив мале);',
    '- he_nikud: то же слово/фраза на иврите с правильными огласовками (никуд);',
    '- ru_translit: разговорная русская транскрипция израильского произношения;',
    '- ru: точный перевод на русский язык;',
    '- root: 3 буквы ивритского корня через дефис (например "ב-ט-ח") или пустая строка, если корня нет;',
    '- family: массив из 2-3 однокоренных слов вида {"he": "слово с огласовками", "ru": "перевод"};',
    '- category: одна категория из списка выше.'
  ].join('\n');

  const requestBody = {
    contents: [
      {
        parts: [
          {
            inline_data: {
              mime_type: 'image/jpeg',
              data: base64Data
            }
          },
          { text: promptText }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          he_plain: { type: 'STRING' },
          he_nikud: { type: 'STRING' },
          ru_translit: { type: 'STRING' },
          ru: { type: 'STRING' },
          root: { type: 'STRING' },
          family: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                he: { type: 'STRING' },
                ru: { type: 'STRING' }
              },
              required: ['he', 'ru']
            }
          },
          category: { type: 'STRING' }
        },
        required: ['he_plain', 'he_nikud', 'ru_translit', 'ru', 'root', 'family', 'category']
      }
    }
  };

  state.aiLoading = true;
  dom.aiRecognizeBtn.disabled = true;
  dom.aiRecognizeBtn.textContent = '⏳ Распознаю фото…';
  dom.photoClearBtn.disabled = true;
  setAiStatus('⏳ Отправка фото в Gemini (gemini-2.5-flash)…', 'loading');

  const controller = new AbortController();
  state.aiAbortController = controller;
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    if (!response.ok) {
      let apiMsg = '';
      try {
        const errJson = await response.json();
        apiMsg = errJson && errJson.error && errJson.error.message ? errJson.error.message : '';
      } catch (e) {
        // Игнорируем не-JSON тело ошибки
      }
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        const isKeyErr = /api key|key not valid|permission|unauthenticated/i.test(apiMsg);
        throw new Error(
          isKeyErr || response.status !== 400
            ? 'Неверный или заблокированный Gemini API Key. Проверьте ключ в настройках ⚙️.'
            : `Ошибка запроса (400): ${apiMsg || 'проверьте формат фото или ключ'}`
        );
      }
      if (response.status === 429) {
        throw new Error('Превышен лимит запросов Gemini API (429). Подождите минуту и повторите.');
      }
      if (response.status >= 500) {
        throw new Error(`Сервер Gemini временно недоступен (${response.status}). Повторите позже.`);
      }
      throw new Error(`Ошибка Gemini API (${response.status})${apiMsg ? `: ${apiMsg}` : ''}`);
    }

    const payload = await response.json();
    const candidate = payload && Array.isArray(payload.candidates) ? payload.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
      : [];
    const modelText = parts
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    if (!modelText) {
      const reason = candidate && candidate.finishReason ? ` (${candidate.finishReason})` : '';
      throw new Error(`Модель не вернула текст${reason}. Попробуйте более чёткое фото.`);
    }

    const parsed = extractJsonFromModelText(modelText);
    applyAiResultToForm(parsed);

    setAiStatus('✓ Распознано! Проверьте заполненные поля и нажмите «Сохранить слово».', 'success');
    showToast('Поля формы заполнены через Gemini AI', 'success');
    dom.addSubmitBtn.focus({ preventScroll: true });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (state.draftPhotoBase64) {
        setAiStatus('Превышено время ожидания ответа (30 сек). Проверьте интернет.', 'error');
      }
    } else if (err instanceof TypeError) {
      setAiStatus('Сетевая ошибка: нет интернета или запрос к Gemini API заблокирован.', 'error');
    } else {
      setAiStatus(err && err.message ? err.message : 'Ошибка распознавания фото.', 'error');
    }
  } finally {
    clearTimeout(timeoutId);
    state.aiAbortController = null;
    state.aiLoading = false;
    dom.aiRecognizeBtn.disabled = false;
    dom.aiRecognizeBtn.textContent = '✨ Распознать и перевести (AI)';
    dom.photoClearBtn.disabled = false;
  }
}

function parseFamilyTextarea(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const family = [];
  for (const line of lines) {
    const parts = line.split(/\s*[=—–-]\s*/);
    const he = (parts[0] || '').trim();
    const ru = parts.slice(1).join(' - ').trim();
    if (he) {
      family.push({ he, ru });
    }
  }
  return family.slice(0, 6);
}

function clearFormErrors() {
  dom.errHeNikud.textContent = '';
  dom.errRu.textContent = '';
  dom.errCustomCategory.textContent = '';
  dom.errPhoto.textContent = '';
  dom.inputHeNikud.classList.remove('is-invalid');
  dom.inputRu.classList.remove('is-invalid');
  dom.inputCustomCategory.classList.remove('is-invalid');
}

function handleAddWordSubmit(event) {
  event.preventDefault();
  clearFormErrors();

  const heInput = dom.inputHeNikud.value.trim();
  const hePlainInput = dom.inputHePlain.value.trim();
  const translit = dom.inputTranslit.value.trim();
  const ru = dom.inputRu.value.trim();
  const selectedCat = dom.inputCategory.value;
  const customCat = dom.inputCustomCategory.value.trim();
  const root = normalizeRootString(dom.inputRoot.value);
  const icon = dom.inputIcon.value.trim() || '📌';
  const family = parseFamilyTextarea(dom.inputFamily.value);

  let valid = true;
  if (!heInput) {
    dom.errHeNikud.textContent = 'Введите слово на иврите';
    dom.inputHeNikud.classList.add('is-invalid');
    valid = false;
  }
  if (!ru) {
    dom.errRu.textContent = 'Введите перевод на русский';
    dom.inputRu.classList.add('is-invalid');
    valid = false;
  }
  let category = selectedCat;
  if (selectedCat === '__custom__') {
    if (!customCat) {
      dom.errCustomCategory.textContent = 'Укажите название категории';
      dom.inputCustomCategory.classList.add('is-invalid');
      valid = false;
    } else {
      category = customCat;
    }
  }

  if (!valid) {
    const firstInvalid = dom.addWordForm.querySelector('.is-invalid');
    if (firstInvalid) firstInvalid.focus();
    return;
  }

  const hePlain = stripNikud(hePlainInput || heInput).trim();
  const newWord = {
    id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    category,
    he_nikud: heInput,
    he_plain: hePlain,
    ru_translit: translit,
    ru,
    root,
    family,
    icon: icon.slice(0, 8),
    img: state.draftPhotoBase64 || ''
  };

  const nextCustomWords = [newWord, ...state.customWords];
  const saved = safeSaveJSON(STORAGE_KEYS.CUSTOM_WORDS, nextCustomWords);
  if (!saved.ok) {
    showToast(
      saved.quota
        ? 'Память localStorage заполнена. Удалите старые фото или сделайте экспорт JSON.'
        : 'Ошибка сохранения в localStorage',
      'error'
    );
    return;
  }

  state.customWords = nextCustomWords;
  dom.addWordForm.reset();
  state.hePlainManuallyEdited = false;
  dom.customCategoryWrap.hidden = true;
  clearDraftPhoto();

  populateCategorySelects();
  buildCardsDeck(newWord.id);
  renderDictionary();
  showToast(`Слово «${newWord.he_plain}» сохранено`, 'success');
  dom.inputHeNikud.focus();
}

function setupFormEnterNavigation() {
  const focusables = [
    dom.inputHeNikud,
    dom.inputHePlain,
    dom.inputTranslit,
    dom.inputRu,
    dom.inputCategory,
    dom.inputCustomCategory,
    dom.inputRoot,
    dom.inputIcon,
    dom.inputFamily
  ];

  focusables.forEach((el, idx) => {
    el.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      if (el.tagName === 'TEXTAREA' && !ev.ctrlKey) return;
      ev.preventDefault();
      for (let nextIdx = idx + 1; nextIdx < focusables.length; nextIdx++) {
        const nextEl = focusables[nextIdx];
        if (!nextEl.closest('[hidden]')) {
          nextEl.focus();
          return;
        }
      }
      dom.addSubmitBtn.focus();
    });
  });
}

/* ==================== ВКЛАДКА 4: СЛОВАРЬ + ЭКСПОРТ/ИМПОРТ ==================== */

function estimateStorageKB() {
  try {
    let bytes = 0;
    for (const key of Object.values(STORAGE_KEYS)) {
      const val = localStorage.getItem(key);
      if (val) bytes += (key.length + val.length) * 2;
    }
    return Math.round(bytes / 1024);
  } catch (err) {
    return 0;
  }
}

function renderDictionary() {
  const query = (dom.dictSearch.value || '').trim().toLowerCase();
  const queryPlain = stripNikud(query);
  const catFilter = dom.dictCategory.value || 'all';
  const statusFilter = dom.dictStatus.value || 'all';

  const all = getAllWords();
  const filtered = all.filter((word) => {
    if (catFilter !== 'all' && word.category !== catFilter) return false;

    const prog = getWordProgress(word.id);
    if (statusFilter === 'hard' && !isWordHard(word.id)) return false;
    if (statusFilter === 'new' && prog.lastRating !== null) return false;
    if (statusFilter === 'known' && prog.lastRating !== 'good') return false;
    if (statusFilter === 'custom' && !word.custom) return false;

    if (query) {
      const hay = [
        word.he_plain,
        word.he_nikud,
        word.ru,
        word.ru_translit,
        word.root,
        word.category
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(query) && !stripNikud(hay).includes(queryPlain)) {
        return false;
      }
    }
    return true;
  });

  dom.dictCount.textContent = `Слов: ${filtered.length} из ${all.length} (моих: ${state.customWords.length})`;
  dom.storageUsage.textContent = `Память: ~${estimateStorageKB()} КБ`;

  dom.dictList.textContent = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    const p = document.createElement('p');
    p.className = 'empty-title';
    p.textContent = 'По запросу ничего не найдено';
    empty.appendChild(p);
    dom.dictList.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const word of filtered) {
    const prog = getWordProgress(word.id);
    const item = document.createElement('article');
    item.className = 'dict-item';
    if (prog.lastRating === 'again') item.classList.add('status-again');
    else if (prog.lastRating === 'hard') item.classList.add('status-hard');
    else if (prog.lastRating === 'good') item.classList.add('status-good');

    const head = document.createElement('div');
    head.className = 'dict-item-head';

    const main = document.createElement('div');
    main.className = 'dict-item-main';

    if (word.img) {
      const img = document.createElement('img');
      img.className = 'dict-thumb';
      img.src = word.img;
      img.alt = word.ru;
      main.appendChild(img);
    } else {
      const emoji = document.createElement('div');
      emoji.className = 'dict-emoji';
      emoji.setAttribute('aria-hidden', 'true');
      emoji.textContent = word.icon || '📌';
      main.appendChild(emoji);
    }

    const texts = document.createElement('div');
    texts.className = 'dict-texts';

    const heRow = document.createElement('div');
    heRow.className = 'dict-he-row';

    const heEl = document.createElement('span');
    heEl.className = 'dict-he';
    heEl.dir = 'rtl';
    heEl.lang = 'he';
    heEl.textContent = word.he_nikud;
    heRow.appendChild(heEl);

    if (word.ru_translit) {
      const trEl = document.createElement('span');
      trEl.className = 'dict-translit';
      trEl.textContent = `[${word.ru_translit}]`;
      heRow.appendChild(trEl);
    }

    const ruEl = document.createElement('div');
    ruEl.className = 'dict-ru';
    ruEl.textContent = word.ru;

    texts.appendChild(heRow);
    texts.appendChild(ruEl);
    main.appendChild(texts);

    const actions = document.createElement('div');
    actions.className = 'dict-actions';

    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'btn btn-ghost btn-sm';
    speakBtn.textContent = '🔊';
    speakBtn.title = 'Озвучить';
    speakBtn.addEventListener('click', () => speakHebrew(word.he_plain, 1.0));
    actions.appendChild(speakBtn);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-ghost btn-sm';
    openBtn.textContent = 'Карточка';
    openBtn.addEventListener('click', () => {
      state.settings.cardsCategory = 'all';
      safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
      populateCategorySelects();
      buildCardsDeck(word.id);
      switchTab('cards');
    });
    actions.appendChild(openBtn);

    if (word.custom) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-ghost btn-sm';
      delBtn.textContent = '✕';
      delBtn.title = 'Удалить слово';
      delBtn.addEventListener('click', () => deleteCustomWord(word.id, word.he_plain));
      actions.appendChild(delBtn);
    }

    head.appendChild(main);
    head.appendChild(actions);

    const metaRow = document.createElement('div');
    metaRow.className = 'dict-meta-row';

    const leftMeta = document.createElement('span');
    leftMeta.textContent = `${word.category}${word.custom ? ' · Моё слово' : ''}`;

    const rightMeta = document.createElement('span');
    rightMeta.dir = 'rtl';
    rightMeta.lang = 'he';
    rightMeta.textContent = word.root ? `שורש: ${word.root}` : '';

    metaRow.appendChild(leftMeta);
    metaRow.appendChild(rightMeta);

    item.appendChild(head);
    item.appendChild(metaRow);
    frag.appendChild(item);
  }

  dom.dictList.appendChild(frag);
}

function deleteCustomWord(id, label) {
  if (!window.confirm(`Удалить пользовательское слово «${label}»?`)) return;
  state.customWords = state.customWords.filter((w) => w.id !== id);
  delete state.progress[id];
  safeSaveJSON(STORAGE_KEYS.CUSTOM_WORDS, state.customWords);
  safeSaveJSON(STORAGE_KEYS.PROGRESS, state.progress);
  populateCategorySelects();
  buildCardsDeck();
  renderDictionary();
  showToast('Слово удалено');
}

function buildBackupPayload() {
  return {
    app: 'IvritLens',
    version: 1,
    exportedAt: new Date().toISOString(),
    customWords: state.customWords,
    progress: state.progress
  };
}

function exportBackupJSON() {
  const payload = buildBackupPayload();
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const datePart = new Date().toISOString().slice(0, 10);
  const link = document.createElement('a');
  link.href = url;
  link.download = `ivritlens-backup-${datePart}.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Экспортировано слов: ${state.customWords.length}`, 'success');
}

async function copyBackupJSON() {
  const json = JSON.stringify(buildBackupPayload(), null, 2);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(json);
      showToast('JSON скопирован в буфер обмена', 'success');
      return;
    }
    throw new Error('Clipboard unavailable');
  } catch (err) {
    showToast('Буфер обмена недоступен — используйте «Экспорт JSON»', 'error');
  }
}

function handleImportJSON(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || ''));
      let incomingWordsRaw = [];
      let incomingProgress = null;

      if (Array.isArray(parsed)) {
        incomingWordsRaw = parsed;
      } else if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.customWords)) {
          incomingWordsRaw = parsed.customWords;
        } else if (Array.isArray(parsed.words)) {
          incomingWordsRaw = parsed.words;
        } else if (!parsed.progress) {
          throw new Error('В JSON не найдены слова или прогресс');
        }
        if (parsed.progress && typeof parsed.progress === 'object' && !Array.isArray(parsed.progress)) {
          incomingProgress = parsed.progress;
        }
      } else {
        throw new Error('Неверный формат JSON');
      }

      const sanitized = incomingWordsRaw
        .map((w, idx) => sanitizeWord(w, idx, true))
        .filter(Boolean);

      // Снимок для отката при ошибке квоты
      const prevWords = state.customWords.slice();
      const prevProgress = { ...state.progress };

      const mergedMap = new Map();
      for (const w of prevWords) mergedMap.set(w.id, w);
      for (const w of sanitized) mergedMap.set(w.id, w);
      const nextWords = Array.from(mergedMap.values());

      const nextProgress = { ...prevProgress };
      if (incomingProgress) {
        for (const [id, rec] of Object.entries(incomingProgress)) {
          if (rec && typeof rec === 'object') {
            nextProgress[id] = {
              repetitions: Number(rec.repetitions) || 0,
              interval: Number(rec.interval) || 0,
              easeFactor: Math.max(1.3, Math.min(2.8, Number(rec.easeFactor) || 2.5)),
              dueDate: Number(rec.dueDate) || 0,
              lastRating:
                rec.lastRating === 'again' || rec.lastRating === 'hard' || rec.lastRating === 'good'
                  ? rec.lastRating
                  : null,
              lapses: Number(rec.lapses) || 0,
              updatedAt: Number(rec.updatedAt) || Date.now()
            };
          }
        }
      }

      const saveWords = safeSaveJSON(STORAGE_KEYS.CUSTOM_WORDS, nextWords);
      if (!saveWords.ok) {
        throw new Error(
          saveWords.quota
            ? 'Недостаточно места в localStorage для импорта'
            : 'Ошибка записи слов в localStorage'
        );
      }

      const saveProg = safeSaveJSON(STORAGE_KEYS.PROGRESS, nextProgress);
      if (!saveProg.ok) {
        safeSaveJSON(STORAGE_KEYS.CUSTOM_WORDS, prevWords);
        throw new Error('Ошибка записи прогресса — выполнен откат');
      }

      state.customWords = nextWords;
      state.progress = nextProgress;

      populateCategorySelects();
      buildCardsDeck();
      renderDictionary();
      showToast(`Импорт выполнен: слов ${sanitized.length}`, 'success');
    } catch (err) {
      showToast(`Ошибка импорта: ${err.message || 'битый JSON'}`, 'error');
    }
  };
  reader.onerror = () => {
    showToast('Не удалось прочитать файл', 'error');
  };
  reader.readAsText(file, 'utf-8');
}

/* ==================== ПЕРЕКЛЮЧЕНИЕ ВКЛАДОК И КЛАВИАТУРА ==================== */

function switchTab(tabName) {
  if (!['cards', 'test', 'add', 'dict'].includes(tabName)) return;
  if (tabName !== 'test') {
    clearTestAutoNextTimer();
  }
  state.activeTab = tabName;

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === `tab-${tabName}`;
    panel.hidden = !active;
    panel.classList.toggle('is-active', active);
  });

  if (tabName === 'cards') {
    const currentId = state.deck[state.deckIndex] ? state.deck[state.deckIndex].id : null;
    buildCardsDeck(currentId);
  } else if (tabName === 'test') {
    renderTestHintToggle();
    renderTestAutoToggle();
    if (!state.testWord) nextTestQuestion();
    else renderTestStats();
  } else if (tabName === 'dict') {
    renderDictionary();
  }

  syncWakeLock();
}

function handleGlobalKeydown(event) {
  if (dom.settingsModal && !dom.settingsModal.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSettingsModal();
    }
    return;
  }

  const tag = event.target && event.target.tagName;
  const isEditing =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (event.target && event.target.isContentEditable);

  if (isEditing || event.ctrlKey || event.metaKey || event.altKey) return;

  if (state.activeTab === 'cards' && state.deck.length > 0) {
    const key = event.key;
    if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      state.xrayOpen = !state.xrayOpen;
      renderCurrentCard();
    } else if (key === 'ArrowRight') {
      event.preventDefault();
      stepCard(1);
    } else if (key === 'ArrowLeft') {
      event.preventDefault();
      stepCard(-1);
    } else if (key === '1') {
      event.preventDefault();
      rateCurrentCard('again');
    } else if (key === '2') {
      event.preventDefault();
      rateCurrentCard('hard');
    } else if (key === '3') {
      event.preventDefault();
      rateCurrentCard('good');
    } else if (key.toLowerCase() === 's' || key.toLowerCase() === 'ы') {
      event.preventDefault();
      speakHebrew(state.deck[state.deckIndex].he_plain, 1.0);
    } else if (key.toLowerCase() === 'd' || key.toLowerCase() === 'в') {
      event.preventDefault();
      speakHebrew(state.deck[state.deckIndex].he_plain, 0.7);
    } else if (key.toLowerCase() === 'n' || key.toLowerCase() === 'т') {
      event.preventDefault();
      peekNikudOnCurrentCard();
    }
    return;
  }

  if (state.activeTab === 'test' && state.testWord) {
    const key = event.key;
    if (!state.testAnswered && ['1', '2', '3', '4'].includes(key)) {
      event.preventDefault();
      handleTestAnswer(Number(key) - 1);
    } else if (!state.testAnswered && (key === 'ArrowDown' || key === 'ArrowUp')) {
      event.preventDefault();
      const buttons = dom.testOptions.querySelectorAll('.test-opt-btn');
      if (buttons.length > 0) {
        const delta = key === 'ArrowDown' ? 1 : -1;
        state.testFocusIndex =
          (state.testFocusIndex + delta + buttons.length) % buttons.length;
        buttons[state.testFocusIndex].focus();
      }
    } else if (state.testAnswered && (key === 'Enter' || key === 'ArrowRight' || key === ' ')) {
      event.preventDefault();
      nextTestQuestion();
    } else if (key.toLowerCase() === 's' || key.toLowerCase() === 'ы') {
      event.preventDefault();
      speakHebrew(state.testWord.he_plain, 1.0);
    }
  }
}

/* ==================== ИНИЦИАЛИЗАЦИЯ ==================== */

function cacheDom() {
  const ids = [
    'meta-theme-color',
    'offline-indicator',
    'settings-toggle',
    'api-key-indicator',
    'theme-toggle',
    'theme-toggle-label',
    'cards-category',
    'nikud-toggle',
    'nikud-toggle-text',
    'cards-position',
    'cards-due-info',
    'cards-empty',
    'cards-reset-filter',
    'flashcard',
    'card-category',
    'card-status',
    'card-img',
    'card-icon',
    'card-hebrew-btn',
    'card-hebrew-text',
    'card-nikud-hint',
    'speak-normal',
    'speak-slow',
    'xray-toggle',
    'xray-panel',
    'card-ru',
    'card-translit',
    'xray-root-section',
    'card-root-tiles',
    'card-root-highlight',
    'xray-family-section',
    'card-family-list',
    'sm2-sub-again',
    'sm2-sub-hard',
    'sm2-sub-good',
    'cards-nav-row',
    'card-prev',
    'card-next',
    'test-category',
    'test-hint-toggle',
    'test-hint-text',
    'test-auto-toggle',
    'test-auto-text',
    'test-streak',
    'test-best-streak',
    'test-score',
    'test-empty',
    'test-reset-filter',
    'test-card',
    'test-word-category',
    'test-speak',
    'test-media',
    'test-img',
    'test-icon',
    'test-hebrew-plain',
    'test-options',
    'test-feedback',
    'test-result-banner',
    'test-feedback-nikud',
    'test-feedback-translit',
    'test-feedback-root',
    'test-next-btn',
    'add-word-form',
    'input-he-nikud',
    'input-he-plain',
    'input-translit',
    'input-ru',
    'input-category',
    'custom-category-wrap',
    'input-custom-category',
    'input-root',
    'input-icon',
    'input-family',
    'input-photo-camera',
    'input-photo-gallery',
    'photo-clear-btn',
    'photo-preview-wrap',
    'photo-preview',
    'photo-meta',
    'ai-recognize-btn',
    'ai-open-settings-btn',
    'ai-status',
    'err-he-nikud',
    'err-ru',
    'err-custom-category',
    'err-photo',
    'add-submit-btn',
    'dict-search',
    'dict-category',
    'dict-status',
    'export-json-btn',
    'import-json-input',
    'copy-json-btn',
    'dict-count',
    'storage-usage',
    'dict-list',
    'settings-modal',
    'settings-close-btn',
    'settings-form',
    'input-gemini-key',
    'toggle-key-visibility',
    'save-api-key-btn',
    'clear-api-key-btn',
    'toast'
  ];

  for (const id of ids) {
    const camel = id.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
    dom[camel] = document.getElementById(id);
  }
}

function bindEvents() {
  // Навигация по табам
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Тема и настройки Gemini API
  dom.themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  dom.settingsToggle.addEventListener('click', openSettingsModal);
  dom.settingsCloseBtn.addEventListener('click', closeSettingsModal);
  dom.settingsModal.addEventListener('click', (ev) => {
    if (ev.target === dom.settingsModal) closeSettingsModal();
  });
  dom.settingsForm.addEventListener('submit', handleSaveApiKey);
  dom.clearApiKeyBtn.addEventListener('click', handleClearApiKey);
  dom.toggleKeyVisibility.addEventListener('click', () => {
    const showing = dom.inputGeminiKey.type === 'text';
    dom.inputGeminiKey.type = showing ? 'password' : 'text';
    dom.toggleKeyVisibility.textContent = showing ? 'Показать' : 'Скрыть';
  });

  // Онлайн/офлайн и WakeLock
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
  document.addEventListener('visibilitychange', syncWakeLock);
  document.addEventListener('keydown', handleGlobalKeydown);

  // Карточки
  dom.cardsCategory.addEventListener('change', () => {
    state.settings.cardsCategory = dom.cardsCategory.value;
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    buildCardsDeck();
  });

  dom.cardsResetFilter.addEventListener('click', () => {
    state.settings.cardsCategory = 'all';
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    dom.cardsCategory.value = 'all';
    buildCardsDeck();
  });

  dom.nikudToggle.addEventListener('click', () => {
    state.settings.nikudEnabled = !state.settings.nikudEnabled;
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    renderCurrentCard();
  });

  dom.cardHebrewBtn.addEventListener('click', peekNikudOnCurrentCard);

  dom.speakNormal.addEventListener('click', () => {
    const word = state.deck[state.deckIndex];
    if (word) speakHebrew(word.he_plain, 1.0);
  });

  dom.speakSlow.addEventListener('click', () => {
    const word = state.deck[state.deckIndex];
    if (word) speakHebrew(word.he_plain, 0.7);
  });

  dom.xrayToggle.addEventListener('click', () => {
    state.xrayOpen = !state.xrayOpen;
    renderCurrentCard();
  });

  document.querySelectorAll('.sm2-btn').forEach((btn) => {
    btn.addEventListener('click', () => rateCurrentCard(btn.dataset.rating));
  });

  dom.cardPrev.addEventListener('click', () => stepCard(-1));
  dom.cardNext.addEventListener('click', () => stepCard(1));

  // Тест
  dom.testCategory.addEventListener('change', () => {
    state.settings.testCategory = dom.testCategory.value;
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    nextTestQuestion();
  });

  dom.testResetFilter.addEventListener('click', () => {
    state.settings.testCategory = 'all';
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    dom.testCategory.value = 'all';
    nextTestQuestion();
  });

  dom.testHintToggle.addEventListener('click', () => {
    state.settings.testHintEnabled = !state.settings.testHintEnabled;
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    renderTestHintToggle();
    if (state.testWord) renderTestHintMedia();
  });

  dom.testAutoToggle.addEventListener('click', () => {
    state.settings.testAutoNext = !state.settings.testAutoNext;
    safeSaveJSON(STORAGE_KEYS.SETTINGS, state.settings);
    renderTestAutoToggle();
    if (!state.settings.testAutoNext) {
      clearTestAutoNextTimer();
      if (state.testAnswered && dom.testNextBtn) {
        dom.testNextBtn.textContent = 'Следующее слово →';
      }
    }
  });

  dom.testSpeak.addEventListener('click', () => {
    if (state.testWord) speakHebrew(state.testWord.he_plain, 1.0);
  });

  dom.testNextBtn.addEventListener('click', nextTestQuestion);

  // Форма добавления
  dom.inputHeNikud.addEventListener('input', () => {
    if (!state.hePlainManuallyEdited) {
      dom.inputHePlain.value = stripNikud(dom.inputHeNikud.value);
    }
  });

  dom.inputHePlain.addEventListener('input', () => {
    state.hePlainManuallyEdited = dom.inputHePlain.value.trim().length > 0;
  });

  dom.inputCategory.addEventListener('change', () => {
    const isCustom = dom.inputCategory.value === '__custom__';
    dom.customCategoryWrap.hidden = !isCustom;
    if (isCustom) dom.inputCustomCategory.focus();
  });

  dom.inputPhotoCamera.addEventListener('change', handlePhotoSelected);
  dom.inputPhotoGallery.addEventListener('change', handlePhotoSelected);
  dom.photoClearBtn.addEventListener('click', clearDraftPhoto);
  dom.aiRecognizeBtn.addEventListener('click', recognizePhotoWithGemini);
  dom.aiOpenSettingsBtn.addEventListener('click', openSettingsModal);
  dom.addWordForm.addEventListener('submit', handleAddWordSubmit);
  setupFormEnterNavigation();

  // Словарь и бэкап
  dom.dictSearch.addEventListener('input', renderDictionary);
  dom.dictCategory.addEventListener('change', renderDictionary);
  dom.dictStatus.addEventListener('change', renderDictionary);
  dom.exportJsonBtn.addEventListener('click', exportBackupJSON);
  dom.copyJsonBtn.addEventListener('click', copyBackupJSON);
  dom.importJsonInput.addEventListener('change', handleImportJSON);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Игнорируем ошибку регистрации в неподдерживаемом контексте
    });
  });
}

async function init() {
  cacheDom();

  // Загружаем сохранённые настройки и прогресс
  state.settings = {
    ...DEFAULT_SETTINGS,
    ...safeLoadJSON(STORAGE_KEYS.SETTINGS, {})
  };
  state.progress = safeLoadJSON(STORAGE_KEYS.PROGRESS, {});

  applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');
  updateOnlineStatus();
  updateApiKeyIndicator();
  initSpeechVoices();
  bindEvents();

  await loadWordsData();
  populateCategorySelects();
  buildCardsDeck();
  renderDictionary();
  syncWakeLock();
  registerServiceWorker();
}

document.addEventListener('DOMContentLoaded', init);
