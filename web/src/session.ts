// Only the current tab holds this credential. Never put it in a URL,
// browser storage, rendered errors or the event-stream query string.
let token: string | null = null;
let needsToken = false;
const listeners = new Set<() => void>();

export function subscribeToSession(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function authenticationRequired() {
  return needsToken;
}

function updateSession(next: string | null) {
  token = next;
  needsToken = !next;
  for (const listener of listeners) listener();
}

function fetchApi(path: string, init: RequestInit, credential: string | null) {
  if (!path.startsWith("/api/")) throw new Error("Expected an Infinite Arms API path.");
  const headers = new Headers(init.headers);
  if (credential) headers.set("Authorization", `Bearer ${credential}`);
  return fetch(path, { ...init, headers, mode: "same-origin", redirect: "error" });
}

export async function factoryFetch(path: string, init: RequestInit) {
  const credential = token;
  const response = await fetchApi(path, init, credential);
  // An older, unauthenticated request can finish after a successful login.
  if (response.status === 401 && token === credential && !needsToken) updateSession(null);
  return response;
}

export async function signIn(input: string) {
  const candidate = input.trim();
  if (!candidate || /\s/.test(candidate)) throw new Error("Enter the API token without spaces.");
  // Validate on a read, never replay a mutation after a challenge.
  const response = await fetchApi("/api/products", {}, candidate);
  await response.body?.cancel();
  if (response.status === 401) throw new Error("The API token was rejected.");
  if (!response.ok) throw new Error("Unable to verify the API token. Try again.");
  updateSession(candidate);
}
