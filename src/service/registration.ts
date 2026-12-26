// Registries punctuate marks differently (FAA "N12345", TC "C-FABC", TKA "LY AYP"); uppercase and
// strip non-alphanumerics so the stored and queried keys meet.
//
// Its own module because the producer (feed.ts) and the service (handler.ts) must share one
// function: separate regex copies let a change to either silently miss every lookup. feed-row.ts is
// type-only and can't hold it.
export const registrationKey = (registration: string): string =>
  registration.toUpperCase().replace(/[^A-Z0-9]/g, '');

// What registrationKey can produce, bounding what a caller may send. Shared for the same reason.
export const REGISTRATION_KEY_RE = /^[A-Z0-9]{2,10}$/;
