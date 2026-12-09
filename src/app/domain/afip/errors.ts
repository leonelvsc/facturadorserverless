export interface AfipMessage {
  code: number;
  msg: string;
}

export class AfipSoapFault extends Error {
  constructor(
    readonly faultCode: string,
    readonly faultString: string,
  ) {
    super(`${faultCode}: ${faultString}`);
    this.name = 'AfipSoapFault';
  }
}

export class AfipServiceError extends Error {
  constructor(readonly errors: AfipMessage[]) {
    super(errors.map((e) => `${e.code}: ${e.msg}`).join('; ') || 'AFIP service error');
    this.name = 'AfipServiceError';
  }
}

export class AfipParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AfipParseError';
  }
}
