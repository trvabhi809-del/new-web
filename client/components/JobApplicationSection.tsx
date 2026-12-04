import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ArrowRight, Check } from "lucide-react";
import { DuplicateJobApplicationError, getJobOpenings, submitJobApplication, type JobApplicationInput, type JobOpeningRecord } from "@/firebase";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const RESUME_MAX_BYTES = 5 * 1024 * 1024;
const RESUME_PATTERN = /\.(pdf|docx?)$/i;

export const JOB_POSITIONS = ["Sales", "Human Resources", "Accounts", "Fleet Management", "Data Entry"];

function emptyApplication(position = ""): JobApplicationInput {
  return {
    fullName: "",
    email: "",
    phone: "",
    city: "",
    position,
    experience: "",
    message: "",
  };
}

function JobApplicationForm({ initialPosition = "", inModal = false }: { initialPosition?: string; inModal?: boolean }) {
  const [form, setForm] = useState<JobApplicationInput>(() => emptyApplication(initialPosition));
  const [resume, setResume] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  const handleChange = (field: keyof JobApplicationInput, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const handleResumeChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    setError("");
    if (file && (!RESUME_PATTERN.test(file.name) || file.size > RESUME_MAX_BYTES)) {
      event.target.value = "";
      setResume(null);
      setError("Please attach a PDF or Word document up to 5 MB.");
      return;
    }
    setResume(file);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resume) {
      setError("Please attach your resume.");
      return;
    }
    if (form.phone.replace(/\D/g, "").length < 10) {
      setError("Please enter a valid phone number.");
      return;
    }
    const formElement = event.currentTarget;
    setError("");
    setSubmitting(true);
    try {
      await submitJobApplication(form, resume);
      setSubmitted(true);
      setForm(emptyApplication(initialPosition));
      setResume(null);
      formElement.reset();
    } catch (caught) {
      console.error("Job application submission failed", caught);
      setError(caught instanceof DuplicateJobApplicationError
        ? "An application with these details has already been received. Our team will contact you if there is a match."
        : "We couldn’t submit your application right now. Please try again or use WhatsApp.");
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="landing-enquiry-success landing-careers-success" role="status">
        <span className="landing-modal-mark"><Check size={20} /></span>
        <strong>Application received.</strong>
        <p>Thank you for applying. Our team will review your resume and get in touch.</p>
        <button className="landing-modal-submit" type="button" onClick={() => setSubmitted(false)}>Submit another application</button>
      </div>
    );
  }

  return (
    <form className={`landing-enquiry-form landing-careers-form${inModal ? " landing-careers-form-modal" : ""}`} onSubmit={handleSubmit}>
      <div className="landing-enquiry-fields">
        <label><span>Full name</span><input value={form.fullName} onChange={(event) => handleChange("fullName", event.target.value)} placeholder="Your full name" autoComplete="name" required /></label>
        <label><span>Email</span><input type="email" value={form.email} onChange={(event) => handleChange("email", event.target.value)} placeholder="you@example.com" autoComplete="email" required /></label>
        <label><span>Phone</span><input type="tel" value={form.phone} onChange={(event) => handleChange("phone", event.target.value)} placeholder="+91 98765 43210" autoComplete="tel" required /></label>
        <label><span>City</span><input value={form.city} onChange={(event) => handleChange("city", event.target.value)} placeholder="Your current city" autoComplete="address-level2" required /></label>
        <label><span>Position applied for</span><select value={form.position} onChange={(event) => handleChange("position", event.target.value)} required><option value="" disabled>Select a department</option>{JOB_POSITIONS.map((position) => <option key={position} value={position}>{position}</option>)}</select></label>
        <label><span>Years of experience</span><input value={form.experience} onChange={(event) => handleChange("experience", event.target.value)} placeholder="e.g. 3 years" required /></label>
      </div>
      <label><span>About you (optional)</span><textarea value={form.message} onChange={(event) => handleChange("message", event.target.value)} placeholder="Tell us about your skills and availability" rows={3} /></label>
      <label><span>Resume (PDF or Word, up to 5 MB)</span><span className="landing-careers-dropzone"><input className="landing-careers-file-input" type="file" accept=".pdf,.doc,.docx" onChange={handleResumeChange} required /><span>{resume ? resume.name : "Choose file"}</span></span></label>
      {error && <p className="landing-careers-error" role="alert">{error}</p>}
      <button className="landing-modal-submit landing-careers-submit" type="submit" disabled={submitting}>
        {submitting ? "Submitting application…" : "Submit application"} {!submitting && <ArrowRight size={16} />}
      </button>
    </form>
  );
}

export default function JobApplicationSection() {
  const [openings, setOpenings] = useState<JobOpeningRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [applyTarget, setApplyTarget] = useState<JobOpeningRecord | null>(null);
  const [detailTarget, setDetailTarget] = useState<JobOpeningRecord | null>(null);
  const skipDetailFocusReturn = useRef(false);

  const openApplyFromDetail = () => {
    if (!detailTarget) return;
    skipDetailFocusReturn.current = true;
    setDetailTarget(null);
    setApplyTarget(detailTarget);
  };

  useEffect(() => {
    let active = true;
    getJobOpenings()
      .then((records) => { if (active) setOpenings(records); })
      .catch((caught) => console.error("Job openings could not be loaded", caught))
      .finally(() => { if (active) setLoaded(true); });
    return () => {
      active = false;
    };
  }, []);

  return (
    <section className="landing-careers" id="careers" aria-labelledby="careers-title">
      <div className="landing-section-heading">
        <p className="landing-eyebrow"><span /><strong>CAREERS</strong></p>
        <h2 id="careers-title">Build your career with us.</h2>
        <p>Send your details and resume once. Our team reviews every application for current and upcoming openings.</p>
      </div>

      {loaded && openings.length === 0 && <JobApplicationForm />}

      {loaded && openings.length > 0 && (
        <>
          <div className="landing-job-openings">
            {openings.map((opening) => (
              <article key={opening.id} className="landing-job-opening-card">
                {opening.imageUrl && <img className="landing-job-opening-poster" src={opening.imageUrl} alt={`${opening.position} poster`} />}
                <h3>{opening.position}</h3>
                <p>{opening.description}</p>
                <div className="landing-job-opening-actions">
                  <button className="landing-job-opening-read-more" type="button" onClick={() => setDetailTarget(opening)}>Read more</button>
                  <button className="landing-modal-submit landing-job-opening-apply" type="button" onClick={() => setApplyTarget(opening)}>
                    Apply now <ArrowRight size={16} />
                  </button>
                </div>
              </article>
            ))}
          </div>
          <Dialog open={Boolean(applyTarget)} onOpenChange={(open) => { if (!open) setApplyTarget(null); }}>
            <DialogContent
              className="max-h-[90vh] max-w-3xl overflow-y-auto"
              onPointerDownOutside={(event) => event.preventDefault()}
              onInteractOutside={(event) => event.preventDefault()}
              onFocusOutside={(event) => event.preventDefault()}
              onEscapeKeyDown={(event) => event.preventDefault()}
            >
              <DialogHeader>
                <DialogTitle>Apply for {applyTarget?.position}</DialogTitle>
                <DialogDescription>Send your details and resume once. Our team reviews every application.</DialogDescription>
              </DialogHeader>
              {applyTarget && <JobApplicationForm initialPosition={applyTarget.position} inModal />}
            </DialogContent>
          </Dialog>
          <Dialog open={Boolean(detailTarget)} onOpenChange={(open) => { if (!open) setDetailTarget(null); }}>
            <DialogContent
              className="max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto"
              onCloseAutoFocus={(event) => {
                if (skipDetailFocusReturn.current) {
                  event.preventDefault();
                  skipDetailFocusReturn.current = false;
                }
              }}
            >
              <DialogHeader>
                <DialogTitle className="landing-job-detail-title">{detailTarget?.position}</DialogTitle>
                <DialogDescription>Job description</DialogDescription>
              </DialogHeader>
              {detailTarget?.imageUrl && <img className="landing-job-detail-poster" src={detailTarget.imageUrl} alt={`${detailTarget.position} poster`} />}
              <p className="landing-job-detail-text">{detailTarget?.description}</p>
              <button className="landing-modal-submit landing-job-opening-apply" type="button" onClick={openApplyFromDetail}>
                Apply now <ArrowRight size={16} />
              </button>
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}
