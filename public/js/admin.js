// Admin page: queue up design uploads, publish them to the shop, and delete published ones.
(() => {
  const queue = [];
  const queueEl = document.getElementById('queue');
  const queueGroup = document.getElementById('queueGroup');
  const statusEl = document.getElementById('status');
  const publishBtn = document.getElementById('publishBtn');

  function setStatus(msg, isError = false) {
    statusEl.hidden = !msg;
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', isError);
  }

  function nameFromFile(file) {
    const base = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
    return base.charAt(0).toUpperCase() + base.slice(1);
  }

  function renderQueue() {
    queueGroup.hidden = queue.length === 0;
    queueEl.replaceChildren(...queue.map((item) => item.el));
  }

  // ---- Pages and subclasses ----
  // The shop's pages (Pokémon, One Piece, ...), each with its own subclasses (Pikachu, 30th
  // Anniversary, ...). Every design belongs to one page and can be tagged with that page's
  // subclasses, which the shop shows as filters.
  let collections = [];
  let allDesigns = [];
  let featured = []; // design ids shown first in the shop, in order

  const pageName = (id) => (collections.find((c) => c.id === id) || {}).name;

  // "Page" dropdown plus a checkbox per subclass of the chosen page. `state` is { page, subclasses }
  // (subclasses: array of names) and is updated in place. Re-renders when pages or subclasses change.
  // onChange() is called after the admin picks another page or ticks a subclass.
  const pickers = new Set();
  function pageField(state, onChange = () => {}) {
    const wrap = document.createElement('div');
    wrap.className = 'page-picker';

    const render = () => {
      if (!collections.some((c) => c.id === state.page)) state.page = collections.length ? collections[0].id : null;
      const page = collections.find((c) => c.id === state.page);
      const keep = new Set((page ? page.subclasses : []).map(Shop.normTag));
      state.subclasses = state.subclasses.filter((s) => keep.has(Shop.normTag(s)));

      const select = document.createElement('select');
      if (!collections.length) {
        select.add(new Option('Add a page first', ''));
        select.disabled = true;
      }
      for (const c of collections) select.add(new Option(c.name, c.id, false, c.id === state.page));
      select.addEventListener('change', () => {
        state.page = select.value;
        state.subclasses = [];
        render();
        onChange();
      });

      const subs = document.createElement('div');
      subs.className = 'sub-checks';
      if (page && page.subclasses.length) {
        // "Duo" isn't ticked by hand: duo sets get it automatically.
        for (const s of Shop.sortSubclasses(page.subclasses).filter((x) => Shop.normTag(x) !== Shop.normTag(Shop.DUO))) {
          const label = document.createElement('label');
          label.className = 'sub-check';
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.checked = state.subclasses.some((x) => Shop.normTag(x) === Shop.normTag(s));
          box.addEventListener('change', () => {
            state.subclasses = state.subclasses.filter((x) => Shop.normTag(x) !== Shop.normTag(s));
            if (box.checked) state.subclasses.push(s);
            onChange();
          });
          label.append(box, document.createTextNode(s));
          subs.appendChild(label);
        }
      } else if (page) {
        subs.innerHTML = '<span class="tag-hint">This page has no subclasses yet. Add them in Pages above.</span>';
      }

      wrap.replaceChildren(field('Page', select));
      if (page) {
        const subWrap = document.createElement('div');
        subWrap.className = 'field';
        const title = document.createElement('span');
        title.textContent = 'Subclasses';
        subWrap.append(title, subs);
        wrap.appendChild(subWrap);
      }
    };
    render();
    pickers.add(() => (wrap.isConnected ? render() : pickers.delete(render)));
    return wrap;
  }

  const pagesEl = document.getElementById('pages');
  const pageStatus = document.getElementById('pageStatus');

  function setPageStatus(msg, isError = false) {
    pageStatus.hidden = !msg;
    pageStatus.textContent = msg;
    pageStatus.classList.toggle('error', isError);
  }

  async function loadPages() {
    try {
      let settings;
      ({ allDesigns, collections, settings } = await Shop.loadCatalog(true));
      featured = settings.featured.filter((id) => allDesigns.some((d) => d.id === id));
    } catch {
      return;
    }
    pagesEl.replaceChildren(...collections.map(pageBlock));
    if (!collections.length) pagesEl.textContent = 'No pages yet. Add one below.';
    for (const refresh of [...pickers]) refresh();
    renderBulkPrice();
    renderFeatured();
    showRedrawInfo();
  }

  // ---- Refresh shop pictures: redraw thumbnails with the colours' current shades ----
  const redrawColor = document.getElementById('redrawColor');
  const redrawBtn = document.getElementById('redrawBtn');
  const redrawInfo = document.getElementById('redrawInfo');
  const redrawStatus = document.getElementById('redrawStatus');
  const setRedrawStatus = (msg, isError = false) => {
    redrawStatus.hidden = !msg;
    redrawStatus.textContent = msg;
    redrawStatus.classList.toggle('error', isError);
  };
  redrawColor.replaceChildren(new Option('All colours', ''), ...Binder.COLORS.map((c) => new Option(c.name, c.id)));

  // Published designs drawn onto a binder (not designs on hand) in the chosen colour (either binder
  // of a duo).
  const redrawTargets = () => allDesigns.filter((d) => !Shop.isOnHand(d)
    && (!redrawColor.value || d.color === redrawColor.value || (Shop.isDuo(d) && d.duo.color === redrawColor.value)));
  function showRedrawInfo() {
    const n = redrawTargets().length;
    redrawInfo.textContent = n ? `${n} ${n === 1 ? 'picture' : 'pictures'} will be redrawn.` : 'No designs in that colour.';
  }
  redrawColor.addEventListener('change', showRedrawInfo);

  document.getElementById('redrawForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const list = redrawTargets();
    if (!list.length) return setRedrawStatus('There are no designs in that colour.', true);
    redrawBtn.disabled = true;
    await Binder.feltReady; // so velvet pictures use the velvet texture
    let done = 0;
    const failed = [];
    for (const d of list) {
      setRedrawStatus(`Refreshing ${done + failed.length + 1} of ${list.length}…`);
      try {
        const art = await Shop.loadImage(d.art);
        const canvas = document.createElement('canvas');
        if (Shop.isDuo(d)) {
          const art2 = await Shop.loadImage(d.duo.art);
          Shop.renderDuo(canvas, { image: art, image2: art2, color: d.color, color2: d.duo.color, type: Shop.designType(d).id, scale: 0.5 });
        } else Binder.render(canvas, { image: art, color: d.color, type: Shop.designType(d).id, scale: 0.5 });
        await adminFetch(`/api/designs/${encodeURIComponent(d.id)}/thumb`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thumb: canvas.toDataURL('image/webp', 0.85) }),
        });
        done++;
      } catch {
        failed.push(d.name);
      }
    }
    redrawBtn.disabled = false;
    setRedrawStatus(`Refreshed ${done} ${done === 1 ? 'picture' : 'pictures'}.`
      + (failed.length ? ` Couldn't refresh: ${failed.join(', ')}.` : ''), failed.length > 0);
    await loadPages();
    loadPublished();
  });

  // One page in the Pages list: name, design count, Remove, and its subclasses (add/remove).
  function pageBlock(c) {
    const count = allDesigns.filter((d) => d.page === c.id).length;
    const block = document.createElement('div');
    block.className = 'page-block';

    const row = document.createElement('div');
    row.className = 'page-row';
    const name = document.createElement('span');
    name.className = 'page-name';
    name.textContent = c.name;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = `${count} ${count === 1 ? 'design' : 'designs'}`;
    row.append(name, meta, linkButton('Remove', () => removePage(c, count)));

    const subs = document.createElement('div');
    subs.className = 'sub-list';
    for (const s of Shop.sortSubclasses(c.subclasses)) {
      const n = allDesigns.filter((d) => d.page === c.id && (d.subclasses || []).some((x) => Shop.normTag(x) === Shop.normTag(s))).length;
      const chip = document.createElement('span');
      chip.className = 'tag';
      chip.title = `${n} ${n === 1 ? 'design' : 'designs'}`;
      chip.textContent = s;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'tag-remove';
      x.textContent = '×';
      x.setAttribute('aria-label', `Remove subclass ${s}`);
      x.addEventListener('click', () => removeSubclass(c, s, n));
      if (![Shop.ON_HAND, Shop.DUO].some((b) => Shop.normTag(b) === Shop.normTag(s))) chip.appendChild(x); // built in, can't be removed
      subs.appendChild(chip);
    }
    const form = document.createElement('form');
    form.className = 'add-sub';
    const input = document.createElement('input');
    input.maxLength = 40;
    input.placeholder = 'Add subclass, e.g. Pikachu';
    input.setAttribute('aria-label', `New subclass for ${c.name}`);
    const add = document.createElement('button');
    add.type = 'submit';
    add.className = 'btn btn-outline btn-sm';
    add.textContent = 'Add';
    form.append(input, add);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      addSubclass(c, input.value);
    });
    subs.appendChild(form);

    block.append(row, subs);
    return block;
  }

  async function saveSubclasses(c, list, message) {
    try {
      await adminFetch(`/api/collections/${encodeURIComponent(c.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subclasses: list }),
      });
      setPageStatus(message);
    } catch (err) {
      setPageStatus(err.message, true);
    }
    await loadPages();
    loadPublished();
  }

  // ---- Change prices by subclass ----
  const bulkPage = document.getElementById('bulkPage');
  const bulkSub = document.getElementById('bulkSub');
  const bulkPrice = document.getElementById('bulkPrice');
  const bulkInfo = document.getElementById('bulkInfo');
  const bulkStatus = document.getElementById('bulkStatus');
  const setBulkStatus = (msg, isError = false) => {
    bulkStatus.hidden = !msg;
    bulkStatus.textContent = msg;
    bulkStatus.classList.toggle('error', isError);
  };

  // Designs the bulk price would change: on the chosen page, in the chosen subclass ('' = all).
  function bulkTargets() {
    const sub = bulkSub.value ? Shop.normTag(bulkSub.value) : null;
    return allDesigns.filter((d) => d.page === bulkPage.value
      && (!sub || (d.subclasses || []).some((x) => Shop.normTag(x) === sub)));
  }

  function showBulkInfo() {
    const list = bulkTargets();
    const prices = [...new Set(list.map((d) => Shop.money(d.price)))];
    bulkInfo.textContent = list.length
      ? `${list.length} ${list.length === 1 ? 'design' : 'designs'} will change. Current ${prices.length === 1 ? 'price' : 'prices'}: ${prices.join(', ')}.`
      : 'No designs in this subclass yet.';
  }

  function fillBulkSubs() {
    const page = collections.find((c) => c.id === bulkPage.value);
    const current = bulkSub.value;
    bulkSub.replaceChildren(new Option('All designs on this page', ''),
      ...Shop.sortSubclasses(page ? page.subclasses : []).map((s) => new Option(s, s, false, s === current)));
    showBulkInfo();
  }

  function renderBulkPrice() {
    const current = bulkPage.value;
    bulkPage.replaceChildren(...collections.map((c) => new Option(c.name, c.id, false, c.id === current)));
    fillBulkSubs();
  }

  bulkPage.addEventListener('change', fillBulkSubs);
  bulkSub.addEventListener('change', showBulkInfo);
  document.getElementById('bulkPriceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const price = Number(bulkPrice.value);
    if (!(price > 0 && price < 10000)) return setBulkStatus('Enter a price above 0.', true);
    const count = bulkTargets().length;
    if (!count) return setBulkStatus('There are no designs in that subclass to change.', true);
    const what = bulkSub.value ? `"${bulkSub.value}"` : `on the ${pageName(bulkPage.value)} page`;
    if (!confirm(`Set the price of ${count} ${count === 1 ? 'design' : 'designs'} ${what} to ${Shop.money(price)}?`)) return;
    try {
      const { updated } = await adminFetch(`/api/collections/${encodeURIComponent(bulkPage.value)}/price`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subclass: bulkSub.value, price }),
      });
      bulkPrice.value = '';
      setBulkStatus(`Set ${updated} ${updated === 1 ? 'design' : 'designs'} ${what} to ${Shop.money(price)}.`);
    } catch (err) {
      setBulkStatus(err.message, true);
    }
    await loadPages();
    loadPublished();
  });

  // ---- Front of the shop: featured designs, shown first in this order ----
  const featuredEl = document.getElementById('featured');
  const featuredStatus = document.getElementById('featuredStatus');
  const setFeaturedStatus = (msg, isError = false) => {
    featuredStatus.hidden = !msg;
    featuredStatus.textContent = msg;
    featuredStatus.classList.toggle('error', isError);
  };

  function renderFeatured() {
    document.getElementById('featuredEmpty').hidden = featured.length > 0;
    featuredEl.replaceChildren(...featured.map((id, i) => {
      const d = allDesigns.find((x) => x.id === id);
      const li = document.createElement('li');
      li.className = 'featured-row';
      const img = document.createElement('img');
      img.src = Shop.thumbUrl(d);
      img.alt = '';
      const name = document.createElement('span');
      name.className = 'featured-name';
      name.textContent = d.name;
      const where = document.createElement('span');
      where.className = 'muted';
      where.textContent = pageName(d.page) || 'Not on any page';
      const move = (step, label, symbol) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-outline btn-sm';
        b.textContent = symbol;
        b.setAttribute('aria-label', `${label} ${d.name}`);
        b.disabled = !featured[i + step];
        b.addEventListener('click', () => {
          const next = [...featured];
          [next[i], next[i + step]] = [next[i + step], next[i]];
          saveFeatured(next, `Moved "${d.name}" ${step < 0 ? 'up' : 'down'}.`);
        });
        return b;
      };
      li.append(img, name, where, move(-1, 'Move up', '↑'), move(1, 'Move down', '↓'),
        linkButton('Remove', () => saveFeatured(featured.filter((x) => x !== id), `"${d.name}" is no longer featured.`)));
      return li;
    }));
  }

  async function saveFeatured(list, message) {
    try {
      ({ featured } = await adminFetch('/api/featured', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featured: list }),
      }));
      setFeaturedStatus(message);
    } catch (err) {
      setFeaturedStatus(err.message, true);
    }
    renderFeatured();
    loadPublished();
  }

  function addSubclass(c, raw) {
    const name = raw.replace(/\s+/g, ' ').trim();
    if (!name) return;
    if (c.subclasses.some((s) => Shop.normTag(s) === Shop.normTag(name))) {
      setPageStatus(`"${c.name}" already has a "${name}" subclass.`, true);
      return;
    }
    saveSubclasses(c, [...c.subclasses, name], `Added "${name}" to ${c.name}.`);
  }

  function removeSubclass(c, name, count) {
    const note = count ? ` It will be untagged from ${count} ${count === 1 ? 'design' : 'designs'}.` : '';
    if (!confirm(`Remove the "${name}" subclass from ${c.name}?${note}`)) return;
    saveSubclasses(c, c.subclasses.filter((s) => s !== name), `Removed "${name}" from ${c.name}.`);
  }

  async function adminFetch(url, options) {
    const res = await AdminAuth.fetch(url, options).catch(() => null);
    if (!res || !res.ok) {
      const msg = res ? (await res.json().catch(() => ({}))).error : 'Could not reach the server.';
      throw new Error(msg || 'Request failed.');
    }
    return res.json();
  }

  async function removePage(c, count) {
    const note = count ? `\n\nIts ${count} ${count === 1 ? 'design stays' : 'designs stay'} saved but hidden from the shop until you move ${count === 1 ? 'it' : 'them'} to another page (Edit → Page).` : '';
    if (!confirm(`Remove the "${c.name}" page?${note}`)) return;
    try {
      await adminFetch(`/api/collections/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      setPageStatus(`Removed the "${c.name}" page.`);
    } catch (err) {
      setPageStatus(err.message, true);
    }
    await loadPages();
    loadPublished();
  }

  document.getElementById('addPageForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('newPage');
    const name = input.value.trim();
    if (!name) return;
    try {
      await adminFetch('/api/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      input.value = '';
      setPageStatus(`Added the "${name}" page. Add its subclasses below it.`);
    } catch (err) {
      setPageStatus(err.message, true);
    }
    await loadPages();
    loadPublished();
  });

  // "Back photo" picker for designs on hand: a file input with a small preview. onPick(file) gets
  // the chosen photo, or null when it's cleared. `current` is the saved photo's URL, if any.
  function backPhotoField(onPick, current = null) {
    const wrap = document.createElement('div');
    wrap.className = 'field back-photo';
    const label = document.createElement('span');
    label.textContent = 'Back photo (optional)';
    const preview = document.createElement('img');
    preview.alt = 'Back of the binder';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    const clear = linkButton('Remove back photo', () => {
      input.value = '';
      show(null);
      onPick(null);
    });
    const show = (src) => {
      preview.hidden = !src;
      clear.hidden = !src;
      if (src) preview.src = src;
    };
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file || !/^image\/(png|jpeg|webp)$/.test(file.type)) return;
      show(URL.createObjectURL(file));
      onPick(file);
    });
    show(current);
    wrap.append(label, preview, input, clear);
    return wrap;
  }

  // A queued upload set up as a duo (ticked, with its right-hand artwork chosen; not on hand).
  const isDuoItem = (item) => !!(item.duo && item.img2) && !Shop.isOnHand(item);

  function buildQueueItem(item) {
    const el = document.createElement('div');
    el.className = 'queue-item';

    const canvas = document.createElement('canvas');
    const draw = () => {
      if (Shop.isOnHand(item)) Shop.drawPhoto(canvas, item.img, 500);
      else if (isDuoItem(item)) Shop.renderDuo(canvas, { image: item.img, image2: item.img2, color: item.color, color2: item.color2, type: item.type, scale: 0.25 });
      else Binder.render(canvas, { image: item.img, color: item.color, type: item.type, scale: 0.25 });
    };

    const warn = document.createElement('div');
    warn.className = 'file-info warn';
    const checkRatio = () => {
      const [w, h] = Binder.getType(item.type).ratio;
      const ratio = item.img.naturalWidth / item.img.naturalHeight;
      warn.textContent = `${item.img.naturalWidth} × ${item.img.naturalHeight} is not ${w}:${h}, so it will be cropped.`;
      // Photos of binders on hand are shown uncropped.
      warn.hidden = Shop.isOnHand(item) || Math.abs(ratio / (w / h) - 1) < 0.02;
    };

    const typeField = document.createElement('label');
    typeField.className = 'field';
    typeField.innerHTML = '<span>Binder type</span>';
    const typeSelect = document.createElement('select');
    for (const t of Binder.TYPES) {
      typeSelect.add(new Option(`${t.name} (${t.ratio[0]}:${t.ratio[1]} art)`, t.id, false, t.id === item.type));
    }
    typeField.appendChild(typeSelect);

    const nameField = document.createElement('label');
    nameField.className = 'field';
    nameField.innerHTML = '<span>Name</span>';
    const name = document.createElement('input');
    name.value = item.name;
    name.maxLength = 80;
    name.addEventListener('input', () => { item.name = name.value; });
    nameField.appendChild(name);

    const backField = backPhotoField((file) => { item.backFile = file; });
    const showBack = () => { backField.hidden = !Shop.isOnHand(item); };
    const pagePicker = pageField(item, () => { checkRatio(); draw(); showBack(); showDuo(); });

    const colorField = document.createElement('label');
    colorField.className = 'field';
    const colorLabel = document.createElement('span');
    colorLabel.textContent = 'Binder colour';
    const select = document.createElement('select');
    const fillColors = () => {
      const colors = Binder.typeColors(item.type);
      if (!colors.some((c) => c.id === item.color)) item.color = colors[0].id;
      if (!colors.some((c) => c.id === item.color2)) item.color2 = item.color;
      select.replaceChildren(...colors.map((c) => new Option(c.name, c.id, false, c.id === item.color)));
      select2.replaceChildren(...colors.map((c) => new Option(c.name, c.id, false, c.id === item.color2)));
    };
    select.addEventListener('change', () => { item.color = select.value; draw(); });
    colorField.append(colorLabel, select);

    // Duo set: a second artwork on a right-hand binder, the two sold together as a pair.
    const duoToggle = document.createElement('label');
    duoToggle.className = 'sub-check duo-toggle';
    const duoBox = document.createElement('input');
    duoBox.type = 'checkbox';
    duoBox.checked = !!item.duo;
    duoToggle.append(duoBox, document.createTextNode('Duo set: two binders sold as a pair'));
    const duoFields = document.createElement('div');
    duoFields.className = 'duo-fields';
    const art2Input = document.createElement('input');
    art2Input.type = 'file';
    art2Input.accept = 'image/png,image/jpeg,image/webp';
    art2Input.addEventListener('change', async () => {
      const file = art2Input.files[0];
      const img = file && /^image\/(png|jpeg|webp)$/.test(file.type) ? await Shop.loadImage(URL.createObjectURL(file)).catch(() => null) : null;
      if (!img) return;
      item.file2 = file;
      item.img2 = img;
      showDuo();
      draw();
    });
    const select2 = document.createElement('select');
    select2.addEventListener('change', () => { item.color2 = select2.value; draw(); });
    duoFields.append(field('Right binder artwork', art2Input), field('Right binder colour', select2));
    const showDuo = () => {
      duoToggle.hidden = Shop.isOnHand(item); // a design on hand is a single binder
      duoFields.hidden = !item.duo || duoToggle.hidden;
      colorLabel.textContent = isDuoItem(item) ? 'Left binder colour' : 'Binder colour';
    };
    duoBox.addEventListener('change', () => {
      item.duo = duoBox.checked;
      showDuo();
      draw();
    });

    typeSelect.addEventListener('change', () => {
      item.type = typeSelect.value;
      fillColors();
      checkRatio();
      draw();
    });

    const cardsField = document.createElement('label');
    cardsField.className = 'field';
    cardsField.innerHTML = '<span>Pockets</span>';
    const cards = document.createElement('input');
    cards.type = 'number';
    cards.min = '1';
    cards.max = '10000';
    cards.step = '1';
    cards.value = item.cards;
    cards.addEventListener('input', () => { item.cards = cards.value; });
    cardsField.appendChild(cards);

    const discountField = document.createElement('label');
    discountField.className = 'field';
    discountField.innerHTML = '<span>Discount % (optional)</span>';
    const discount = document.createElement('input');
    discount.type = 'number';
    discount.min = '0';
    discount.max = '90';
    discount.step = '1';
    discount.placeholder = 'None';
    discount.value = item.discount;
    discount.addEventListener('input', () => { item.discount = discount.value; });
    discountField.appendChild(discount);
    lockDiscount(discount);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'link';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      queue.splice(queue.indexOf(item), 1);
      renderQueue();
    });

    el.append(canvas, warn, nameField, pagePicker, backField, typeField, duoToggle, colorField, duoFields, cardsField, discountField, remove);
    item.el = el;
    showBack();
    showDuo();
    fillColors();
    checkRatio();
    draw();
  }

  async function addFiles(files) {
    for (const file of files) {
      if (!/^image\/(png|jpeg|webp)$/.test(file.type)) continue;
      const img = await Shop.loadImage(URL.createObjectURL(file)).catch(() => null);
      if (!img) continue;
      const item = { file, img, name: nameFromFile(file), page: null, subclasses: [], type: Binder.DEFAULT_TYPE, color: null, cards: '', discount: '' };
      buildQueueItem(item);
      queue.push(item);
    }
    setStatus('');
    renderQueue();
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }

  async function publish() {
    const price = Number(document.getElementById('price').value);
    if (!(price > 0)) return setStatus('Enter a price above 0.', true);
    const blank = queue.find((i) => !i.name.trim());
    if (blank) return setStatus('Every design needs a name.', true);
    const wholeNumber = (v, max) => Number.isInteger(Number(v)) && v >= 1 && v <= max;
    const badSize = queue.find((i) => i.cards === '' || !wholeNumber(i.cards, 10000));
    if (badSize) return setStatus(`"${badSize.name}" needs how many pockets it has (a whole number from 1 to 10000).`, true);
    const okDiscount = (v) => v === '' || (Number.isInteger(Number(v)) && v >= 0 && v <= 90);
    const badDiscount = queue.find((i) => !okDiscount(i.discount));
    if (badDiscount) return setStatus(`"${badDiscount.name}" has an invalid discount (a whole number from 0 to 90, or leave it blank).`, true);
    const noPage = queue.find((i) => !i.page);
    if (noPage) return setStatus(`"${noPage.name}" needs a page. Add one in Pages above first.`, true);
    const noArt2 = queue.find((i) => i.duo && !i.img2 && !Shop.isOnHand(i));
    if (noArt2) return setStatus(`"${noArt2.name}" is a duo set, so it needs the right binder's artwork too (or untick Duo set).`, true);

    publishBtn.disabled = true;
    const total = queue.length;
    let done = 0;
    try {
      while (queue.length) {
        const item = queue[0];
        setStatus(`Publishing ${done + 1} of ${total}…`);
        const thumbCanvas = document.createElement('canvas');
        await Binder.feltReady; // so velvet thumbnails use the velvet photo
        const duo = isDuoItem(item);
        if (Shop.isOnHand(item)) Shop.drawPhoto(thumbCanvas, item.img, 800);
        else if (duo) Shop.renderDuo(thumbCanvas, { image: item.img, image2: item.img2, color: item.color, color2: item.color2, type: item.type, scale: 0.5 });
        else Binder.render(thumbCanvas, { image: item.img, color: item.color, type: item.type, scale: 0.5 });
        const res = await AdminAuth.fetch('/api/designs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: item.name.trim(),
            price,
            color: item.color,
            type: item.type,
            page: item.page,
            subclasses: item.subclasses,
            cards: Number(item.cards),
            discount: item.discount === '' ? 0 : Number(item.discount),
            art: await fileToDataUrl(item.file),
            back: Shop.isOnHand(item) && item.backFile ? await fileToDataUrl(item.backFile) : undefined,
            art2: duo ? await fileToDataUrl(item.file2) : undefined,
            color2: duo ? item.color2 : undefined,
            thumb: thumbCanvas.toDataURL('image/webp', 0.85),
          }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `Upload failed (${res.status})`);
        }
        queue.shift();
        done++;
        renderQueue();
      }
      setStatus(`Published ${done} ${done === 1 ? 'design' : 'designs'}.`);
      queueGroup.hidden = false;
    } catch (err) {
      const offline = err instanceof TypeError;
      setStatus(offline ? 'Could not reach the server. Start it with "npm start" and open http://localhost:3000/admin.html.' : err.message, true);
    } finally {
      publishBtn.disabled = false;
      await loadPages();
      loadPublished();
    }
  }

  async function deleteDesign(d) {
    if (!confirm(`Delete "${d.name}" from the shop?`)) return;
    const res = await AdminAuth.fetch(`/api/designs/${encodeURIComponent(d.id)}`, { method: 'DELETE' }).catch(() => null);
    if (!res || !res.ok) {
      alert((res && (await res.json().catch(() => ({}))).error) || 'Delete failed.');
      return;
    }
    await loadPages();
    loadPublished();
  }

  async function relist(d) {
    if (!confirm(`Put "${d.name}" back on sale? It will show in the shop again.`)) return;
    try {
      await adminFetch(`/api/designs/${encodeURIComponent(d.id)}/relist`, { method: 'POST' });
    } catch (err) {
      alert(err.message);
      return;
    }
    await loadPages();
    loadPublished();
  }

  async function loadPublished() {
    const list = document.getElementById('published');
    const empty = document.getElementById('empty');
    let designs = [];
    try {
      designs = await Shop.loadDesigns(false, true);
    } catch {
      empty.hidden = false;
      empty.textContent = 'Could not load designs. Start the site with "npm start" and open http://localhost:3000/admin.html.';
      return;
    }
    const sold = designs.filter((d) => d.soldOrderId).length;
    document.getElementById('count').textContent = `${designs.length - sold} live` + (sold ? ` · ${sold} sold` : '');
    empty.hidden = designs.length > 0;
    list.replaceChildren(...designs.map(publishedItem));
  }

  function field(label, input) {
    const el = document.createElement('label');
    el.className = 'field';
    const span = document.createElement('span');
    span.textContent = label;
    el.append(span, input);
    return el;
  }

  function linkButton(text, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'link';
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  // A published design card that can switch into an edit form.
  function publishedItem(d) {
    const el = document.createElement('div');
    el.className = 'admin-item';

    function showView() {
      const img = document.createElement('img');
      img.src = Shop.thumbUrl(d);
      img.alt = '';
      img.loading = 'lazy';
      const title = document.createElement('a');
      title.href = `design.html?id=${encodeURIComponent(d.id)}`;
      title.textContent = d.name;
      const meta = document.createElement('span');
      meta.className = 'muted';
      const colorText = Shop.isDuo(d) ? `Duo set · ${Binder.colorName(d.color)} + ${Binder.colorName(d.duo.color)}` : Binder.colorName(d.color);
      meta.textContent = `${Shop.designType(d).name} · ${colorText} · ${d.cards ?? 540} pockets · ${Shop.money(d.price)}`
        + (d.discount > 0 ? ` · ${d.discount}% off` : '');
      const onPage = !!Shop.pageOf(d, collections);
      const pages = document.createElement('span');
      pages.className = onPage ? 'tag-hint' : 'tag-hint warn-text';
      pages.textContent = onPage ? `Page: ${pageName(d.page)}` : 'Not on any page (hidden from the shop)';
      const tagList = document.createElement('div');
      tagList.className = 'tag-list';
      for (const t of d.subclasses || []) {
        const chip = document.createElement('span');
        chip.className = 'tag';
        chip.textContent = t;
        tagList.appendChild(chip);
      }
      const isFeatured = featured.includes(d.id);
      const feature = linkButton(isFeatured ? 'Remove from front' : 'Feature at front', () => (isFeatured
        ? saveFeatured(featured.filter((x) => x !== d.id), `"${d.name}" is no longer featured.`)
        : saveFeatured([...featured, d.id], `"${d.name}" is now featured at the front of the shop.`)));
      const actions = document.createElement('div');
      actions.className = 'row';
      actions.append(linkButton('Edit', showEdit), feature, linkButton('Delete', () => deleteDesign(d)));
      // A design on hand that someone ordered is hidden from the shop until it's put back on sale
      // (cancelling the order on the Orders page does that too).
      if (d.soldOrderId) {
        const badge = document.createElement('span');
        badge.className = 'tag tag-sold';
        badge.textContent = `Sold · order #${d.soldOrderId.slice(0, 8).toUpperCase()} · hidden from the shop`;
        tagList.prepend(badge);
        actions.append(linkButton('Put back on sale', () => relist(d)));
      }
      if (isFeatured) {
        const badge = document.createElement('span');
        badge.className = 'tag tag-featured';
        badge.textContent = `★ Featured #${featured.indexOf(d.id) + 1}`;
        tagList.prepend(badge);
      }
      el.replaceChildren(img, title, meta, pages, tagList, actions);
    }

    function showEdit() {
      const draft = { name: d.name, page: d.page, subclasses: [...(d.subclasses || [])], type: Shop.designType(d).id, color: d.color, cards: d.cards ?? '', price: d.price, discount: d.discount || '' };
      // A duo keeps its right-hand artwork; its colour can be changed here.
      if (d.duo) Object.assign(draft, { duo: d.duo, color2: d.duo.color });
      const canvas = document.createElement('canvas');
      let art = null;
      let art2 = null;
      const draw = () => {
        backField.hidden = !Shop.isOnHand(draft);
        color2Field.hidden = !Shop.isDuo(draft);
        if (!art) return;
        if (Shop.isOnHand(draft)) Shop.drawPhoto(canvas, art, 500);
        else if (Shop.isDuo(draft) && art2) Shop.renderDuo(canvas, { image: art, image2: art2, color: draft.color, color2: draft.color2, type: draft.type, scale: 0.25 });
        else Binder.render(canvas, { image: art, color: draft.color, type: draft.type, scale: 0.25 });
      };
      if (d.duo) Shop.loadImage(d.duo.art).then((img) => { art2 = img; draw(); }).catch(() => {});
      // undefined: keep the saved back photo; a File: replace it; null: remove it.
      let backChange;
      const backField = backPhotoField((file) => { backChange = file; }, d.back || null);
      backField.hidden = !Shop.isOnHand(draft);
      Shop.loadImage(d.art).then((img) => { art = img; draw(); }).catch(() => {});

      const name = document.createElement('input');
      name.value = draft.name;
      name.maxLength = 80;
      name.addEventListener('input', () => { draft.name = name.value; });

      const typeSelect = document.createElement('select');
      for (const t of Binder.TYPES) typeSelect.add(new Option(`${t.name} (${t.ratio[0]}:${t.ratio[1]} art)`, t.id, false, t.id === draft.type));

      const colorSelect = document.createElement('select');
      const colorSelect2 = document.createElement('select');
      const fillColors = () => {
        const colors = Binder.typeColors(draft.type);
        if (!colors.some((c) => c.id === draft.color)) draft.color = colors[0].id;
        if (!colors.some((c) => c.id === draft.color2)) draft.color2 = draft.color;
        colorSelect.replaceChildren(...colors.map((c) => new Option(c.name, c.id, false, c.id === draft.color)));
        colorSelect2.replaceChildren(...colors.map((c) => new Option(c.name, c.id, false, c.id === draft.color2)));
      };
      const color2Field = field('Right binder colour', colorSelect2);
      color2Field.hidden = !Shop.isDuo(draft);
      fillColors();
      typeSelect.addEventListener('change', () => { draft.type = typeSelect.value; fillColors(); draw(); });
      colorSelect.addEventListener('change', () => { draft.color = colorSelect.value; draw(); });
      colorSelect2.addEventListener('change', () => { draft.color2 = colorSelect2.value; draw(); });

      const cards = document.createElement('input');
      cards.type = 'number';
      cards.min = '1';
      cards.max = '10000';
      cards.step = '1';
      cards.value = draft.cards;
      cards.addEventListener('input', () => { draft.cards = cards.value; });

      const price = document.createElement('input');
      price.type = 'number';
      price.min = '1';
      price.step = '0.01';
      price.value = draft.price;
      price.addEventListener('input', () => { draft.price = price.value; });

      const discount = document.createElement('input');
      discount.type = 'number';
      discount.min = '0';
      discount.max = '90';
      discount.step = '1';
      discount.placeholder = 'None';
      discount.value = draft.discount;
      discount.addEventListener('input', () => { draft.discount = discount.value; });
      lockDiscount(discount);

      const sizeRow = document.createElement('div');
      sizeRow.className = 'field-row';
      sizeRow.append(field('Pockets', cards), field('Price', price));

      const error = document.createElement('p');
      error.className = 'status error';
      error.hidden = true;

      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'btn';
      save.textContent = 'Save';
      save.addEventListener('click', async () => {
        error.hidden = true;
        save.disabled = true;
        const body = { name: draft.name.trim(), page: draft.page, subclasses: draft.subclasses, type: draft.type, color: draft.color, cards: Number(draft.cards), price: Number(draft.price), discount: draft.discount === '' ? 0 : Number(draft.discount) };
        if (d.duo) body.color2 = draft.color2;
        if (backChange) body.back = await fileToDataUrl(backChange);
        else if (backChange === null) body.removeBack = true;
        // The shop thumbnail shows the type and colour (or the photo, for designs on hand), so
        // redraw it when any of those changed.
        const onHand = Shop.isOnHand(draft);
        // Velvet thumbnails are always redrawn, so older ones pick up the current velvet texture.
        const duo = Shop.isDuo(draft);
        const velvet = [draft.color, duo && draft.color2].some((c) => c && Binder.finishOf(draft.type, c) === 'velvet');
        const changed = draft.type !== Shop.designType(d).id || draft.color !== d.color || onHand !== Shop.isOnHand(d)
          || (duo && draft.color2 !== d.duo.color);
        if ((changed || (velvet && !onHand)) && art && (!duo || art2)) {
          await Binder.feltReady;
          const thumb = document.createElement('canvas');
          if (onHand) Shop.drawPhoto(thumb, art, 800);
          else if (duo) Shop.renderDuo(thumb, { image: art, image2: art2, color: draft.color, color2: draft.color2, type: draft.type, scale: 0.5 });
          else Binder.render(thumb, { image: art, color: draft.color, type: draft.type, scale: 0.5 });
          body.thumb = thumb.toDataURL('image/webp', 0.85);
        }
        const res = await AdminAuth.fetch(`/api/designs/${encodeURIComponent(d.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }).catch(() => null);
        save.disabled = false;
        if (!res || !res.ok) {
          const msg = res ? (await res.json().catch(() => ({}))).error : 'Could not reach the server.';
          error.textContent = msg || 'Save failed.';
          error.hidden = false;
          return;
        }
        delete d.back; // the saved design says whether it still has one
        Object.assign(d, await res.json());
        showView();
      });

      const actions = document.createElement('div');
      actions.className = 'row';
      actions.append(save, linkButton('Cancel', showView));

      el.replaceChildren(canvas, field('Name', name), pageField(draft, draw), backField,
        field('Binder type', typeSelect),
        field(d.duo ? 'Left binder colour' : 'Binder colour', colorSelect), color2Field, sizeRow, field('Discount % (optional)', discount), error, actions);
    }

    showView();
    return el;
  }

  const fileInput = document.getElementById('fileInput');
  const dropzone = document.getElementById('dropzone');
  fileInput.addEventListener('change', () => {
    addFiles([...fileInput.files]);
    fileInput.value = '';
  });
  for (const ev of ['dragenter', 'dragover']) {
    dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    dropzone.addEventListener(ev, () => dropzone.classList.remove('drag'));
  }
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  publishBtn.addEventListener('click', publish);

  // ---- Colour availability: for each binder size, cross out the colours not in stock ----
  // Saved straight away; customers see those colours crossed out on every design of that size and on
  // Custom Designs, and can only pre-order them.
  const stockEl = document.getElementById('stock');
  const stockStatus = document.getElementById('stockStatus');
  let stock = {};
  const showStockStatus = (msg, isError) => {
    stockStatus.hidden = !msg;
    stockStatus.textContent = msg;
    stockStatus.classList.toggle('error', !!isError);
  };

  function renderStock() {
    stockEl.replaceChildren(...Binder.TYPES.map((t) => {
      const row = document.createElement('div');
      row.className = 'stock-row';
      const name = document.createElement('span');
      name.className = 'stock-name';
      const off = stock[t.id] || [];
      name.textContent = off.length ? `${t.name} · ${off.length} out of stock` : t.name;
      const swatchesRow = document.createElement('div');
      swatchesRow.className = 'swatches avail-picker';
      for (const c of Binder.typeColors(t.id)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'swatch';
        b.style.setProperty('--c', c.hex);
        if (c.texture === 'felt') b.classList.add('swatch-felt');
        const isOff = off.includes(c.id);
        b.classList.toggle('swatch-off', isOff);
        b.setAttribute('role', 'checkbox');
        b.setAttribute('aria-checked', String(!isOff));
        b.setAttribute('aria-label', `${t.name} ${c.name}`);
        b.title = isOff ? `${c.name}: out of stock (click to make available)` : `${c.name}: in stock (click to cross out)`;
        b.addEventListener('click', () => saveStock(t.id, c.id, !isOff));
        swatchesRow.appendChild(b);
      }
      row.append(name, swatchesRow);
      return row;
    }));
  }

  async function saveStock(typeId, colorId, crossOut) {
    const next = { ...stock, [typeId]: crossOut ? [...(stock[typeId] || []), colorId] : (stock[typeId] || []).filter((c) => c !== colorId) };
    try {
      const saved = await adminFetch('/api/stock', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unavailable: next }),
      });
      stock = saved.unavailable;
      const t = Binder.getType(typeId);
      showStockStatus(`${t.name} ${Binder.colorName(colorId)} is now ${crossOut ? 'out of stock' : 'in stock'}.`);
    } catch (err) {
      showStockStatus(err.message, true);
    }
    renderStock();
  }

  Shop.loadCatalog().then(({ settings }) => {
    stock = settings.unavailable || {};
    renderStock();
  }).catch(() => {});

  // ---- Stock inventory: a count per binder size and colour ----
  // Saving a count of 0 crosses that colour out above; a count above 0 makes it available again.
  const inventoryEl = document.getElementById('inventory');
  const inventoryStatus = document.getElementById('inventoryStatus');
  let inventory = {};
  const showInventoryStatus = (msg, isError) => {
    inventoryStatus.hidden = !msg;
    inventoryStatus.textContent = msg;
    inventoryStatus.classList.toggle('error', !!isError);
  };

  function renderInventory() {
    const head = document.createElement('tr');
    head.appendChild(document.createElement('th'));
    for (const c of Binder.COLORS) {
      const th = document.createElement('th');
      th.scope = 'col';
      const dot = document.createElement('span');
      dot.className = 'swatch inventory-dot';
      dot.style.setProperty('--c', c.hex);
      if (c.texture === 'felt') dot.classList.add('swatch-felt');
      const label = document.createElement('span');
      label.textContent = c.name;
      th.append(dot, label);
      head.appendChild(th);
    }
    const rows = Binder.TYPES.map((t) => {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = t.name;
      tr.appendChild(th);
      for (const c of Binder.COLORS) {
        const td = document.createElement('td');
        if (!t.colors.includes(c.id)) {
          td.className = 'inventory-na';
          td.textContent = '—';
          td.title = `${t.name} doesn't come in ${c.name}`;
        } else {
          const input = document.createElement('input');
          input.type = 'number';
          input.min = '0';
          input.max = '99999';
          input.step = '1';
          input.inputMode = 'numeric';
          input.placeholder = '–';
          input.setAttribute('aria-label', `${t.name} ${c.name} in stock`);
          const saved = (inventory[t.id] || {})[c.id];
          input.value = saved === undefined ? '' : String(saved);
          input.classList.toggle('inventory-zero', saved === 0);
          input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
          input.addEventListener('change', () => saveInventory(t, c, input.value.trim()));
          td.appendChild(input);
        }
        tr.appendChild(td);
      }
      return tr;
    });
    const thead = document.createElement('thead');
    thead.appendChild(head);
    const tbody = document.createElement('tbody');
    tbody.append(...rows);
    inventoryEl.replaceChildren(thead, tbody);
  }

  async function saveInventory(t, c, value) {
    const count = value === '' ? null : Number(value);
    if (count !== null && !(Number.isInteger(count) && count >= 0)) {
      showInventoryStatus('Stock must be a whole number, 0 or more.', true);
      renderInventory();
      return;
    }
    try {
      const saved = await adminFetch('/api/inventory', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: t.id, color: c.id, count }),
      });
      inventory = saved.inventory;
      stock = saved.unavailable;
      renderStock();
      showInventoryStatus(count === null ? `Stopped tracking ${t.name} ${c.name}.`
        : count === 0 ? `${t.name} ${c.name}: 0 left, now crossed out for customers.`
        : `${t.name} ${c.name}: ${count} left.`);
    } catch (err) {
      showInventoryStatus(err.message, true);
    }
    renderInventory();
  }

  // Replace every count from a pasted list ("9-slots, Orange, 10" per line); anything not listed
  // becomes 0. Nothing is saved unless every line is understood.
  document.getElementById('stockImportBtn').addEventListener('click', async () => {
    const counts = {};
    const problems = [];
    const lines = document.getElementById('stockImport').value.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const parts = line.split(',').map((x) => x.trim());
      const t = Binder.TYPES.find((x) => Shop.normTag(x.name) === Shop.normTag(parts[0] || ''));
      const c = Binder.COLORS.find((x) => Shop.normTag(x.name) === Shop.normTag(parts[1] || ''));
      const n = Number(parts[2]);
      if (parts.length !== 3 || !t || !c || !Number.isInteger(n) || n < 0) problems.push(line);
      else if (!t.colors.includes(c.id)) problems.push(`${line} (${t.name} doesn't come in ${c.name})`);
      else {
        counts[t.id] = counts[t.id] || {};
        counts[t.id][c.id] = (counts[t.id][c.id] || 0) + n;
      }
    }
    if (!lines.length) return showInventoryStatus('Paste the stock list first.', true);
    if (problems.length) return showInventoryStatus(`Nothing saved. These lines weren't understood: ${problems.join('; ')}`, true);
    const total = Object.values(counts).reduce((s, byColor) => s + Object.values(byColor).reduce((a, b) => a + b, 0), 0);
    if (!confirm(`Replace all stock counts with this list (${total} binders)? Every size and colour not listed becomes 0.`)) return;
    try {
      const saved = await adminFetch('/api/inventory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ counts }),
      });
      inventory = saved.inventory;
      stock = saved.unavailable;
      renderStock();
      renderInventory();
      showInventoryStatus(`Stock replaced: ${total} binders in total. Colours at 0 are crossed out.`);
    } catch (err) {
      showInventoryStatus(err.message, true);
    }
  });

  renderInventory();
  adminFetch('/api/inventory').then((saved) => {
    inventory = saved;
    renderInventory();
  }).catch((err) => showInventoryStatus(err.message, true));

  // While a storewide discount is on, binders can't have their own: every per-binder discount
  // field is emptied and disabled. They unlock when the storewide discount goes back to 0.
  let storeDiscountOn = false;
  function lockDiscount(input) {
    input.classList.add('own-discount');
    input.disabled = storeDiscountOn;
    input.placeholder = storeDiscountOn ? 'Storewide sale on' : 'None';
    input.title = storeDiscountOn ? 'Set the storewide discount to 0 to give binders their own discount.' : '';
    if (storeDiscountOn && input.value !== '') {
      input.value = '';
      input.dispatchEvent(new Event('input')); // clears the queue item or edit draft too
    }
  }
  function setStoreDiscountOn(on) {
    storeDiscountOn = on;
    for (const input of document.querySelectorAll('input.own-discount')) lockDiscount(input);
  }

  const storeDiscountInput = document.getElementById('storeDiscount');
  const storeDiscountStatus = document.getElementById('storeDiscountStatus');
  const showStoreStatus = (msg, isError) => {
    storeDiscountStatus.hidden = !msg;
    storeDiscountStatus.textContent = msg;
    storeDiscountStatus.classList.toggle('error', !!isError);
  };
  // Sale banner text (shown on the home page while the storewide discount is on).
  const bannerInput = document.getElementById('bannerText');
  const showBannerDefault = () => {
    const v = Number(storeDiscountInput.value) || 20;
    document.getElementById('bannerDefault').textContent = Shop.defaultBanner(v);
  };
  storeDiscountInput.addEventListener('input', showBannerDefault);

  Shop.loadCatalog().then(({ settings }) => {
    storeDiscountInput.value = settings.storeDiscount || '';
    bannerInput.value = settings.bannerText || '';
    setStoreDiscountOn(settings.storeDiscount > 0);
    showBannerDefault();
  }).catch(() => {});
  document.getElementById('storeDiscountForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = storeDiscountInput.value === '' ? 0 : Number(storeDiscountInput.value);
    if (!Number.isInteger(v) || v < 0 || v > 90) return showStoreStatus('Enter a whole number from 0 to 90.', true);
    try {
      await adminFetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeDiscount: v, bannerText: bannerInput.value }),
      });
    } catch (err) {
      return showStoreStatus(err.message, true);
    }
    setStoreDiscountOn(v > 0);
    await Shop.loadDesigns(true); // binders' own discounts were reset on the server
    loadPublished();
    showStoreStatus(v
      ? `Storewide discount set to ${v}% off, and the home page banner is showing. Binders' own discounts have been reset to 0 and are locked until the storewide discount is back to 0.`
      : 'Storewide discount removed, and the banner is hidden. You can give binders their own discount again.');
  });

  loadPages().then(loadPublished);
})();
