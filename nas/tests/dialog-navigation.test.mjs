import test from 'node:test';
import assert from 'node:assert/strict';
import { watchBackdrop } from '../web/dialog-navigation.mjs';

function gestures() {
  const modal = new EventTarget();
  modal.getBoundingClientRect = () => ({left: 100, right: 380, top: 80, bottom: 460});
  let exits = 0;
  const clear = watchBackdrop(modal, () => exits++);
  const send = (type, opts = {}) => {
    const e = Object.assign(new Event(type, { cancelable: true }), {
      isPrimary: true, button: 0, pointerId: 11,
      detail: 1, clientX: 25, clientY: 200, ...opts
    });
    modal.dispatchEvent(e);
    return e.defaultPrevented;
  };
  return { clear, send, exits: () => exits };
}

test('Only a completed primary backdrop click dismisses the surface, exactly once', () => {
  const { send, exits } = gestures();
  send('pointerdown'); send('pointerup');
  assert.equal(exits(), 0);
  assert.equal(send('click'), true);
  assert.equal(send('click'), false);
  assert.equal(exits(), 1);
});

test('Dialog padding, keyboard activations, secondary clicks and multi-touch are not dismissals', () => {
  const { send, exits } = gestures();
  for (const opts of [{clientX:100}, {clientX:379}, {button:2}, {isPrimary:false}, {detail:0}]) {
    send('pointerdown', opts); send('pointerup', opts); send('click', opts);
  }
  assert.equal(exits(), 0);
});

test('Crossing the boundary, dragging out and back, and mixed pointer IDs never dismiss', () => {
  const { send, exits } = gestures();
  send('pointerdown', {clientX:200}); send('pointerup'); send('click');
  send('pointerdown'); send('pointerup', {clientX:200}); send('click');
  send('pointerdown'); send('pointermove', {clientX:50}); send('pointerup'); send('click');
  send('pointerdown'); send('pointerup', {pointerId:12}); send('click');
  assert.equal(exits(), 0);
});

test('A gesture is invalidated by scrolling, cancellation, context menus and page replacement', () => {
  const { send, exits, clear } = gestures();
  for (const event of ['wheel', 'scroll', 'pointercancel', 'dragstart', 'contextmenu']) {
    send('pointerdown'); send(event); send('pointerup'); send('click');
  }
  send('pointerdown'); send('pointerup'); clear(); send('click');
  assert.equal(exits(), 0);
});
