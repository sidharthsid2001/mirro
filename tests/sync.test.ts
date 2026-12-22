import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

function syncStep(source: Y.Doc, target: Y.Doc): void {
  const step1 = encoding.createEncoder();
  syncProtocol.writeSyncStep1(step1, source);

  const step2 = encoding.createEncoder();
  const d1 = decoding.createDecoder(encoding.toUint8Array(step1));
  syncProtocol.readSyncMessage(d1, step2, target, 'test-sync');

  if (encoding.length(step2) > 0) {
    const d2 = decoding.createDecoder(encoding.toUint8Array(step2));
    const reply = encoding.createEncoder();
    syncProtocol.readSyncMessage(d2, reply, source, 'test-sync');
  }
}

describe('Yjs synchronization & awareness protocol', () => {
  it('converges two Y.Doc instances after exchanging sync messages', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    docA.getMap('notes').set('n1', { id: 'n1', text: 'From A' });
    syncStep(docA, docB);
    syncStep(docB, docA);

    expect(docB.getMap('notes').get('n1')).toEqual({ id: 'n1', text: 'From A' });
  });

  it('merges concurrent edits made while offline without losing updates', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    docA.getMap('notes').set('a-note', { id: 'a-note', text: 'Offline A' });
    docB.getMap('notes').set('b-note', { id: 'b-note', text: 'Offline B' });

    syncStep(docA, docB);
    syncStep(docB, docA);

    expect(docA.getMap('notes').size).toBe(2);
    expect(docB.getMap('notes').size).toBe(2);
    expect(docA.getMap('notes').get('b-note')).toEqual({ id: 'b-note', text: 'Offline B' });
    expect(docB.getMap('notes').get('a-note')).toEqual({ id: 'a-note', text: 'Offline A' });
  });

  it('remains idempotent when the same update is delivered repeatedly', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    docA.getMap('notes').set('n1', { id: 'n1', text: 'Hello' });
    const update = Y.encodeStateAsUpdate(docA);

    Y.applyUpdate(docB, update);
    Y.applyUpdate(docB, update);
    Y.applyUpdate(docB, update);

    expect(docB.getMap('notes').size).toBe(1);
    expect(docB.getMap('notes').get('n1')).toEqual({ id: 'n1', text: 'Hello' });
  });

  it('propagates and removes ephemeral awareness states', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const awarenessA = new awarenessProtocol.Awareness(docA);
    const awarenessB = new awarenessProtocol.Awareness(docB);

    awarenessA.setLocalState({ user: { name: 'Alice', color: '#2563eb' } });
    const encoded = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [docA.clientID]);
    awarenessProtocol.applyAwarenessUpdate(awarenessB, encoded, 'remote');

    expect(awarenessB.getStates().get(docA.clientID)).toEqual({
      user: { name: 'Alice', color: '#2563eb' },
    });

    awarenessA.setLocalState(null);
    const removal = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [docA.clientID]);
    awarenessProtocol.applyAwarenessUpdate(awarenessB, removal, 'remote');

    expect(awarenessB.getStates().has(docA.clientID)).toBe(false);

    awarenessA.destroy();
    awarenessB.destroy();
  });
});
