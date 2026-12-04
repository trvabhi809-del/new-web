import { auth } from "@/firebase";
import type { VehicleNavigationData } from "@shared/api";

export async function getVehicleNavigationRoute(vehicleNumber: string): Promise<VehicleNavigationData> {
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in to navigate.");
  const token = await user.getIdToken();
  const endpoint = import.meta.env.VITE_VEHICLE_NAVIGATION_FUNCTION_URL
    || "https://us-central1-vasudevfleet-c84d6.cloudfunctions.net/getVehicleNavigationRoute";
  const url = new URL(endpoint);
  url.searchParams.set("vehicleNumber", vehicleNumber);
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) throw new Error(`Navigation endpoint returned ${response.status} instead of JSON.`);
  const result = await response.json() as { success?: boolean; data?: VehicleNavigationData; message?: string };
  if (!response.ok || !result.success || !result.data) throw new Error(result.message || "Vehicle navigation is unavailable.");
  return result.data;
}
