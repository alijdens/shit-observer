// The roles many tools share, which get a place of their own: who wrote the doc, when it last changed and its
// tags.
import type { Property, PropertyText, PropertyValue } from './properties';

// The keys of each role, the first of the right type taken. A dot goes into a group.
const KEYS = {
  author: ['author', 'authors'],
  updated: ['updated', 'lastmod', 'last_modified', 'last_modified_at', 'modified', 'updatedDate', 'last_update.date'],
  created: ['date', 'created', 'published', 'pubDate', 'publishDate'],
  tags: ['tags', 'keywords'],
};

export interface SharedRoles {
  authors: PropertyText[];
  // The last update, or else the created date: as it reads, and as written.
  date?: { reads: string; written: PropertyText; updated: boolean };
  tags: PropertyText[];
}

function valueAt(properties: Property[], path: string): PropertyValue | undefined {
  const [key, ...rest] = path.split('.');
  const value = properties.find((p) => p.key.text === key)?.value;
  if (rest.length === 0) return value;
  return value?.kind === 'map' ? valueAt(value.properties, rest.join('.')) : undefined;
}

// The first of the keys' values that read takes.
function first<T>(properties: Property[], keys: string[], read: (v: PropertyValue) => T | undefined): T | undefined {
  for (const key of keys) {
    const value = valueAt(properties, key);
    const taken = value && read(value);
    if (taken) return taken;
  }
  return undefined;
}

// Every item as read takes it, those left empty aside, or undefined when it refuses one or there are none.
function each(items: PropertyValue[], read: (v: PropertyValue) => PropertyText | undefined): PropertyText[] | undefined {
  const taken = items.filter((i) => i.kind !== 'empty').map(read);
  return taken.length > 0 && taken.every((t) => t !== undefined) ? taken : undefined;
}

function name(v: PropertyValue): PropertyText | undefined {
  if (v.kind === 'map') {
    const own = valueAt(v.properties, 'name');
    return own && own.kind !== 'map' ? name(own) : undefined;
  }
  return v.kind === 'text' || v.kind === 'block' ? v : undefined;
}

function names(v: PropertyValue): PropertyText[] | undefined {
  return each(v.kind === 'list' ? v.items : [v], name);
}

function tags(v: PropertyValue): PropertyText[] | undefined {
  return v.kind === 'list' ? each(v.items, (i) => ('text' in i ? i : undefined)) : undefined;
}

// Reads as the app's other dates do (viewer/docStatus.ts), made and formatted in the same zone, so the day is the
// one written wherever it's read.
function date(v: PropertyValue): { reads: string; written: PropertyText } | undefined {
  if (v.kind !== 'date') return undefined;
  const [year, month, day] = v.text.slice(0, 10).split('-').map(Number);
  const at = new Date(Date.UTC(year, month - 1, day));
  // No such day, as 2026-02-30.
  if (at.getUTCFullYear() !== year || at.getUTCDate() !== day) return undefined;
  return { reads: at.toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' }), written: v };
}

export function sharedRoles(properties: Property[]): SharedRoles {
  const updated = first(properties, KEYS.updated, date);
  const shown = updated ?? first(properties, KEYS.created, date);
  return {
    authors: first(properties, KEYS.author, names) ?? [],
    ...(shown && { date: { ...shown, updated: !!updated } }),
    tags: first(properties, KEYS.tags, tags) ?? [],
  };
}
