import { saveArrivalPushSubscription } from "@/firebase";

export type ArrivalPushState = "unavailable" | "prompt" | "enabled" | "blocked";

const vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;

export function getArrivalPushState(): ArrivalPushState {
  if (!vapidPublicKey || !("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) return "unavailable";
  if (Notification.permission === "granted") return "enabled";
  if (Notification.permission === "denied") return "blocked";
  return "prompt";
}

function decodeVapidKey(base64Url: string) {
  const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), "=");
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

export async function enableArrivalPush(userId: string): Promise<ArrivalPushState> {
  if (getArrivalPushState() === "prompt") await Notification.requestPermission();
  const state = getArrivalPushState();
  if (state !== "enabled") return state;

  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return "unavailable";

  const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeVapidKey(vapidPublicKey),
  }));
  await saveArrivalPushSubscription(userId, subscription.toJSON());
  return "enabled";
}
