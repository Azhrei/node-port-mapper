import { describe, expect, it } from 'vitest';
import {
  MAX_XML_DEPTH,
  childNamed,
  childText,
  childrenNamed,
  parseXml,
} from '../src/protocols/upnp/xml.js';

describe('parseXml', () => {
  it('parses nested elements, attributes, and text with local names', () => {
    const root = parseXml(
      '<?xml version="1.0"?>\n<a:root xmlns:a="urn:x" id="1" a:kind=\'k\'><a:item>one</a:item><item>two</item></a:root>\n',
    );

    expect(root.name).toBe('root');
    expect(root.attributes).toEqual({ id: '1', kind: 'k' });
    expect(root.children.map((child) => child.text)).toEqual(['one', 'two']);
  });

  it('does not keep namespace declarations as attributes', () => {
    expect(parseXml('<r xmlns="urn:x" xmlns:p="urn:y"/>').attributes).toEqual({});
  });

  it('decodes the predefined entities and numeric references in text and attributes', () => {
    const root = parseXml('<r v="a&amp;b&quot;">&lt;&gt;&apos;&#65;&#x42;&#x1F600;</r>');

    expect(root.attributes['v']).toBe('a&b"');
    expect(root.text).toBe("<>'AB😀");
  });

  it('reads CDATA as is', () => {
    expect(parseXml('<r>a<![CDATA[<b> & </b>]]>c</r>').text).toBe('a<b> & </b>c');
  });

  it('skips comments and processing instructions', () => {
    const root = parseXml(
      '<?xml version="1.0"?><!-- hi --><r><?pi data?><!-- x --><c/></r><!-- end -->',
    );

    expect(root.children.map((child) => child.name)).toEqual(['c']);
  });

  it('accepts a byte order mark, self-closing roots, and whitespace around the root', () => {
    expect(parseXml('﻿  <r/>  ').name).toBe('r');
  });

  it('accepts nesting up to the limit and rejects deeper', () => {
    const nest = (depth: number): string => '<a>'.repeat(depth) + '</a>'.repeat(depth);

    expect(() => parseXml(nest(MAX_XML_DEPTH))).not.toThrow();
    expect(() => parseXml(nest(MAX_XML_DEPTH + 1))).toThrow(/deeper/);
  });

  it.each([
    ['a DOCTYPE', '<!DOCTYPE r><r/>'],
    ['an entity declaration', '<!DOCTYPE r [<!ENTITY x "y">]><r>&x;</r>'],
    ['an unknown entity', '<r>&nbsp;</r>'],
    ['a bad character reference', '<r>&#xD800;</r>'],
    ['an out of range reference', '<r>&#1114112;</r>'],
    ['mismatched tags', '<a><b></a></b>'],
    ['an unterminated element', '<a><b></b>'],
    ['an unterminated comment', '<r><!-- x</r>'],
    ['an unterminated CDATA', '<r><![CDATA[x</r>'],
    ['CDATA outside the root', '<![CDATA[x]]><r/>'],
    ['an unterminated processing instruction', '<r><?x</r>'],
    ['an unterminated end tag', '<r></r'],
    ['text outside the root', 'hello<r/>'],
    ['text after the root', '<r/>tail'],
    ['two roots', '<a/><b/>'],
    ['no root', '<?xml version="1.0"?>'],
    ['an empty document', ''],
    ['an unquoted attribute', '<r a=1/>'],
    ['an attribute without a value', '<r a/>'],
    ['an unterminated attribute', '<r a="1/>'],
    ['a malformed tag', '<1r/>'],
    ['a tag that never ends', '<r a="1"'],
    ['an end tag with nothing open', '</r>'],
  ])('rejects %s', (_name, xml) => {
    expect(() => parseXml(xml)).toThrow(expect.objectContaining({ code: 'INVALID_RESPONSE' }));
  });
});

describe('element helpers', () => {
  const root = parseXml('<r><a>1</a><b> two </b><a>3</a></r>');

  it('finds children by local name', () => {
    expect(childrenNamed(root, 'a').map((element) => element.text)).toEqual(['1', '3']);
    expect(childNamed(root, 'b')?.text).toBe(' two ');
    expect(childNamed(root, 'zzz')).toBeUndefined();
  });

  it('reads trimmed child text', () => {
    expect(childText(root, 'b')).toBe('two');
    expect(childText(root, 'zzz')).toBeUndefined();
  });
});
