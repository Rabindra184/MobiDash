import { createLogger } from '../logger';

const logger = createLogger('LocatorGenerator');

export class HealedLocatorGenerator {
  public generate(node: any): string[] {
    const candidates: string[] = [];
    const tagName = node.nodeName || node.tag;

    if (!tagName) return [];

    const attrs: Record<string, string> = {};
    if (node.attributes) {
      for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes[i];
        attrs[attr.name.toLowerCase()] = attr.value;
      }
    } else if (node.attrs) {
      Object.assign(attrs, node.attrs);
    }

    if (attrs['name']) {
      candidates.push(`//${tagName}[@name='${attrs['name']}']`);
      candidates.push(`//*[@name='${attrs['name']}']`);
    }
    if (attrs['label']) {
      candidates.push(`//${tagName}[@label='${attrs['label']}']`);
      candidates.push(`//*[@label='${attrs['label']}']`);
    }
    if (attrs['content-desc']) {
      candidates.push(`//*[contains(@content-desc, '${attrs['content-desc']}')]`);
      candidates.push(`//${tagName}[@content-desc='${attrs['content-desc']}']`);
    }
    if (attrs['resource-id']) {
      candidates.push(`//*[@resource-id='${attrs['resource-id']}']`);
    }
    if (attrs['value'] && attrs['value'].length > 1 && attrs['value'].length < 80) {
      candidates.push(`//${tagName}[@value='${attrs['value']}']`);
    }
    const textValue = attrs['text'];
    if (textValue && textValue.length > 2 && textValue.length < 50) {
      candidates.push(`//${tagName}[@text='${textValue}']`);
      candidates.push(`//*[contains(@text, '${textValue}')]`);
    }
    if (attrs['accessibility-id']) {
      candidates.push(`//${tagName}[@accessibility-id='${attrs['accessibility-id']}']`);
      candidates.push(`//*[@accessibility-id='${attrs['accessibility-id']}']`);
    }

    const parent = node.parentNode || node.parent;
    if (parent) {
      const parentTag = parent.nodeName || parent.tag;
      const parentResourceId =
        (parent.attributes && this.getAttr(parent, 'resource-id')) ||
        (parent.attrs && parent.attrs['resource-id']);
      const parentName =
        (parent.attributes && this.getAttr(parent, 'name')) ||
        (parent.attrs && parent.attrs['name']);

      if (parentResourceId) {
        candidates.push(`//*[@resource-id='${parentResourceId}']//${tagName}`);
      } else if (parentName && parentName.length < 80) {
        candidates.push(`//*[@name='${parentName}']//${tagName}`);
      } else if (parentTag && parentTag !== 'HTML' && parentTag !== 'BODY') {
        candidates.push(`//${parentTag}//${tagName}`);
      }
    }

    candidates.push(this.generateAbsoluteXpath(node));
    logger.debug(`Generated ${candidates.length} candidate locators for ${tagName}`);
    return [...new Set(candidates)].filter(Boolean);
  }

  private getAttr(node: any, name: string): string | null {
    if (!node.attributes) return null;
    for (let i = 0; i < node.attributes.length; i++) {
      if (node.attributes[i].name.toLowerCase() === name) return node.attributes[i].value;
    }
    return null;
  }

  private generateAbsoluteXpath(node: any): string {
    const parts: string[] = [];
    let current: any = node;
    while (current && current.nodeType === 1) {
      let index = 0;
      let sibling = current.previousSibling;
      while (sibling) {
        if (sibling.nodeType === 1 && sibling.nodeName === current.nodeName) {
          index++;
        }
        sibling = sibling.previousSibling;
      }
      const tag = current.nodeName || current.tag;
      if (tag.toLowerCase() !== 'html' && tag.toLowerCase() !== 'body') {
        const pathIndex = index > 0 ? `[${index + 1}]` : '';
        parts.unshift(`${tag}${pathIndex}`);
      }
      current = current.parentNode || current.parent;
    }
    return `/${parts.join('/')}`;
  }
}
