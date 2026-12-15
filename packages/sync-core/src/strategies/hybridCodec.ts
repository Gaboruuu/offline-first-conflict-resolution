/**
 * Compact encoding of a hybrid (S4) record, used for both the persisted state and the sync messages.
 *
 * The in-memory record keeps one HLC stamp per SIMPLE field and per CRITICAL version, but most of those stamps are
 * equal: a `create` writes every scalar field with the same stamp, and an edit of several fields in one session
 * often shares the writer. The encoding therefore stores each record's distinct stamps once, in a table `s`, and
 * every register refers to its stamp by index. Entry keys get one-letter codes, LWW registers and payments become
 * tuples. The encoding is a bijection on the records the strategy produces, so it changes sizes, not semantics.
 *
 *   { c: ctx, s: [stamp, ...], f: { <code>: <entry> } }
 *   SIMPLE    [value, stampIndex]
 *   CRITICAL  [[value, dot, stampIndex], ...]
 *   t:<tag>   [dot, ...]                 (unchanged)
 *   p:<id>    [date, amountCents]
 *   w         PN-counter                 (unchanged)
 *   x         tombstone context          (unchanged)
 */
import type { Json } from '../codec';
import type { Ctx, Dot } from '../crdt/causal';
import type { LwwRegister, Stamp } from '../crdt/lwwRegister';
import type { Version } from '../crdt/mvRegister';
import { FIELD_CLASS, type Payment, type ScalarFieldName } from '../model';

/** Entry keys of the in-memory record and their codes. Tags (`t:`) and payments (`p:`) keep their key. */
const CODES: Readonly<Record<string, string>> = {
  name: 'n',
  amountCents: 'a',
  currency: 'c',
  billingCycle: 'b',
  nextPaymentDate: 'd',
  category: 'g',
  isActive: 'i',
  notes: 'o',
  sharedWith: 'w',
  __deleted: 'x',
};
const KEYS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(CODES).map(([k, c]) => [c, k]));

export interface PlainRecord {
  ctx: Ctx;
  e: Record<string, unknown>;
}

export interface CompactRecord {
  c: Ctx;
  s: Stamp[];
  f: Record<string, Json>;
}

const classOf = (key: string) => FIELD_CLASS[key as ScalarFieldName];

function stampKey(s: Stamp): string {
  return `${s[0]}:${s[1]}:${s[2]}`;
}

export function encodeRecord(rec: PlainRecord): CompactRecord {
  const stamps: Stamp[] = [];
  const index = new Map<string, number>();
  const ref = (s: Stamp): number => {
    const k = stampKey(s);
    let i = index.get(k);
    if (i === undefined) {
      i = stamps.length;
      stamps.push(s);
      index.set(k, i);
    }
    return i;
  };
  const f: Record<string, Json> = {};
  // Sorted keys, so the stamp table, and with it the bytes, depend only on the record.
  for (const key of Object.keys(rec.e).sort()) {
    const entry = rec.e[key];
    const code = CODES[key] ?? key;
    if (classOf(key) === 'SIMPLE') {
      const r = entry as LwwRegister<Json>;
      f[code] = [r.v, ref(r.s)];
    } else if (classOf(key) === 'CRITICAL') {
      f[code] = (entry as Version<Json>[]).map((x) => [x.v, x.d as unknown as Json, ref(x.s)]);
    } else if (key.startsWith('p:')) {
      const p = entry as Omit<Payment, 'id'>;
      f[code] = [p.date, p.amountCents];
    } else {
      f[code] = entry as Json;
    }
  }
  return { c: rec.ctx, s: stamps, f };
}

export function decodeRecord(rec: CompactRecord): PlainRecord {
  const e: Record<string, unknown> = {};
  for (const [code, value] of Object.entries(rec.f)) {
    const key = KEYS[code] ?? code;
    if (classOf(key) === 'SIMPLE') {
      const [v, i] = value as [Json, number];
      e[key] = { v, s: rec.s[i]! };
    } else if (classOf(key) === 'CRITICAL') {
      e[key] = (value as [Json, Dot, number][]).map(([v, d, i]) => ({ v, d, s: rec.s[i]! }));
    } else if (key.startsWith('p:')) {
      const [date, amountCents] = value as [string, number];
      e[key] = { date, amountCents };
    } else {
      e[key] = value;
    }
  }
  return { ctx: rec.c, e };
}

/** True for a record in the compact form (states saved before the compact form have `ctx` and `e`). */
export function isCompact(rec: unknown): rec is CompactRecord {
  return typeof rec === 'object' && rec !== null && 'f' in rec;
}
