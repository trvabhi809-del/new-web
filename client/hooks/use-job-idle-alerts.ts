import { useEffect, useState } from "react";
import { subscribeToJobIdleAlerts, type JobIdleAlert } from "@/firebase";

export function useJobIdleAlerts(isAdmin: boolean, userId: string | null) {
  const [alerts, setAlerts] = useState<JobIdleAlert[]>([]);

  useEffect(() => {
    if (!userId) {
      setAlerts([]);
      return;
    }
    return subscribeToJobIdleAlerts(isAdmin, userId, setAlerts, () => setAlerts([]));
  }, [isAdmin, userId]);

  return alerts;
}
