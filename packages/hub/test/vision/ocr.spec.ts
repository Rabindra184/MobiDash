import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import {
  OCR_DATA_DIR,
  OCR_MAX_WAITING,
  TesseractOcr,
  wordsFromHocr,
  wordsFromTsv,
} from '../../src/vision/ocr';
import { findText } from '../../src/vision/ocrTextMatch';

/** A white screen with dark text on it, as a phone's button would be. */
async function screenWith(text: string): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200">
    <rect width="100%" height="100%" fill="white"/>
    <text x="60" y="120" font-family="Helvetica, Arial, sans-serif" font-size="48" fill="#111">${text}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe('Local OCR (ADR-0041)', function () {
  this.timeout(60_000);
  let ocr: TesseractOcr;

  before(() => {
    ocr = new TesseractOcr();
  });
  after(() => ocr.close());

  it('reads text off a screenshot with the shipped language data, downloading nothing', async () => {
    const { words } = await ocr.read(await screenWith('Sign in to Food'));
    const [match] = findText(words, 'sign in');
    expect(match, JSON.stringify(words)).to.not.equal(undefined);
    expect(match.text).to.equal('Sign in');
    expect(match.confidence).to.be.greaterThan(60);
    // Boxes are in the screenshot's pixels: the text starts near x = 60.
    expect(match.x0).to.be.within(50, 80);
    // tesseract.js caches nothing: no eng.traineddata appears where the Hub runs.
    expect(fs.existsSync(path.join(process.cwd(), 'eng.traineddata'))).to.equal(false);
  });

  it('refuses language data that is not the shipped file, before a worker starts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-ocr-'));
    fs.writeFileSync(path.join(dir, 'eng.traineddata.gz'), 'not the model');
    const broken = new TesseractOcr(dir);
    try {
      await broken.read(await screenWith('x'));
      expect.fail('expected the read to fail');
    } catch (err) {
      expect((err as Error).message).to.match(/language data is damaged/);
    } finally {
      await broken.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(fs.existsSync(path.join(OCR_DATA_DIR, 'eng.traineddata.gz'))).to.equal(true);
  });

  it("parses Tesseract's hOCR and TSV words", () => {
    expect(
      wordsFromHocr(
        "<span class='ocrx_word' id='w1' title='bbox 10 20 50 40; x_wconf 91'>Fish &amp; Chips</span>",
      ),
    ).to.deep.equal([{ x0: 10, y0: 20, x1: 50, y1: 40, text: 'Fish & Chips', confidence: 91 }]);
    const tsv =
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n' +
      '5\t1\t1\t1\t1\t1\t10\t20\t40\t20\t88.5\tTaco\n' +
      '5\t1\t1\t1\t1\t2\t60\t20\t40\t20\t-1\t\n';
    expect(wordsFromTsv(tsv)).to.deep.equal([
      { x0: 10, y0: 20, x1: 50, y1: 40, text: 'Taco', confidence: 88.5 },
    ]);
  });

  it('keeps at most OCR_MAX_WAITING reads queued, and drops one its caller gave up on', async () => {
    const reader = new TesseractOcr();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran = 0;
    (reader as any).readNow = async () => {
      ran++;
      await gate;
      return { text: '', words: [] };
    };
    const png = Buffer.from('x');
    const giveUp = new AbortController();
    const reads = [reader.read(png), reader.read(png, { signal: giveUp.signal })];
    for (let i = 2; i < OCR_MAX_WAITING; i++) reads.push(reader.read(png));
    expect(reader.waiting).to.equal(OCR_MAX_WAITING);
    const refused = await reader.read(png).catch((e) => e);
    expect(refused.message).to.contain('busy');
    giveUp.abort();
    release();
    const settled = await Promise.allSettled(reads);
    expect(settled[1].status).to.equal('rejected');
    expect(settled.filter((r) => r.status === 'fulfilled')).to.have.length(OCR_MAX_WAITING - 1);
    expect(ran).to.equal(OCR_MAX_WAITING - 1);
    expect(reader.waiting).to.equal(0);
  });
});
