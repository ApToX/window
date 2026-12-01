import { NotFoundException } from '@nestjs/common';
import { HashParamPipe } from './hash-param.pipe.js';

describe('HashParamPipe', () => {
  const pipe = new HashParamPipe();

  it('passes on a hash, lowercased', () => {
    expect(pipe.transform('A'.repeat(32))).toBe('a'.repeat(32));
  });

  it('passes on a hash of a non-standard length, which an older entry may have', () => {
    expect(pipe.transform('a'.repeat(33))).toBe('a'.repeat(33));
  });

  it.each(['not-a-hash', 'a'.repeat(31), 'g'.repeat(32)])(
    'answers 404 for %s, since a non-hash can never be on the list',
    (value) => {
      expect(() => pipe.transform(value)).toThrow(NotFoundException);
    },
  );

  it('does not echo the parameter back', () => {
    const value = `<script>${'x'.repeat(5000)}`;
    expect(() => pipe.transform(value)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('<script>') }),
    );
  });
});
