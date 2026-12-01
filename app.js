import { connect, unwrap, listEntries, existingEntry, publishEntry, changeEntry, cleanDeleted,
  uploadObject, downloadObject, looksLikePhoto, makePreview, MAX_FILE, MAX_TOTAL, MAX_ATTACHMENTS } from './cloud.js';
import { clearDraft, readDraft, saveDraft } from './outbox.js';
import { byId as $, icon, iconButton, matchesFilter, fileSize, entryCard, saveBlob } from './feed.js';
import { makeArchive } from './archive.js';

let client;
let owner = null;
let authorizing = null;
let channel;
let live = false;
let apiReady = false;
let entries = [];
let ready = false;
let refreshing = false;
let refreshAgain = false;
let refreshTimer;
let cleaning = false;
let filter = 'all';
let visibleCount = 40;
let files = [];
let saving = false;
let sending = null;
let pendingDraft = null;
let dragDepth = 0;
let editEntry;
let deleteEntry;
let viewer;
let toastTimer;
let spaceVersion = 0;
const cards = new Map();
const previewJobs = [];
let activePreviews = 0;

const FILE_INPUTS = [$('files'), $('photos')];
const errorText = error => error?.message || 'Произошла ошибка. Попробуйте ещё раз.';
const setError = (element, text = '') => {
  element.textContent = text;
  element.hidden = !text;
};

function toast(message, error = false) {
  const element = $('toast');
  element.textContent = message;
  element.dataset.error = String(error);
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, error ? 6500 : 2800);
}

function connection() {
  const state = !navigator.onLine ? 'offline' : live && apiReady ? 'live' : 'waiting';
  const element = $('connection');
  element.dataset.state = state;
  element.lastElementChild.textContent = {
    offline: 'Нет сети', live: 'Синхронизация', waiting: 'Подключение',
  }[state];
}

function queueRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 120);
}

async function refresh() {
  if (!owner || !navigator.onLine) return;
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  const currentOwner = owner;
  const version = spaceVersion;
  try {
    const snapshot = await listEntries(client, currentOwner);
    if (version !== spaceVersion) return;
    entries = snapshot;
    ready = true;
    apiReady = true;
    setError($('feed-error'));
    renderFeed();
    void removeDeleted(currentOwner);
  } catch (error) {
    if (version !== spaceVersion) return;
    apiReady = false;
    setError($('feed-error'), 'Не удалось обновить ленту. ' + errorText(error));
  } finally {
    refreshing = false;
    connection();
    if (refreshAgain) {
      refreshAgain = false;
      queueRefresh();
    }
  }
}

async function removeDeleted(currentOwner) {
  if (cleaning) return;
  cleaning = true;
  try {
    await cleanDeleted(client, currentOwner);
  } catch {
    // Tombstones stay in the database and cleanup is retried on the next refresh.
  } finally {
    cleaning = false;
  }
}

const previewObserver = new IntersectionObserver(observations => {
  for (const { target, isIntersecting } of observations) {
    if (!isIntersecting) continue;
    previewObserver.unobserve(target);
    const image = target.querySelector('img[data-path]');
    if (image) previewJobs.push({ target: image, version: spaceVersion });
  }
  loadPreviews();
}, { rootMargin: '220px' });

function loadPreviews() {
  while (navigator.onLine && activePreviews < 3 && previewJobs.length) {
    const { target, version } = previewJobs.shift();
    if (version !== spaceVersion || !target.isConnected) continue;
    activePreviews++;
    void loadPreview(target, version).finally(() => {
      activePreviews--;
      loadPreviews();
    });
  }
}

async function loadPreview(target, version) {
  try {
    const blob = await downloadObject(client, target.dataset.path, AbortSignal.timeout?.(15_000));
    if (version !== spaceVersion || !target.isConnected) return;
    const url = URL.createObjectURL(blob);
    try {
      target.src = url;
      await target.decode();
      target.hidden = false;
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    if (version === spaceVersion && target.isConnected) target.dataset.failed = 'true';
  }
}

function forgetCard(card) {
  for (const image of card.querySelectorAll('img[data-path]')) {
    previewObserver.unobserve(image.parentElement);
  }
  card.remove();
}

function renderFeed() {
  const search = $('search').value.toLocaleLowerCase().trim();
  const ordered = entries.filter(entry => matchesFilter(entry, filter) && (
    !search || entry.body.toLocaleLowerCase().includes(search)
      || entry.attachments.some(item => item.name.toLocaleLowerCase().includes(search))
  )).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const shown = ordered.slice(0, visibleCount);
  const keep = new Set(shown.map(entry => entry.id));
  for (const [id, { card }] of cards) {
    if (keep.has(id)) continue;
    forgetCard(card);
    cards.delete(id);
  }
  const container = $('entries');
  const previousMore = container.querySelector('.more');
  previousMore?.remove();
  for (const [index, entry] of shown.entries()) {
    let cached = cards.get(entry.id);
    if (!cached || cached.revision !== entry.revision) {
      const card = entryCard(entry, actions);
      if (cached) {
        const loaded = new Map(Array.from(cached.card.querySelectorAll('img[data-path]:not([hidden])'),
          image => [image.dataset.path, image]));
        for (const placeholder of card.querySelectorAll('img[data-path]')) {
          const image = loaded.get(placeholder.dataset.path);
          if (image) placeholder.replaceWith(image);
        }
      }
      if (cached) forgetCard(cached.card);
      cached = { revision: entry.revision, card };
      cards.set(entry.id, cached);
      for (const image of card.querySelectorAll('img[data-path][hidden]')) {
        previewObserver.observe(image.parentElement);
      }
    }
    if (container.children[index] !== cached.card) container.insertBefore(cached.card, container.children[index] || null);
    for (const image of cached.card.querySelectorAll('img[data-failed]')) {
      delete image.dataset.failed;
      previewObserver.observe(image.parentElement);
    }
  }
  if (shown.length < ordered.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'secondary more';
    more.textContent = 'Показать ещё';
    more.onclick = () => { visibleCount += 40; renderFeed(); };
    container.append(more);
  }
  $('empty').hidden = !!shown.length;
  const narrowed = search || filter !== 'all';
  $('empty-title').textContent = !ready ? 'Загружаем записи…' : narrowed ? 'Ничего не найдено' : 'Лента пока пуста';
  $('empty-note').textContent = !ready ? '' : narrowed ? 'Измените запрос или выберите другой фильтр.' : 'Отправьте первую заметку, ссылку или файл.';
}

function observeSession(session) {
  const newOwner = session?.user?.id;
  if ((owner && newOwner === owner) || (authorizing && authorizing.id === newOwner)) return;
  clearTimeout(refreshTimer);
  if (owner) resetWorkspace();
  if (!newOwner) {
    authorizing = null;
    showLogin();
    return;
  }
  const attempt = { id: newOwner };
  authorizing = attempt;
  $('login').hidden = true;
  $('boot-state').hidden = false;
  $('boot-state').textContent = 'Проверяем доступ…';
  void authorize(attempt);
}

async function authorize(attempt) {
  if (attempt !== authorizing || attempt.running) return;
  attempt.running = true;
  try {
    const allowed = unwrap(await client.rpc('poly_is_owner'));
    if (attempt !== authorizing) return;
    if (!allowed) {
      authorizing = null;
      await client.auth.signOut({ scope: 'local' });
      showLogin('У этого аккаунта нет доступа к POLY DROP.');
      return;
    }
    owner = attempt.id;
    authorizing = null;
    spaceVersion++;
    $('gate').hidden = true;
    $('workspace').hidden = false;
    $('account-bar').hidden = false;
    $('password').value = '';
    channel = client.channel('poly-drop-' + owner).on('postgres_changes', {
      event: '*', schema: 'public', table: 'poly_entries', filter: 'owner_id=eq.' + owner,
    }, queueRefresh).subscribe(status => {
      if (owner !== attempt.id) return;
      live = status === 'SUBSCRIBED';
      connection();
      if (navigator.onLine) queueRefresh();
    });
    connection();
    renderFeed();
    await Promise.all([refresh(), recoverDraft(true)]);
  } catch (error) {
    if (attempt === authorizing) {
      const missing = ['PGRST202', '42883'].includes(error?.code);
      $('boot-state').textContent = missing
        ? 'Сначала выполните SQL из файла supabase/schema.sql.'
        : 'Не удалось проверить доступ. Восстановление соединения…';
    }
  } finally {
    attempt.running = false;
  }
}

function resetWorkspace() {
  spaceVersion++;
  sending?.abort();
  sending = null;
  owner = null;
  const previousChannel = channel;
  channel = null;
  if (previousChannel) void client.removeChannel(previousChannel);
  live = apiReady = ready = false;
  entries = [];
  pendingDraft = null;
  previewJobs.length = 0;
  for (const { card } of cards.values()) forgetCard(card);
  cards.clear();
  for (const id of ['edit-dialog', 'delete-dialog', 'viewer']) $(id).close();
  $('toast').hidden = true;
  $('workspace').hidden = true;
  $('account-bar').hidden = true;
  $('gate').hidden = false;
  $('drop-zone').hidden = true;
  $('search').value = '';
  $('body').value = '';
  files = [];
  renderAttachments();
  renderPending();
}

function showLogin(message) {
  $('gate').hidden = false;
  $('boot-state').hidden = true;
  $('login').hidden = false;
  if (message !== undefined) setError($('login-error'), message);
}

function renderAttachments() {
  const list = $('attachments');
  list.replaceChildren();
  for (const [index, file] of files.entries()) {
    const item = document.createElement('li');
    item.className = 'attachment';
    const name = document.createElement('span');
    name.textContent = file.name;
    name.title = file.name + ' · ' + fileSize(file.size);
    item.append(icon(looksLikePhoto(file) ? 'image' : 'file'), name,
      iconButton('close', 'Убрать ' + file.name, () => {
        if (saving) return;
        files.splice(index, 1);
        renderAttachments();
      }));
    list.append(item);
  }
  list.hidden = !files.length;
  $('send').disabled = !!(saving || pendingDraft || (!files.length && !$('body').value.trim()));
}

function addFiles(incoming) {
  const rejected = [];
  for (const file of incoming) {
    if (files.includes(file)) continue;
    if (file.size > MAX_FILE) {
      rejected.push(file.name + ' превышает 50 МБ.');
    } else if (files.length >= MAX_ATTACHMENTS || files.reduce((total, item) => total + item.size, file.size) > MAX_TOTAL) {
      rejected.push('Лимит записи — 20 вложений и 100 МБ.');
      break;
    } else {
      files.push(file);
    }
  }
  if (rejected.length) toast(rejected.join(' '), true);
  renderAttachments();
}

function renderPending(message = '', percent = 0, retry = false) {
  $('pending').hidden = !pendingDraft;
  $('pending-text').textContent = message;
  $('percent').textContent = percent + '%';
  $('progress').value = percent;
  $('retry').hidden = !retry;
  $('send').disabled = !!(saving || pendingDraft || (!files.length && !$('body').value.trim()));
}

async function recoverDraft(resume) {
  const currentOwner = owner;
  const version = spaceVersion;
  if (!currentOwner || sending || saving) return;
  try {
    const draft = await readDraft(currentOwner);
    if (version !== spaceVersion || sending || saving) return;
    pendingDraft = draft || null;
    if (draft && resume && navigator.onLine) void sendDraft();
    else renderPending('Отправка сохранена на этом устройстве. Ждём сеть.', 0, navigator.onLine);
  } catch {
    if (version === spaceVersion) toast('Браузер заблокировал локальную очередь отправки.', true);
  }
}

async function saveComposer(event) {
  event.preventDefault();
  const version = spaceVersion;
  const body = $('body').value;
  if (!owner || pendingDraft || saving || (!files.length && !body.trim())) return;
  const draft = { id: crypto.randomUUID(), owner, body, files: [...files] };
  saving = true;
  $('body').readOnly = true;
  FILE_INPUTS.forEach(input => { input.disabled = true; });
  renderAttachments();
  try {
    await saveDraft(draft);
    if (version !== spaceVersion) return;
    pendingDraft = draft;
    $('body').value = '';
    files = [];
    if (navigator.onLine) void sendDraft();
    else renderPending('Отправка сохранена на этом устройстве. Ждём сеть.');
  } catch (error) {
    if (version !== spaceVersion) return;
    if (error?.name === 'ConstraintError') {
      toast('Сначала завершите предыдущую отправку.', true);
      saving = false;
      await recoverDraft(true);
    } else {
      toast('Не удалось сохранить отправку в браузере. Проверьте свободное место и повторите.', true);
    }
  } finally {
    saving = false;
    $('body').readOnly = false;
    FILE_INPUTS.forEach(input => { input.disabled = false; });
    renderAttachments();
  }
}

async function sendDraft() {
  const draft = pendingDraft;
  if (!draft || sending || !owner || !navigator.onLine) return;
  const controller = new AbortController();
  const { signal } = controller;
  sending = controller;
  let percent = 0;
  const showUpload = value => {
    percent = value;
    if (!signal.aborted) renderPending('Отправляем запись…', percent);
  };
  try {
    showUpload(0);
    if (!await existingEntry(client, draft.id)) {
      const attachments = [];
      const total = draft.files.reduce((sum, file) => sum + file.size, 0) || 1;
      let completed = 0;
      for (const [index, file] of draft.files.entries()) {
        if (signal.aborted) throw signal.reason;
        const path = draft.owner + '/' + draft.id + '/' + index;
        const photo = looksLikePhoto(file);
        await uploadObject(client, path, file, loaded => showUpload(Math.min(98, Math.floor(98 * (completed + loaded) / total))), signal);
        completed += file.size;
        showUpload(Math.min(98, Math.floor(98 * completed / total)));
        const thumbnail = photo ? await makePreview(file) : null;
        const preview = thumbnail ? path + '-preview.jpg' : null;
        if (preview) await uploadObject(client, preview, thumbnail, () => {}, signal);
        attachments.push({ name: file.name || 'Вложение', path, preview, size: file.size, photo });
      }
      if (signal.aborted) throw signal.reason;
      showUpload(99);
      await publishEntry(client, draft, attachments);
    }
    showUpload(100);
    await clearDraft(draft.owner, draft.id);
    if (sending !== controller) return;
    pendingDraft = null;
    renderPending();
    toast('Запись отправлена');
    queueRefresh();
  } catch (error) {
    if (sending !== controller) return;
    renderPending(navigator.onLine ? 'Отправка прервана. ' + errorText(error) : 'Нет сети. Отправка сохранена на этом устройстве.', percent, navigator.onLine);
  } finally {
    if (sending === controller) sending = null;
    if (signal.aborted && navigator.onLine && owner === draft.owner) void recoverDraft(true);
  }
}

function insertText(text) {
  const field = $('body');
  const remaining = field.maxLength - field.value.length + field.selectionEnd - field.selectionStart;
  field.setRangeText(text.slice(0, Math.max(0, remaining)), field.selectionStart, field.selectionEnd, 'end');
  field.focus();
  renderAttachments();
}

document.addEventListener('paste', event => {
  if (!owner || saving || document.querySelector('dialog[open]')) return;
  const target = event.target;
  const clipboard = event.clipboardData;
  const incoming = Array.from(clipboard?.files || []);
  if (!incoming.length) {
    incoming.push(...Array.from(clipboard?.items || [])
      .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean));
  }
  const text = event.clipboardData?.getData('text/plain') || '';
  if (target !== $('body') && target.closest?.('input, textarea, [contenteditable]')) return;
  if (!incoming.length && (target === $('body') || !text)) return;
  event.preventDefault();
  if (incoming.length) addFiles(incoming);
  if (text) insertText(text);
});

document.addEventListener('dragenter', event => {
  if (!owner || saving || document.querySelector('dialog[open]') || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  $('drop-zone').hidden = false;
});
document.addEventListener('dragover', event => {
  if (!owner || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = saving || document.querySelector('dialog[open]') ? 'none' : 'copy';
});
document.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop-zone').hidden = true;
});
document.addEventListener('drop', event => {
  dragDepth = 0;
  $('drop-zone').hidden = true;
  if (!owner || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  if (!saving && !document.querySelector('dialog[open]')) addFiles(event.dataTransfer.files);
});

function textBlob(text) {
  return new Blob([text], { type: 'text/plain;charset=utf-8' });
}

async function copyEntry(entry) {
  try {
    if (entry.body) {
      await navigator.clipboard.writeText(entry.body);
      toast('Текст скопирован');
      return;
    }
    const first = entry.attachments[0];
    if (first?.photo && entry.attachments.length === 1 && window.ClipboardItem && navigator.clipboard.write) {
      const png = copyPhoto(first);
      png.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toast('Фото скопировано');
      return;
    }
    await navigator.clipboard.writeText(entry.attachments.map(item => item.name).join('\n'));
    toast('Имена вложений скопированы');
  } catch {
    toast('Браузер не разрешил копирование. Попробуйте скачать запись.', true);
  }
}

async function copyPhoto(item) {
  const blob = await downloadObject(client, item.path);
  if (blob.type === 'image/png') return blob;
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 1;
    if (!png) throw new Error('Формат фотографии не поддерживается.');
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function downloadFile(item, button) {
  const version = spaceVersion;
  button.disabled = true;
  try {
    const blob = await downloadObject(client, item.path);
    if (version === spaceVersion) saveBlob(blob, item.name);
  } catch (error) {
    if (version === spaceVersion) toast(errorText(error), true);
  } finally {
    button.disabled = false;
  }
}

async function downloadEntry(entry, button) {
  if (!entry.body && entry.attachments.length === 1) return downloadFile(entry.attachments[0], button);
  if (!entry.attachments.length) return saveBlob(textBlob(entry.body), 'POLY DROP.txt');
  const version = spaceVersion;
  button.disabled = true;
  try {
    const parts = [];
    if (entry.body) parts.push({ name: 'Заметка.txt', blob: textBlob(entry.body) });
    for (const item of entry.attachments) {
      if (version !== spaceVersion) return;
      parts.push({ name: item.name, blob: await downloadObject(client, item.path) });
    }
    const archive = await makeArchive(parts, new Date(entry.created_at));
    if (version === spaceVersion) saveBlob(archive, 'POLY DROP.zip');
  } catch (error) {
    if (version === spaceVersion) toast(errorText(error), true);
  } finally {
    button.disabled = false;
  }
}

function resizeViewer(zoom = viewer?.zoom || 1) {
  const image = $('viewer-image');
  if (!viewer || image.hidden || !image.naturalWidth) return;
  const stage = $('viewer-stage');
  viewer.zoom = Math.max(1, Math.min(5, zoom));
  const fit = Math.min(stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight, 1);
  image.width = Math.floor(image.naturalWidth * fit * viewer.zoom);
  image.height = Math.floor(image.naturalHeight * fit * viewer.zoom);
  $('zoom-out').disabled = viewer.zoom <= 1;
  $('zoom-in').disabled = viewer.zoom >= 5;
}

function clearViewer() {
  if (!viewer) return;
  viewer.controller.abort();
  if (viewer.url) URL.revokeObjectURL(viewer.url);
  viewer = null;
  $('viewer-image').removeAttribute('src');
  $('viewer-image').hidden = true;
}

async function viewPhoto(item) {
  clearViewer();
  const state = { item, controller: new AbortController(), zoom: 1 };
  viewer = state;
  const image = $('viewer-image');
  const status = $('viewer-status');
  image.hidden = true;
  status.hidden = false;
  status.textContent = 'Загружаем оригинал…';
  $('viewer-name').textContent = item.name;
  $('viewer-download').disabled = true;
  $('zoom-in').disabled = $('zoom-out').disabled = true;
  $('viewer').showModal();
  try {
    state.blob = await downloadObject(client, item.path, state.controller.signal);
    if (viewer !== state) return;
    $('viewer-download').disabled = false;
    state.url = URL.createObjectURL(state.blob);
    image.src = state.url;
    image.alt = item.name;
    try { await image.decode(); } catch {
      throw new Error('Браузер не поддерживает просмотр этого формата. Оригинал можно скачать.');
    }
    if (viewer !== state) return;
    status.hidden = true;
    image.hidden = false;
    resizeViewer();
  } catch (error) {
    if (viewer === state) {
      status.textContent = errorText(error);
      $('viewer-download').disabled = false;
    }
  }
}

const actions = {
  copy: copyEntry,
  download: downloadEntry,
  file: downloadFile,
  view: viewPhoto,
  edit(entry) {
    editEntry = entry;
    $('edit-body').value = entry.body;
    setError($('edit-error'));
    $('edit-dialog').showModal();
    $('edit-body').focus();
  },
  remove(entry) {
    deleteEntry = entry;
    setError($('delete-error'));
    $('delete-dialog').showModal();
  },
  async pin(entry) {
    try { await changeEntry(client, entry, { pinned: !entry.pinned }); }
    catch (error) { toast(errorText(error), true); }
    finally { queueRefresh(); }
  },
};

async function updateFromDialog(event, entry, values, errorId, dialogId) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  setError($(errorId));
  try {
    await changeEntry(client, entry, values);
    $(dialogId).close();
    toast(values.deleted_at ? 'Запись удалена' : 'Изменения сохранены');
  } catch (error) {
    setError($(errorId), errorText(error));
  } finally {
    button.disabled = false;
    queueRefresh();
  }
}

$('edit-form').onsubmit = event => {
  const body = $('edit-body').value;
  if (!body.trim() && !editEntry.attachments.length) {
    event.preventDefault();
    setError($('edit-error'), 'Добавьте текст или удалите запись.');
    return;
  }
  void updateFromDialog(event, editEntry, { body }, 'edit-error', 'edit-dialog');
};
$('delete-form').onsubmit = event => {
  void updateFromDialog(event, deleteEntry, { deleted_at: new Date().toISOString() }, 'delete-error', 'delete-dialog');
};
$('cancel-edit').onclick = () => $('edit-dialog').close();
$('cancel-delete').onclick = () => $('delete-dialog').close();
$('viewer').addEventListener('close', clearViewer);
$('close-viewer').onclick = () => $('viewer').close();
$('zoom-in').onclick = () => resizeViewer(viewer.zoom * 1.5);
$('zoom-out').onclick = () => resizeViewer(viewer.zoom / 1.5);
$('viewer-image').ondblclick = () => resizeViewer(viewer.zoom > 1 ? 1 : 2);
$('viewer-download').onclick = event => viewer.blob ? saveBlob(viewer.blob, viewer.item.name) : downloadFile(viewer.item, event.currentTarget);
window.addEventListener('resize', () => resizeViewer());

for (const input of FILE_INPUTS) {
  input.onchange = () => {
    if (!saving) addFiles(input.files);
    input.value = '';
  };
}
$('composer').onsubmit = saveComposer;
$('body').oninput = renderAttachments;
$('retry').onclick = sendDraft;
$('search').oninput = () => { visibleCount = 40; renderFeed(); };
$('filters').onclick = event => {
  const selected = event.target.closest('button[data-filter]');
  if (!selected) return;
  filter = selected.dataset.filter;
  visibleCount = 40;
  for (const button of selected.parentElement.children) button.setAttribute('aria-pressed', String(button === selected));
  renderFeed();
};

$('login').onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button');
  setError($('login-error'));
  submit.disabled = true;
  try {
    const { session } = unwrap(await client.auth.signInWithPassword({
      email: $('email').value.trim(), password: $('password').value,
    }));
    observeSession(session);
  } catch (error) {
    setError($('login-error'), error.code === 'invalid_credentials' || /invalid login credentials/i.test(errorText(error))
      ? 'Проверьте электронную почту и пароль.'
      : 'Не удалось войти. ' + errorText(error));
  } finally {
    submit.disabled = false;
  }
};
$('logout').onclick = async () => {
  $('logout').disabled = true;
  try { unwrap(await client.auth.signOut({ scope: 'local' })); }
  catch (error) { toast('Не удалось выйти. ' + errorText(error), true); }
  finally { $('logout').disabled = false; }
};

function recoverConnection() {
  connection();
  if (authorizing) void authorize(authorizing);
  if (!owner) return;
  if (!client.realtime.isConnected()) client.realtime.connect();
  queueRefresh();
  void recoverDraft(true);
  loadPreviews();
}

window.addEventListener('online', recoverConnection);
window.addEventListener('offline', () => {
  sending?.abort();
  connection();
  if (pendingDraft && !sending) renderPending('Нет сети. Отправка сохранена на этом устройстве.');
});
window.addEventListener('pageshow', event => { if (event.persisted) recoverConnection(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && navigator.onLine) recoverConnection();
});
setInterval(() => {
  if (!document.hidden && navigator.onLine && (authorizing || !live || !apiReady)) {
    if (authorizing) void authorize(authorizing);
    if (owner) queueRefresh();
  }
}, 15_000);
setInterval(() => { if (!document.hidden) queueRefresh(); }, 120_000);

function boot() {
  try {
    client = connect();
    client.auth.onAuthStateChange((event, session) => {
      if (event === 'TOKEN_REFRESHED' && owner === session?.user?.id) return;
      setTimeout(() => observeSession(session), 0);
    });
  } catch (error) {
    $('boot-state').textContent = 'Подключите проект Supabase по инструкции README.md. ' + errorText(error);
  }
  if ('serviceWorker' in navigator) {
    const register = () => navigator.serviceWorker.register('./sw.js').catch(() => {});
    if (document.readyState === 'complete') void register();
    else window.addEventListener('load', register, { once: true });
  }
}

if (window.supabase) boot();
else document.addEventListener('DOMContentLoaded', boot, { once: true });
