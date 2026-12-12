const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = value => dollars.format(value);
const colors = ['red', 'green', 'blue', 'purple', 'orange', 'pink'];
const statuses = { Pending: 'Waiting for payment check', Paid: 'Paid', Done: 'Picked up', Cancelled: 'Cancelled' };
const tagPattern = /^\$[A-Za-z0-9_]+$/;
const receiptPattern = /^[a-f0-9-]{36}$/i;
const receiptKey = 'standalone-snacks-receipts';
const offline = location.protocol === 'file:';
const menu = $('[data-menu]');
const menuNote = $('[data-menu-note]');
const checkout = $('#checkout');
const orderForm = $('[data-order]');
const requestForm = $('[data-request]');
const receiptNote = $('[data-receipt-note]');
const receiptRefreshNote = $('[data-receipt-refresh-note]');
const review = $('[data-review]');
const reviewButton = $('[data-review-cart]');
const cart = new Map();
let items = [];
let cashtags = [];
let payTo = '';
let menuMarkup = '';
let tagMarkup = '';
let receiptMarkup = '';
let menuRevision = 0;
let menuRequest;
let receiptRequest;
let checkoutError = '';
let ordering = false;
let orderOperation = crypto.randomUUID();
let requestOperation = crypto.randomUUID();
let receipts = [];
const receiptData = new Map();

try {
  const saved = JSON.parse(localStorage.getItem(receiptKey) || '[]');
  if (Array.isArray(saved)) receipts = saved.filter(id => typeof id === 'string' && receiptPattern.test(id)).slice(0, 15);
} catch {
  // The checkout also works in browsers that disable local storage.
}

function art(kind, color) {
  const drawing = Object.hasOwn(ART, kind) ? ART[kind] : ART.chips;
  const palette = colors.includes(color) ? color : 'blue';
  return `<svg viewBox="0 0 120 120" class="snack-art snack--${palette}" aria-hidden="true">${drawing}</svg>`;
}

async function api(path, { body, key } = {}) {
  const headers = { accept: 'application/json' };
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error || 'The snack stand is unavailable. Try again in a moment.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showError(target, error) {
  target.textContent = error instanceof TypeError || error.name === 'TimeoutError'
    ? 'The snack stand is unavailable. Try again in a moment.' : error.message;
}

function busy(form, active) {
  form.inert = active;
  form.setAttribute('aria-busy', String(active));
}

function colorFor(item) {
  return colors.includes(item.color) ? item.color : 'blue';
}

function checkoutIssue() {
  if (!cart.size) return '';
  if (checkoutError) return checkoutError;
  if (!cashtags.includes(payTo)) return 'The Cash App recipient changed.';
  for (const { item, quantity } of cart.values()) {
    const latest = items.find(entry => entry.id === item.id);
    if (!latest || latest.stock < quantity) return 'Some snacks in your order are no longer available in that quantity.';
    if (latest.name !== item.name || latest.price !== item.price) return 'The snacks or prices in your order changed.';
  }
  return '';
}

function card(item, paused) {
  const quantity = cart.get(item.id)?.quantity || 0;
  const id = escape(item.id);
  const name = escape(item.name);
  const stock = offline ? 'Visit the live stand for stock' : item.stock > 0 ? `${item.stock} left` : 'Sold out';
  return `<article class="card snack--${colorFor(item)}">
    <span class="price">${money(item.price)}</span>${art(item.art, item.color)}
    <h3 class="snack-name">${name}</h3><p>${escape(item.blurb)}</p><p class="stock">${stock}</p>
    ${cashtags.length ? `<div class="stepper" role="group" aria-label="Quantity for ${name}">
      <button type="button" data-id="${id}" data-step="-1" aria-label="Remove one ${name}" ${quantity && !paused ? '' : 'disabled'}>−</button>
      <output aria-live="polite">${quantity}</output>
      <button type="button" data-id="${id}" data-step="1" aria-label="Add one ${name}" ${!paused && quantity < Math.min(item.stock, 20) ? '' : 'disabled'}>+</button>
    </div>` : ''}</article>`;
}

function drawMenu() {
  const paused = Boolean(checkoutIssue());
  const markup = items.map(item => card(item, paused)).join('');
  if (markup === menuMarkup) return;
  const active = document.activeElement;
  const focused = menu.contains(active) && active.dataset.id;
  const step = focused && active.dataset.step;
  menuMarkup = markup;
  menu.innerHTML = markup;
  if (focused) focusStepper(focused, step);
}

function focusStepper(id, step) {
  const selector = `[data-id="${CSS.escape(id)}"]`;
  const next = menu.querySelector(`${selector}[data-step="${step}"]:enabled`) || menu.querySelector(`${selector}:enabled`);
  if (next) next.focus({ preventScroll: true });
  else if (!review.hidden) reviewButton.focus({ preventScroll: true });
}

function cartTotal() {
  return [...cart.values()].reduce((sum, { item, quantity }) => sum + Math.round(item.price * 100) * quantity, 0);
}

function drawRecipients() {
  const tags = $('[data-tags]');
  const markup = cashtags.map(tag => `<label><input type="radio" name="tag" value="${tag}"> ${tag}</label>`).join('');
  const active = document.activeElement;
  const focused = tags.contains(active) && active.value;
  if (markup !== tagMarkup) {
    tagMarkup = markup;
    tags.innerHTML = markup;
  }
  tags.querySelectorAll('input').forEach(input => {
    input.checked = input.value === payTo;
    if (input.value === focused && input !== active) input.focus({ preventScroll: true });
  });
}

function drawCart() {
  const chosen = [...cart.values()];
  const count = chosen.reduce((sum, entry) => sum + entry.quantity, 0);
  checkout.hidden = !count;
  const cartLink = $('[data-cart-link]');
  cartLink.hidden = checkout.hidden;
  if (checkout.hidden) return;

  const total = cartTotal() / 100;
  cartLink.textContent = `View order · ${count} ${count === 1 ? 'item' : 'items'} · ${money(total)}`;
  $('[data-cart]').innerHTML = chosen.map(({ item, quantity }) => `<li><span>${quantity} × ${escape(item.name)}</span>
    <strong>${money(item.price * quantity)}</strong></li>`).join('');
  document.querySelectorAll('[data-total]').forEach(element => { element.textContent = money(total); });

  const issue = checkoutIssue();
  const recipients = $('[data-recipients]');
  const payment = $('[data-payment]');
  const submit = orderForm.querySelector('[type="submit"]');
  const active = document.activeElement;
  review.hidden = !issue;
  recipients.hidden = Boolean(issue);
  payment.hidden = Boolean(issue);
  submit.disabled = Boolean(issue);
  if (issue) {
    setNote($('[data-review-note]'), `${issue} If you already paid, contact the snack stand before paying again.`);
    if (recipients.contains(active) || payment.contains(active) || active === submit) reviewButton.focus({ preventScroll: true });
    return;
  }

  drawRecipients();
  const link = $('[data-cashapp]');
  link.href = `https://cash.app/${payTo}/${total.toFixed(2)}`;
  link.textContent = `Pay ${money(total)} to ${payTo}`;
  const qr = $('[data-qr]');
  const source = `https://cash.app/qr/${payTo}?size=264&margin=1`;
  if (qr.dataset.source !== source) {
    const image = new Image(132, 132);
    image.alt = `Cash App QR code for ${payTo}`;
    qr.dataset.source = source;
    qr.hidden = true;
    qr.replaceChildren(image);
    image.addEventListener('load', () => { if (image.isConnected) qr.hidden = false; });
    image.src = source;
  }
}

function setNote(target, text) {
  if (target.textContent !== text) target.textContent = text;
}

function updateMenu(data) {
  menuRevision++;
  items = data.items;
  cashtags = data.cashtags.filter(tag => tagPattern.test(tag));
  if (!cart.size && !cashtags.includes(payTo)) payTo = cashtags[0] || '';
  $('[data-retry]').hidden = true;
  setNote(menuNote, offline ? 'Open the live Snacks website to place an order.'
    : !items.length ? 'The menu is empty. Check back soon.'
    : !cashtags.length ? 'The stand is getting ready to accept online orders.' : '');
  drawCart();
  drawMenu();
}

function loadMenu() {
  if (menuRequest) return menuRequest;
  if (!menuRevision) setNote(menuNote, 'Loading the menu…');
  menuRequest = fetchMenu().finally(() => { menuRequest = undefined; });
  return menuRequest;
}

async function fetchMenu() {
  const revision = menuRevision;
  try {
    const data = offline ? { items: OFFLINE_MENU, cashtags: [] } : await api('/api/menu');
    if (revision === menuRevision && !ordering) updateMenu(data);
    return true;
  } catch (error) {
    if (revision === menuRevision) {
      if (menuRevision) setNote(menuNote, 'Couldn’t refresh the menu. Showing the last menu loaded.');
      else showError(menuNote, error);
      $('[data-retry]').hidden = false;
    }
    return false;
  }
}

function drawReceipts() {
  const markup = receipts.map(id => {
    const order = receiptData.get(id);
    if (!order) return '';
    const label = order.lines.map(line => `${line.quantity} × ${escape(line.name)}`).join(', ');
    return `<li><span>${label} · ${receiptTotal(order)}</span><span class="order-labels">
      ${orderTypeTag(order)}<span class="status">${escape(statuses[order.status] || order.status)}</span></span></li>`;
  }).join('');
  if (markup !== receiptMarkup) {
    receiptMarkup = markup;
    $('[data-receipts]').innerHTML = markup;
  }
  $('[data-refresh]').hidden = !receipts.length;
}

function receiptTotal(order) {
  return order.total == null ? 'Total unavailable' : `${money(order.total)}${order.priceEstimated ? ' (estimated)' : ''}`;
}

function orderTypeTag(order) {
  const label = order.orderType === 'same-day' ? 'Same-day order' : 'Preorder';
  return `<span class="order-type">${label}</span>`;
}

function refreshReceipts(progress = false) {
  if (!receipts.length || offline || receiptRequest) return;
  if (progress) setNote(receiptRefreshNote, 'Checking order status…');
  receiptRequest = fetchReceipts().finally(() => { receiptRequest = undefined; });
}

async function fetchReceipts() {
  let missing = false;
  await Promise.all(receipts.map(async id => {
    try {
      const { order } = await api(`/api/order/${encodeURIComponent(id)}`);
      receiptData.set(id, order);
    } catch (error) {
      if (error.status === 404) receiptData.delete(id);
      missing = true;
    }
  }));
  drawReceipts();
  setNote(receiptRefreshNote, missing ? 'Some order updates are unavailable.' : '');
}

function remember(order) {
  receipts = [order.id, ...receipts.filter(id => id !== order.id)].slice(0, 15);
  receiptData.set(order.id, order);
  try { localStorage.setItem(receiptKey, JSON.stringify(receipts)); } catch { /* Session receipts still work. */ }
  drawReceipts();
}

$('[data-hero-art]').innerHTML = art('fries', 'red') + art('candy', 'purple');
$('[data-retry]').addEventListener('click', () => loadMenu());
$('[data-refresh]').addEventListener('click', () => refreshReceipts(true));

menu.addEventListener('click', event => {
  const button = event.target.closest('[data-step]');
  if (!button || ordering || checkoutIssue()) return;
  const { id, step } = button.dataset;
  const item = items.find(entry => entry.id === id);
  if (!item) return;
  const quantity = Math.min(item.stock, 20, Math.max(0, (cart.get(id)?.quantity || 0) + Number(step)));
  if (quantity) cart.set(id, { item, quantity });
  else cart.delete(id);
  orderOperation = crypto.randomUUID();
  drawMenu();
  drawCart();
});

$('[data-tags]').addEventListener('change', event => {
  if (ordering || checkoutIssue()) return;
  payTo = event.target.value;
  orderOperation = crypto.randomUUID();
  drawCart();
});

reviewButton.addEventListener('click', async () => {
  if (ordering || reviewButton.disabled) return;
  reviewButton.disabled = true;
  const loaded = await loadMenu();
  reviewButton.disabled = false;
  if (!loaded) {
    setNote($('[data-order-note]'), 'The menu could not be refreshed. Try reviewing it again in a moment.');
    return;
  }
  const hadFocus = document.activeElement === reviewButton || document.activeElement === document.body;
  for (const [id, { quantity }] of cart) {
    const item = items.find(entry => entry.id === id);
    if (!item?.stock || !cashtags.length) cart.delete(id);
    else cart.set(id, { item, quantity: Math.min(quantity, item.stock) });
  }
  if (!cashtags.includes(payTo)) payTo = cashtags[0] || '';
  checkoutError = '';
  orderOperation = crypto.randomUUID();
  drawCart();
  drawMenu();
  setNote($('[data-order-note]'), 'Review the updated order before paying. If you already paid, contact the snack stand.');
  if (hadFocus) (checkout.hidden ? $('#menu-title') : checkout).focus({ preventScroll: true });
});

orderForm.addEventListener('input', () => { $('[data-order-note]').textContent = ''; });
$('[data-order-type]').addEventListener('change', () => { orderOperation = crypto.randomUUID(); });
orderForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (ordering || !cart.size || !payTo || checkoutIssue()) return;
  const note = $('[data-order-note]');
  const { name, payer, orderType } = Object.fromEntries(new FormData(orderForm));
  if (!name.trim() || !payer.trim()) {
    note.textContent = 'Enter your name and the Cash App name you paid from.';
    return;
  }
  const expectedTotalCents = cartTotal();
  const quantities = Object.fromEntries([...cart].map(([id, entry]) => [id, entry.quantity]));
  let reload = false;
  ordering = true;
  busy(orderForm, true);
  note.textContent = 'Placing your order…';
  try {
    const result = await api('/api/order', { body: { name, payer, payTo, orderType, items: quantities, expectedTotalCents, operation: orderOperation } });
    remember(result.order);
    cart.clear();
    orderOperation = crypto.randomUUID();
    orderForm.reset();
    updateMenu(result);
    receiptNote.textContent = 'Order placed. We’ll confirm your payment before pickup.';
    $('#receipt-title').scrollIntoView({ block: 'center' });
  } catch (error) {
    showError(note, error);
    reload = [400, 409, 503].includes(error.status);
    if (error.status === 409) {
      checkoutError = 'The stand could not accept this order as shown.';
      drawCart();
      drawMenu();
    }
  } finally {
    busy(orderForm, false);
    ordering = false;
  }
  if (reload) {
    await menuRequest;
    loadMenu();
  }
});

requestForm.addEventListener('input', () => {
  requestOperation = crypto.randomUUID();
  $('[data-request-note]').textContent = '';
});
requestForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (requestForm.inert || offline) return;
  const note = $('[data-request-note]');
  const fields = Object.fromEntries(new FormData(requestForm));
  busy(requestForm, true);
  note.textContent = 'Sending your request…';
  try {
    await api('/api/request', { body: { ...fields, operation: requestOperation } });
    requestForm.reset();
    requestOperation = crypto.randomUUID();
    note.textContent = 'Snack request sent.';
  } catch (error) {
    showError(note, error);
  } finally {
    busy(requestForm, false);
  }
});

if (offline) {
  requestForm.hidden = true;
  $('[data-management]').hidden = true;
  $('[aria-labelledby="request-title"]').hidden = true;
}
drawReceipts();
loadMenu();
if (receipts.length) receiptNote.textContent = '';
refreshReceipts();

function pollStand() {
  if (offline || document.hidden) return;
  if (!ordering) loadMenu();
  refreshReceipts();
  refreshAdmin();
}

if (!offline) {
  setInterval(pollStand, 12_000);
  window.addEventListener('focus', pollStand);
  document.addEventListener('visibilitychange', pollStand);
}
