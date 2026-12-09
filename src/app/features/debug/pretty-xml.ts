const TOKEN = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<[^>]+>|[^<]+/g;

const isOpen = (t: string): boolean => /^<[^!?/]/.test(t) && !t.endsWith('/>');
const isClose = (t: string): boolean => t.startsWith('</');
const isText = (t: string): boolean => !t.startsWith('<') || t.startsWith('<![CDATA[');

/** 2-space indented XML; returns the input unchanged if it is not well-formed. */
export function prettyXml(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) return xml;

  const tokens = (xml.match(TOKEN) ?? []).filter((t) => t.trim() !== '').map((t) => (isText(t) && t.startsWith('<') ? t : t.trim()));
  const lines: string[] = [];
  let depth = 0;
  const pad = (): string => '  '.repeat(depth);

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isOpen(t)) {
      const next = tokens[i + 1];
      if (next !== undefined && isClose(next)) {
        lines.push(pad() + t + next);
        i += 1;
      } else if (next !== undefined && isText(next) && tokens[i + 2] !== undefined && isClose(tokens[i + 2])) {
        lines.push(pad() + t + next + tokens[i + 2]);
        i += 2;
      } else {
        lines.push(pad() + t);
        depth++;
      }
    } else if (isClose(t)) {
      depth = Math.max(0, depth - 1);
      lines.push(pad() + t);
    } else {
      lines.push(pad() + t);
    }
  }
  return lines.join('\n');
}
