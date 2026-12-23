import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  applyLanBlock,
  bridgeName,
  type DockerRun,
  LAN_BLOCK_IMAGE,
  LM_STUDIO_PORT,
} from '../../scripts/lan-block.mjs';

describe('LAN block runner', () => {
  it('finds a network bridge by its option, else by its id', () => {
    expect(bridgeName('2a9e129b67b5d624591d63b9a35983ad|<no value>\n')).toBe('br-2a9e129b67b5');
    expect(bridgeName('2a9e129b67b5d624591d63b9a35983ad|docker0')).toBe('docker0');
    expect(() => bridgeName('not an id|')).toThrow();
  });

  it('runs the script in the Docker host namespace with a pinned image and fails closed', async () => {
    const run = vi
      .fn<DockerRun>()
      .mockResolvedValueOnce({ code: 0, stdout: 'c076d925144ae51c82|<no value>\n', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: 'lan-block ok\n', stderr: '' });
    expect(await applyLanBlock(['p_browser-net'], run)).toEqual(['br-c076d925144a']);
    const args = run.mock.calls[1]![0];
    expect(args).toEqual(expect.arrayContaining(['--privileged', '--pid=host', LAN_BLOCK_IMAGE, 'br-c076d925144a']));
    expect(LAN_BLOCK_IMAGE).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(run.mock.calls[1]![1]).toContain('iptables -C DOCKER-USER');
    expect(run.mock.calls[1]![1]).not.toContain('\r');

    const missing = vi
      .fn<DockerRun>()
      .mockResolvedValueOnce({ code: 0, stdout: 'c076d925144ae51c82|\n', stderr: '' })
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'iptables: No chain/target/match by that name.' });
    await expect(applyLanBlock(['p_outside'], missing)).rejects.toThrow('lan-block.sh failed');
    const gone = vi.fn<DockerRun>().mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'not found' });
    await expect(applyLanBlock(['p_outside'], gone)).rejects.toThrow('not found');
  });

  it('keeps the LM Studio exception off unless a caller asks for it by name', async () => {
    const inspect = { code: 0, stdout: 'c076d925144ae51c82|<no value>\n', stderr: '' };
    const ok = { code: 0, stdout: 'lan-block ok\n', stderr: '' };
    const off = vi.fn<DockerRun>().mockResolvedValueOnce(inspect).mockResolvedValueOnce(ok);
    await applyLanBlock(['p_outside'], off);
    expect(off.mock.calls[1]![0]).not.toContain('--allow-lm-studio');
    expect(off.mock.calls[1]![0].slice(-1)).toEqual(['br-c076d925144a']);
    const on = vi.fn<DockerRun>().mockResolvedValueOnce(inspect).mockResolvedValueOnce(ok);
    await applyLanBlock(['p_outside'], on, { lmStudioOnDockerHost: true });
    expect(on.mock.calls[1]![0].slice(-2)).toEqual(['--allow-lm-studio', 'br-c076d925144a']);
    // The script holds the port itself; both sides name the same one.
    const script = readFileSync(new URL('../../scripts/lan-block.sh', import.meta.url), 'utf8');
    expect(script).toMatch(new RegExp(`^LM_STUDIO_PORT=${LM_STUDIO_PORT}$`, 'm'));
    expect(LM_STUDIO_PORT).toBe(1234);
  });

  it('drops private ranges and 0.0.0.0/8, where OrbStack puts the Docker host, and checks each one', () => {
    const script = readFileSync(new URL('../../scripts/lan-block.sh', import.meta.url), 'utf8');
    const nets = /^NETS="([^"]+)"$/m.exec(script)![1]!.split(' ');
    expect(nets).toEqual([
      '0.0.0.0/8',
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '169.254.0.0/16',
      '100.64.0.0/10',
    ]);
    // Added, then checked: both loops walk the same list.
    expect(script.match(/^for net in \$NETS; do$/gm)).toHaveLength(2);
  });
});
