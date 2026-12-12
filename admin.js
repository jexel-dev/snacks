const adminLogin = $('[data-admin-login]');
const adminNote = $('[data-admin-note]');
const admin = $('[data-admin]');
let adminKey = '';
let adminWorking = false;
let adminMenuVersion = '';
let menuChanged = false;
let adminRevision = 0;
let adminRefreshing = false;
const adminMarkup = new WeakMap();

function options(values, selected) {
  return values.map(value => `<option value="${value}" ${value === selected ? 'selected' : ''}>${value}</option>`).join('');
}

function editItem(item = {}) {
  return `<fieldset data-item="${escape(item.id)}">
    <label>Name<input name="name" maxlength="40" value="${escape(item.name)}" required></label>
    <label>Price ($)<input name="price" type="number" min="0.01" max="100" step="0.01" value="${item.price ?? 1}" required></label>
    <label>Stock<input name="stock" type="number" min="0" max="9999" step="1" value="${item.stock ?? 0}" required></label>
    <label>Picture<select name="art">${options(Object.keys(ART), item.art || 'chips')}</select></label>
    <label>Color<select name="color">${options(colors, item.color || 'blue')}</select></label>
    <label class="wide">Tagline<input name="blurb" maxlength="80" value="${escape(item.blurb)}"></label>
    <button type="button" data-remove>Remove</button>
  </fieldset>`;
}

function adminFocusSelector(active) {
  const item = active.closest('[data-item]');
  if (item) {
    const field = active.getAttribute('name');
    return `[data-item="${CSS.escape(item.dataset.item)}"] ${field ? `[name="${CSS.escape(field)}"]` : '[data-remove]'}`;
  }
  const order = active.closest('[data-order-id]');
  if (order) {
    return `[data-order-id="${CSS.escape(order.dataset.orderId)}"] ${active.matches('[data-status]') ? '[data-status]' : '[data-order-delete]'}`;
  }
  if (active.matches('[data-resolve]')) return `[data-resolve="${CSS.escape(active.dataset.resolve)}"]`;
  return '';
}

function refreshAdminBlock(selector, markup, force = false) {
  const block = admin.querySelector(selector);
  if (!force && adminMarkup.get(block) === markup) return;
  const active = document.activeElement;
  const focused = block.contains(active);
  const control = focused && adminFocusSelector(active);
  const selection = focused && [active.selectionStart, active.selectionEnd, active.selectionDirection];
  block.innerHTML = markup;
  adminMarkup.set(block, markup);
  if (focused) {
    const target = (control && block.querySelector(control)) || admin.querySelector('[data-admin-refresh]');
    target.focus({ preventScroll: true });
    if (target.setSelectionRange && Number.isInteger(selection[0])) target.setSelectionRange(...selection);
  }
}

function renderAdmin(data, updateForm = false) {
  if (updateForm) {
    refreshAdminBlock('[data-edit-items]', data.items.map(editItem).join(''), true);
    adminMenuVersion = data.menuVersion;
    menuChanged = false;
  }
  setNote(admin.querySelector('[data-admin-menu-note]'), menuChanged && data.menuVersion !== adminMenuVersion
    ? 'The live menu changed while you were editing. Reload the menu to see the latest inventory before saving.' : '');
  refreshAdminBlock('[data-edit-orders]', [...data.orders].reverse().map(order => {
    const lines = order.lines.map(line => `${line.quantity} × ${escape(line.name)}`).join(', ');
    const name = escape(order.name);
    return `<li data-order-id="${escape(order.id)}">
      <div><strong>${name}</strong><p>${lines} · ${receiptTotal(order)}</p>
        <p class="note">Cash App ${escape(order.payer)} → ${escape(order.payTo)}</p></div>
      <div class="actions">${orderTypeTag(order)}<select data-status aria-label="Status for ${name}">${options(Object.keys(statuses), order.status)}</select>
        <button type="button" data-order-delete>Delete</button></div></li>`;
  }).join('') || '<li class="note">No orders.</li>');
  refreshAdminBlock('[data-edit-requests]', [...data.requests].reverse().filter(request => request.status === 'Open').map(request =>
    `<li><div><strong>${escape(request.title)}</strong><p>${escape(request.details)}</p></div>
    <button type="button" data-resolve="${escape(request.id)}">Resolve</button></li>`).join('') || '<li class="note">No open requests.</li>');
}

function signOut() {
  adminRevision++;
  adminKey = '';
  admin.replaceChildren();
  admin.hidden = true;
  adminLogin.hidden = false;
  adminLogin.reset();
}

adminLogin.addEventListener('submit', async event => {
  event.preventDefault();
  if (adminLogin.inert) return;
  const key = new FormData(adminLogin).get('key').trim();
  busy(adminLogin, true);
  adminNote.textContent = 'Signing in…';
  try {
    const data = await api('/api/admin', { key });
    adminKey = key;
    adminLogin.reset();
    adminLogin.hidden = true;
    admin.hidden = false;
    admin.innerHTML = `<div class="actions"><button type="button" data-admin-refresh>Refresh orders and requests</button>
      <button type="button" data-admin-signout>Sign out</button></div>
      <form class="form" data-admin-items><h3>Menu and stock</h3><div class="menu-edit" data-edit-items></div>
        <p class="note" data-admin-menu-note role="status"></p>
        <div class="actions"><button type="button" data-add>Add snack</button><button type="button" data-admin-menu>Reload menu</button>
          <button class="primary" type="submit">Save menu</button></div></form>
      <h3>Preorder/Order</h3><ul class="rows" data-edit-orders></ul>
      <h3>Snack requests</h3><ul class="rows" data-edit-requests></ul>`;
    adminNote.textContent = '';
    renderAdmin(data, true);
  } catch (error) {
    showError(adminNote, error);
  } finally {
    busy(adminLogin, false);
  }
});

async function refreshAdmin() {
  if (!adminKey || adminWorking || adminRefreshing) return;
  const revision = adminRevision;
  adminRefreshing = true;
  try {
    const data = await api('/api/admin', { key: adminKey });
    if (revision === adminRevision) renderAdmin(data, !menuChanged && data.menuVersion !== adminMenuVersion);
  } catch (error) {
    if (revision === adminRevision && error.status === 401) {
      signOut();
      showError(adminNote, error);
    }
  } finally {
    adminRefreshing = false;
  }
}

async function changeAdmin(body, message, reloadMenu = false) {
  if (!adminKey || adminWorking) return;
  adminRevision++;
  adminWorking = true;
  busy(admin, true);
  adminNote.textContent = body ? 'Saving…' : 'Loading orders and requests…';
  try {
    const data = await api('/api/admin', { body, key: adminKey });
    renderAdmin(data, reloadMenu || body?.action === 'items' || (!menuChanged && data.menuVersion !== adminMenuVersion));
    if (!ordering) updateMenu(data);
    adminNote.textContent = message;
    if (body?.action === 'status' || body?.action === 'delete') refreshReceipts();
  } catch (error) {
    showError(adminNote, error);
    if (error.status === 401) signOut();
    return false;
  } finally {
    busy(admin, false);
    adminWorking = false;
  }
  return true;
}

admin.addEventListener('submit', event => {
  event.preventDefault();
  const updated = [...admin.querySelectorAll('[data-item]')].map(row => {
    const entry = Object.fromEntries([...row.querySelectorAll('[name]')].map(field => [field.name, field.value]));
    const { id } = row.dataset;
    return { ...entry, ...(id && { id }), price: Number(entry.price), stock: Number(entry.stock) };
  });
  changeAdmin({ action: 'items', items: updated, menuVersion: adminMenuVersion }, 'Menu saved.');
});

admin.addEventListener('input', event => {
  if (event.target.closest('[data-edit-items]')) menuChanged = true;
});

admin.addEventListener('focusin', event => {
  if (event.target.matches('[data-status]')) event.target.dataset.previous = event.target.value;
});

admin.addEventListener('change', async event => {
  const select = event.target;
  if (!select.matches('[data-status]')) return;
  const id = select.closest('[data-order-id]').dataset.orderId;
  const saved = await changeAdmin({ action: 'status', id, status: select.value }, 'Order updated.');
  if (saved === false) select.value = select.dataset.previous;
});

admin.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.hasAttribute('data-add')) {
    const edits = admin.querySelector('[data-edit-items]');
    if (edits.children.length >= 30) {
      adminNote.textContent = 'The menu can have up to 30 snacks.';
      return;
    }
    edits.insertAdjacentHTML('beforeend', editItem());
    edits.lastElementChild.querySelector('input').focus();
    menuChanged = true;
  }
  if (button.hasAttribute('data-remove')) {
    button.closest('[data-item]').remove();
    menuChanged = true;
  }
  if (button.hasAttribute('data-admin-menu') && (!menuChanged || window.confirm('Discard unsaved menu edits?'))) {
    changeAdmin(undefined, 'Menu reloaded.', true);
  }
  if (button.hasAttribute('data-admin-refresh')) changeAdmin(undefined, 'Orders and requests refreshed.');
  if (button.hasAttribute('data-admin-signout')) { signOut(); adminNote.textContent = 'Signed out.'; }
  if (button.hasAttribute('data-resolve')) changeAdmin({ action: 'resolve-request', id: button.dataset.resolve }, 'Snack request resolved.');
  if (button.hasAttribute('data-order-delete') && window.confirm('Delete this order?')) {
    const id = button.closest('[data-order-id]').dataset.orderId;
    changeAdmin({ action: 'delete', id }, 'Order deleted.');
  }
});
