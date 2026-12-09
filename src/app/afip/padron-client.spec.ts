import { padronRI } from '../domain/afip/fixtures';
import { FakeTransport } from './fake-transport.spec-util';
import { PadronClient } from './padron-client';

describe('PadronClient', () => {
  it('returns the persona and targets padron-homo', async () => {
    const fake = new FakeTransport().reply(padronRI);
    const p = await new PadronClient(fake, 'homo').getPersona({ token: 't', sign: 's', expiresAt: '' }, '30712345671', '30712345671');
    expect(p.cuit).toBe('30712345671');
    expect(fake.requests[0].target).toBe('padron-homo');
  });
});
