import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, FileText, History, Plus, RefreshCw, Search, Upload } from "lucide-react";
import { toast } from "sonner";
import { auditLogService, RECEIPT_FIELD } from "@/auditLogService";
import { amountToWords } from "@/lib/amountToWords";
import { getCurrentUserProfile, getTrips, subscribeTripJobs, updateTripFields, uploadTripDocument, type TripJobRecord, type TripRecord } from "@/firebase";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CustomerFinancialDashboard } from "@/components/CustomerFinancialDashboard";
import type { AuditLog } from "@shared/api";
import { FleetLayout } from "./Index";

const CUSTOMERS_PER_PAGE = 20;
const RECEIPT_LOGS_PER_PAGE = 20;

type CustomersPageProps = {
  onSignOut: () => void;
};

type CustomerTrip = {
  trip: TripRecord;
  completed: boolean;
  freight: number;
  received: number;
  balance: number;
};

type CustomerSummary = {
  key: string;
  name: string;
  contactPerson: string;
  contactNumber: string;
  trips: CustomerTrip[];
  freight: number;
  received: number;
  pendingCompleted: number;
  outstanding: number;
};

const toAmount = (value: string | undefined) => Number(String(value ?? "").replace(/,/g, "")) || 0;
const formatAmount = (value: number) => `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const tripKey = (trip: TripRecord) => trip.documentId ?? trip.id;
const customerKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const isCompletedJob = (job: TripJobRecord) => job.status === "completed" || job.phase === "completed";
const receiptsTotal = (trip: TripRecord) => (trip.receipts ?? []).reduce((sum, receipt) => sum + toAmount(receipt.amount), 0);
const receivedAmount = (trip: TripRecord) => toAmount(trip.advancePaymentReceived) + receiptsTotal(trip);
const balanceAmount = (trip: TripRecord) => Math.max(0, toAmount(trip.freightAmount) - receivedAmount(trip));

function formatTripDate(value: unknown) {
  const date = value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function"
    ? value.toDate()
    : value && typeof value === "object" && "seconds" in value && typeof value.seconds === "number"
      ? new Date(value.seconds * 1000)
      : new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" });
}

function tripDateTimestamp(value: unknown) {
  const date = value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function"
    ? value.toDate()
    : value && typeof value === "object" && "seconds" in value && typeof value.seconds === "number"
      ? new Date(value.seconds * 1000)
      : new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function formatLogTimestamp(value: string) {
  const date = new Date(value.replace(" ", "T"));
  return Number.isNaN(date.getTime())
    ? value || "—"
    : date.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default function CustomersPage({ onSignOut }: CustomersPageProps) {
  const [trips, setTrips] = useState<TripRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [logSearch, setLogSearch] = useState("");
  const [logPage, setLogPage] = useState(1);
  const [activeTab, setActiveTab] = useState<"financial" | "customers" | "audit">("financial");
  const [customerDetailView, setCustomerDetailView] = useState<"trips" | "invoices" | "ledger">("trips");
  const [completedTripIds, setCompletedTripIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [receiptTrip, setReceiptTrip] = useState<TripRecord | null>(null);
  const [receiptAmount, setReceiptAmount] = useState("");
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptDate, setReceiptDate] = useState("");
  const [receiptNote, setReceiptNote] = useState("");
  const [receiptSaving, setReceiptSaving] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  const loadTrips = async () => {
    setLoading(true);
    setError("");
    try {
      setTrips(await getTrips());
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Customers could not be loaded.");
    } finally {
      setLoading(false);
    }
  };

  const loadReceiptLogs = async () => {
    try {
      setAuditLogs(await auditLogService.getAllAuditLogs());
    } catch (caughtError) {
      console.error("Receipt audit logs could not be loaded:", caughtError);
    }
  };

  useEffect(() => {
    void loadTrips();
    void loadReceiptLogs();
    let active = true;
    let unsubscribe: (() => void) | undefined;
    subscribeTripJobs(
      (jobs) => {
        if (active) setCompletedTripIds(new Set(jobs.filter(isCompletedJob).map((job) => job.tripDocumentId)));
      },
      (caughtError) => {
        if (active) setError(caughtError.message);
      },
    )
      .then((stop) => {
        if (active) unsubscribe = stop;
        else stop();
      })
      .catch((caughtError: unknown) => {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Trip jobs could not be loaded.");
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let active = true;
    getCurrentUserProfile()
      .then((profile) => {
        if (active) setIsAdmin(profile?.isAdmin === true || profile?.role === "admin");
      })
      .catch((caughtError: unknown) => {
        console.error("Customer import permissions could not be loaded:", caughtError);
      });
    return () => {
      active = false;
    };
  }, []);

  const customers = useMemo<CustomerSummary[]>(() => {
    const byKey = new Map<string, CustomerSummary>();
    for (const trip of trips) {
      const name = trip.customerCompanyName?.trim() || "Unnamed customer";
      const key = customerKey(name);
      let customer = byKey.get(key);
      if (!customer) {
        customer = { key, name, contactPerson: "", contactNumber: "", trips: [], freight: 0, received: 0, pendingCompleted: 0, outstanding: 0 };
        byKey.set(key, customer);
      }
      const completed = completedTripIds.has(tripKey(trip));
      const freight = toAmount(trip.freightAmount);
      const received = receivedAmount(trip);
      const balance = balanceAmount(trip);
      customer.trips.push({ trip, completed, freight, received, balance });
      customer.freight += freight;
      customer.received += received;
      customer.outstanding += balance;
      if (completed) customer.pendingCompleted += balance;
      if (!customer.contactPerson && trip.contactPerson) customer.contactPerson = trip.contactPerson;
      if (!customer.contactNumber && trip.contactNumber) customer.contactNumber = trip.contactNumber;
    }
    return Array.from(byKey.values()).sort((first, second) => second.outstanding - first.outstanding || first.name.localeCompare(second.name));
  }, [completedTripIds, trips]);

  const visibleCustomers = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return customers;
    return customers.filter((customer) => [customer.name, customer.contactPerson, customer.contactNumber].some((value) => value.toLowerCase().includes(query)));
  }, [customers, search]);

  const pageCount = Math.max(1, Math.ceil(visibleCustomers.length / CUSTOMERS_PER_PAGE));
  const paginatedCustomers = visibleCustomers.slice((currentPage - 1) * CUSTOMERS_PER_PAGE, currentPage * CUSTOMERS_PER_PAGE);
  const firstVisibleCustomer = visibleCustomers.length ? (currentPage - 1) * CUSTOMERS_PER_PAGE + 1 : 0;
  const lastVisibleCustomer = Math.min(currentPage * CUSTOMERS_PER_PAGE, visibleCustomers.length);

  const customerTripsById = useMemo(() => new Map(trips.map((trip) => [tripKey(trip), trip])), [trips]);

  const receiptLogs = useMemo(() => {
    const query = logSearch.trim().toLowerCase();
    return auditLogs
      .filter((log) => log.fieldChanged === RECEIPT_FIELD && customerTripsById.has(log.tripId))
      .filter((log) => {
        if (!query) return true;
        const customerName = customerTripsById.get(log.tripId)?.customerCompanyName ?? "";
        return [customerName, log.tripId, log.oldValue ?? "", log.newValue ?? "", log.comments, log.updatedBy].some((value) => value.toLowerCase().includes(query));
      });
  }, [auditLogs, customerTripsById, logSearch]);

  const receiptForLog = (log: AuditLog) => {
    const delta = toAmount(log.newValue ?? undefined) - toAmount(log.oldValue ?? undefined);
    const matches = (customerTripsById.get(log.tripId)?.receipts ?? []).filter((receipt) => toAmount(receipt.amount) === delta);
    return matches.length === 1 ? matches[0] : undefined;
  };

  const receiptLogPageCount = Math.max(1, Math.ceil(receiptLogs.length / RECEIPT_LOGS_PER_PAGE));
  const paginatedReceiptLogs = receiptLogs.slice((logPage - 1) * RECEIPT_LOGS_PER_PAGE, logPage * RECEIPT_LOGS_PER_PAGE);
  const firstVisibleReceiptLog = receiptLogs.length ? (logPage - 1) * RECEIPT_LOGS_PER_PAGE + 1 : 0;
  const lastVisibleReceiptLog = Math.min(logPage * RECEIPT_LOGS_PER_PAGE, receiptLogs.length);

  useEffect(() => {
    setLogPage(1);
  }, [logSearch]);

  useEffect(() => {
    setLogPage((page) => Math.min(page, receiptLogPageCount));
  }, [receiptLogPageCount]);

  useEffect(() => {
    setCurrentPage(1);
  }, [search]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  const totals = useMemo(() => customers.reduce(
    (sum, customer) => ({
      freight: sum.freight + customer.freight,
      received: sum.received + customer.received,
      pendingCompleted: sum.pendingCompleted + customer.pendingCompleted,
      outstanding: sum.outstanding + customer.outstanding,
    }),
    { freight: 0, received: 0, pendingCompleted: 0, outstanding: 0 },
  ), [customers]);

  const summaryCards = [
    { label: "Freight billed", value: totals.freight },
    { label: "Amount received", value: totals.received },
    { label: "Pending on completed trips", value: totals.pendingCompleted },
    { label: "Outstanding balance", value: totals.outstanding },
  ];

  const receiptBalance = receiptTrip ? balanceAmount(receiptTrip) : 0;

  const openReceiptDialog = (trip: TripRecord) => {
    setReceiptTrip(trip);
    setReceiptAmount("");
    setReceiptFile(null);
    setReceiptDate(new Date().toISOString().slice(0, 10));
    setReceiptNote("");
  };

  const toggleCustomer = (key: string) => {
    const nextKey = expandedKey === key ? null : key;
    setExpandedKey(nextKey);
    if (nextKey) setCustomerDetailView("trips");
  };

  const handleSaveReceipt = async () => {
    if (!receiptTrip?.documentId) return;
    const amount = toAmount(receiptAmount);
    if (amount <= 0) {
      toast.error("Enter an amount greater than zero.");
      return;
    }
    if (amount > receiptBalance) {
      toast.error(`Amount cannot exceed the outstanding balance of ${formatAmount(receiptBalance)}.`);
      return;
    }
    const previousReceived = receivedAmount(receiptTrip);
    setReceiptSaving(true);
    try {
      const fileUrl = receiptFile ? await uploadTripDocument(receiptFile, `customer-receipt-${receiptTrip.id}`) : "";
      const receipts = [...(receiptTrip.receipts ?? []), { amount: String(amount), receivedOn: receiptDate, note: receiptNote.trim(), fileUrl }];
      await updateTripFields(receiptTrip.documentId, { receipts });
      try {
        await auditLogService.logCustomerReceipt(receiptTrip.documentId, amount, previousReceived, previousReceived + amount, receiptDate, receiptNote.trim(), fileUrl);
      } catch (auditError) {
        console.error("Receipt audit logging failed:", auditError);
      }
      setTrips((current) => current.map((trip) => trip.documentId === receiptTrip.documentId ? { ...trip, receipts } : trip));
      void loadReceiptLogs();
      setReceiptTrip(null);
      toast.success("Amount received recorded.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Amount received could not be saved.");
    } finally {
      setReceiptSaving(false);
    }
  };

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Customers">
      <div className="trips-page">
        <div className="trips-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Customers</strong></div>
            <h1>Customers {activeTab === "customers" && <span className="trips-count">({customers.length})</span>}</h1>
            <p>{activeTab === "financial" ? "Excel financial history with customer-wise ledger, trip, and invoice views" : activeTab === "audit" ? "Live website trip receipt activity and audit history" : "Freight, amounts received, and outstanding balances from live website trips"}</p>
          </div>
        </div>

        <div className="fleetx-tabs" role="tablist" aria-label="Customer views">
          <button type="button" role="tab" aria-selected={activeTab === "financial"} className={activeTab === "financial" ? "active" : ""} onClick={() => setActiveTab("financial")}>Financial dashboard</button>
          <button type="button" role="tab" aria-selected={activeTab === "customers"} className={activeTab === "customers" ? "active" : ""} onClick={() => setActiveTab("customers")}>Live website trips</button>
          <button type="button" role="tab" aria-selected={activeTab === "audit"} className={activeTab === "audit" ? "active" : ""} onClick={() => setActiveTab("audit")}>Audit Logs</button>
        </div>

        {activeTab === "financial" && <CustomerFinancialDashboard isAdmin={isAdmin} />}

        {activeTab === "customers" && <>
        <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-4">
          {summaryCards.map((card) => (
            <div key={card.label}>
              <div className="trips-card p-4">
                <span className="text-sm text-muted-foreground">{card.label}</span>
                <strong className="block text-xl">{formatAmount(card.value)}</strong>
              </div>
              <small className="mt-1 block px-1 text-[10px] italic leading-tight text-muted-foreground">{amountToWords(card.value.toFixed(2))}</small>
            </div>
          ))}
        </div>

        <div className="trips-toolbar">
          <label className="trips-search-field">
            <Search size={16} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by customer or contact" />
          </label>
          <button className="trips-refresh-button" onClick={() => { void loadTrips(); void loadReceiptLogs(); }} title="Refresh customers"><RefreshCw size={15} /></button>
        </div>

        {error && <div className="trips-error"><span>{error}</span><button onClick={() => void loadTrips()}>Try again</button></div>}
        <div className="trips-table-wrap">
          <table className="trips-table">
            <thead>
              <tr><th className="trip-expand-column" aria-label="Expand customer" /><th>Customer</th><th>Contact</th><th>Trips</th><th>Freight</th><th>Received</th><th>Pending (completed)</th><th>Outstanding</th></tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={8} className="trips-empty"><span className="trips-spinner" />Loading customers…</td></tr>}
              {!loading && !visibleCustomers.length && <tr><td colSpan={8} className="trips-empty"><FileText size={25} /><strong>{customers.length ? "No customers match your search" : "No customers found"}</strong><span>{customers.length ? "Try a different search." : "Customers appear here once trips are created."}</span></td></tr>}
              {!loading && paginatedCustomers.map((customer) => {
                const isExpanded = expandedKey === customer.key;
                const completedCount = customer.trips.filter((item) => item.completed).length;
                return (
                  <Fragment key={customer.key}>
                    <tr className={`trip-summary-row ${isExpanded ? "expanded" : ""}`} onClick={() => toggleCustomer(customer.key)}>
                      <td className="trip-expand-cell"><button type="button" className={`trip-expand-button ${isExpanded ? "expanded" : ""}`} aria-expanded={isExpanded} aria-controls={`customer-details-${customer.key}`} aria-label={`${isExpanded ? "Collapse" : "Expand"} ${customer.name}`} onClick={(event) => { event.stopPropagation(); toggleCustomer(customer.key); }}><ChevronDown size={15} /></button></td>
                      <td><strong>{customer.name}</strong></td>
                      <td>{customer.contactPerson || "—"}<small>{customer.contactNumber}</small></td>
                      <td>{customer.trips.length}<small>{completedCount} completed</small></td>
                      <td>{formatAmount(customer.freight)}</td>
                      <td>{formatAmount(customer.received)}</td>
                      <td>{formatAmount(customer.pendingCompleted)}</td>
                      <td><strong>{formatAmount(customer.outstanding)}</strong></td>
                    </tr>
                    {isExpanded && (
                      <tr id={`customer-details-${customer.key}`} className="trip-details-row">
                        <td colSpan={8}>
                          <div className="flex flex-col gap-3 p-4">
                            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                              <div className="trips-card p-3"><span className="text-xs text-muted-foreground">Completed trips</span><strong className="block">{customer.trips.filter((item) => item.completed).length} of {customer.trips.length}</strong></div>
                              <div className="trips-card p-3"><span className="text-xs text-muted-foreground">Pending on completed trips</span><strong className="block">{formatAmount(customer.pendingCompleted)}</strong></div>
                              <div className="trips-card p-3"><span className="text-xs text-muted-foreground">Total received</span><strong className="block">{formatAmount(customer.received)}</strong></div>
                              <div className="trips-card p-3"><span className="text-xs text-muted-foreground">Outstanding balance</span><strong className="block">{formatAmount(customer.outstanding)}</strong></div>
                            </div>
                            <div className="fleetx-tabs" role="tablist" aria-label={`${customer.name} detail views`}>
                              <button type="button" role="tab" aria-selected={customerDetailView === "trips"} className={customerDetailView === "trips" ? "active" : ""} onClick={() => setCustomerDetailView("trips")}>Trip wise</button>
                              <button type="button" role="tab" aria-selected={customerDetailView === "invoices"} className={customerDetailView === "invoices" ? "active" : ""} onClick={() => setCustomerDetailView("invoices")}>Invoice wise</button>
                              <button type="button" role="tab" aria-selected={customerDetailView === "ledger"} className={customerDetailView === "ledger" ? "active" : ""} onClick={() => setCustomerDetailView("ledger")}>Ledger wise</button>
                            </div>
                            {customerDetailView === "trips" && <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                              {customer.trips.map(({ trip, completed, freight, received, balance }) => (
                                <div className="trips-card flex flex-col gap-2 p-4" key={tripKey(trip)}>
                                  <div className="flex items-center justify-between gap-2">
                                    <strong>Trip {trip.id}</strong>
                                    <span className="text-xs text-muted-foreground">{completed ? "Completed" : "In progress"} · {balance > 0 ? "Pending" : "Paid"}</span>
                                  </div>
                                  <span className="text-xs text-muted-foreground">{formatTripDate(trip.createdAt)} · {trip.vehicleNumber || "—"} · {trip.fromLocation || "—"} → {trip.toLocation || "—"}</span>
                                  <dl className="grid grid-cols-2 gap-2 text-sm">
                                    <div><dt className="text-xs text-muted-foreground">Freight</dt><dd>{formatAmount(freight)}</dd></div>
                                    <div><dt className="text-xs text-muted-foreground">Advance received</dt><dd>{formatAmount(toAmount(trip.advancePaymentReceived))}</dd></div>
                                    <div><dt className="text-xs text-muted-foreground">Total received</dt><dd>{formatAmount(received)}</dd></div>
                                    <div><dt className="text-xs text-muted-foreground">Pending</dt><dd><strong>{formatAmount(balance)}</strong></dd></div>
                                  </dl>
                                  {(trip.receipts ?? []).length > 0 && (
                                    <ul className="flex flex-col gap-1 border-t pt-2 text-xs">
                                      {(trip.receipts ?? []).map((receipt, index) => (
                                        <li key={index} className="flex justify-between gap-2">
                                          <span>{receipt.receivedOn ? formatTripDate(receipt.receivedOn) : "—"}{receipt.note ? ` · ${receipt.note}` : ""}{receipt.fileUrl && <> · <a href={receipt.fileUrl} target="_blank" rel="noreferrer" className="underline">Document</a></>}</span>
                                          <strong>{formatAmount(toAmount(receipt.amount))}</strong>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  <button type="button" className="trips-primary-button self-start" disabled={!trip.documentId || balance <= 0} onClick={() => openReceiptDialog(trip)}><Plus size={14} /> Record receipt</button>
                                </div>
                              ))}
                            </div>}
                            {customerDetailView === "invoices" && <div className="trips-card flex flex-col items-start gap-3 p-4">
                              <div><strong>Workbook invoice history</strong><p className="mt-1 text-xs text-muted-foreground">Historical invoices and their payments are shown in the separate financial dashboard.</p></div>
                              <button type="button" className="create-cancel-button" onClick={() => setActiveTab("financial")}>Open financial dashboard</button>
                            </div>}
                            {customerDetailView === "ledger" && (() => {
                              let runningBalance = 0;
                              const liveLedger = [...customer.trips]
                                .sort((first, second) => tripDateTimestamp(first.trip.createdAt) - tripDateTimestamp(second.trip.createdAt))
                                .map(({ trip, freight, received }) => {
                                  runningBalance += freight - received;
                                  return { trip, freight, received, runningBalance };
                                });
                              return <div className="flex flex-col gap-4">
                                <div className="trips-card p-4">
                                  <div className="mb-3"><strong>Live website ledger</strong><p className="mt-1 text-xs text-muted-foreground">Debit is trip freight; credit is advance plus recorded receipts.</p></div>
                                  <div className="trips-table-wrap">
                                    <table className="trips-table">
                                      <thead><tr><th>Date</th><th>Trip</th><th>Particulars</th><th>Debit</th><th>Credit</th><th>Running balance</th></tr></thead>
                                      <tbody>{liveLedger.map(({ trip, freight, received, runningBalance: balance }) => <tr key={tripKey(trip)}>
                                        <td>{formatTripDate(trip.createdAt)}</td><td>{trip.id}</td><td>{trip.fromLocation || "—"} → {trip.toLocation || "—"}</td>
                                        <td>{formatAmount(freight)}</td><td>{formatAmount(received)}</td><td><strong>{formatAmount(balance)}</strong></td>
                                      </tr>)}</tbody>
                                    </table>
                                  </div>
                                </div>
                              </div>;
                            })()}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="trips-pagination" aria-label="Customers pagination">
          <span>Showing {firstVisibleCustomer}–{lastVisibleCustomer} of {visibleCustomers.length} customers</span>
          <div className="trips-pagination-controls">
            <button type="button" aria-label="Previous page" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={currentPage === 1 || !visibleCustomers.length}><ChevronLeft size={16} /></button>
            <span>Page {currentPage} of {pageCount}</span>
            <button type="button" aria-label="Next page" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={currentPage === pageCount || !visibleCustomers.length}><ChevronRight size={16} /></button>
          </div>
        </div>
        </>}

        {activeTab === "audit" && <section className="trips-card audit-logs-page">
          <div className="trips-toolbar">
            <label className="trips-search-field">
              <Search size={16} />
              <input value={logSearch} onChange={(event) => setLogSearch(event.target.value)} placeholder="Search by customer, trip, note, or user" />
            </label>
          </div>
          <div className="trips-table-wrap">
            <table className="trips-table audit-logs-table">
              <thead>
                <tr><th>Timestamp</th><th>Customer</th><th>Trip ID</th><th>Change</th><th>Receipt Details</th><th>Updated By</th></tr>
              </thead>
              <tbody>
                {!receiptLogs.length && <tr><td colSpan={6} className="trips-empty"><History size={25} /><strong>{auditLogs.length ? "No receipt logs match your search" : "No receipt logs found"}</strong><span>Amounts recorded with Record receipt will appear here.</span></td></tr>}
                {paginatedReceiptLogs.map((log) => <tr key={log.id}>
                  <td>{formatLogTimestamp(log.timestamp)}</td>
                  <td><strong>{customerTripsById.get(log.tripId)?.customerCompanyName?.trim() || "Unnamed customer"}</strong></td>
                  <td><strong className="trip-id">{log.tripId || "—"}</strong></td>
                  <td><span className="audit-log-change"><span>{formatAmount(toAmount(log.oldValue ?? undefined))}</span><b>→</b><span>{formatAmount(toAmount(log.newValue ?? undefined))}</span></span></td>
                  <td>
                    {log.comments || "—"}
                    {receiptForLog(log)?.note && !log.comments.includes(receiptForLog(log)?.note ?? "") && <small>Note: {receiptForLog(log)?.note}</small>}
                    {(log.documentUrl ?? receiptForLog(log)?.fileUrl) && <> · <a href={log.documentUrl ?? receiptForLog(log)?.fileUrl} target="_blank" rel="noreferrer" className="underline">Receipt</a></>}
                  </td>
                  <td>{log.updatedBy || "—"}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
          <div className="trips-pagination" aria-label="Receipt audit logs pagination">
            <span>Showing {firstVisibleReceiptLog}–{lastVisibleReceiptLog} of {receiptLogs.length} receipt logs</span>
            <div className="trips-pagination-controls">
              <button type="button" aria-label="Previous receipt logs page" onClick={() => setLogPage((page) => Math.max(1, page - 1))} disabled={logPage === 1 || !receiptLogs.length}><ChevronLeft size={16} /></button>
              <span>Page {logPage} of {receiptLogPageCount}</span>
              <button type="button" aria-label="Next receipt logs page" onClick={() => setLogPage((page) => Math.min(receiptLogPageCount, page + 1))} disabled={logPage === receiptLogPageCount || !receiptLogs.length}><ChevronRight size={16} /></button>
            </div>
          </div>
        </section>}

        <Dialog open={Boolean(receiptTrip)} onOpenChange={(open) => { if (!open) setReceiptTrip(null); }}>
          <DialogContent className="customer-receipt-dialog">
            <DialogHeader>
              <DialogTitle>Record amount received</DialogTitle>
              <DialogDescription>Trip {receiptTrip?.id ?? "—"} · Outstanding {formatAmount(receiptBalance)}</DialogDescription>
            </DialogHeader>
            <div className="grid gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="customer-receipt-field">Amount (₹)<input className="create-form-input" type="number" min="0" step="any" value={receiptAmount} onChange={(event) => setReceiptAmount(event.target.value)} /></label>
                <label className="customer-receipt-field">Received on<input className="create-form-input" type="date" value={receiptDate} onChange={(event) => setReceiptDate(event.target.value)} /></label>
              </div>
              <label className="customer-receipt-field">Note<input className="create-form-input" value={receiptNote} onChange={(event) => setReceiptNote(event.target.value)} placeholder="e.g., UPI transfer, cheque no." /></label>
              <label className="customer-receipt-field">Upload Proof
                <span className="customer-proof-picker">
                  <span className="customer-proof-button"><Upload size={14} /> Choose file</span>
                  <small>{receiptFile?.name ?? "No file chosen"}</small>
                  <input className="sr-only" type="file" accept="image/*,application/pdf" onChange={(event) => setReceiptFile(event.target.files?.[0] ?? null)} />
                </span>
              </label>
            </div>
            <DialogFooter className="customer-receipt-actions">
              <button type="button" className="create-cancel-button" onClick={() => setReceiptTrip(null)}>Cancel</button>
              <button type="button" className="trips-primary-button" disabled={receiptSaving} onClick={() => void handleSaveReceipt()}>{receiptSaving ? "Saving…" : "Save receipt"}</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </FleetLayout>
  );
}
