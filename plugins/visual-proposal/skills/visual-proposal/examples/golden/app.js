(() => {
  const dataElement = document.getElementById('deck-data');
  const data = JSON.parse(dataElement.textContent);
  let slides = [...document.querySelectorAll('#deck section')];
  const html = {};
  slides.forEach((slide, index) => { html[data.ids[index]] = slide.outerHTML; });
  const picker = document.getElementById('slide-picker');
  const status = document.getElementById('live-status');
  const follow = document.getElementById('follow');
  const storageKey = `visual-proposal-follow:${location.pathname}`;
  let current = Math.max(0, data.ids.indexOf(location.hash.slice(1) || data.focus));
  let following = sessionStorage.getItem(storageKey) !== 'off';
  let reading = false;
  let zoomed = false;
  function label() {
    picker.replaceChildren();
    for (const [index, slide] of slides.entries()) {
      slide.dataset.slideId = data.ids[index];
      slide.setAttribute('aria-label', `${index + 1}. ${data.titles[index]}`);
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${index + 1} / ${slides.length} - ${data.titles[index]}`;
      picker.append(option);
    }
  }
  label();
  function layout() {
    const available = document.getElementById('stage').clientWidth - (innerWidth <= 640 ? 20 : 40);
    const compact = available < 680 && !zoomed;
    document.body.classList.toggle('compact', compact);
    document.body.classList.toggle('zoomed', zoomed);
    const scale = zoomed ? Math.max(1.7, available / 1280) : Math.min(1.2, available / 1280);
    const deck = document.getElementById('deck');
    deck.style.width = `${compact ? available : 1280 * scale}px`;
    deck.style.height = compact ? 'auto' : `${720 * scale}px`;
    slides.forEach(slide => {
      slide.style.transform = compact ? 'none' : `scale(${scale})`;
      slide.style.marginBottom = reading && !compact ? `${20 - 720 * (1 - scale)}px` : '0';
    });
  }
  function show(index, manual = false) {
    current = Math.max(0, Math.min(slides.length - 1, index));
    if (manual) {
      following = false;
      sessionStorage.setItem(storageKey, 'off');
    }
    follow.setAttribute('aria-pressed', String(following));
    slides.forEach((slide, i) => { slide.hidden = !reading && i !== current; });
    picker.value = String(current);
    document.getElementById('counter').textContent = `${current + 1} of ${slides.length}`;
    document.getElementById('previous').disabled = current === 0;
    document.getElementById('next').disabled = current === slides.length - 1;
    history.replaceState(null, '', `#${data.ids[current]}`);
    layout();
  }
  picker.addEventListener('change', () => show(Number(picker.value), true));
  document.getElementById('previous').onclick = () => show(current - 1, true);
  document.getElementById('next').onclick = () => show(current + 1, true);
  follow.onclick = () => {
    following = !following;
    sessionStorage.setItem(storageKey, following ? 'on' : 'off');
    show(following ? data.ids.indexOf(data.focus) : current);
  };
  document.getElementById('reading').onclick = event => {
    reading = !reading;
    document.body.classList.toggle('reading', reading);
    event.target.textContent = reading ? 'Slide view' : 'Read all';
    show(current);
  };
  document.getElementById('zoom').onclick = event => {
    zoomed = !zoomed;
    event.target.textContent = zoomed ? 'Fit slide' : 'Zoom diagram';
    layout();
  };
  document.getElementById('source').onclick = () => {
    const url = URL.createObjectURL(new Blob([data.markdown], { type: 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = data.downloadName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  addEventListener('keydown', event => {
    if (event.target.closest('button, select, input, textarea, a, summary')) return;
    if (['ArrowRight', 'PageDown', ' '].includes(event.key)) { event.preventDefault(); show(current + 1, true); }
    if (['ArrowLeft', 'PageUp'].includes(event.key)) { event.preventDefault(); show(current - 1, true); }
    if (event.key === 'Home') show(0, true);
    if (event.key === 'End') show(slides.length - 1, true);
  });
  addEventListener('resize', layout);
  show(current);
  if (location.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
    status.textContent = 'Standalone edition - everything is embedded';
    follow.disabled = true;
    return;
  }
  const runningScript = data.scriptSha;
  const stylesheet = document.querySelector('head style');
  let applying = Promise.resolve();
  function pathOf(root, node) {
    const path = [];
    for (; node && node !== root; node = node.parentNode) path.unshift([...node.parentNode.childNodes].indexOf(node));
    return path;
  }
  function nodeAt(root, path) {
    return path.reduce((node, step) => node?.childNodes[step], root);
  }
  // Patches only the slides whose committed HTML changed; focus, zoom, scroll and position are never reset.
  function patch(deck) {
    const active = document.activeElement;
    const currentId = data.ids[current];
    const parent = slides[0].parentNode;
    const restore = [];
    const next = deck.slides.map(slide => {
      const existing = slides[data.ids.indexOf(slide.name)];
      const template = document.createElement('template');
      template.innerHTML = slide.html;
      const fresh = template.content.firstElementChild;
      if (existing && html[slide.name] === fresh.outerHTML) return existing;
      if (existing && active && existing.contains(active)) restore.push([fresh, pathOf(existing, active)]);
      html[slide.name] = fresh.outerHTML;
      return fresh;
    });
    for (const old of slides) if (!next.includes(old)) old.remove();
    next.forEach((slide, index) => {
      const reference = parent.querySelectorAll(':scope > section')[index];
      if (reference !== slide) parent.insertBefore(slide, reference || null);
    });
    for (const name of Object.keys(html)) if (!deck.ids.includes(name)) delete html[name];
    slides = next;
    Object.assign(data, { revision: deck.revision, ids: deck.ids, titles: deck.titles, markdown: deck.markdown, sources: deck.sources,
      focus: deck.focus, phase: deck.phase, scriptSha: deck.scriptSha, downloadName: deck.downloadName, title: deck.title });
    dataElement.textContent = JSON.stringify(data).replaceAll('<', '\\u003c');
    if (stylesheet && stylesheet.textContent !== deck.style) stylesheet.textContent = deck.style;
    label();
    const kept = deck.ids.indexOf(currentId);
    current = following ? Math.max(0, deck.ids.indexOf(deck.focus)) : kept < 0 ? Math.min(current, slides.length - 1) : kept;
    show(current);
    for (const [fresh, path] of restore) nodeAt(fresh, path)?.focus?.();
  }
  async function apply() {
    const response = await fetch('/__deck', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Committed deck: HTTP ${response.status}`);
    const deck = await response.json();
    if (!deck.ids.includes(deck.focus)) throw new Error(`Unknown focus: ${deck.focus}`);
    if (deck.revision !== data.revision) patch(deck);
    else applyFocus(deck);
    if (deck.scriptSha !== runningScript) say('Live edition - viewer code changed; reload this page when convenient to apply it');
  }
  function applyFocus(latest) {
    data.focus = latest.focus;
    data.phase = latest.phase;
    if (following && data.ids.includes(data.focus)) show(data.ids.indexOf(data.focus));
  }
  const say = text => { status.textContent = text; };
  const stream = new EventSource('/__events');
  stream.addEventListener('open', () => say(`Live edition - ${data.phase}`));
  stream.addEventListener('error', () => say('Preview disconnected - retained slide remains available (event stream closed)'));
  stream.addEventListener('status', event => {
    const { error } = JSON.parse(event.data);
    say(error ? `Build failed: ${error}` : `Live edition - ${data.phase}`);
  });
  stream.addEventListener('revision', event => {
    const latest = JSON.parse(event.data);
    if (latest.revision === data.revision) { applyFocus(latest); return; }
    applying = applying.then(apply).then(() => {
      if (!status.textContent.includes('viewer code changed')) say(`Live edition - ${data.phase}`);
    }).catch(failure => say(`Build failed: ${failure.message}`));
  });
  stream.addEventListener('focus', event => {
    applyFocus(JSON.parse(event.data));
    say(`Live edition - ${data.phase}`);
  });
})();
