import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import { FileText, Pencil, Plus, Trash2 } from "lucide-react";
import { acceptJobApplication, createJobOpening, deleteJobOpening, getCurrentUserProfile, getJobApplicationResumeUrl, getJobApplications, getJobOpenings, rejectJobApplication, updateJobOpening, type JobApplicationRecord, type JobOpeningRecord } from "@/firebase";
import { JOB_POSITIONS } from "@/components/JobApplicationSection";
import { toast } from "@/hooks/use-toast";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FleetLayout } from "./Index";

const OPENING_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

type JobApplicationsPageProps = { onSignOut: () => void };

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default function JobApplicationsPage({ onSignOut }: JobApplicationsPageProps) {
  const [isAdmin, setIsAdmin] = useState(false);
  const [applications, setApplications] = useState<JobApplicationRecord[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [openingId, setOpeningId] = useState("");
  const [actingId, setActingId] = useState("");
  const [mainTab, setMainTab] = useState<"posts" | "received">("posts");
  const [positionTab, setPositionTab] = useState("All");
  const [rejectTarget, setRejectTarget] = useState<JobApplicationRecord | null>(null);
  const [openings, setOpenings] = useState<JobOpeningRecord[]>([]);
  const [openingDraft, setOpeningDraft] = useState<{ opening?: JobOpeningRecord; position: string; description: string; imageFile: File | null; removeImage: boolean } | null>(null);
  const [draftImagePreview, setDraftImagePreview] = useState("");

  useEffect(() => {
    const file = openingDraft?.imageFile;
    if (!file) {
      setDraftImagePreview("");
      return;
    }
    const url = URL.createObjectURL(file);
    setDraftImagePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [openingDraft?.imageFile]);

  const draftPoster = openingDraft?.removeImage ? "" : openingDraft?.imageFile ? draftImagePreview : openingDraft?.opening?.imageUrl ?? "";
  const [savingOpening, setSavingOpening] = useState(false);
  const [deleteOpeningTarget, setDeleteOpeningTarget] = useState<JobOpeningRecord | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const profile = await getCurrentUserProfile();
        const admin = profile?.isAdmin === true || profile?.role === "admin";
        if (!active) return;
        setIsAdmin(admin);
        if (admin) {
          const [loadedApplications, loadedOpenings] = await Promise.all([getJobApplications(), getJobOpenings()]);
          if (!active) return;
          setApplications(loadedApplications);
          setOpenings(loadedOpenings);
        }
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : "Job applications could not be loaded.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, []);

  const positionCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const application of applications) counts[application.position] = (counts[application.position] ?? 0) + 1;
    return counts;
  }, [applications]);

  const visibleApplications = useMemo(() => {
    const query = search.trim().toLowerCase();
    return applications.filter((application) => (positionTab === "All" || application.position === positionTab) && (!query || [application.fullName, application.position, application.email, application.phone, application.city].some((value) => value.toLowerCase().includes(query))));
  }, [applications, search, positionTab]);

  async function handleOpenResume(application: JobApplicationRecord) {
    if (openingId) return;
    setOpeningId(application.id);
    const popup = window.open("", "_blank");
    try {
      const url = await getJobApplicationResumeUrl(application.resumePath);
      if (popup) {
        popup.opener = null;
        popup.location.href = url;
      }
    } catch (caught) {
      popup?.close();
      setError(caught instanceof Error ? caught.message : "Resume could not be opened.");
    } finally {
      setOpeningId("");
    }
  }

  async function handleAccept(application: JobApplicationRecord) {
    if (actingId) return;
    setActingId(application.id);
    try {
      await acceptJobApplication(application.id);
      setApplications((current) => current.map((item) => (item.id === application.id ? { ...item, status: "accepted" } : item)));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Application could not be accepted.");
    } finally {
      setActingId("");
    }
  }

  function handleOpeningImageChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > OPENING_IMAGE_MAX_BYTES) {
      event.target.value = "";
      toast({ title: "Poster not supported", description: "Please choose a JPEG, PNG or WebP image up to 5 MB." });
      return;
    }
    setOpeningDraft((draft) => draft && { ...draft, imageFile: file, removeImage: false });
  }

  async function handleSaveOpening() {
    if (!openingDraft || savingOpening) return;
    const input = { position: openingDraft.position, description: openingDraft.description.trim() };
    if (!input.position || !input.description) return;
    const draft = openingDraft;
    setSavingOpening(true);
    try {
      if (draft.opening) await updateJobOpening(draft.opening, input, draft.imageFile, draft.removeImage);
      else await createJobOpening(input, draft.imageFile);
      setOpenings(await getJobOpenings());
      setOpeningDraft(null);
      toast({ title: draft.opening ? "Opening updated" : "Opening published", description: `${input.position} is shown in the careers section.` });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Opening could not be saved.");
    } finally {
      setSavingOpening(false);
    }
  }

  async function handleDeleteOpening() {
    const target = deleteOpeningTarget;
    if (!target || savingOpening) return;
    setSavingOpening(true);
    try {
      await deleteJobOpening(target);
      setOpenings((current) => current.filter((item) => item.id !== target.id));
      setDeleteOpeningTarget(null);
      toast({ title: "Opening deleted", description: `${target.position} was removed from the careers section.` });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Opening could not be deleted.");
    } finally {
      setSavingOpening(false);
    }
  }

  async function handleConfirmReject() {
    const application = rejectTarget;
    if (!application || actingId) return;
    setActingId(application.id);
    try {
      await rejectJobApplication(application);
      setApplications((current) => current.filter((item) => item.id !== application.id));
      setRejectTarget(null);
      toast({ title: "Application rejected", description: `${application.fullName} can't reapply for 6 months.` });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Application could not be rejected.");
    } finally {
      setActingId("");
    }
  }

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Job Applications">
      <div className="enquiries-page trips-page">
        <div className="trips-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Job Applications</strong></div>
            <h1>Job Applications <span className="trips-count">({visibleApplications.length})</span></h1>
            <p>Applications and resumes submitted through the careers form on the home page.</p>
          </div>
        </div>
        {error && <div className="issues-feedback" role="status"><span>{error}</span></div>}
        {isAdmin && (
          <div className="job-application-tabs job-main-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mainTab === "posts"} className={`job-application-tab ${mainTab === "posts" ? "active" : ""}`} onClick={() => setMainTab("posts")}>Job Posts<span>{openings.length}</span></button>
            <button type="button" role="tab" aria-selected={mainTab === "received"} className={`job-application-tab ${mainTab === "received" ? "active" : ""}`} onClick={() => setMainTab("received")}>Received Applications<span>{applications.length}</span></button>
          </div>
        )}
        {isAdmin && mainTab === "posts" && (
          <section className="enquiries-list-card trips-card job-openings-card">
            <div className="job-openings-header">
              <div><strong>Job openings</strong><span>Published openings appear as cards in the careers section on the home page.</span></div>
              <button type="button" className="trips-primary-button" onClick={() => setOpeningDraft({ position: JOB_POSITIONS[0], description: "", imageFile: null, removeImage: false })}><Plus size={15} /> Add opening</button>
            </div>
            {openings.length ? (
              <div className="job-openings-grid">
                {openings.map((opening) => (
                  <article key={opening.id} className="job-opening-card">
                    {opening.imageUrl && <img className="job-opening-poster" src={opening.imageUrl} alt={`${opening.position} poster`} />}
                    <h3>{opening.position}</h3>
                    <p>{opening.description}</p>
                    <div className="job-application-actions">
                      <button type="button" className="trips-secondary-button" onClick={() => setOpeningDraft({ opening, position: opening.position, description: opening.description, imageFile: null, removeImage: false })}><Pencil size={14} /> Edit</button>
                      <button type="button" className="trips-secondary-button" onClick={() => setDeleteOpeningTarget(opening)}><Trash2 size={14} /> Delete</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="issues-empty"><strong>No openings published</strong><span>Add an opening to show it in the careers section.</span></div>
            )}
          </section>
        )}
        {(mainTab === "received" || !isAdmin) && (
        <section className="enquiries-list-card trips-card">
          {loading ? (
            <div className="issues-empty"><span className="trips-spinner" />Loading applications…</div>
          ) : !isAdmin ? (
            <div className="issues-empty"><strong>Admins only</strong><span>Only administrators can view job applications.</span></div>
          ) : (
            <>
              <div className="job-application-tabs" role="tablist">
                {["All", ...JOB_POSITIONS].map((tab) => (
                  <button key={tab} type="button" role="tab" aria-selected={positionTab === tab} className={`job-application-tab ${positionTab === tab ? "active" : ""}`} onClick={() => setPositionTab(tab)}>
                    {tab}<span>{tab === "All" ? applications.length : positionCounts[tab] ?? 0}</span>
                  </button>
                ))}
              </div>
              <div className="trips-toolbar">
                <input className="enquiries-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by name, position, email, phone or city" />
              </div>
              {!visibleApplications.length ? (
                <div className="issues-empty"><strong>No applications found</strong><span>Applications submitted from the home page will appear here.</span></div>
              ) : (
                <div className="job-applications-table-wrap">
                  <table className="job-applications-table">
                    <thead>
                      <tr><th>Applicant</th><th>Position</th><th>Contact</th><th>City</th><th>Experience</th><th>Applied</th><th>Resume</th><th>Actions</th></tr>
                    </thead>
                    <tbody>
                      {visibleApplications.map((application) => (
                        <tr key={application.id}>
                          <td><strong>{application.fullName}</strong>{application.message && <span>{application.message}</span>}</td>
                          <td>{application.position}</td>
                          <td><span>{application.email}</span><span>{application.phone}</span></td>
                          <td>{application.city}</td>
                          <td>{application.experience || "—"}</td>
                          <td>{formatDate(application.createdAt)}</td>
                          <td>
                            <button type="button" className="trips-secondary-button" onClick={() => void handleOpenResume(application)} disabled={openingId === application.id} title={application.resumeFileName}>
                              <FileText size={14} /> {openingId === application.id ? "Opening…" : "View resume"}
                            </button>
                          </td>
                          <td>
                            {application.status === "accepted" ? <span>Accepted</span> : (
                              <div className="job-application-actions">
                                <button type="button" className="trips-primary-button" onClick={() => void handleAccept(application)} disabled={actingId === application.id}>Accept</button>
                                <button type="button" className="trips-secondary-button" onClick={() => setRejectTarget(application)} disabled={actingId === application.id}>Reject</button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
        )}
      </div>
      <Dialog open={Boolean(openingDraft)} onOpenChange={(open) => { if (!open && !savingOpening) setOpeningDraft(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{openingDraft?.opening ? "Edit opening" : "Add opening"}</DialogTitle>
            <DialogDescription>Choose the position and describe the role. It will appear on the home page careers section.</DialogDescription>
          </DialogHeader>
          <div className="job-opening-form">
            <label><span>Position</span><select value={openingDraft?.position ?? ""} onChange={(event) => setOpeningDraft((draft) => draft && { ...draft, position: event.target.value })}>{JOB_POSITIONS.map((position) => <option key={position} value={position}>{position}</option>)}</select></label>
            <label><span>Job description</span><textarea rows={6} value={openingDraft?.description ?? ""} onChange={(event) => setOpeningDraft((draft) => draft && { ...draft, description: event.target.value })} placeholder="Responsibilities, requirements and details" /></label>
            <label><span>Poster image (optional, JPEG, PNG or WebP up to 5 MB)</span><input type="file" accept="image/jpeg,image/png,image/webp" onChange={handleOpeningImageChange} /></label>
            {draftPoster && (
              <div className="job-opening-poster-preview">
                <img src={draftPoster} alt="" />
                <button type="button" className="trips-secondary-button" onClick={() => setOpeningDraft((draft) => draft && { ...draft, imageFile: null, removeImage: true })}>Remove poster</button>
              </div>
            )}
          </div>
          <DialogFooter>
            <button type="button" className="trips-secondary-button" onClick={() => setOpeningDraft(null)} disabled={savingOpening}>Cancel</button>
            <button type="button" className="trips-primary-button" onClick={() => void handleSaveOpening()} disabled={savingOpening || !openingDraft?.description.trim()}>{savingOpening ? "Saving…" : "Save opening"}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(deleteOpeningTarget)} onOpenChange={(open) => { if (!open && !savingOpening) setDeleteOpeningTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete opening?</DialogTitle>
            <DialogDescription>Delete the {deleteOpeningTarget?.position} opening? It will be removed from the careers section.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button type="button" className="trips-secondary-button" onClick={() => setDeleteOpeningTarget(null)} disabled={savingOpening}>Cancel</button>
            <button type="button" className="trips-primary-button" onClick={() => void handleDeleteOpening()} disabled={savingOpening}>{savingOpening ? "Deleting…" : "Delete"}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(rejectTarget)} onOpenChange={(open) => { if (!open && !actingId) setRejectTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject application?</DialogTitle>
            <DialogDescription>Reject {rejectTarget?.fullName}? Their resume will be deleted and they cannot reapply for 6 months.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button type="button" className="trips-secondary-button" onClick={() => setRejectTarget(null)} disabled={Boolean(actingId)}>Cancel</button>
            <button type="button" className="trips-primary-button" onClick={() => void handleConfirmReject()} disabled={Boolean(actingId)}>{actingId ? "Rejecting…" : "Reject"}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </FleetLayout>
  );
}
