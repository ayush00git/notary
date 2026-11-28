// The shopper's sign-in and cart, kept in localStorage between visits.

export type Session = { userId: string; cart: string[] };

const KEY = 'store.session';

export function loadSession(): Session | null {
  const raw = localStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as Session) : null;
}

export function saveSession(session: Session): void {
  localStorage.setItem(KEY, JSON.stringify(session));
}

export function clearSession(): void {
  localStorage.removeItem(KEY);
}
