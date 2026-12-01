import { SUPABASE_KEY, SUPABASE_URL } from './config.js';

const TABLE = 'poly_entries';
const BUCKET = 'poly-drop-private';
const PAGE_SIZE = 200;
const STORAGE = SUPABASE_URL.replace(/\/$/, '') + '/storage/v1/object';
export const MAX_FILE = 50_000_000;
export const MAX_TOTAL = 100_000_000;
export const MAX_ATTACHMENTS = 20;

export function connect() {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('В config.js ещё нет адреса проекта или ключа.');
  const url = new URL(SUPABASE_URL);
  if (url.protocol !== 'https:' || !SUPABASE_KEY.startsWith('sb_publishable_')) {
    throw new Error('В config.js нужны HTTPS-адрес проекта и ключ sb_publishable_.');
  }
  return window.supabase.createClient(url.href, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    global: { fetch: boundedFetch },
  });
}

async function boundedFetch(input, init) {
  const controller = new AbortController();
  const original = init?.signal || (input instanceof Request ? input.signal : null);
  const abort = () => controller.abort(original?.reason);
  if (original?.aborted) abort();
  else original?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    original?.removeEventListener('abort', abort);
  }
}

export function unwrap(result) {
  if (result.error) throw result.error;
  return result.data;
}

export async function listEntries(client, owner) {
  const entries = [];
  let cursor;
  do {
    let query = client.from(TABLE).select('id,body,attachments,created_at,pinned,revision')
      .eq('owner_id', owner).is('deleted_at', null)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(PAGE_SIZE);
    if (cursor) {
      query = query.or(`created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.lt.${cursor.id})`);
    }
    const page = unwrap(await query);
    entries.push(...page);
    cursor = page.length === PAGE_SIZE ? page.at(-1) : null;
  } while (cursor);
  return entries;
}

export async function existingEntry(client, id) {
  return unwrap(await client.from(TABLE).select('id').eq('id', id).maybeSingle());
}

export async function publishEntry(client, draft, attachments) {
  const result = await client.from(TABLE).insert({
    id: draft.id, owner_id: draft.owner, body: draft.body, attachments,
  });
  if (result.error?.code === '23505' && await existingEntry(client, draft.id)) return;
  unwrap(result);
}

export async function changeEntry(client, entry, values) {
  const rows = unwrap(await client.from(TABLE).update(values).eq('id', entry.id)
    .eq('revision', entry.revision).is('deleted_at', null).select('id'));
  if (!rows.length) throw new Error('Запись уже изменилась на другом устройстве. Откройте её снова.');
}

export async function cleanDeleted(client, owner) {
  const deleted = unwrap(await client.from(TABLE).select('id,attachments').eq('owner_id', owner)
    .not('deleted_at', 'is', null).neq('attachments', '[]').order('deleted_at').limit(20));
  for (const { id, attachments } of deleted) {
    const paths = attachments.flatMap(item => [item.path, item.preview].filter(Boolean));
    unwrap(await client.storage.from(BUCKET).remove(paths));
    unwrap(await client.from(TABLE).update({ attachments: [] }).eq('id', id).not('deleted_at', 'is', null));
  }
}

async function authHeaders(client) {
  const { session } = unwrap(await client.auth.getSession());
  if (!session) throw new Error('Сессия истекла. Войдите снова.');
  return { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.access_token };
}

function objectPath(path) {
  return BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/');
}

export async function uploadObject(client, path, blob, progress, signal) {
  const headers = await authHeaders(client);
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    signal.addEventListener('abort', cancel, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', cancel);
    xhr.open('POST', STORAGE + '/' + objectPath(path));
    xhr.timeout = 240_000;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = event => progress(Math.min(event.loaded, blob.size));
    xhr.onload = () => {
      let payload = {};
      try { payload = JSON.parse(xhr.responseText); } catch { /* Proxy may return HTML. */ }
      const code = String(payload.code || payload.error || '');
      const duplicate = ['Duplicate', 'ResourceAlreadyExists', 'KeyAlreadyExists'].includes(code)
        || ((xhr.status === 400 || xhr.status === 409) && /already exists/i.test(payload.message || ''));
      if ((xhr.status >= 200 && xhr.status < 300) || duplicate) resolve();
      else if (xhr.status === 413) reject(new Error('Файл превышает лимит Supabase Storage.'));
      else if (xhr.status === 401 || xhr.status === 403) reject(new Error('Supabase отклонил загрузку. Проверьте сессию и доступ к хранилищу.'));
      else reject(new Error('Хранилище прервало загрузку (HTTP ' + xhr.status + ').'));
    };
    xhr.onerror = () => reject(new Error('Связь с хранилищем прервалась.'));
    xhr.ontimeout = () => reject(new Error('Время загрузки истекло.'));
    xhr.onabort = () => reject(new DOMException('Загрузка остановлена.', 'AbortError'));
    xhr.send(blob);
  });
}

export async function downloadObject(client, path, signal) {
  const response = await fetch(STORAGE + '/authenticated/' + objectPath(path), {
    headers: await authHeaders(client), cache: 'no-store', signal,
  });
  if (!response.ok) throw new Error('Не удалось получить файл (HTTP ' + response.status + ').');
  return response.blob();
}

export function looksLikePhoto(file) {
  return /^image\/(?:jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff|x-icon|vnd\.microsoft\.icon)$/i.test(file.type)
    || /\.(?:jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?|ico)$/i.test(file.name);
}

export async function makePreview(file) {
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 480 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return null;
    context.fillStyle = '#202228';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const thumbnail = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.77));
    canvas.width = canvas.height = 1;
    return thumbnail;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
