import { auth } from "../config/firebase";

type ApiOptions = {
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
};

export async function apiRequest<T = any>(path: string, options: ApiOptions = {}): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in again.");
  const token = await user.getIdToken();
  const response = await fetch(`${import.meta.env.VITE_API_BASE_URL || ""}${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload as T;
}
