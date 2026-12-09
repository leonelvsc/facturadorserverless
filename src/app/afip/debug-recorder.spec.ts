import { buildLoginCms } from '../domain/afip/wsaa-codec';
import { DebugRecorder } from './debug-recorder';
import { FakeTransport } from './fake-transport.spec-util';
import { AfipTransportError } from './transport';

const req = (operation = 'FEDummy', body = '<a>é</a>') => ({ target: 'wsfe-homo' as const, operation, soapAction: '', body });

describe('DebugRecorder', () => {
  it('records one exchange with status, duration and byte counts', async () => {
    const rec = new DebugRecorder();
    const t = rec.wrap(new FakeTransport().reply('<ok>ñ</ok>', 201), () => 'AFIP homologación');
    await t.send(req());
    const [x] = rec.exchanges();
    expect(rec.exchanges().length).toBe(1);
    expect(x.status).toBe(201);
    expect(x.durationMs).not.toBeNull();
    expect(x.bytesSent).toBe(new TextEncoder().encode('<a>é</a>').length);
    expect(x.bytesReceived).toBe(new TextEncoder().encode('<ok>ñ</ok>').length);
    expect(x.destination).toBe('AFIP homologación');
    expect(x.responseBody).toBe('<ok>ñ</ok>');
    expect(x.error).toBeNull();
    expect(x.cmsBase64).toBeNull();
    expect(x.simulated).toBe(false);
    expect(x.requestHeaders).toBeNull();
  });

  it('records the extra request headers (the relay signature), since they leave the browser too', async () => {
    const rec = new DebugRecorder();
    const headers = { 'X-Relay-Time': '1', 'X-Relay-Cert': 'AAAA', 'X-Relay-Signature': 'BBBB' };
    await rec.wrap(new FakeTransport().reply('<r/>'), () => 'relay').send({ ...req(), headers });
    expect(rec.exchanges()[0].requestHeaders).toEqual(headers);
  });

  it('tags exchanges with the simulator only when told so (anything else is treated as real)', async () => {
    const rec = new DebugRecorder();
    await rec.wrap(new FakeTransport().reply('<r/>'), () => 'AFIP simulado', { simulated: true }).send(req());
    await rec.wrap(new FakeTransport().reply('<r/>'), () => 'relay').send(req());
    expect(rec.exchanges().map((x) => x.simulated)).toEqual([true, false]);
  });

  it('records a failure and rethrows', async () => {
    const rec = new DebugRecorder();
    const t = rec.wrap(new FakeTransport().fail(new AfipTransportError('timeout', 'se agotó')), () => 'd');
    await expect(t.send(req())).rejects.toBeDefined();
    const [x] = rec.exchanges();
    expect(x.status).toBeNull();
    expect(x.error).toContain('se agotó');
  });

  it('keeps at most 200 exchanges, dropping the oldest, and clears', async () => {
    const rec = new DebugRecorder();
    const fake = new FakeTransport();
    for (let i = 0; i < 205; i++) fake.reply('<r/>');
    const t = rec.wrap(fake, () => 'd');
    for (let i = 0; i < 205; i++) await t.send(req(`op${i}`));
    expect(rec.exchanges().length).toBe(200);
    expect(rec.exchanges()[0].operation).toBe('op5');
    rec.clear();
    expect(rec.exchanges().length).toBe(0);
  });

  it('extracts cmsBase64 for loginCms', async () => {
    const rec = new DebugRecorder();
    const t = rec.wrap(new FakeTransport().reply('<r/>'), () => 'd');
    const call = buildLoginCms('QUJD');
    await t.send({ target: 'wsaa-homo', ...call });
    expect(rec.exchanges()[0].cmsBase64).toBe('QUJD');
  });
});
