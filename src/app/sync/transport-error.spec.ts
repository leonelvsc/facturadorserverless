import { CONFLICT, HISTORY_EXPIRED, NOT_FOUND, RATE_LIMITED, ROOM_NOT_FOUND } from './transport-error';

describe('transport-error copy', () => {
  it('says what happened in plain Spanish, without promising a time or naming what the route cannot know', () => {
    expect(HISTORY_EXPIRED).toBe('Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización.');
    expect(RATE_LIMITED).toBe('El servidor de sincronización recibió demasiados pedidos seguidos. La sincronización se vuelve a intentar sola.');
    expect(CONFLICT).toBe('El emparejamiento está en uso en otra caja o ya no admite más mensajes. Probá emparejar de nuevo en unos minutos.');
    expect(NOT_FOUND).toBe('El servidor de sincronización respondió que no encontró lo pedido (error 404).');
    expect(ROOM_NOT_FOUND).toBe('No hay un emparejamiento abierto con este código de vinculación.');
    // The retry is the cycle's own, whenever it runs: no promised delay.
    expect(RATE_LIMITED).not.toMatch(/minuto|segundo/);
    // 409 is a room another box holds (room_taken) or a full room (room_full): one sentence fits both.
    expect(CONFLICT).not.toContain('ocupado con otro');
    // A 404 on the mailbox or signals route is not a room that expired or closed.
    expect(NOT_FOUND).not.toMatch(/vencid|cerrad|emparejamiento/);
    for (const m of [RATE_LIMITED, CONFLICT, NOT_FOUND, ROOM_NOT_FOUND]) {
      expect(m).toMatch(/^[A-ZÁÉÍÓÚ][^A-ZÁÉÍÓÚ]*(?:\. [A-ZÁÉÍÓÚ][^A-ZÁÉÍÓÚ]*)*\.$/);
      expect(m).not.toContain('→');
    }
  });
});
