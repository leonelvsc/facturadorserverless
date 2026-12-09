const AR_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' });

/** The local date in Argentina as yyyy-mm-dd, whatever the device's time zone. */
export function todayArgentina(now: Date = new Date()): string {
  return AR_DAY.format(now);
}
