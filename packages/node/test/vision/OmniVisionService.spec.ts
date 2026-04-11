import { expect } from 'chai';
import sinon from 'sinon';
import { OmniVisionService } from '../../src/vision/OmniVisionService';

describe('OmniVisionService', () => {
  let service: OmniVisionService;

  beforeEach(() => {
    service = new OmniVisionService();
  });

  afterEach(async () => {
    sinon.restore();
    await service.cleanup().catch(() => {});
  });

  describe('validateBuffer', () => {
    it('should throw on empty buffer', () => {
      expect(() => (service as any).validateBuffer(Buffer.alloc(0), 'test')).to.throw('empty');
    });

    it('should not throw on valid buffer', () => {
      const buf = Buffer.alloc(1000, 0xff);
      expect(() => (service as any).validateBuffer(buf, 'test')).to.not.throw();
    });
  });

  describe('parseHocr', () => {
    it('should parse word spans from hOCR', () => {
      const hocr = `<span class='ocr_word' title='bbox 10 20 100 40; x_wconf 85'>Hello</span>`;
      const words = (service as any).parseHocr(hocr);
      expect(words).to.have.length(1);
      expect(words[0].text).to.equal('Hello');
      expect(words[0].confidence).to.equal(85);
      expect(words[0].bbox.x0).to.equal(10);
    });

    it('should return empty array for empty input', () => {
      expect((service as any).parseHocr('')).to.deep.equal([]);
    });
  });

  describe('parseTsv', () => {
    it('should parse word-level entries from TSV', () => {
      const tsv = `level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
5\t1\t1\t1\t1\t1\t10\t20\t90\t20\t92\tHello`;
      const words = (service as any).parseTsv(tsv);
      expect(words).to.have.length(1);
      expect(words[0].text).to.equal('Hello');
      expect(words[0].confidence).to.equal(92);
    });

    it('should skip non-word level entries', () => {
      const tsv = `level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
3\t1\t1\t1\t0\t0\t0\t0\t100\t100\t0\t`;
      const words = (service as any).parseTsv(tsv);
      expect(words).to.have.length(0);
    });
  });

  describe('findByText', () => {
    it('should return empty array when no match found', async () => {
      sinon.stub(service as any, 'performOcr').resolves({
        text: 'Submit Cancel',
        words: [
          { text: 'Submit', confidence: 90, bbox: { x0: 10, y0: 10, x1: 100, y1: 30 } },
          { text: 'Cancel', confidence: 88, bbox: { x0: 200, y0: 10, x1: 300, y1: 30 } },
        ],
      });

      const mockDriver = {
        sessionId: 'test',
        getScreenshot: sinon.stub().resolves('ZmFrZWJhc2U2NA=='),
      };

      const results = await service.findByText(mockDriver, 'NonExistent');
      expect(results).to.be.an('array');
      expect(results).to.have.length(0);
    });
  });
});
