import Tesseract from 'tesseract.js';
import { createLogger, ScopedLogger } from '../logger';
import {
  HealedElement,
  HealingContext,
  HealingProvider,
  HealingTier,
} from './FuzzyXmlHealingProvider';

export class OcrHealingProvider implements HealingProvider {
  name = 'OCR Text Provider';
  tier: HealingTier = HealingTier.TIER_3_LOCAL_OCR;
  private logger: ScopedLogger = createLogger('OcrHealing');

  async heal(context: HealingContext): Promise<HealedElement | null> {
    if (!context.screenshotBase64) {
      this.logger.debug('No screenshot available for OCR matching');
      return null;
    }

    try {
      const soughtText = this.extractTextHint(context.selector);
      if (!soughtText) return null;

      this.logger.info(`Attempting OCR search for text: "${soughtText}"`);

      const buffer = Buffer.from(context.screenshotBase64, 'base64');
      const result: any = await Tesseract.recognize(buffer, 'eng');
      const { words } = result.data;

      const bestWord = words
        ? words.find(
            (w: any) =>
              w.text.toLowerCase().includes(soughtText.toLowerCase()) ||
              soughtText.toLowerCase().includes(w.text.toLowerCase()),
          )
        : null;

      if (bestWord) {
        this.logger.info(
          `OCR found text "${bestWord.text}" at ${JSON.stringify(bestWord.bbox)}`,
        );

        try {
          const element = await context.driver
            .findElement(
              '-ios predicate string',
              `label CONTAINS[c] "${bestWord.text.replace(/"/g, '\\"')}"`,
            )
            .catch(() => null);

          if (element) {
            const elementId = element.ELEMENT || element['element-6066-11e4-a52e-4f735466cecf'];
            if (elementId) {
              this.logger.info('OCR resolved to real element via predicate search');
              return {
                id: elementId,
                tier: this.tier,
                confidence: bestWord.confidence / 100,
                originalSelector: context.selector,
                recommendedSelector: `ocr:text="${bestWord.text}"`,
                message: `Found text "${bestWord.text}" via local OCR (${bestWord.confidence.toFixed(0)}% confidence)`,
                rect: {
                  x: bestWord.bbox.x0,
                  y: bestWord.bbox.y0,
                  width: bestWord.bbox.x1 - bestWord.bbox.x0,
                  height: bestWord.bbox.y1 - bestWord.bbox.y0,
                },
              };
            }
          }
        } catch (predErr: any) {
          this.logger.debug(`Predicate search failed: ${predErr.message}`);
        }

        return {
          id: `healed_ocr_${Date.now()}`,
          tier: this.tier,
          confidence: bestWord.confidence / 100,
          originalSelector: context.selector,
          recommendedSelector: `ocr:text="${bestWord.text}"`,
          message: `Found text "${bestWord.text}" via local OCR (${bestWord.confidence.toFixed(0)}% confidence)`,
          rect: {
            x: bestWord.bbox.x0,
            y: bestWord.bbox.y0,
            width: bestWord.bbox.x1 - bestWord.bbox.x0,
            height: bestWord.bbox.y1 - bestWord.bbox.y0,
          },
        };
      }
    } catch (err: any) {
      this.logger.error(`Error during OCR healing: ${err.message}`);
    }

    return null;
  }

  private extractTextHint(selector: string): string | null {
    const textMatch =
      selector.match(/text=['"]([^'"]+)['"]/i) ||
      selector.match(/content-desc=['"]([^'"]+)['"]/i) ||
      selector.match(/label=['"]([^'"]+)['"]/i) ||
      selector.match(/name=['"]([^'"]+)['"]/i);

    if (textMatch) return textMatch[1];

    const parts = selector.split(/[\/@\[\]='"]/);
    const lastWord = parts.reverse().find((p) => p.length > 3);
    return lastWord || null;
  }
}
