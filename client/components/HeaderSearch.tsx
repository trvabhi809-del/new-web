import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

type SearchableSection = { label: string; path?: string };

export type SearchableFeature = {
  label: string;
  path: string;
  description: string;
  sections: SearchableSection[];
};

export const SEARCHABLE_FEATURES: SearchableFeature[] = [
  { label: "Realtime", path: "/realtime", description: "Live view of vehicles on the map and in the list.", sections: [{ label: "Vehicle status filters" }] },
  { label: "Trips", path: "/trips", description: "Trip records and trip details.", sections: [{ label: "Create trip", path: "/trips/create" }] },
  { label: "Customers", path: "/customers", description: "Customer records.", sections: [] },
  { label: "Fuel Graph", path: "/fuel-graph", description: "Fuel level graphs for vehicles.", sections: [] },
  { label: "Audit Logs", path: "/audit-logs", description: "History of changes made in the app.", sections: [] },
  { label: "Enquiries", path: "/enquiries", description: "Customer enquiries and referral codes.", sections: [{ label: "New enquiry" }, { label: "Referral codes" }] },
  { label: "Vehicles", path: "/vehicles", description: "Fleet vehicle list.", sections: [] },
  { label: "Drivers", path: "/drivers", description: "Add drivers and assign them to vehicles.", sections: [{ label: "Add driver" }, { label: "Assignment history" }, { label: "Driver status" }] },
  { label: "Jobs", path: "/jobs", description: "Job records linked to vehicles.", sections: [] },
  { label: "Job Requests", path: "/job-requests", description: "Incoming job requests.", sections: [] },
  { label: "Job Applications", path: "/job-applications", description: "Candidate applications and resumes from the home page.", sections: [] },
  { label: "Issues", path: "/issues", description: "Issue tickets raised by the team.", sections: [{ label: "New issue ticket" }] },
  { label: "Users", path: "/users", description: "Fleet users and their menu access.", sections: [{ label: "Menu access" }] },
];

type ResultKind = "Feature" | "Section";

type SearchResult = {
  kind: ResultKind;
  label: string;
  parent?: string;
  description: string;
  featureLabel: string;
  path: string;
};

const FILTERS: { value: ResultKind | "All"; label: string }[] = [
  { value: "All", label: "All" },
  { value: "Feature", label: "Features" },
  { value: "Section", label: "Sections" },
];

export function HeaderSearch({ features, onOpenFeature }: { features: SearchableFeature[]; onOpenFeature: (label: string) => void }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ResultKind | "All">("All");

  const results = useMemo(() => {
    const entries: SearchResult[] = features.flatMap((feature) => [
      { kind: "Feature" as const, label: feature.label, description: feature.description, featureLabel: feature.label, path: feature.path },
      ...feature.sections.map((section) => ({
        kind: "Section" as const,
        label: section.label,
        parent: feature.label,
        description: `Inside ${feature.label}`,
        featureLabel: feature.label,
        path: section.path ?? feature.path,
      })),
    ]);
    const term = query.trim().toLowerCase();
    return entries.filter((entry) =>
      (filter === "All" || entry.kind === filter)
      && (!term || [entry.label, entry.parent, entry.description].some((value) => value?.toLowerCase().includes(term))),
    );
  }, [features, query, filter]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setQuery("");
      setFilter("All");
    }
  };

  const openResult = (result: SearchResult) => {
    setOpen(false);
    onOpenFeature(result.featureLabel);
    navigate(result.path);
  };

  return (
    <>
      <button type="button" className="icon-button global-search-trigger" title="Search" aria-label="Search menu" onClick={() => setOpen(true)}>
        <Search size={20} />
      </button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="top-[12%] max-w-xl translate-y-0 gap-0 overflow-hidden bg-white p-0">
          <DialogTitle className="sr-only">Search menu</DialogTitle>
          <div className="flex items-center gap-3 border-b px-4 py-3">
            <Search size={18} className="shrink-0 text-gray-500" aria-hidden="true" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search features, sections and pages"
              aria-label="Search features, sections and pages"
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            />
          </div>
          <div className="flex gap-2 border-b px-4 py-2">
            {FILTERS.map((item) => (
              <button
                key={item.value}
                type="button"
                onClick={() => setFilter(item.value)}
                className={`rounded-full px-3 py-1 text-sm ${filter === item.value ? "bg-[#176298] text-white" : "text-gray-600 hover:bg-gray-100"}`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <ul className="max-h-[60vh] overflow-y-auto py-1">
            {results.map((result) => (
              <li key={`${result.featureLabel}-${result.kind}-${result.label}`}>
                <button type="button" onClick={() => openResult(result)} className="flex w-full min-w-0 flex-col gap-0.5 px-4 py-2.5 text-left transition-colors hover:bg-blue-50">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{result.label}</span>
                    <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600">{result.kind}</span>
                  </span>
                  <span className="truncate text-xs text-gray-500">{result.description}</span>
                </button>
              </li>
            ))}
            {!results.length && <li className="px-4 py-6 text-center text-sm text-gray-500">No matches for “{query.trim()}”.</li>}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}
