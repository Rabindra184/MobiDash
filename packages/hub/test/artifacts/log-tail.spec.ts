import { expect } from 'chai';
import { cutAtLine } from '../../src/routers/v1-artifact.router';

describe('a device log read from its end (cutAtLine)', () => {
  it('keeps a log read from its start whole', () => {
    expect(cutAtLine(Buffer.from('a\nb\n'), 0)).to.deep.equal({ text: 'a\nb\n', from: 0 });
  });

  it('drops the partial first line of a tail and says where the text now starts', () => {
    const log = Buffer.from('first line\nsecond line\nthird\n');
    const from = 3; // mid-way through "first line"
    const cut = cutAtLine(log.subarray(from), from);
    expect(cut.text).to.equal('second line\nthird\n');
    expect(log.subarray(cut.from).toString('utf8')).to.equal(cut.text);
  });

  it('never starts on half a character', () => {
    const log = Buffer.from('ééé\nnext\n');
    const cut = cutAtLine(log.subarray(1), 1); // inside the first é
    expect(cut.text).to.equal('next\n');
    expect(cut.from).to.equal(Buffer.byteLength('ééé\n'));
  });

  it('keeps a tail with no newline at all, rather than showing nothing', () => {
    expect(cutAtLine(Buffer.from('one long line'), 10)).to.deep.equal({
      text: 'one long line',
      from: 10,
    });
  });
});
