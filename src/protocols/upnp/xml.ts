import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';

/** One element. Names are local names, so namespace prefixes never matter. */
export interface XmlElement {
  readonly name: string;
  /** Attributes by local name. Namespace declarations are left out. */
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  /** The text directly inside this element, with entities decoded. Not trimmed. */
  readonly text: string;
}

export const MAX_XML_DEPTH = 32;

const NAME = /^[A-Za-z_:][-A-Za-z0-9_.:]*/;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function bad(message: string): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.INVALID_RESPONSE, `invalid XML: ${message}`);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);/g, (_match, body: string) => {
    if (body.startsWith('#')) {
      const code = body.startsWith('#x')
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (
        !Number.isInteger(code) ||
        code < 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        throw bad(`character reference &${body}; is not a valid character`);
      }
      return String.fromCodePoint(code);
    }
    const value = ENTITIES[body];
    if (value === undefined) {
      throw bad(`unknown entity &${body};`);
    }
    return value;
  });
}

function localName(name: string): string {
  const colon = name.lastIndexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

interface Builder {
  readonly name: string;
  readonly rawName: string;
  readonly attributes: Record<string, string>;
  readonly children: XmlElement[];
  text: string;
}

function finish(builder: Builder): XmlElement {
  return {
    name: builder.name,
    attributes: builder.attributes,
    children: builder.children,
    text: builder.text,
  };
}

/**
 * Parses the small subset of XML that UPnP uses. It is deliberately strict: a DOCTYPE or any
 * entity declaration is rejected, which removes entity expansion attacks, nesting is limited
 * to {@link MAX_XML_DEPTH}, and anything malformed throws `INVALID_RESPONSE`. Comments and
 * processing instructions are skipped, CDATA is supported, and only the five predefined
 * entities and numeric references are decoded. It is not a general XML parser.
 */
export function parseXml(source: string): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const stack: Builder[] = [];
  let root: XmlElement | undefined;
  let index = 0;

  const addText = (raw: string): void => {
    const top = stack.at(-1);
    if (top === undefined) {
      if (raw.trim() !== '') {
        throw bad('text outside the root element');
      }
      return;
    }
    top.text += decodeEntities(raw);
  };

  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open === -1) {
      addText(text.slice(index));
      break;
    }
    addText(text.slice(index, open));

    if (text.startsWith('<!--', open)) {
      const end = text.indexOf('-->', open + 4);
      if (end === -1) {
        throw bad('unterminated comment');
      }
      index = end + 3;
    } else if (text.startsWith('<![CDATA[', open)) {
      const end = text.indexOf(']]>', open + 9);
      const top = stack.at(-1);
      if (end === -1 || top === undefined) {
        throw bad('misplaced or unterminated CDATA');
      }
      top.text += text.slice(open + 9, end);
      index = end + 3;
    } else if (text.startsWith('<!', open)) {
      throw bad('DOCTYPE and entity declarations are not allowed');
    } else if (text.startsWith('<?', open)) {
      const end = text.indexOf('?>', open + 2);
      if (end === -1) {
        throw bad('unterminated processing instruction');
      }
      index = end + 2;
    } else if (text.startsWith('</', open)) {
      const end = text.indexOf('>', open + 2);
      if (end === -1) {
        throw bad('unterminated end tag');
      }
      const name = text.slice(open + 2, end).trim();
      const top = stack.pop();
      if (top?.rawName !== name) {
        throw bad(`unexpected end tag </${name}>`);
      }
      const element = finish(top);
      const parent = stack.at(-1);
      if (parent === undefined) {
        root = element;
      } else {
        parent.children.push(element);
      }
      index = end + 1;
    } else {
      if (stack.length === 0 && root !== undefined) {
        throw bad('more than one root element');
      }
      index = readStartTag(text, open, stack, (element) => {
        root = element;
      });
    }
  }

  if (stack.length > 0) {
    throw bad(`unterminated element <${stack.at(-1)?.rawName ?? ''}>`);
  }
  if (root === undefined) {
    throw bad('no root element');
  }
  return root;
}

/** Reads `<name attr="v" ...>` or `<name .../>`, pushes it, and returns the next index. */
function readStartTag(
  text: string,
  open: number,
  stack: Builder[],
  onRoot: (element: XmlElement) => void,
): number {
  let index = open + 1;
  const nameMatch = NAME.exec(text.slice(index));
  if (nameMatch === null) {
    throw bad('malformed tag');
  }
  const rawName = nameMatch[0];
  index += rawName.length;

  const attributes: Record<string, string> = {};
  for (;;) {
    while (/\s/.test(text.charAt(index))) {
      index += 1;
    }
    const next = text.charAt(index);
    if (next === '>' || next === '/') {
      break;
    }
    const attribute = NAME.exec(text.slice(index));
    if (attribute === null) {
      throw bad(`malformed attribute in <${rawName}>`);
    }
    index += attribute[0].length;
    while (/\s/.test(text.charAt(index))) {
      index += 1;
    }
    if (text.charAt(index) !== '=') {
      throw bad(`attribute ${attribute[0]} has no value`);
    }
    index += 1;
    while (/\s/.test(text.charAt(index))) {
      index += 1;
    }
    const quote = text.charAt(index);
    if (quote !== '"' && quote !== "'") {
      throw bad(`attribute ${attribute[0]} is not quoted`);
    }
    const close = text.indexOf(quote, index + 1);
    if (close === -1) {
      throw bad('unterminated attribute value');
    }
    const value = decodeEntities(text.slice(index + 1, close));
    index = close + 1;
    const isNamespaceDeclaration = attribute[0] === 'xmlns' || attribute[0].startsWith('xmlns:');
    if (!isNamespaceDeclaration) {
      attributes[localName(attribute[0])] = value;
    }
  }

  const selfClosing = text.charAt(index) === '/';
  if (selfClosing) {
    index += 1;
  }
  if (text.charAt(index) !== '>') {
    throw bad(`malformed tag <${rawName}>`);
  }
  index += 1;

  const builder: Builder = {
    name: localName(rawName),
    rawName,
    attributes,
    children: [],
    text: '',
  };
  if (selfClosing) {
    const element = finish(builder);
    const parent = stack.at(-1);
    if (parent === undefined) {
      onRoot(element);
    } else {
      parent.children.push(element);
    }
    return index;
  }
  if (stack.length >= MAX_XML_DEPTH) {
    throw bad(`nesting is deeper than ${String(MAX_XML_DEPTH)} levels`);
  }
  stack.push(builder);
  return index;
}

/** The direct children with this local name. */
export function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((child) => child.name === name);
}

/** The first direct child with this local name. */
export function childNamed(element: XmlElement, name: string): XmlElement | undefined {
  return element.children.find((child) => child.name === name);
}

/** The trimmed text of the first direct child with this name, or `undefined`. */
export function childText(element: XmlElement, name: string): string | undefined {
  const child = childNamed(element, name);
  return child === undefined ? undefined : child.text.trim();
}
