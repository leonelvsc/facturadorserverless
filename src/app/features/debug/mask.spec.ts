import { MASK, maskCredentials } from './mask';

describe('maskCredentials', () => {
  it('hides Token and Sign in a WSFE Auth', () => {
    const xml = '<ar:Auth><ar:Token>SECRETTOKEN</ar:Token><ar:Sign>SECRETSIGN</ar:Sign><ar:Cuit>30712345671</ar:Cuit></ar:Auth>';
    const out = maskCredentials(xml);
    expect(out).not.toContain('SECRETTOKEN');
    expect(out).not.toContain('SECRETSIGN');
    expect(out).toContain(`<ar:Token>${MASK}</ar:Token>`);
    expect(out).toContain('<ar:Cuit>30712345671</ar:Cuit>');
  });

  it('hides token and sign inside an escaped loginTicketResponse', () => {
    const xml =
      '<loginCmsReturn>&lt;?xml version="1.0"?&gt;&lt;loginTicketResponse&gt;&lt;credentials&gt;&lt;token&gt;SECRETTOKEN&lt;/token&gt;&lt;sign&gt;SECRETSIGN&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;</loginCmsReturn>';
    const out = maskCredentials(xml);
    expect(out).not.toContain('SECRETTOKEN');
    expect(out).not.toContain('SECRETSIGN');
    expect(out).toContain(`&lt;token&gt;${MASK}&lt;/token&gt;`);
    expect(out).toContain('&lt;/credentials&gt;');
  });

  it('hides token and sign in a parsed loginTicketResponse and leaves other text alone', () => {
    const out = maskCredentials('<credentials><token>A</token><sign>B</sign></credentials><service>wsfe</service>');
    expect(out).toBe(`<credentials><token>${MASK}</token><sign>${MASK}</sign></credentials><service>wsfe</service>`);
  });
});
