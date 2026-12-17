// The real process table of this OS (ps, or PowerShell on Windows).
import { describe, expect, it } from 'vitest';
import { createProcessTableReader } from '../../src/core/process-table';

describe('process table (real)', () => {
  it('lists this process with its parent and its command line', async () => {
    const table = await createProcessTableReader().read();
    expect(table).not.toBeNull();
    const self = table!.find((row) => row.pid === process.pid);
    expect(self).toBeDefined();
    expect(self!.ppid).toBe(process.ppid);
    expect(self!.commandLine.toLowerCase()).toContain('node');
  }, 20_000);
});
