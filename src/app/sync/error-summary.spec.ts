import { errorSummary } from './error-summary';

describe('errorSummary', () => {
  it("errorSummary keeps only an error's name and code, and gives typeof for a non-object", () => {
    expect(errorSummary(new TypeError('a secret row value'))).toEqual({ name: 'TypeError' });
    const database = Object.assign(new Error('duplicate key value (code)=(P-1)'), { code: '23505' });
    expect(errorSummary(database)).toEqual({ name: 'Error', code: '23505' });
    expect(errorSummary({ code: 'P0001', message: 'Facturador never deletes a product' })).toEqual({ name: 'Error', code: 'P0001' });
    expect(errorSummary('a string with a secret')).toEqual({ name: 'string' });
    expect(errorSummary(42)).toEqual({ name: 'number' });
    expect(errorSummary(undefined)).toEqual({ name: 'undefined' });
    expect(errorSummary(null)).toEqual({ name: 'object' });
    // Nothing of the message survives.
    expect(JSON.stringify([errorSummary(database), errorSummary(new TypeError('a secret row value'))])).not.toMatch(/secret|P-1|duplicate/);
  });
});
