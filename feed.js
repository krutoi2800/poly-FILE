export const byId = id => document.getElementById(id);

function node(tag, className = '', content = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content) element.textContent = content;
  return element;
}

export function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', './assets/icons.svg#' + name);
  svg.append(use);
  return svg;
}

export function iconButton(name, label, handler) {
  const button = node('button', 'icon-button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  button.addEventListener('click', handler);
  return button;
}

const linkPattern = /\b(?:https?:\/\/|www\.)[^\s<>"'«»]+/giu;
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

function linkify(parent, text) {
  let offset = 0;
  for (const match of text.matchAll(linkPattern)) {
    const label = match[0].replace(/[,.!?;:)}\]]+$/, '');
    let url;
    try { url = new URL(label.startsWith('www.') ? 'https://' + label : label); } catch { continue; }
    if (!/^https?:$/.test(url.protocol)) continue;
    parent.append(document.createTextNode(text.slice(offset, match.index)));
    const link = node('a', '', label);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    parent.append(link);
    offset = match.index + label.length;
  }
  parent.append(document.createTextNode(text.slice(offset)));
}

export function matchesFilter(entry, filter) {
  if (filter === 'photo') return entry.attachments.some(item => item.photo);
  if (filter === 'file') return entry.attachments.some(item => !item.photo);
  if (filter === 'link') return [...entry.body.matchAll(linkPattern)].length > 0;
  return filter === 'all' || !!entry.body.replace(linkPattern, '').trim();
}

export function fileSize(bytes) {
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' КБ';
  return (bytes / (1024 * 1024)).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' МБ';
}

export function entryCard(entry, actions) {
  const card = node('article', 'panel entry');
  const head = node('header', 'entry-head');
  const meta = node('div', 'entry-meta');
  const time = node('time', '', dateFormat.format(new Date(entry.created_at)));
  time.dateTime = entry.created_at;
  if (entry.pinned) meta.append(icon('pin'), node('span', '', 'Закреплено ·'));
  meta.append(time);
  const tools = node('div', 'entry-actions');
  const pin = iconButton('pin', entry.pinned ? 'Открепить' : 'Закрепить', () => actions.pin(entry));
  pin.setAttribute('aria-pressed', String(entry.pinned));
  tools.append(
    iconButton('copy', 'Копировать', () => actions.copy(entry)),
    iconButton('download', 'Скачать запись', event => actions.download(entry, event.currentTarget)),
    iconButton('edit', 'Редактировать', () => actions.edit(entry)),
    pin,
    iconButton('trash', 'Удалить', () => actions.remove(entry)),
  );
  head.append(meta, tools);
  card.append(head);
  if (entry.body) {
    const text = node('div', 'entry-text');
    linkify(text, entry.body);
    card.append(text);
  }
  const photos = node('div', 'photos');
  const files = node('div', 'file-list');
  for (const item of entry.attachments) {
    if (item.photo) {
      const button = node('button', 'photo');
      button.type = 'button';
      button.setAttribute('aria-label', 'Открыть фото ' + item.name);
      button.append(icon('image'));
      button.addEventListener('click', () => actions.view(item));
      if (item.preview) {
        const img = node('img');
        img.alt = '';
        img.decoding = 'async';
        img.dataset.path = item.preview;
        img.hidden = true;
        button.append(img);
      }
      photos.append(button);
    } else {
      const row = node('div', 'file-row');
      const title = node('span', '', item.name);
      title.append(node('small', '', fileSize(item.size)));
      row.append(icon('file'), title, iconButton('download', 'Скачать ' + item.name,
        event => actions.file(item, event.currentTarget)));
      files.append(row);
    }
  }
  if (photos.childElementCount) card.append(photos);
  if (files.childElementCount) card.append(files);
  return card;
}

export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = node('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20_000);
}
