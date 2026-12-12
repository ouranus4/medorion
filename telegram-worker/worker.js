/* ============================================================
   MedOrion Awards — приймач заявок
   Cloudflare Worker. Стоїть між формою на сайті та Telegram.

   Навіщо: репозиторій сайту публічний. Якщо вписати токен бота
   в assets/js/main.js, його побачить будь-хто, хто відкриє сторінку,
   і зможе слати повідомлення у ваш чат від імені бота.
   Тут токен лежить у змінних Worker'а і назовні не виходить.

   Треба додати рівно одну змінну (Settings -> Variables and Secrets):
     BOT_TOKEN   тип Secret   токен від @BotFather

   Номер чату й дозволені домени — не секрети, вони нижче в коді.
   Якщо колись зміняться, їх можна або виправити тут, або перекрити
   змінними CHAT_ID / ALLOWED_ORIGIN у тих самих налаштуваннях.

   ------------------------------------------------------------
   ЗАХИСТ ВІД СПАМУ

   Адреса цього Worker'а лежить у відкритому js сайту, тож знайти її
   може будь-хто. Заголовки CORS від сторонніх запитів не рятують:
   їх перевіряє браузер, а скрипт із curl їх просто ігнорує. Тому всі
   перевірки нижче — на боці Worker'а, а не сторінки.

   Шість рубежів, від дешевого до дорогого:
     1. Origin мусить збігатися зі списком — відсікає прямі запити
        без браузера, якими й користується більшість спам-скриптів
     2. Підписаний талон: сторінка бере його перед відправкою, і між
        видачею та заявкою має пройти хоча б кілька секунд — живій
        людині на заповнення треба більше, боту менше
     3. Пастка: приховане поле, яке людина не бачить і не заповнює
     4. Обмеження частоти за IP
     5. Формат телефону й довжини полів
     6. Ознаки спаму в тексті: посилання не на своєму місці,
        заборонені телефонні коди
   ============================================================ */

// Куди падають заявки — група «MedOrion / заявки»
const DEFAULT_CHAT_ID = '-1004475490563';

// Звідки дозволено надсилати. Список, а не одна адреса: під час переїзду
// на власний домен сайт якийсь час живе за кількома адресами одночасно,
// і з однією дозволеною формa мовчки перестала б приймати заявки.
const ALLOWED = [
  'https://www.medorion-awards.com',
  'https://medorion-awards.com',
  'https://ouranus4.github.io'
];

// Країни, з яких заявки не приймаємо, за кодом номера.
// 'RU' = код +7. Порожній рядок у змінній BLOCK_COUNTRIES вимикає фільтр.
const BLOCK_COUNTRIES = ['RU'];

// Скільки заявок з однієї адреси за годину.
// Не менше: українські мобільні оператори ховають багато абонентів за
// однією адресою, та й ціла клініка може подаватись з одного офісу.
// Основну роботу роблять Origin і талон, тут лише загата проти потоку.
const MAX_PER_HOUR = 10;

// Талон живе від 4 секунд до 3 годин. Нижня межа — проти ботів, які
// шлють форму миттєво; верхня — щоб відкрита з вечора вкладка ще працювала.
const TOKEN_MIN_AGE_MS = 4 * 1000;
const TOKEN_MAX_AGE_MS = 3 * 60 * 60 * 1000;

const FIELDS = {
  name:       { label: 'Імʼя',      max: 120 },
  phone:      { label: 'Телефон',        max: 60  },
  status:     { label: 'Статус',         max: 120 },
  nomination: { label: 'Напрям',         max: 120 },
  link:       { label: 'Посилання',      max: 300 },
  message:    { label: 'Повідомлення',   max: 2000 }
};

export default {
  async fetch(request, env, ctx) {
    const allowed = (env.ALLOWED_ORIGIN || '').trim()
      ? env.ALLOWED_ORIGIN.split(',').map(v => v.trim()).filter(Boolean)
      : ALLOWED;

    const from = request.headers.get('Origin');
    const known = allowed.includes(from);
    // Браузер порівнює відповідь із власним Origin, тож повертаємо саме його,
    // якщо він у списку. Інакше — першу дозволену адресу, і запит не пройде.
    const cors = {
      'Access-Control-Allow-Origin': known ? from : allowed[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (!env.BOT_TOKEN) {
      return reply({ ok: false, error: 'not_configured' }, 500, cors);
    }

    const url = new URL(request.url);

    // Видача талона. Сторінка просить його, щойно людина торкнулась форми.
    if (request.method === 'GET' && url.pathname === '/token') {
      if (!known) return reply({ ok: false, error: 'bad_origin' }, 403, cors);
      return reply({ ok: true, t: await makeToken(env.BOT_TOKEN) }, 200, cors);
    }

    if (request.method !== 'POST') {
      return reply({ ok: false, error: 'method_not_allowed' }, 405, cors);
    }

    // ── Рубіж 1. Origin ──────────────────────────────────────
    // Скрипт, що стукає напряму, цього заголовка зазвичай не шле взагалі.
    if (!known) {
      return reply({ ok: false, error: 'bad_origin' }, 403, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ ok: false, error: 'bad_json' }, 400, cors);
    }

    // ── Рубіж 3. Пастка ──────────────────────────────────────
    // Приховане поле, якого людина не бачить і не заповнює.
    // Заповнене — значить, це бот: мовчки вдаємо успіх, щоб він
    // не почав підбирати інший спосіб.
    if (typeof body.company === 'string' && body.company.trim() !== '') {
      return reply({ ok: true }, 200, cors);
    }

    // ── Рубіж 2. Талон ───────────────────────────────────────
    const tok = await checkToken(body.t, env.BOT_TOKEN);
    if (!tok.ok) {
      return reply({ ok: false, error: 'bad_token' }, 403, cors);
    }

    // ── Рубіж 4. Частота ─────────────────────────────────────
    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (ip && await tooOften(ip, ctx)) {
      return reply({ ok: false, error: 'too_many' }, 429, cors);
    }

    const data = {};
    for (const key of Object.keys(FIELDS)) {
      const raw = body[key];
      data[key] = typeof raw === 'string' ? raw.trim().slice(0, FIELDS[key].max) : '';
    }

    // ── Рубежі 5 і 6. Формат і ознаки спаму ──────────────────
    const blocked = (env.BLOCK_COUNTRIES !== undefined)
      ? env.BLOCK_COUNTRIES.split(',').map(v => v.trim().toUpperCase()).filter(Boolean)
      : BLOCK_COUNTRIES;
    const bad = looksLikeSpam(data, blocked);
    if (bad) {
      // Тихо: справжній відвідувач сюди не потрапляє, а боту не повідомляємо,
      // яка саме перевірка його зупинила.
      console.log('rejected:', bad, ip);
      return reply({ ok: true }, 200, cors);
    }

    const tg = await fetch(
      `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: env.CHAT_ID || DEFAULT_CHAT_ID,
          text: format(data),
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      }
    );

    const out = await tg.json().catch(() => null);
    if (!out || out.ok !== true) {
      // опис від Telegram лишається в логах Worker'а, назовні не йде
      console.error('telegram rejected', out && out.description);
      return reply({ ok: false, error: 'telegram_failed' }, 502, cors);
    }
    return reply({ ok: true }, 200, cors);
  }
};

/* ---------- талон ---------- */

// Ключ для підпису — не сам токен бота, а похідна від нього. Окремої
// змінної не треба, а якщо підпис колись розберуть, токен лишиться осторонь.
async function signKey(botToken) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey(
    'raw', enc.encode(botToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const derived = await crypto.subtle.sign('HMAC', base, enc.encode('medorion-form-token-v1'));
  return crypto.subtle.importKey(
    'raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
}

async function makeToken(botToken) {
  const ts = Date.now().toString(36);
  const key = await signKey(botToken);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts));
  return ts + '.' + hex(sig).slice(0, 32);
}

async function checkToken(t, botToken) {
  if (typeof t !== 'string' || t.length > 100) return { ok: false };
  const dot = t.indexOf('.');
  if (dot < 1) return { ok: false };
  const ts = t.slice(0, dot);
  const sig = t.slice(dot + 1);

  const key = await signKey(botToken);
  const want = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts))).slice(0, 32);
  if (!same(sig, want)) return { ok: false };

  const made = parseInt(ts, 36);
  if (!Number.isFinite(made)) return { ok: false };
  const age = Date.now() - made;
  if (age < TOKEN_MIN_AGE_MS || age > TOKEN_MAX_AGE_MS) return { ok: false };
  return { ok: true };
}

function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Порівняння за сталий час: звичайне === видає відповідь тим швидше,
// чим раніше розійшлись рядки, і за цим можна підбирати підпис.
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* ---------- частота ---------- */

// Лічильник живе в кеші Cloudflare. Він свій у кожному дата-центрі, тож
// це не точний підрахунок, а загата проти потоку з однієї адреси —
// для спаму цього досить, а зайвих прив'язок і платних сховищ не треба.
async function tooOften(ip, ctx) {
  try {
    const key = new Request('https://rate.medorion.internal/' + encodeURIComponent(ip));
    const cache = caches.default;
    const hit = await cache.match(key);
    const n = hit ? (parseInt(await hit.text(), 10) || 0) : 0;
    if (n >= MAX_PER_HOUR) return true;
    const put = cache.put(key, new Response(String(n + 1), {
      headers: { 'Cache-Control': 'max-age=3600', 'Content-Type': 'text/plain' }
    }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
    return false;
  } catch {
    // Кеш не має права блокувати живу заявку.
    return false;
  }
}

/* ---------- ознаки спаму ---------- */

const LINK = /(https?:\/\/|www\.|\.(ru|su|xyz|top|click|shop|online|site)\b)/i;

// Російський номер — це 11 цифр, що починаються з 7 або 8, а далі НЕ нуль.
// Відсікати все, що починається з «8», не можна: частина українців досі
// пише свій номер як «8 067 …» — у них після вісімки йде нуль, і такий
// номер мусить пройти. Так само «+380…» починається з 3, а не з 7.
function isRussian(digits) {
  if (digits.length !== 11) return false;
  if (digits[0] !== '7' && digits[0] !== '8') return false;
  return digits[1] !== '0';
}

function looksLikeSpam(d, blockedCountries) {
  if (!d.name || !d.phone) return 'missing_required';

  // В імені не буває посилань — а в спамі вони там чи не завжди.
  if (LINK.test(d.name)) return 'link_in_name';
  if (!/\p{L}/u.test(d.name)) return 'name_without_letters';
  if (d.name.length < 2) return 'name_too_short';

  const digits = d.phone.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return 'phone_length';
  if (LINK.test(d.phone)) return 'link_in_phone';

  if (blockedCountries.includes('RU') && isRussian(digits)) return 'blocked_country:RU';

  // У коментарі одне посилання ще буває, пачка — ні.
  const links = (d.message.match(/https?:\/\//gi) || []).length;
  if (links > 1) return 'links_in_message';

  // Вибір зі списку мусить бути саме зі списку: скрипт шле що завгодно.
  if (d.status && d.status.length > 80) return 'status_odd';
  if (d.nomination && d.nomination.length > 80) return 'nomination_odd';

  return null;
}

/* ---------- відповідь ---------- */

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function format(d) {
  const lines = ['<b>Нова заявка — MedOrion Awards</b>', ''];
  for (const key of Object.keys(FIELDS)) {
    if (d[key]) lines.push(`<b>${FIELDS[key].label}:</b> ${esc(d[key])}`);
  }
  return lines.join('\n');
}

function reply(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
  });
}
