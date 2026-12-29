// Kleiner API-Client. Session-Token und Spieler-Tokens liegen im localStorage.

const SESSION_KEY = 'wb_session';
const USER_KEY = 'wb_user';
const SIGN_IN_KEY = 'wb_signin_at';

export function getSession() {
  return localStorage.getItem(SESSION_KEY);
}

/** Das Konto zur aktuellen Sitzung, sonst null. */
export function getStoredUser() {
  try {
    const user = JSON.parse(localStorage.getItem(USER_KEY));
    if (typeof user.username !== 'string' || typeof user.displayName !== 'string') return null;
    // Ein anderer Tab schreibt Token und Konto nacheinander: dazwischen gehört das Konto zur alten Sitzung.
    // Tabs mit einer älteren App-Version speichern noch kein `session`.
    return !user.session || user.session === getSession() ? user : null;
  } catch {
    return null;
  }
}

/** Unveränderter Speicherstand, um Änderungen durch andere Tabs zu erkennen. */
export function storedUserRecord() {
  return localStorage.getItem(USER_KEY);
}

// Absendezeit der übernommenen Anmeldung, für alle Tabs. Eine Zeit in der Zukunft (Uhr verstellt) zählt nicht.
export function lastSignInAt() {
  const at = Number(localStorage.getItem(SIGN_IN_KEY));
  return at <= Date.now() + 1000 ? at : 0;
}

export function setLastSignInAt(at) {
  localStorage.setItem(SIGN_IN_KEY, String(at));
}

export function setSession(token, user) {
  if (token) {
    localStorage.setItem(SESSION_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify({ ...user, session: token }));
  } else {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(USER_KEY);
  }
}

export function playerTokenFor(code) {
  return localStorage.getItem(`wb_player_${code}`);
}

export function setPlayerToken(code, token) {
  localStorage.setItem(`wb_player_${code}`, token);
  sessionStorage.removeItem(`wb_join_${code}`);
}

/** Kennung des laufenden Beitritts in diesem Tab. Sie bleibt gleich, bis der Platz bestätigt ist. */
function joinIdFor(code) {
  const key = `wb_join_${code}`;
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem(key, id);
  }
  return id;
}

export function removePlayerToken(code) {
  localStorage.removeItem(`wb_player_${code}`);
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// status 0: Es kam keine vollständige Antwort. Ob der Server die Anfrage verarbeitet hat, ist offen.
const connectionError = () => new ApiError('Keine Verbindung zum Server.', 0);
const REQUEST_TIMEOUT = 10_000;

async function call(method, path, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  const session = getSession();
  if (session && !headers.Authorization) headers.Authorization = `Bearer ${session}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const res = await fetch(`/api${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    }).catch(() => { throw connectionError(); });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => {
      if (res.ok) throw connectionError();
      return {};
    });
    if (!res.ok) throw new ApiError(data.error || `Fehler ${res.status}`, res.status);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  register: (username, displayName, password) => call('POST', '/auth/register', { username, displayName, password }),
  login: (username, password) => call('POST', '/auth/login', { username, password }),
  logout: (token = getSession()) => call('POST', '/auth/logout', undefined, token ? { Authorization: `Bearer ${token}` } : {}),
  me: () => call('GET', '/auth/me'),
  updateProfile: (displayName) => call('PATCH', '/auth/me', { displayName }),
  changePassword: (oldPassword, newPassword) => call('POST', '/auth/password', { oldPassword, newPassword }),
  history: () => call('GET', '/history'),

  createGame: (mode, name, entry, hostPaper = false, { title, lowWins } = {}) =>
    call('POST', '/games', { mode, name, entry, hostPaper: !!hostPaper, title, lowWins }),
  joinGame: (code, name) => call('POST', `/games/${encodeURIComponent(code)}/join`, { name, joinId: joinIdFor(code) }),
  // Eine offene Spielansicht übergibt den Platz, mit dem sie geöffnet wurde.
  gameState: (code, since, token = playerTokenFor(code)) => {
    const query = since ? `?since=${since}` : '';
    return call('GET', `/games/${encodeURIComponent(code)}/state${query}`, undefined, token ? { 'X-Player-Token': token } : {});
  },
  gameAction: (code, action, token = playerTokenFor(code)) => {
    return call('POST', `/games/${encodeURIComponent(code)}/action`, action, token ? { 'X-Player-Token': token } : {});
  },
};
