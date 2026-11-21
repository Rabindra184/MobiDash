import { expect } from 'chai';
import { randomToken, safeEqual, sha256Hex } from '../../src/auth/secrets';

describe('secrets', () => {
  it('safeEqual is true for equal strings', () => {
    expect(safeEqual('a', 'a')).to.equal(true);
  });

  it('safeEqual is false for different strings of the same length', () => {
    expect(safeEqual('a', 'b')).to.equal(false);
  });

  it('safeEqual is false, without throwing, for different lengths', () => {
    expect(safeEqual('a', 'ab')).to.equal(false);
    expect(safeEqual('', 'a')).to.equal(false);
  });

  it('randomToken defaults to 43 base64url characters', () => {
    const token = randomToken();
    expect(token).to.have.length(43);
    expect(token).to.match(/^[A-Za-z0-9_-]+$/);
    expect(randomToken()).to.not.equal(token);
  });

  it('randomToken honours the byte count', () => {
    expect(randomToken(8)).to.have.length(11);
  });

  it('sha256Hex matches the known vector', () => {
    expect(sha256Hex('x')).to.equal(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    );
  });
});
