import { describe, expect, it } from 'vitest';
import { LineDecoder, MAX_LINE, encode } from './protocol';

describe('host protocol', () => {
  it('decoder joins split chunks into whole messages', () => {
    const d = new LineDecoder();
    const line = encode({ id: 1, op: 'ping' });
    expect(d.push(line.slice(0, 5))).toEqual([]);
    expect(d.push(line.slice(5) + encode({ id: 2, op: 'snapshot' }))).toEqual([{ id: 1, op: 'ping' }, { id: 2, op: 'snapshot' }]);
  });

  it('decoder drops an invalid line and keeps going', () => {
    const d = new LineDecoder();
    expect(d.push('{nope\n' + encode({ id: 3 }))).toEqual([{ id: 3 }]);
  });

  it('decoder drops a line longer than MAX_LINE', () => {
    const d = new LineDecoder();
    const big = 'x'.repeat(MAX_LINE + 10);
    expect(d.push(big)).toEqual([]);
    expect(d.push('more\n' + encode({ id: 4 }))).toEqual([{ id: 4 }]);
  });
});
