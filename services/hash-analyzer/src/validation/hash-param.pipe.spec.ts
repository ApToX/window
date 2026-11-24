import { NotFoundException } from '@nestjs/common';
import { HashParamPipe } from './hash-param.pipe.js';

describe('HashParamPipe', () => {
  const pipe = new HashParamPipe();

  it('passes on a hash, lowercased', () => {
    expect(pipe.transform('A'.repeat(32))).toBe('a'.repeat(32));
  });

  it.each(['not-a-hash', 'a'.repeat(31), 'g'.repeat(32)])(
    'answers 404 for %s, since a non-hash can never be on the list',
    (value) => {
      expect(() => pipe.transform(value)).toThrow(NotFoundException);
    },
  );
});
