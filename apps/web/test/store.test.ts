import { describe, expect, it } from 'vitest';
import { createStore } from '@/lib/connection/store.ts';

describe('the store', () => {
  it('replaces its state and tells listeners, only when it changed', () => {
    const store = createStore({ count: 0 });
    let heard = 0;
    const unsubscribe = store.subscribe(() => heard++);
    const first = store.get();
    store.set(state => ({ count: state.count + 1 }));
    expect(store.get()).toEqual({ count: 1 });
    expect(first).toEqual({ count: 0 });
    store.set(state => state);
    expect(heard).toBe(1);
    unsubscribe();
    store.set(() => ({ count: 5 }));
    expect(heard).toBe(1);
    expect(store.get().count).toBe(5);
  });
});
