// The call card's preview store (lib/call/preview.ts): it opens fresh, the mute buttons only flip while it is open,
// and End call closes it.
import { describe, expect, it } from 'vitest';
import { CallPreview } from '@/lib/call/preview.ts';

describe('the call preview', () => {
  it('opens unmuted, flips the mutes only while open, and closes on End call', () => {
    const call = new CallPreview();
    let changes = 0;
    call.subscribe(() => changes++);
    call.setMicMuted(true);
    expect(call.getSnapshot()).toEqual({ open: false, micMuted: false, speakerMuted: false });
    call.open();
    call.setMicMuted(true);
    call.setSpeakerMuted(true);
    expect(call.getSnapshot()).toEqual({ open: true, micMuted: true, speakerMuted: true });
    call.open();
    expect(call.getSnapshot().micMuted).toBe(true);
    call.hangUp();
    expect(call.getSnapshot()).toEqual({ open: false, micMuted: false, speakerMuted: false });
    call.open();
    expect(call.getSnapshot()).toEqual({ open: true, micMuted: false, speakerMuted: false });
    expect(changes).toBe(5);
  });
});
