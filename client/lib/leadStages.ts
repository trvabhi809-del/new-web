import { useEffect, useState } from "react";
import { subscribeToLeadStageGroups, updateLeadStageGroups, type LeadStageGroupRecord } from "@/firebase";

export type LeadStageGroup = LeadStageGroupRecord;

export const DEFAULT_LEAD_STATUS = "New Enquiry";
const NEW_STAGE_COLOR = "#64748b";

export const LEAD_STAGE_GROUPS: LeadStageGroup[] = [
  { title: "Initial", stages: [{ label: DEFAULT_LEAD_STATUS, color: "#7c3aed" }] },
  {
    title: "Active",
    stages: [
      { label: "Pricing", color: "#db2777" },
      { label: "Order Confirmed", color: "#0f766e" },
      { label: "Standby Enquiries", color: "#2563eb" },
      { label: "Service Done Payment Due", color: "#7c2d12" },
      { label: "Payment Followup", color: "#eab308" },
      { label: "Business Enquiry", color: "#4b5d56" },
      { label: "Internal", color: "#4b5d56" },
      { label: "3rd Party Vehicles", color: "#2563eb" },
      { label: "Technician", color: "#4b5d56" },
      { label: "Drivers", color: "#4b5d56" },
    ],
  },
  {
    title: "Closed",
    stages: [
      { label: "Service Done Payment Clear", color: "#22c55e" },
      {
        label: "Lost",
        color: "#ef4444",
        reasons: ["No Need", "Unable to Connect", "Budget Issues", "Product does not fit need", "Lost to competitor", "Unknown Reason"],
      },
    ],
  },
];

export function findStageColor(groups: LeadStageGroup[], label: string) {
  return groups.flatMap((group) => group.stages).find((stage) => stage.label === label)?.color ?? "#2e3a42";
}

export function addStageToGroups(groups: LeadStageGroup[], rawLabel: string): LeadStageGroup[] {
  const label = rawLabel.trim();
  if (!label) throw new Error("Enter a status name.");
  const exists = groups.some((group) => group.stages.some((stage) => stage.label.toLowerCase() === label.toLowerCase()));
  if (exists) throw new Error("That status already exists.");
  return groups.map((group) => (group.title === "Active" ? { ...group, stages: [...group.stages, { label, color: NEW_STAGE_COLOR }] } : group));
}

export function removeStageFromGroups(groups: LeadStageGroup[], label: string): LeadStageGroup[] {
  if (label === DEFAULT_LEAD_STATUS) return groups;
  return groups.map((group) => ({ ...group, stages: group.stages.filter((stage) => stage.label !== label) }));
}

export function useLeadStageGroups() {
  const [groups, setGroups] = useState(LEAD_STAGE_GROUPS);
  useEffect(
    () =>
      subscribeToLeadStageGroups(
        (next) => setGroups(next ?? LEAD_STAGE_GROUPS),
        (error) => console.error("Could not load lead stages.", error),
      ),
    [],
  );
  return groups;
}

export function addLeadStage(label: string) {
  return updateLeadStageGroups((groups) => addStageToGroups(groups ?? LEAD_STAGE_GROUPS, label));
}

export function deleteLeadStage(label: string) {
  return updateLeadStageGroups((groups) => removeStageFromGroups(groups ?? LEAD_STAGE_GROUPS, label));
}
