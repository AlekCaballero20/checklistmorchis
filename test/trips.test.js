import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTrip, reconcileEdits, sanitizeState, withDeletionTombstones } from '../src/state.core.js';

const original = {
  activeListId: 'home',
  lists: [{ id: 'home', name: 'Hogar', icon: '🏠' }, { id: 'work', name: 'Trabajo', icon: '🎹' }],
  items: [
    { id: '1', listId: 'home', text: 'Llaves', emoji: '', done: true },
    { id: '2', listId: 'home', text: 'Cascos', emoji: '', done: false },
    { id: '3', listId: 'work', text: 'llaves', emoji: '🔑', done: false }
  ],
  deleted: []
};

test('Un respaldo anterior conserva sus datos y marcas en la nueva versión', () => {
  assert.deepEqual(sanitizeState({ data: original }).state, original);
});

test('La salida combina nombres sin tocar las listas originales y el regreso conserva ubicaciones', () => {
  const source = structuredClone(original);
  const trip = makeTrip(source, ['home', 'work'], 'Paseo');
  assert.equal(trip.items.length, 2);
  assert.ok(trip.items.every(i => !i.done));
  assert.deepEqual(source, original);
  trip.items[0].place = 'Moto';
  trip.items[0].done = true;
  trip.items[1].skip = true;
  const saved = sanitizeState({ lists: [trip.list], items: trip.items }).state;
  const back = makeTrip(saved, [trip.list.id], 'Vuelta', true);
  assert.equal(back.items.length, 1);
  assert.equal(back.items[0].place, 'Moto');
  assert.equal(back.items[0].done, false);
  assert.notEqual(back.items[0].id, trip.items[0].id);
});

test('Una desmarca y otra marca simultáneas sobreviven aunque haya cambios de nombre', () => {
  const a = structuredClone(original);
  const b = structuredClone(original);
  a.items[0].done = false;
  a.items[1].text = 'Cascos moto';
  b.items[1].done = true;
  const merged = reconcileEdits(a, original, b);
  assert.equal(merged.items[0].done, false);
  assert.equal(merged.items[1].done, true);
  assert.equal(merged.items[1].text, 'Cascos moto');
});

test('Dos personas marcan una unidad cada una al mismo tiempo', () => {
  const base = structuredClone(original);
  base.items[1].shared = true;
  const a = structuredClone(base);
  const b = structuredClone(base);
  a.items[1].alek = true;
  b.items[1].cata = true;
  const result = reconcileEdits(a, base, b);
  assert.equal(result.items[1].done, true);
});

test('Un borrado remoto se respeta cuando se marca otro ítem', () => {
  const removed = withDeletionTombstones(original, { ...original, items: original.items.slice(1) });
  const remote = reconcileEdits(original, original, removed);
  const local = structuredClone(original);
  local.items[1].done = true;
  const result = reconcileEdits(remote, original, local);
  assert.deepEqual(result.items.map(i => i.id), ['2', '3']);
  assert.equal(result.items[0].done, true);
});
