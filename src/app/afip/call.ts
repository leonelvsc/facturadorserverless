import { tr } from '../core/i18n/tr';
import { AfipParseError, AfipSoapFault } from '../domain/afip/errors';
import { SoapCall } from '../domain/afip/xml';
import { AfipTarget, AfipTransport, AfipTransportError } from './transport';

/**
 * Sends a SOAP call and parses the body. Non-2xx bodies are parsed too, so SOAP faults surface as AfipSoapFault;
 * any other non-2xx answer (a proxy page, the relay's own timeout, even a well-formed body) is
 * AfipTransportError('bad_response'), and so is an AfipParseError. The issue protocol treats bad_response as an
 * unknown outcome and consults AFIP. Other errors of a 2xx answer pass through.
 */
export async function invoke<T>(
  transport: AfipTransport,
  target: AfipTarget,
  call: SoapCall,
  parse: (xml: string) => T,
): Promise<T> {
  const res = await transport.send({ target, operation: call.operation, soapAction: call.soapAction, body: call.body });
  const ok = res.status >= 200 && res.status < 300;
  let parsed: T;
  try {
    parsed = parse(res.body);
  } catch (e) {
    if (e instanceof AfipSoapFault) throw e;
    if (e instanceof AfipParseError || !ok) {
      throw new AfipTransportError('bad_response', tr('Respuesta inválida de AFIP (HTTP {0}): {1}', res.status, e instanceof Error ? e.message : String(e)));
    }
    throw e;
  }
  if (!ok) throw new AfipTransportError('bad_response', tr('Respuesta inválida de AFIP (HTTP {0}): no es un SOAP Fault.', res.status));
  return parsed;
}
