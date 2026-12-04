import { auth } from "@/firebase";
import type { FleetXFuelAnalytics, FleetXLiveData } from "@shared/api";

export async function getFleetXFuelAnalytics({ from, to }: { from: number; to: number }): Promise<FleetXFuelAnalytics> {
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in to view fuel analytics.");
  const token = await user.getIdToken();
  const endpoint = import.meta.env.VITE_FLEETX_FUEL_ANALYTICS_FUNCTION_URL
    || "https://us-central1-vasudevfleet-c84d6.cloudfunctions.net/getFleetXFuelAnalytics";
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ from: String(from), to: String(to) }).toString();
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) throw new Error(`FleetX fuel endpoint returned ${response.status} instead of JSON.`);
  const result = await response.json() as { success?: boolean; data?: FleetXFuelAnalytics; message?: string };
  if (!response.ok || !result.success || !result.data) throw new Error(result.message || "FleetX fuel analytics is unavailable.");
  return result.data;
}

export async function getFleetXLiveVehicles(feature?: "realtime" | "fuelGraph" | "vehicles"): Promise<FleetXLiveData> {
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in to view live vehicles.");
  const token = await user.getIdToken();
  const endpoint = import.meta.env.VITE_FLEETX_FUNCTION_URL
    || "https://us-central1-vasudevfleet-c84d6.cloudfunctions.net/getFleetXLiveVehicles";
  const url = new URL(endpoint);
  if (feature) url.searchParams.set("feature", feature);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error(`FleetX live endpoint returned ${response.status} instead of JSON.`);
  }
  const result = await response.json() as { success?: boolean; data?: FleetXLiveData; message?: string };
  if (!response.ok || !result.success || !result.data) throw new Error(result.message || "FleetX live data is unavailable.");
  return result.data;
}
