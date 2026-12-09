export const MASK = '•••• (oculto)';

const NAME = '(?:token|sign|Token|Sign)';
const PREFIX = '(?:[\\w.-]+:)?';
/** `<ar:Token>…</ar:Token>` as it appears in WSFE Auth and in a parsed loginTicketResponse. */
const PLAIN = new RegExp(`(<${PREFIX}${NAME}(?:\\s[^>]*)?>)[^<]*(</${PREFIX}${NAME}\\s*>)`, 'g');
/** The same elements inside the escaped loginTicketResponse that WSAA returns as text in loginCmsReturn. */
const ESCAPED = new RegExp(`(&lt;${PREFIX}${NAME}(?:\\s[^&]*)?&gt;)[^&]*(&lt;/${PREFIX}${NAME}\\s*&gt;)`, 'g');

/** Hides the access ticket credentials (token/sign) in a SOAP body, in both its parsed and escaped forms. */
export function maskCredentials(xml: string): string {
  return xml.replace(PLAIN, `$1${MASK}$2`).replace(ESCAPED, `$1${MASK}$2`);
}
