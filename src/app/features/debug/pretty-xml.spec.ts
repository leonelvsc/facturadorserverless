import { prettyXml } from './pretty-xml';

describe('prettyXml', () => {
  it('indents with two spaces', () => {
    expect(prettyXml('<a><b>1</b></a>')).toBe('<a>\n  <b>1</b>\n</a>');
  });

  it('handles declarations, attributes, self-closing and empty elements', () => {
    const out = prettyXml('<?xml version="1.0"?><s:E xmlns:s="u"><s:B><x a="1"/><y></y><z>t</z></s:B></s:E>');
    expect(out).toBe('<?xml version="1.0"?>\n<s:E xmlns:s="u">\n  <s:B>\n    <x a="1"/>\n    <y></y>\n    <z>t</z>\n  </s:B>\n</s:E>');
  });

  it('returns the input unchanged when it cannot be parsed', () => {
    expect(prettyXml('<a><b></a>')).toBe('<a><b></a>');
    expect(prettyXml('not xml')).toBe('not xml');
  });
});
