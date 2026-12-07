// Shared shop helpers: design catalogue, cart (kept in this browser), header cart count.
const Shop = (() => {
  const CART_KEY = 'binder-cart';

  function readCart() {
    try {
      const items = JSON.parse(localStorage.getItem(CART_KEY));
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  function writeCart(items) {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(items));
    } catch {
      // Storage blocked (private mode etc.): the cart just won't persist.
    }
    updateCartCount();
  }

  // Type info for a design (designs published before binder types existed are 9-pocket).
  function designType(design) {
    return Binder.getType(design.type);
  }

  // Cart lines are { id, color, qty }, plus color2 (the right-hand binder's colour) for a duo.
  // `max` caps the line's quantity (designs on hand are one of a kind).
  const sameLine = (i, id, color, color2) => i.id === id && i.color === color && (i.color2 || null) === (color2 || null);

  function addToCart(id, color, qty, max = Infinity, color2 = null) {
    const items = readCart();
    const line = items.find((i) => sameLine(i, id, color, color2));
    if (line) line.qty = Math.min(max, line.qty + qty);
    else items.push({ id, color, ...(color2 ? { color2 } : {}), qty: Math.min(max, qty) });
    writeCart(items);
  }

  function setQty(id, color, qty, color2 = null) {
    let items = readCart();
    if (qty <= 0) items = items.filter((i) => !sameLine(i, id, color, color2));
    else for (const i of items) if (sameLine(i, id, color, color2)) i.qty = qty;
    writeCart(items);
  }

  // Custom designs in the cart: { id: 'custom-…', custom: true, type, color, qty }, with the artwork
  // kept by CustomArt under the same id. Each is its own line (never merged), priced at the binder's
  // base price plus any texture surcharge, and never discounted.
  const isCustom = (item) => item.custom === true;

  function customPrice(item) {
    const t = Binder.getType(item.type);
    return t.basePrice + Binder.finishExtra(t.id, Binder.finishOf(t.id, item.color));
  }

  function addCustomToCart(entry) {
    const items = readCart();
    items.push({ ...entry, custom: true });
    writeCart(items);
  }

  // Ids of every custom design in any cart on this browser (the current one and set-aside ones).
  function customArtIds() {
    const ids = new Set();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key !== CART_KEY && !key.startsWith(`${CART_KEY}:`)) continue;
        const items = JSON.parse(localStorage.getItem(key));
        if (Array.isArray(items)) for (const it of items) if (isCustom(it)) ids.add(it.id);
      }
    } catch {
      // Storage blocked: nothing to keep.
    }
    return ids;
  }

  function clearCart() {
    writeCart([]);
  }

  // Carts belong to whoever is logged in on this browser. Logging out sets the cart aside for that
  // account (so the next person starts empty); logging back in brings back exactly that cart.
  // Anything added while logged out is discarded on log in.
  const savedCartKey = (userId) => `${CART_KEY}:${userId}`;

  function stashCart(userId) {
    try {
      const items = readCart();
      if (items.length) localStorage.setItem(savedCartKey(userId), JSON.stringify(items));
      else localStorage.removeItem(savedCartKey(userId));
    } catch {
      // Storage blocked: nothing to set aside.
    }
    writeCart([]);
  }

  function restoreCart(userId) {
    let saved = [];
    try {
      saved = JSON.parse(localStorage.getItem(savedCartKey(userId))) || [];
      localStorage.removeItem(savedCartKey(userId));
    } catch {
      // Storage blocked: the account starts with an empty cart.
    }
    writeCart(Array.isArray(saved) ? saved : []);
  }

  function cartCount() {
    return readCart().reduce((n, i) => n + i.qty, 0);
  }

  function updateCartCount() {
    const n = cartCount();
    for (const el of document.querySelectorAll('[data-cart-count]')) {
      el.textContent = n;
      if (el.classList.contains('cart-badge')) el.hidden = n === 0; // header bag icon: no badge when empty
    }
    const cart = document.querySelector('.header-cart');
    if (cart) cart.setAttribute('aria-label', `Cart, ${n} ${n === 1 ? 'item' : 'items'}`);
  }

  // Designs and the shop's pages ({ designs, collections }), fetched once per page load.
  // Pass fresh = true after changing them (admin page). `designs` leaves out designs on hand that
  // have been sold; `allDesigns` (for the admin page) keeps them.
  let catalogPromise = null;
  let storeDiscount = 0; // percent, from the admin page (set when the catalogue loads)
  let stock = {}; // { typeId: [colour ids out of stock] }, from the admin page
  // Colours of a binder type that are out of stock. They're shown crossed out but can still be
  // ordered, as a pre-order that takes longer.
  const unavailableFor = (typeId) => stock[typeId] || [];
  const isPreorder = (typeId, color) => unavailableFor(typeId).includes(color);
  const PREORDER_NOTE = 'Pre-order: completion in 3–4 weeks';

  function loadCatalog(fresh = false) {
    if (fresh || !catalogPromise) {
      catalogPromise = fetch('designs/designs.json', { cache: 'no-store' }).then(async (res) => {
        if (!res.ok) throw new Error(`Could not load designs (${res.status})`);
        const db = await res.json();
        storeDiscount = Number(db.settings && db.settings.storeDiscount) || 0;
        const bannerText = (db.settings && db.settings.bannerText) || '';
        stock = (db.settings && db.settings.unavailable) || {};
        const featured = (db.settings && Array.isArray(db.settings.featured)) ? db.settings.featured : [];
        const allDesigns = db.designs || [];
        return { designs: allDesigns.filter((d) => !d.soldOrderId), allDesigns, collections: db.collections || [], settings: { storeDiscount, bannerText, unavailable: stock, featured } };
      });
      catalogPromise.catch(() => { catalogPromise = null; });
    }
    return catalogPromise;
  }

  async function loadDesigns(fresh = false, includeSold = false) {
    const catalog = await loadCatalog(fresh);
    return includeSold ? catalog.allDesigns : catalog.designs;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Could not load ${src}`));
      img.src = src;
    });
  }

  const money = (n) => `$${Number(n).toFixed(2)}`;

  // Price of a design in a colour: the admin's price, plus the texture surcharge when that colour
  // is a velvet one (velvet is always $5 more than diamond). A duo's price is for the pair, with a
  // surcharge for each velvet binder (color2 is the right-hand one's colour).
  function priceFor(design, color, color2 = null) {
    const typeId = designType(design).id;
    const extra = (c) => Binder.finishExtra(typeId, Binder.finishOf(typeId, c));
    return design.price + extra(color) + (isDuo(design) ? extra(color2 || design.duo.color) : 0);
  }

  // Discount on a shop design: the storewide one while it's on (binders' own discounts are reset
  // and locked then), otherwise the binder's own. They never stack. (Custom designs don't use
  // this, so they're never discounted.)
  function discountFor(design) {
    return storeDiscount > 0 ? storeDiscount : design.discount || 0;
  }

  // { original, price, discount } for a design at a full price (e.g. from priceFor).
  function sale(design, original) {
    const discount = discountFor(design);
    const price = discount ? Math.round(original * (100 - discount)) / 100 : original;
    return { original, price, discount };
  }

  // Writes a price into el: just the price, or the crossed-out original, the sale price and a
  // "-20%" badge when discounted.
  function renderPrice(el, info) {
    el.classList.toggle('on-sale', info.discount > 0);
    if (!info.discount) {
      el.textContent = money(info.price);
      return;
    }
    const was = document.createElement('s');
    was.className = 'price-was';
    was.textContent = money(info.original);
    const now = document.createElement('span');
    now.className = 'price-now';
    now.textContent = money(info.price);
    const badge = document.createElement('span');
    badge.className = 'sale-badge';
    badge.textContent = `-${info.discount}%`;
    el.replaceChildren(was, ' ', now, ' ', badge);
  }

  // "Designs on hand": binders already engraved and in stock. Their uploaded image is a photo of
  // the real binder, shown as it is instead of being rendered onto a binder, in its one colour.
  // Each is one of a kind, so it can only be bought one at a time.
  const ON_HAND = 'Designs on hand';
  const isOnHand = (d) => (d.subclasses || []).some((s) => normTag(s) === normTag(ON_HAND));

  // Duo designs: two binders sold as a pair. `duo: { art, color }` is the right-hand binder's
  // artwork and default colour; the design's own are the left one's.
  const isDuo = (d) => !!(d && d.duo && d.duo.art) && !isOnHand(d);
  // Every page has a "Duo" subclass; the server tags each duo set with it (and only duo sets).
  const DUO = 'Duo';
  let feltLoaded = false;
  Binder.feltReady.then(() => { feltLoaded = true; });

  // Draws two binders side by side: options are Binder.render's, plus image2 and color2 for the
  // right-hand binder. Velvet is redrawn once its texture photo has loaded.
  function renderDuo(canvas, options) {
    canvas.duoOptions = options;
    const left = document.createElement('canvas');
    const right = document.createElement('canvas');
    const a = Binder.render(left, options);
    const b = Binder.render(right, { ...options, image: options.image2, color: options.color2 });
    const gap = Math.round(a.bw * 0.06);
    // Each render has a margin around the binder (for its shadow); overlap the inner margins.
    const x2 = a.x0 + a.bw + gap - b.x0;
    canvas.width = x2 + right.width;
    canvas.height = Math.max(left.height, right.height);
    const g = canvas.getContext('2d');
    g.drawImage(left, 0, 0);
    g.drawImage(right, x2, 0);
    const velvet = [options.color, options.color2].some((c) => Binder.finishOf(options.type, c) === 'velvet');
    if (velvet && !feltLoaded && !canvas.duoWaiting) {
      canvas.duoWaiting = true;
      Binder.feltReady.then(() => {
        canvas.duoWaiting = false;
        if (canvas.duoOptions === options) renderDuo(canvas, options);
      });
    }
  }

  // Draws a photo into a canvas, shrunk to at most `max` px on its longer side.
  function drawPhoto(canvas, image, max = Infinity) {
    const k = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.round(image.naturalWidth * k);
    canvas.height = Math.round(image.naturalHeight * k);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  }

  // Thumbnail URL that changes when the design is edited, so browsers don't show a stale image.
  const thumbUrl = (d) => (d.updatedAt ? `${d.thumb}?v=${encodeURIComponent(d.updatedAt)}` : d.thumb);

  // Colour swatch radio buttons for `colors` (COLORS entries); calls onPick(id) when one is chosen.
  // Colours in `unavailable` are shown greyed out and crossed out; they can still be chosen (as a
  // pre-order).
  function swatches(container, colors, selected, onPick, unavailable = []) {
    const off = new Set(unavailable);
    container.replaceChildren();
    for (const c of colors) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.style.setProperty('--c', c.hex);
      if (c.texture === 'felt') b.classList.add('swatch-felt');
      b.title = c.name;
      b.dataset.id = c.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-label', c.name);
      b.setAttribute('aria-checked', String(c.id === selected));
      if (off.has(c.id)) {
        b.classList.add('swatch-off');
        b.title = `${c.name} (pre-order)`;
        b.setAttribute('aria-label', `${c.name}, pre-order`);
      }
      b.addEventListener('click', () => {
        for (const el of container.children) el.setAttribute('aria-checked', String(el === b));
        onPick(c.id);
      });
      container.appendChild(b);
    }
  }

  window.addEventListener('storage', updateCartCount);
  updateCartCount();

  // ---- Pages (Pokémon, One Piece, ...) and their subclasses ----
  // Pages are managed on the admin page. Each design belongs to one page (`design.page`) and may
  // be tagged with some of that page's subclasses, which the shop shows as filters.

  const PAGE_KEY = 'binder-page';

  // Names compare ignoring case, accents and extra spaces ("pokemon" matches "Pokémon").
  function normTag(s) {
    return String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  // Subclasses in display order: "Designs on hand" first, then names with the word "series", then
  // names starting with a number ("4th" before "30th"), then "Duo", then the rest (e.g. Pokémon
  // names) alphabetically. Within each group, numbers inside names sort numerically ("Series 2"
  // before "Series 10").
  const subclassGroup = (s) => (normTag(s) === normTag(ON_HAND) ? -1 : /\bseries\b/i.test(s) ? 0 : /^\d/.test(s) ? 1
    : normTag(s) === normTag(DUO) ? 1.5 : 2);
  function sortSubclasses(list) {
    return [...list].sort((a, b) =>
      subclassGroup(a) - subclassGroup(b) || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }
  // Collections (Designs on hand, series, "30th Anniversary", Duo) rather than character names.
  const isCollectionSubclass = (s) => subclassGroup(s) < 2;

  // The design's page id, or null if that page no longer exists.
  function pageOf(design, collections) {
    return collections.some((c) => c.id === design.page) ? design.page : null;
  }

  // The page being browsed: ?page= in the URL, else the last one chosen, else the first page.
  function currentPage(collections) {
    const valid = (id) => collections.some((c) => c.id === id);
    const fromUrl = new URLSearchParams(location.search).get('page');
    if (valid(fromUrl)) return fromUrl;
    try {
      const saved = localStorage.getItem(PAGE_KEY);
      if (valid(saved)) return saved;
    } catch {
      // storage unavailable
    }
    return collections.length ? collections[0].id : null;
  }

  function setPage(id) {
    if (!id) return;
    try {
      localStorage.setItem(PAGE_KEY, id);
    } catch {
      // not remembered
    }
    const select = document.querySelector('.page-select');
    if (select) select.value = id;
  }

  // Header in three zones across the full width: links on the left, the logo centred, the cart
  // on the right. (The pages dropdown is added at the start of the left zone.)
  function layoutHeader() {
    const container = document.querySelector('.site-header .container');
    const logo = container && container.querySelector('.logo');
    if (!logo) return;
    const left = document.createElement('nav');
    left.className = 'header-left';
    left.setAttribute('aria-label', 'Main');
    const center = document.createElement('div');
    center.className = 'header-center';
    const right = document.createElement('div');
    right.className = 'header-right';
    let cart = null;
    for (const a of container.querySelectorAll('.nav a')) {
      if (a.getAttribute('href') === 'cart.html') cart = a;
      else if (a.hasAttribute('data-right')) {
        a.classList.add('header-button');
        right.appendChild(a);
      } else left.appendChild(a);
    }
    center.appendChild(logo);
    container.replaceChildren(left, center, right);

    // Right side: currency label, search, cart bag (shop pages only; admin keeps it empty).
    if ('noPages' in document.body.dataset) return;
    const currency = document.createElement('span');
    currency.className = 'header-currency';
    currency.textContent = 'SGD';
    currency.title = 'Prices are in Singapore dollars';
    const search = document.createElement('button');
    search.type = 'button';
    search.className = 'icon-btn';
    search.setAttribute('aria-label', 'Search designs');
    search.setAttribute('aria-expanded', 'false');
    search.innerHTML = ICONS.search;
    // Account: goes to the log in page (which shows who's logged in, with a Log out button).
    const account = document.createElement('a');
    account.href = 'login.html';
    account.className = 'icon-btn';
    account.setAttribute('aria-label', 'Account');
    account.title = 'Log in or sign up';
    account.innerHTML = ICONS.account;
    if (/\/(login|signup|reset-password)\.html$/.test(location.pathname)) account.setAttribute('aria-current', 'page');
    right.append(currency, search, account);
    if (cart) {
      cart.className = 'icon-btn header-cart';
      cart.innerHTML = `${ICONS.bag}<span class="cart-badge" data-cart-count hidden>0</span>`;
      right.appendChild(cart);
    }
    searchPanel(container.parentElement, search);
  }

  const ICONS = {
    account: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    bag: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h14l-1 12H6L5 8Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>',
  };

  // Search box that drops down under the header; finds designs by name, page, subclass or binder
  // type and links to them.
  function searchPanel(header, button) {
    const panel = document.createElement('div');
    panel.className = 'search-panel';
    panel.hidden = true;
    const inner = document.createElement('div');
    inner.className = 'search-inner';
    const input = document.createElement('input');
    input.type = 'search';
    input.placeholder = 'Search designs, e.g. Pikachu or One Piece';
    input.setAttribute('aria-label', 'Search designs');
    const results = document.createElement('ul');
    results.className = 'search-results';
    inner.append(input, results);
    panel.appendChild(inner);
    header.appendChild(panel);

    const setOpen = (open) => {
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
      if (open) input.focus();
    };
    button.addEventListener('click', () => setOpen(panel.hidden));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) setOpen(false); });
    document.addEventListener('click', (e) => { if (!panel.hidden && !header.contains(e.target)) setOpen(false); });

    input.addEventListener('input', async () => {
      const q = normTag(input.value);
      if (!q) {
        results.replaceChildren();
        return;
      }
      let catalog;
      try {
        catalog = await loadCatalog();
      } catch {
        return;
      }
      const words = q.split(' ');
      const hits = catalog.designs.filter((d) => {
        const page = catalog.collections.find((c) => c.id === d.page);
        if (!page) return false; // hidden from the shop
        const text = normTag([d.name, page.name, ...(d.subclasses || []), designType(d).name].join(' '));
        return words.every((w) => text.includes(w));
      });
      if (!hits.length) {
        const li = document.createElement('li');
        li.className = 'search-empty';
        li.textContent = 'No designs found.';
        results.replaceChildren(li);
        return;
      }
      results.replaceChildren(...hits.slice(0, 8).map((d) => {
        const page = catalog.collections.find((c) => c.id === d.page);
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = `design.html?id=${encodeURIComponent(d.id)}`;
        const img = document.createElement('img');
        img.src = thumbUrl(d);
        img.alt = '';
        const text = document.createElement('span');
        const name = document.createElement('strong');
        name.textContent = d.name;
        const meta = document.createElement('small');
        meta.textContent = `${page.name} · ${designType(d).name}`;
        text.append(name, meta);
        const price = document.createElement('span');
        price.className = 'search-price';
        renderPrice(price, sale(d, priceFor(d, d.color)));
        a.append(img, text, price);
        li.appendChild(a);
        return li;
      }));
    });
  }

  // Dropdown listing the shop's pages, left of the logo. On the home page it fires a
  // 'pagechange' event so the grid re-filters in place; elsewhere it goes to that page.
  async function pageSwitcher() {
    const left = document.querySelector('.site-header .header-left');
    if (!left || 'noPages' in document.body.dataset) return;
    let collections;
    try {
      ({ collections } = await loadCatalog());
    } catch {
      return;
    }
    if (!collections.length) return;
    const select = document.createElement('select');
    select.className = 'page-select';
    select.setAttribute('aria-label', 'Binder collection');
    const current = currentPage(collections);
    for (const c of collections) select.add(new Option(`${c.name} binders`, c.id, false, c.id === current));
    select.addEventListener('change', () => {
      setPage(select.value);
      if (document.body.dataset.page === 'home') {
        window.dispatchEvent(new CustomEvent('pagechange', { detail: select.value }));
      } else {
        location.href = `index.html?page=${encodeURIComponent(select.value)}`;
      }
    });
    left.prepend(select);
  }

  // Drops cart lines whose design has since been deleted from the shop.
  // Slides for a binder preview: the front cover (the page's own canvas, with the design), the spine
  // (with the TCGEngrave logo down it) and the back cover (logo in the corner), switched with arrows,
  // the dots or a swipe. Pass { spine: false } to leave the spine out (photos of designs on hand).
  // Call setBinder(type, color, art) whenever the binder changes so the other views match; `art` is
  // { image, fit, invert } once the design has loaded.
  const CHEVRON = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

  function coverSlides(front, { spine = true } = {}) {
    const stage = front.parentElement;
    stage.classList.add('cover-slides');
    // view: what Binder.render draws on the slide (the front is drawn by the page itself).
    const slides = [
      { label: 'Front cover', canvas: front },
      ...(spine ? [{ label: 'Spine', view: 'spine' }] : []),
      { label: 'Back cover', view: 'back' },
    ];
    let after = front;
    for (const sl of slides) {
      if (!sl.canvas) {
        sl.canvas = document.createElement('canvas');
        sl.canvas.hidden = true;
        after.after(sl.canvas);
      }
      sl.canvas.setAttribute('aria-label', sl.label);
      after = sl.canvas;
    }

    const arrow = (cls, path, step) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `slide-arrow ${cls}`;
      b.innerHTML = CHEVRON(path);
      b.addEventListener('click', () => show(index + step));
      stage.appendChild(b);
      return b;
    };
    const prev = arrow('slide-prev', 'm15 18-6-6 6-6', -1);
    const next = arrow('slide-next', 'm9 18 6-6-6-6', 1);

    const dots = document.createElement('div');
    dots.className = 'slide-dots';
    const dotEls = slides.map((sl, i) => {
      const d = document.createElement('button');
      d.type = 'button';
      d.setAttribute('aria-label', sl.label);
      d.addEventListener('click', () => show(i));
      dots.appendChild(d);
      return d;
    });
    stage.appendChild(dots);

    let index = 0;
    let binder = null;
    // Slides are drawn when first shown, and again after the binder changes. Photos (designs on
    // hand) are drawn as they are.
    function draw(sl) {
      if (sl.photo && !sl.drawn) {
        drawPhoto(sl.canvas, sl.photo);
        sl.drawn = true;
      }
      if (!binder || !sl.view || sl.drawn) return;
      // A duo's backs keep each binder on the same side as on the front view.
      if (binder.color2) renderDuo(sl.canvas, { type: binder.type, color: binder.color, color2: binder.color2, view: sl.view, ...binder.art });
      else Binder.render(sl.canvas, { ...binder.art, type: binder.type, color: binder.color, view: sl.view });
      sl.drawn = true;
    }
    function show(i) {
      index = Math.max(0, Math.min(slides.length - 1, i));
      draw(slides[index]);
      slides.forEach((sl, j) => { sl.canvas.hidden = j !== index; });
      prev.hidden = index === 0;
      next.hidden = index === slides.length - 1;
      if (index > 0) prev.setAttribute('aria-label', `Show ${slides[index - 1].label.toLowerCase()}`);
      if (index < slides.length - 1) next.setAttribute('aria-label', `Show ${slides[index + 1].label.toLowerCase()}`);
      dotEls.forEach((d, j) => d.setAttribute('aria-current', String(j === index)));
    }
    function redraw() {
      for (const sl of slides) sl.drawn = false;
      draw(slides[index]);
    }

    // Swipe left/right on touch screens.
    let startX = null;
    stage.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; }, { passive: true });
    stage.addEventListener('touchend', (e) => {
      if (startX === null) return;
      const dx = e.changedTouches[0].clientX - startX;
      startX = null;
      if (Math.abs(dx) > 40) show(index + (dx < 0 ? 1 : -1));
    });

    show(0);
    // The logo on the back cover loads separately; redraw once it's ready.
    Binder.logoReady.then((ok) => { if (ok) redraw(); });
    return {
      show,
      setBinder(type, color, art = {}) {
        const image = art.image || null;
        if (binder && binder.type === type && binder.color === color && binder.art.image === image
          && binder.art.fit === art.fit && binder.art.invert === art.invert) return;
        binder = { type, color, art: { image, fit: art.fit, invert: art.invert } };
        redraw();
      },
      // A duo: two binders side by side, in colours color (left) and color2 (right). `images` are
      // their artworks once loaded (seen round the side in the spine view).
      setDuo(type, color, color2, images = []) {
        const [image = null, image2 = null] = images;
        if (binder && binder.type === type && binder.color === color && binder.color2 === color2
          && binder.art.image === image && binder.art.image2 === image2) return;
        binder = { type, color, color2, art: { image, image2 } };
        redraw();
      },
      // Shows photos of the real binder's front and back instead of renders.
      setPhotos(front, back) {
        binder = null;
        slides[0].photo = front;
        slides[slides.length - 1].photo = back;
        redraw();
      },
    };
  }

  // Sale banner under the header: while a storewide discount is on, the admin's message (or a
  // default one) glides across the screen. The text is repeated so the loop has no gap.
  const defaultBanner = (percent) => `${percent}% off all binders`;

  function saleBanner(settings) {
    if (!(settings.storeDiscount > 0)) return;
    const header = document.querySelector('.site-header');
    if (!header || document.querySelector('.sale-banner')) return;
    const message = settings.bannerText || defaultBanner(settings.storeDiscount);
    const banner = document.createElement('div');
    banner.className = 'sale-banner';
    banner.setAttribute('role', 'note');
    banner.setAttribute('aria-label', message);
    const track = document.createElement('div');
    track.className = 'sale-banner-track';
    track.setAttribute('aria-hidden', 'true');
    // Two identical halves: the animation moves the track by one half, then starts again.
    for (let half = 0; half < 2; half++) {
      for (let i = 0; i < 4; i++) {
        const item = document.createElement('span');
        item.textContent = message;
        track.appendChild(item);
      }
    }
    // Longer messages move at the same reading speed, so give them more time.
    track.style.setProperty('--banner-duration', `${Math.max(18, message.length * 0.9)}s`);
    banner.appendChild(track);
    header.after(banner);
  }

  function pruneCart(validIds) {
    const items = readCart();
    const kept = items.filter((i) => isCustom(i) || validIds.has(i.id));
    if (kept.length !== items.length) writeCart(kept);
  }

  layoutHeader();
  updateCartCount();
  pageSwitcher();

  return {
    unavailableFor, isPreorder, PREORDER_NOTE, defaultBanner, saleBanner, coverSlides, isCustom, customPrice, addCustomToCart, customArtIds, priceFor, discountFor, sale, renderPrice, readCart, addToCart, setQty, clearCart, stashCart, restoreCart, pruneCart, loadDesigns, loadImage, money, thumbUrl, swatches, designType,
    loadCatalog, normTag, sortSubclasses, isCollectionSubclass, pageOf, currentPage, setPage, ON_HAND, isOnHand, drawPhoto, isDuo, renderDuo, DUO,
  };
})();
