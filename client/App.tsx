import "./global.css";

import { Toaster } from "@/components/ui/toaster";
import { createRoot } from "react-dom/client";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { onAuthStateChanged, signOut, type User } from "firebase/auth";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { auth } from "./firebase";
import Index from "./pages/Index";
import LandingPage from "./pages/LandingPage";
import NotFound from "./pages/NotFound";
import TripsPage from "./pages/TripsPage";
import CustomersPage from "./pages/CustomersPage";
import AuditLogsPage from "./pages/AuditLogsPage";
import UsersPage from "./pages/UsersPage";
import CreateTripPage from "./pages/CreateTripPage";
import ComingSoonPage from "./pages/ComingSoonPage";
import VehiclesPage from "./pages/VehiclesPage";
import IssuesPage from "./pages/IssuesPage";
import EnquiriesPage from "./pages/EnquiriesPage";
import JobsPage from "./pages/JobsPage";
import JobReportsPage from "./pages/JobReportsPage";
import JobRequestsPage from "./pages/JobRequestsPage";
import JobApplicationsPage from "./pages/JobApplicationsPage";
import VehicleIdleMonitoringPage from "./pages/VehicleIdleMonitoringPage";
import SalesCallsPage from "./pages/SalesCallsPage";
import LeadsFiltersPage from "./pages/LeadsFiltersPage";
import DriversPage from "./pages/Drivers";
import DriverPage from "./pages/DriverPage";
import { JOB_REQUEST_ALLOWED_UIDS } from "./jobRequestAccess";

const queryClient = new QueryClient();

const FuelGraphPage = lazy(() => import("./pages/FuelGraphPage"));

const comingSoonRoutes = [
  { path: "/overview", title: "Overview" },
  { path: "/history", title: "History" },
  { path: "/vehicles", title: "Vehicles" },
  { path: "/reminders", title: "Reminders" },
  { path: "/finance", title: "Finance" },
  { path: "/ai-agents", title: "AI Agents" },
  { path: "/records", title: "Records" },
  { path: "/alarms", title: "Alarms" },
  { path: "/reports", title: "Reports" },
  { path: "/call-us", title: "Call Us" },
  { path: "/account", title: "Account" },
];

const App = () => {
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(Boolean(auth));

  useEffect(() => {
    if (!auth) {
      setAuthLoading(false);
      return;
    }

    return onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthLoading(false);
    });
  }, []);

  const handleSignOut = async () => {
    if (auth) await signOut(auth);
  };

  const authLoadingView = (
    <div className="auth-loading" role="status" aria-live="polite">
      <div className="auth-loading-content">
        <div className="auth-loading-dots" aria-hidden="true"><span /><span /><span /></div>
        <p>Thanks for your patience — we're on it.</p>
      </div>
    </div>
  );
  const renderProtectedRoute = (page: ReactNode) => authLoading
    ? authLoadingView
    : user
      ? page
      : <LandingPage />;
  const home = renderProtectedRoute(<Index onSignOut={handleSignOut} />);

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <BrowserRouter>
          <Routes>
            <Route path="/" element={home} />
            <Route path="/realtime" element={renderProtectedRoute(<Index onSignOut={handleSignOut} />)} />
            <Route path="/trips" element={renderProtectedRoute(<TripsPage onSignOut={handleSignOut} />)} />
            <Route path="/trips/running" element={renderProtectedRoute(<TripsPage onSignOut={handleSignOut} view="running" />)} />
            <Route path="/vehicle-idle" element={renderProtectedRoute(<VehicleIdleMonitoringPage onSignOut={handleSignOut} />)} />
            <Route path="/customers" element={renderProtectedRoute(<CustomersPage onSignOut={handleSignOut} />)} />
            <Route path="/audit-logs" element={renderProtectedRoute(<AuditLogsPage onSignOut={handleSignOut} />)} />
            <Route path="/users" element={renderProtectedRoute(<UsersPage onSignOut={handleSignOut} />)} />
            <Route path="/jobs" element={renderProtectedRoute(<JobsPage onSignOut={handleSignOut} />)} />
            <Route path="/jobs/reports" element={renderProtectedRoute(<JobReportsPage onSignOut={handleSignOut} />)} />
            <Route path="/job-requests" element={renderProtectedRoute(JOB_REQUEST_ALLOWED_UIDS.includes(user?.uid ?? "") ? <JobRequestsPage onSignOut={handleSignOut} /> : <NotFound />)} />
            <Route path="/job-applications" element={renderProtectedRoute(<JobApplicationsPage onSignOut={handleSignOut} />)} />
            <Route path="/issues" element={renderProtectedRoute(<IssuesPage onSignOut={handleSignOut} />)} />
            <Route path="/enquiries" element={renderProtectedRoute(<EnquiriesPage onSignOut={handleSignOut} />)} />
            <Route path="/trips/create" element={renderProtectedRoute(<CreateTripPage onSignOut={handleSignOut} />)} />
            <Route path="/trips/:documentId/edit" element={renderProtectedRoute(<CreateTripPage onSignOut={handleSignOut} />)} />
            <Route path="/vehicles" element={renderProtectedRoute(<VehiclesPage onSignOut={handleSignOut} />)} />
            <Route path="/fuel-graph" element={renderProtectedRoute(<Suspense fallback={authLoadingView}><FuelGraphPage onSignOut={handleSignOut} /></Suspense>)} />
            <Route path="/drivers" element={renderProtectedRoute(<DriversPage onSignOut={handleSignOut} />)} />
            <Route path="/sales-calls" element={renderProtectedRoute(<SalesCallsPage onSignOut={handleSignOut} />)} />
            <Route path="/sales-calls/reports" element={renderProtectedRoute(<SalesCallsPage onSignOut={handleSignOut} view="reports" />)} />
            <Route path="/sales-calls/whatsapp" element={renderProtectedRoute(<SalesCallsPage onSignOut={handleSignOut} view="whatsapp" />)} />
            <Route path="/sales-calls/filters" element={renderProtectedRoute(<LeadsFiltersPage onSignOut={handleSignOut} />)} />
            {comingSoonRoutes.filter(({ path }) => path !== "/vehicles").map(({ path, title }) => <Route key={path} path={path} element={renderProtectedRoute(<ComingSoonPage title={title} onSignOut={handleSignOut} />)} />)}
            <Route path="/driver" element={<DriverPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </BrowserRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
};

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js");
  });
}

createRoot(document.getElementById("root")!).render(<App />);
