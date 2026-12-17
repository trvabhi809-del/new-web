import { useEffect, useMemo, useState, type FormEvent } from "react";
import * as XLSX from "@e965/xlsx";
import { ChevronLeft, ChevronRight, FileSpreadsheet, FileText, Plus, Printer, Search, Upload, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  addManualCustomerPayment,
  addManualCustomerProfile,
  getCustomerWorkbookImports,
  getManualCustomerPayments,
  getManualCustomerProfiles,
  loadCustomerWorkbookSnapshot,
  normalizeCustomerName,
  previewCustomerWorkbook,
  saveCustomerWorkbookImport,
  type CustomerDivision,
  type CustomerFinancialRecord,
  type CustomerPayment,
  type CustomerPaymentType,
  type CustomerProfile,
  type CustomerWorkbookImport,
  type CustomerWorkbookPreview,
  type CustomerWorkbookSnapshot,
} from "@/lib/customerFinancialData";

type Props = { isAdmin: boolean };
type StatusFilter = "all" | "pending" | "overdue" | "settled" | "credit";
type DivisionFilter = "all" | CustomerDivision;
type CustomerView = "ledger" | "trips" | "invoices";
type InvoiceView = "unpaid" | "partial" | "paid" | "unbilled";
type TripView = "all" | "running" | "unbilled" | "pending" | "cleared";

type CustomerSummary = {
  customer: CustomerProfile;
  records: CustomerFinancialRecord[];
  allRecords: CustomerFinancialRecord[];
  payments: CustomerPayment[];
  openingBalance: number;
  billed: number;
  received: number;
  deductions: number;
  balance: number;
  tripCount: number;
  completedCount: number;
  divisions: CustomerDivision[];
  overdueDays: number;
  lastPaid: string;
  sourceBalance: number;
};

type InvoiceSummary = {
  key: string;
  invoiceNo: string;
  invoiceDate: string;
  workOrderNo: string;
  workOrderAmount: number;
  records: CustomerFinancialRecord[];
  billed: number;
  received: number;
  deductions: number;
  balance: number;
  agingDays: number;
};

type LedgerEntry = {
  date: string;
  voucher: string;
  particulars: string;
  division: string;
  debit: number;
  credit: number;
  runningBalance: number;
};

const YEARS = ["2022-24", "2024-25", "2025-26"];
const DIVISIONS: CustomerDivision[] = ["GST", "SAS", "Hiring", "3rd Party", "Legacy"];
const PAGE_SIZE = 25;

const money = (amount: number) => `₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const customerKey = (name: string) => normalizeCustomerName(name);
function parseDate(value: string) {
  if (!value) return 0;
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
  const match = value.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!match) return 0;
  const yearValue = Number(match[3]);
  const year = yearValue < 100 ? (yearValue >= 70 ? 1900 + yearValue : 2000 + yearValue) : yearValue;
  return new Date(year, Number(match[2]) - 1, Number(match[1])).getTime();
}

function daysSince(value: string) {
  const timestamp = parseDate(value);
  return timestamp ? Math.max(0, Math.floor((Date.now() - timestamp) / 86_400_000)) : 0;
}

function displayDate(value: string) {
  const timestamp = parseDate(value);
  return timestamp ? new Date(timestamp).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : value || "—";
}

function paymentAmounts(payments: readonly CustomerPayment[]) {
  return {
    received: payments.filter((payment) => payment.entryType === "RECEIPT").reduce((sum, payment) => sum + payment.amount, 0),
    deductions: payments.filter((payment) => payment.entryType !== "RECEIPT").reduce((sum, payment) => sum + payment.amount, 0),
  };
}

function recordBalance(record: CustomerFinancialRecord, payments: readonly CustomerPayment[]) {
  const totals = paymentAmounts(payments.filter((payment) => payment.recordId === record.id));
  return record.billedAmount - totals.received - totals.deductions;
}

function recordAge(record: CustomerFinancialRecord) {
  return record.agingDays ?? daysSince(record.invoiceDate || record.tripDate);
}

function statusOf(balance: number, overdueDays: number): StatusFilter {
  if (balance < -0.005) return "credit";
  if (Math.abs(balance) <= 0.005) return "settled";
  return overdueDays > 30 ? "overdue" : "pending";
}

function statusLabel(status: StatusFilter) {
  return status === "overdue" ? "Overdue" : status === "pending" ? "Pending" : status === "settled" ? "Clear" : status === "credit" ? "Advance" : "All";
}

function matchingFollowUp(customer: CustomerProfile, profiles: readonly CustomerProfile[]) {
  const group = customerKey(customer.groupName);
  return profiles.find((profile) => (
    profile.sourceSheets.some((sheet) => sheet.toLowerCase().startsWith("due list"))
    && (customerKey(profile.name) === group || customerKey(profile.name) === customerKey(customer.name))
  ));
}

function summarizeCustomer(
  customer: CustomerProfile,
  snapshot: CustomerWorkbookSnapshot,
  manualPayments: readonly CustomerPayment[],
  importId: string,
  year: string,
  division: DivisionFilter,
  bookedBy: string,
): CustomerSummary {
  const dueListSalesPerson = matchingFollowUp(customer, snapshot.customers)?.salesPerson;
  const selectedRecords = snapshot.records.filter((record) => (
    record.customerId === customer.id
    && !record.isOpeningBalance
    && record.recordType !== "statement"
    && (!year || record.financialYear === year)
    && (division === "all" || record.division === division)
    && (!bookedBy || record.bookedBy === bookedBy || record.salesPerson === bookedBy || customer.salesPerson === bookedBy || dueListSalesPerson === bookedBy)
  ));
  const selectedRecordIds = new Set(selectedRecords.map((record) => record.id));
  const allPayments = [...snapshot.payments, ...manualPayments].filter((payment) => (
    payment.customerId === customer.id
    && (!payment.importId || payment.importId === importId)
    && (!payment.financialYear || !year || payment.financialYear === year)
    && (division === "all" || payment.division === division)
    && (!payment.recordId || selectedRecordIds.has(payment.recordId))
  ));
  const recordedPayments = allPayments.filter((payment) => payment.recordId);
  const accountPayments = allPayments.filter((payment) => !payment.recordId);
  const { received, deductions } = paymentAmounts(recordedPayments);
  const accountTotals = paymentAmounts(accountPayments);
  const billed = selectedRecords.reduce((sum, record) => sum + record.billedAmount, 0);
  const totalReceived = received + accountTotals.received;
  const totalDeductions = deductions + accountTotals.deductions;

  const openingRecords = snapshot.records.filter((record) => (
    record.customerId === customer.id
    && record.isOpeningBalance
    && record.recordType === "opening"
    && (!year || record.financialYear === year)
    && (division === "all" || record.division === division)
  ));
  const selectedOpenings = year
    ? openingRecords
    : DIVISIONS.flatMap((sourceDivision) => {
      const candidates = openingRecords.filter((record) => record.division === sourceDivision);
      if (!candidates.length) return [];
      const earliestYear = candidates
        .map((record) => record.financialYear)
        .sort((first, second) => YEARS.indexOf(first) - YEARS.indexOf(second))[0];
      return candidates.filter((record) => record.financialYear === earliestYear);
    });
  const openingBalance = selectedOpenings.reduce((sum, record) => sum + record.openingBalance, 0);
  const balance = openingBalance + billed - totalReceived - totalDeductions;
  const overdueDays = Math.max(0, ...selectedRecords
    .filter((record) => recordBalance(record, allPayments) > 0 && (record.invoiceNo || record.invoiceDate || record.agingDays !== null))
    .map(recordAge));
  const lastPaid = allPayments
    .filter((payment) => payment.entryType === "RECEIPT" && payment.date)
    .sort((first, second) => parseDate(second.date) - parseDate(first.date))[0]?.date ?? "";
  const divisions = Array.from(new Set(selectedRecords.map((record) => record.division))).filter((item) => item !== "Ledger");
  return {
    customer,
    records: selectedRecords,
    allRecords: snapshot.records.filter((record) => (
      record.customerId === customer.id
      && (!year || record.financialYear === year)
      && (division === "all" || record.division === division)
    )),
    payments: allPayments,
    openingBalance,
    billed,
    received: totalReceived,
    deductions: totalDeductions,
    balance,
    tripCount: selectedRecords.filter((record) => record.tripId || record.recordType === "hiring").length,
    completedCount: selectedRecords.filter((record) => Boolean(record.endDate)).length,
    divisions,
    overdueDays,
    lastPaid,
    sourceBalance: openingBalance + selectedRecords.reduce((sum, record) => sum + (record.sourceBalance ?? 0), 0),
  };
}

function getInvoices(summary: CustomerSummary): InvoiceSummary[] {
  const grouped = new Map<string, CustomerFinancialRecord[]>();
  for (const record of summary.records) {
    if (!record.invoiceNo) continue;
    const key = `${record.invoiceNo}|${record.invoiceDate}`;
    grouped.set(key, [...(grouped.get(key) ?? []), record]);
  }
  return Array.from(grouped, ([key, records]) => {
    const ids = new Set(records.map((record) => record.id));
    const payments = summary.payments.filter((payment) => ids.has(payment.recordId));
    const amounts = paymentAmounts(payments);
    const balance = records.reduce((sum, record) => sum + record.billedAmount, 0) - amounts.received - amounts.deductions;
    return {
      key,
      invoiceNo: records[0].invoiceNo,
      invoiceDate: records[0].invoiceDate,
      workOrderNo: records.find((record) => record.workOrderNo)?.workOrderNo ?? "",
      workOrderAmount: records.reduce((sum, record) => sum + record.workOrderAmount, 0),
      records,
      billed: records.reduce((sum, record) => sum + record.billedAmount, 0),
      received: amounts.received,
      deductions: amounts.deductions,
      balance,
      agingDays: Math.max(0, ...records.map(recordAge)),
    };
  }).sort((first, second) => parseDate(second.invoiceDate) - parseDate(first.invoiceDate));
}

function getLedgerEntries(summary: CustomerSummary): LedgerEntry[] {
  const entries: Omit<LedgerEntry, "runningBalance">[] = [];
  const firstOpening = summary.allRecords.find((record) => record.isOpeningBalance && record.recordType === "opening");
  if (summary.openingBalance) {
    entries.push({
      date: `${firstOpening?.financialYear || "Prior"} opening`,
      voucher: "OPENING",
      particulars: "Opening balance",
      division: firstOpening?.division || "—",
      debit: summary.openingBalance > 0 ? summary.openingBalance : 0,
      credit: summary.openingBalance < 0 ? Math.abs(summary.openingBalance) : 0,
    });
  }
  for (const record of summary.records) {
    if (record.billedAmount) entries.push({
      date: record.invoiceDate || record.tripDate,
      voucher: record.invoiceNo || record.tripId || "—",
      particulars: `Freight: ${record.routeFrom || "—"} to ${record.routeTo || "—"}${record.vehicleNo ? ` (${record.vehicleNo})` : ""}`,
      division: record.division,
      debit: record.billedAmount,
      credit: 0,
    });
  }
  for (const payment of summary.payments) {
    entries.push({
      date: payment.date,
      voucher: payment.reference || payment.recordId || "—",
      particulars: `${payment.entryType === "RECEIPT" ? "Payment received" : `${payment.entryType} deduction`} – ${payment.source}`,
      division: payment.division,
      debit: 0,
      credit: payment.amount,
    });
  }
  entries.sort((first, second) => {
    if (first.voucher === "OPENING") return -1;
    if (second.voucher === "OPENING") return 1;
    return parseDate(first.date) - parseDate(second.date);
  });
  let runningBalance = 0;
  return entries.map((entry) => {
    runningBalance += entry.debit - entry.credit;
    return { ...entry, runningBalance };
  });
}

function safeFileName(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "customer";
}

export function CustomerFinancialDashboard({ isAdmin }: Props) {
  const [imports, setImports] = useState<CustomerWorkbookImport[]>([]);
  const [selectedImportId, setSelectedImportId] = useState("");
  const [snapshot, setSnapshot] = useState<CustomerWorkbookSnapshot>({ customers: [], records: [], payments: [] });
  const [manualCustomers, setManualCustomers] = useState<CustomerProfile[]>([]);
  const [manualPayments, setManualPayments] = useState<CustomerPayment[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<CustomerWorkbookPreview | null>(null);
  const [selectedSheets, setSelectedSheets] = useState<string[]>([]);
  const [savingImport, setSavingImport] = useState(false);
  const [financialYear, setFinancialYear] = useState("all");
  const [division, setDivision] = useState<DivisionFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [bookedByFilter, setBookedByFilter] = useState("");
  const [groupFilter, setGroupFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedCustomerId, setSelectedCustomerId] = useState("");
  const [customerView, setCustomerView] = useState<CustomerView>("ledger");
  const [tripView, setTripView] = useState<TripView>("all");
  const [invoiceView, setInvoiceView] = useState<InvoiceView>("unpaid");
  const [showProfit, setShowProfit] = useState(false);
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);
  const [paymentCustomer, setPaymentCustomer] = useState<CustomerSummary | null>(null);
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [savingPayment, setSavingPayment] = useState(false);
  const [customerDraft, setCustomerDraft] = useState({ name: "", groupName: "", contactPerson: "", phone: "", salesPerson: "" });
  const [paymentDraft, setPaymentDraft] = useState({
    amount: "",
    date: new Date().toISOString().slice(0, 10),
    source: "Bank transfer",
    entryType: "RECEIPT" as CustomerPaymentType,
    financialYear: "",
    division: "GST" as CustomerDivision,
    recordId: "",
    reference: "",
  });

  useEffect(() => {
    let active = true;
    Promise.all([getCustomerWorkbookImports(), getManualCustomerProfiles(), getManualCustomerPayments()])
      .then(([loadedImports, loadedCustomers, loadedPayments]) => {
        if (!active) return;
        setImports(loadedImports);
        setSelectedImportId(loadedImports[0]?.id ?? "");
        setManualCustomers(loadedCustomers);
        setManualPayments(loadedPayments);
      })
      .catch((caughtError: unknown) => {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Customer financial data could not be loaded.");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!selectedImportId) {
      setSnapshot({ customers: [], records: [], payments: [] });
      setLoading(false);
      return () => {
        active = false;
      };
    }
    setLoading(true);
    setError("");
    loadCustomerWorkbookSnapshot(selectedImportId)
      .then((loadedSnapshot) => {
        if (active) setSnapshot(loadedSnapshot);
      })
      .catch((caughtError: unknown) => {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Imported customer history could not be loaded.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedImportId]);

  const profiles = useMemo(() => {
    const byId = new Map(snapshot.customers.map((customer) => [customer.id, customer]));
    for (const manual of manualCustomers) {
      const current = byId.get(manual.id);
      byId.set(manual.id, current ? { ...current, ...manual, groupName: manual.groupName || current.groupName } : manual);
    }
    return Array.from(byId.values());
  }, [manualCustomers, snapshot.customers]);

  const availableBookedBy = useMemo(() => Array.from(new Set([
    ...snapshot.records.map((record) => record.bookedBy),
    ...snapshot.records.map((record) => record.salesPerson),
    ...profiles.map((customer) => customer.salesPerson),
  ].filter(Boolean))).sort((first, second) => first.localeCompare(second)), [profiles, snapshot.records]);
  const availableGroups = useMemo(() => Array.from(new Set(profiles.map((customer) => customer.groupName).filter(Boolean))).sort(), [profiles]);

  const summaries = useMemo(() => {
    const recordCustomerIds = new Set(snapshot.records.filter((record) => !record.isOpeningBalance && record.recordType !== "statement").map((record) => record.customerId));
    const recordsForFilter = snapshot.records.filter((record) => (
      !record.isOpeningBalance
      && record.recordType !== "statement"
      && (!financialYear || financialYear === "all" || record.financialYear === financialYear)
      && (division === "all" || record.division === division)
      && (!bookedByFilter || record.bookedBy === bookedByFilter || record.salesPerson === bookedByFilter)
    ));
    const activityCustomerIds = new Set([
      ...recordsForFilter.map((record) => record.customerId),
      ...profiles.filter((customer) => customer.salesPerson === bookedByFilter).map((customer) => customer.id),
    ]);
    return profiles
      .filter((customer) => customer.manual || recordCustomerIds.has(customer.id))
      .filter((customer) => !bookedByFilter
        || activityCustomerIds.has(customer.id)
        || customer.salesPerson === bookedByFilter
        || matchingFollowUp(customer, profiles)?.salesPerson === bookedByFilter)
      .map((customer) => summarizeCustomer(customer, snapshot, manualPayments, selectedImportId, financialYear === "all" ? "" : financialYear, division, bookedByFilter))
      .filter((summary) => !groupFilter || summary.customer.groupName === groupFilter)
      .filter((summary) => {
        const query = search.trim().toLowerCase();
        return !query || [
          summary.customer.name,
          summary.customer.groupName,
          summary.customer.contactPerson,
          summary.customer.phone,
          summary.customer.salesPerson,
        ].some((value) => value.toLowerCase().includes(query));
      })
      .filter((summary) => statusFilter === "all"
        || (statusFilter === "pending" ? summary.balance > 0.005 : statusOf(summary.balance, summary.overdueDays) === statusFilter))
      .sort((first, second) => second.balance - first.balance || first.customer.name.localeCompare(second.customer.name));
  }, [bookedByFilter, division, financialYear, groupFilter, manualPayments, profiles, search, selectedImportId, snapshot, statusFilter]);

  const selectedCustomer = summaries.find((summary) => summary.customer.id === selectedCustomerId) ?? null;
  const pageCount = Math.max(1, Math.ceil(summaries.length / PAGE_SIZE));
  const paginatedSummaries = summaries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const firstVisible = summaries.length ? (page - 1) * PAGE_SIZE + 1 : 0;
  const lastVisible = Math.min(page * PAGE_SIZE, summaries.length);

  useEffect(() => setPage(1), [bookedByFilter, division, financialYear, groupFilter, search, statusFilter]);
  useEffect(() => setPage((current) => Math.min(current, pageCount)), [pageCount]);
  useEffect(() => {
    if (selectedCustomerId && !summaries.some((summary) => summary.customer.id === selectedCustomerId)) setSelectedCustomerId("");
  }, [selectedCustomerId, summaries]);

  const totals = useMemo(() => summaries.reduce((sum, summary) => ({
    billed: sum.billed + summary.billed,
    received: sum.received + summary.received,
    deductions: sum.deductions + summary.deductions,
    balance: sum.balance + summary.balance,
    gst: sum.gst + summary.records.filter((record) => record.division === "GST").reduce((amount, record) => amount + record.billedAmount, 0),
    sas: sum.sas + summary.records.filter((record) => record.division === "SAS").reduce((amount, record) => amount + record.billedAmount, 0),
  }), { billed: 0, received: 0, deductions: 0, balance: 0, gst: 0, sas: 0 }), [summaries]);
  const activeDueCount = summaries.filter((summary) => summary.balance > 0.005).length;
  const activeCustomerCount = summaries.length;

  const handleWorkbookSelected = async (file?: File) => {
    if (!file) return;
    setError("");
    setPreview(null);
    try {
      const nextPreview = await previewCustomerWorkbook(file);
      setPreview(nextPreview);
      setSelectedSheets(nextPreview.sheets.filter((sheet) => sheet.rowCount > 0).map((sheet) => sheet.name));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "The workbook could not be read.");
    }
  };

  const handleImport = async () => {
    if (!preview) return;
    setSavingImport(true);
    setError("");
    try {
      const imported = await saveCustomerWorkbookImport(preview, selectedSheets);
      setImports((current) => [imported, ...current.filter((item) => item.id !== imported.id)]);
      setSelectedImportId(imported.id);
      setPreview(null);
      toast.success(`${imported.rowCount.toLocaleString("en-IN")} financial rows and ${imported.paymentCount.toLocaleString("en-IN")} ledger entries imported.`);
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : "The workbook could not be imported.";
      setError(message);
      toast.error(message);
    } finally {
      setSavingImport(false);
    }
  };

  const handleAddCustomer = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingCustomer(true);
    try {
      const added = await addManualCustomerProfile({ ...customerDraft, remarks: "" });
      setManualCustomers((current) => [added, ...current.filter((customer) => customer.id !== added.id)]);
      setCustomerDraft({ name: "", groupName: "", contactPerson: "", phone: "", salesPerson: "" });
      setNewCustomerOpen(false);
      toast.success("Customer created.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Customer could not be created.");
    } finally {
      setSavingCustomer(false);
    }
  };

  const handleRecordPayment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!paymentCustomer) return;
    setSavingPayment(true);
    try {
      const added = await addManualCustomerPayment({
        importId: selectedImportId,
        customerId: paymentCustomer.customer.id,
          recordId: paymentDraft.recordId,
        financialYear: paymentDraft.financialYear,
        division: paymentDraft.division,
        date: paymentDraft.date,
        source: paymentDraft.source,
        entryType: paymentDraft.entryType,
        amount: Number(paymentDraft.amount),
        reference: paymentDraft.reference,
      });
      setManualPayments((current) => [added, ...current]);
      setPaymentCustomer(null);
      setPaymentDraft((current) => ({ ...current, amount: "", recordId: "", reference: "" }));
      toast.success("Ledger entry recorded.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Ledger entry could not be recorded.");
    } finally {
      setSavingPayment(false);
    }
  };

  const exportCustomerStatement = (summary: CustomerSummary) => {
    const ledger = getLedgerEntries(summary);
    const invoices = getInvoices(summary);
    const tripRows = summary.records.filter((record) => record.tripId || record.recordType === "hiring").map((record) => ({
      "Trip ID": record.tripId,
      "Booked By": record.bookedBy,
      "Start Date": displayDate(record.tripDate),
      "End Date": displayDate(record.endDate),
      Route: `${record.routeFrom} → ${record.routeTo}`,
      Material: record.material,
      Vehicle: record.vehicleNo,
      Division: record.division,
      Freight: record.billedAmount,
    }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(ledger), "Ledger");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(invoices.map((invoice) => ({
      "Invoice No": invoice.invoiceNo,
      "Invoice Date": displayDate(invoice.invoiceDate),
      "Work Order": invoice.workOrderNo,
      "Linked Trips": invoice.records.map((record) => record.tripId).filter(Boolean).join(", "),
      Amount: invoice.billed,
      Received: invoice.received,
      Deductions: invoice.deductions,
      Balance: invoice.balance,
    }))), "Invoices");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(tripRows), "Trips");
    XLSX.writeFile(workbook, `${safeFileName(summary.customer.name)}-statement.xlsx`);
  };

  const handleWhatsApp = (summary: CustomerSummary) => {
    const text = `${summary.customer.name} account statement\nBilled: ${money(summary.billed)}\nReceived: ${money(summary.received)}\nDeductions: ${money(summary.deductions)}\nNet balance: ${money(summary.balance)}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
  };

  const openPaymentDialog = (summary: CustomerSummary) => {
    setPaymentDraft({
      amount: "",
      date: new Date().toISOString().slice(0, 10),
      source: "Bank transfer",
      entryType: "RECEIPT",
      financialYear: financialYear === "all" ? summary.records[0]?.financialYear ?? "2025-26" : financialYear,
      division: division === "all" ? summary.divisions[0] ?? "GST" : division,
      recordId: "",
      reference: "",
    });
    setPaymentCustomer(summary);
  };

  const selectedImport = imports.find((item) => item.id === selectedImportId);

  return (
    <section className="customer-financial-dashboard">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-[#263943]">Customer financial dashboard</h2>
          <p className="mt-1 text-xs text-muted-foreground">Workbook figures are normalized into separate trip, invoice, and payment-ledger records.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {isAdmin && <button type="button" className="create-cancel-button" onClick={() => setNewCustomerOpen(true)}><Plus size={14} /> New Customer</button>}
          {isAdmin && <label className="trips-primary-button cursor-pointer">
            <Upload size={14} /> Import Excel
            <input className="sr-only" type="file" accept=".xlsx,.xls" onChange={(event) => { void handleWorkbookSelected(event.target.files?.[0]); event.currentTarget.value = ""; }} />
          </label>}
        </div>
      </div>

      {error && <div className="trips-error mb-3"><span>{error}</span><button type="button" onClick={() => setError("")}>Dismiss</button></div>}

      {preview && <div className="trips-card mb-4 p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div><strong className="text-sm text-[#263943]">{preview.fileName}</strong><p className="mt-1 text-xs text-muted-foreground">Review the recognized customer tabs before importing. Other partner/vehicle sheets are excluded.</p></div>
          <button type="button" className="create-cancel-button" onClick={() => setPreview(null)}>Cancel</button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {preview.sheets.map((sheet) => <label key={sheet.name} className="flex items-center justify-between gap-3 rounded border border-[#e5eaed] px-3 py-2 text-xs">
            <span className="flex min-w-0 items-center gap-2">
              <input type="checkbox" checked={selectedSheets.includes(sheet.name)} disabled={!sheet.rowCount || savingImport} onChange={(event) => setSelectedSheets((current) => event.target.checked ? [...current, sheet.name] : current.filter((name) => name !== sheet.name))} />
              <span className="truncate font-medium text-[#2e3a42]">{sheet.name}</span>
            </span>
            <span className="shrink-0 text-muted-foreground">{sheet.category} · {sheet.rowCount.toLocaleString("en-IN")}</span>
          </label>)}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">{selectedSheets.length} sheets selected · imports are separate from live website records</span>
          <button type="button" className="trips-primary-button" disabled={savingImport || !selectedSheets.length} onClick={() => void handleImport()}>{savingImport ? "Importing…" : "Import selected sheets"}</button>
        </div>
      </div>}

      <div className="customer-financial-filters">
        <label><span>Financial year</span><select className="create-form-input" value={financialYear} onChange={(event) => setFinancialYear(event.target.value)}><option value="all">All years</option>{YEARS.map((year) => <option key={year} value={year}>{year.replace("-", "–")}</option>)}</select></label>
        <label><span>Division / bill type</span><select className="create-form-input" value={division} onChange={(event) => setDivision(event.target.value as DivisionFilter)}><option value="all">All divisions</option>{DIVISIONS.map((item) => <option key={item} value={item}>{item === "SAS" ? "Non-GST (SAS)" : item === "Hiring" ? "Monthly Hiring" : item === "3rd Party" ? "3rd Party" : item === "GST" ? "GST (TRV)" : item}</option>)}</select></label>
        <label><span>Account status</span><select className="create-form-input" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}><option value="all">All statuses</option><option value="pending">Pending &gt; ₹0</option><option value="overdue">Overdue (&gt;30 days)</option><option value="settled">Settled / Clear</option><option value="credit">Credit / Advance</option></select></label>
        <label><span>Sales / booked by</span><select className="create-form-input" value={bookedByFilter} onChange={(event) => setBookedByFilter(event.target.value)}><option value="">All people</option>{availableBookedBy.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        <label><span>Parent group</span><select className="create-form-input" value={groupFilter} onChange={(event) => setGroupFilter(event.target.value)}><option value="">All groups</option>{availableGroups.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
      </div>

      <div className="customer-financial-kpis">
        <div className="trips-card p-4"><span>Total Freight Billed</span><strong>{money(totals.billed)}</strong><small>GST {money(totals.gst)} · SAS {money(totals.sas)}</small></div>
        <div className="trips-card p-4"><span>Total Received</span><strong>{money(totals.received)}</strong><small>Bank and cash receipts</small></div>
        <div className="trips-card p-4"><span>TDS &amp; Deductions</span><strong>{money(totals.deductions)}</strong><small>TDS · discount · damage · return</small></div>
        <div className="trips-card p-4"><span>Net Outstanding Balance</span><strong className={totals.balance > 0 ? "text-[#b42318]" : totals.balance < 0 ? "text-[#176f9b]" : "text-[#16804a]"}>{money(totals.balance)}</strong><small>Calculated opening + billed − received − deductions</small></div>
        <div className="trips-card p-4"><span>Active Customers with Dues</span><strong>{activeDueCount} <small className="font-normal text-muted-foreground">of {activeCustomerCount}</small></strong><small>Based on the selected filters</small></div>
      </div>

      <div className="trips-toolbar">
        <label className="trips-search-field"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search customer, group, contact…" /></label>
        <select className="create-form-input min-w-[220px]" aria-label="Select Excel import" value={selectedImportId} onChange={(event) => setSelectedImportId(event.target.value)}>
          <option value="">No workbook imported</option>
          {imports.map((item) => <option key={item.id} value={item.id}>{item.fileName} · {item.rowCount.toLocaleString("en-IN")} rows</option>)}
        </select>
        {selectedImport && <span className="text-[11px] text-muted-foreground">{selectedImport.customerCount} accounts · {selectedImport.paymentCount.toLocaleString("en-IN")} receipt / deduction entries</span>}
      </div>

      <div className="trips-table-wrap">
        <table className="trips-table">
          <thead><tr><th>Customer &amp; Group</th><th>Division</th><th>Trips</th><th>Opening Bal.</th><th>Billed</th><th>Received + TDS</th><th>Net Balance</th><th>Aging / Last Paid</th><th>Statement</th></tr></thead>
          <tbody>
            {loading && <tr><td colSpan={9} className="trips-empty"><span className="trips-spinner" />Loading workbook accounts…</td></tr>}
            {!loading && !summaries.length && <tr><td colSpan={9} className="trips-empty"><FileSpreadsheet size={25} /><strong>{selectedImportId ? "No customers match these filters" : "No Excel history imported"}</strong><span>{selectedImportId ? "Try changing the search or filters." : isAdmin ? "Import your customer workbook to calculate the ledger KPIs and invoice balances." : "An administrator must import the customer workbook first."}</span></td></tr>}
            {!loading && paginatedSummaries.map((summary) => {
              const status = statusOf(summary.balance, summary.overdueDays);
              return <tr key={summary.customer.id} className="trip-summary-row" onClick={() => { setSelectedCustomerId(summary.customer.id); setCustomerView("ledger"); }}>
                <td><strong>{summary.customer.name}</strong>{summary.customer.groupName && <small>Group: {summary.customer.groupName}</small>}<small>{summary.customer.contactPerson || "—"} · {summary.customer.phone || "No phone"}</small><small>Sales: {summary.customer.salesPerson || "—"}</small></td>
                <td><div className="flex flex-wrap gap-1">{summary.divisions.map((item) => <span key={item} className="customer-division-badge">{item}</span>)}</div></td>
                <td>{summary.tripCount}<small>{summary.completedCount} completed</small></td>
                <td>{money(summary.openingBalance)}</td>
                <td>{money(summary.billed)}</td>
                <td>{money(summary.received)}<small>TDS / deductions {money(summary.deductions)}</small></td>
                <td><strong className={status === "credit" ? "text-[#176f9b]" : status === "settled" ? "text-[#16804a]" : "text-[#b42318]"}>{money(summary.balance)}</strong><small>{statusLabel(status)}</small></td>
                <td>{summary.overdueDays > 30 && summary.balance > 0 ? <strong className="text-[#b42318]">{summary.overdueDays} days overdue</strong> : <span>{summary.overdueDays ? `${summary.overdueDays} days` : "—"}</span>}<small>Last paid: {displayDate(summary.lastPaid)}</small></td>
                <td><button type="button" className="create-cancel-button whitespace-nowrap" onClick={(event) => { event.stopPropagation(); setSelectedCustomerId(summary.customer.id); setCustomerView("ledger"); }}>View details</button></td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
      <div className="trips-pagination" aria-label="Financial customer pagination">
        <span>Showing {firstVisible}–{lastVisible} of {summaries.length} customers</span>
        <div className="trips-pagination-controls">
          <button type="button" aria-label="Previous customer page" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page === 1}><ChevronLeft size={16} /></button>
          <span>Page {page} of {pageCount}</span>
          <button type="button" aria-label="Next customer page" onClick={() => setPage((current) => Math.min(pageCount, current + 1))} disabled={page === pageCount}><ChevronRight size={16} /></button>
        </div>
      </div>

      <Dialog open={Boolean(selectedCustomer)} onOpenChange={(open) => { if (!open) setSelectedCustomerId(""); }}>
        <DialogContent className="customer-360-drawer customer-360-printable">
          {selectedCustomer && <>
            <DialogHeader className="customer-360-hide-print">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><DialogTitle>{selectedCustomer.customer.name}</DialogTitle><DialogDescription>{selectedCustomer.customer.groupName ? `Group ${selectedCustomer.customer.groupName} · ` : ""}{selectedCustomer.customer.contactPerson || "Customer account"} · {selectedCustomer.customer.phone || "No phone"}</DialogDescription></div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="create-cancel-button" onClick={() => exportCustomerStatement(selectedCustomer)}><FileSpreadsheet size={14} /> Export Excel</button>
                  <button type="button" className="create-cancel-button" onClick={() => window.print()}><Printer size={14} /> Print / Save PDF</button>
                  <button type="button" className="create-cancel-button" onClick={() => handleWhatsApp(selectedCustomer)}>WhatsApp</button>
                </div>
              </div>
            </DialogHeader>
            <div className="customer-360-summary">
              <div><span>Opening Balance</span><strong>{money(selectedCustomer.openingBalance)}</strong></div>
              <div><span>Total Debit (Billed)</span><strong>{money(selectedCustomer.billed)}</strong></div>
              <div><span>Total Credit (Received + TDS)</span><strong>{money(selectedCustomer.received + selectedCustomer.deductions)}</strong></div>
              <div><span>Closing Balance</span><strong>{money(selectedCustomer.balance)}</strong></div>
            </div>
            <div className="customer-360-hide-print flex flex-wrap items-center justify-between gap-2">
              <div className="fleetx-tabs" role="tablist" aria-label="Customer 360 views">
                <button type="button" role="tab" aria-selected={customerView === "ledger"} className={customerView === "ledger" ? "active" : ""} onClick={() => setCustomerView("ledger")}>Ledger-wise</button>
                <button type="button" role="tab" aria-selected={customerView === "trips"} className={customerView === "trips" ? "active" : ""} onClick={() => setCustomerView("trips")}>Trip-wise</button>
                <button type="button" role="tab" aria-selected={customerView === "invoices"} className={customerView === "invoices" ? "active" : ""} onClick={() => setCustomerView("invoices")}>Invoice-wise</button>
              </div>
              {isAdmin && customerView === "trips" && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={showProfit} onChange={(event) => setShowProfit(event.target.checked)} /> Show trip profit</label>}
              {isAdmin && customerView === "ledger" && <button type="button" className="trips-primary-button" onClick={() => openPaymentDialog(selectedCustomer)}><Plus size={14} /> Record Payment</button>}
            </div>
            {customerView === "ledger" && <CustomerLedgerTable summary={selectedCustomer} onPay={() => openPaymentDialog(selectedCustomer)} isAdmin={isAdmin} />}
            {customerView === "trips" && <CustomerTripsTable summary={selectedCustomer} payments={selectedCustomer.payments} filter={tripView} onFilterChange={setTripView} showProfit={showProfit} />}
            {customerView === "invoices" && <CustomerInvoicesTable summary={selectedCustomer} filter={invoiceView} onFilterChange={setInvoiceView} profiles={profiles} />}
          </>}
        </DialogContent>
      </Dialog>

      <Dialog open={newCustomerOpen} onOpenChange={setNewCustomerOpen}>
        <DialogContent className="customer-receipt-dialog">
          <DialogHeader><DialogTitle>New customer</DialogTitle><DialogDescription>Create a customer profile without changing imported workbook history.</DialogDescription></DialogHeader>
          <form onSubmit={(event) => void handleAddCustomer(event)} className="grid gap-3">
            <label className="customer-receipt-field">Customer name<input className="create-form-input" required value={customerDraft.name} onChange={(event) => setCustomerDraft((current) => ({ ...current, name: event.target.value }))} /></label>
            <label className="customer-receipt-field">Parent group<input className="create-form-input" value={customerDraft.groupName} onChange={(event) => setCustomerDraft((current) => ({ ...current, groupName: event.target.value }))} /></label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="customer-receipt-field">Contact person<input className="create-form-input" value={customerDraft.contactPerson} onChange={(event) => setCustomerDraft((current) => ({ ...current, contactPerson: event.target.value }))} /></label>
              <label className="customer-receipt-field">Mobile<input className="create-form-input" value={customerDraft.phone} onChange={(event) => setCustomerDraft((current) => ({ ...current, phone: event.target.value }))} /></label>
            </div>
            <label className="customer-receipt-field">Sales person<input className="create-form-input" value={customerDraft.salesPerson} onChange={(event) => setCustomerDraft((current) => ({ ...current, salesPerson: event.target.value }))} /></label>
            <DialogFooter><button type="button" className="create-cancel-button" onClick={() => setNewCustomerOpen(false)}>Cancel</button><button type="submit" className="trips-primary-button" disabled={savingCustomer}>{savingCustomer ? "Saving…" : "Create customer"}</button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(paymentCustomer)} onOpenChange={(open) => { if (!open) setPaymentCustomer(null); }}>
        <DialogContent className="customer-receipt-dialog">
          <DialogHeader><DialogTitle>Record ledger entry</DialogTitle><DialogDescription>{paymentCustomer?.customer.name} · Entry is saved separately from the imported Excel snapshot.</DialogDescription></DialogHeader>
          <form onSubmit={(event) => void handleRecordPayment(event)} className="grid gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="customer-receipt-field">Entry type<select className="create-form-input" value={paymentDraft.entryType} onChange={(event) => setPaymentDraft((current) => ({ ...current, entryType: event.target.value as CustomerPaymentType }))}><option value="RECEIPT">Receipt</option><option value="TDS">TDS</option><option value="DISCOUNT">Discount</option><option value="DAMAGE">Damage</option><option value="RETURN">Return</option></select></label>
              <label className="customer-receipt-field">Amount (₹)<input className="create-form-input" type="number" min="0.01" step="0.01" required value={paymentDraft.amount} onChange={(event) => setPaymentDraft((current) => ({ ...current, amount: event.target.value }))} /></label>
              <label className="customer-receipt-field">Date<input className="create-form-input" type="date" required value={paymentDraft.date} onChange={(event) => setPaymentDraft((current) => ({ ...current, date: event.target.value }))} /></label>
              <label className="customer-receipt-field">Financial year<select className="create-form-input" value={paymentDraft.financialYear} onChange={(event) => setPaymentDraft((current) => ({ ...current, financialYear: event.target.value }))}>{YEARS.map((year) => <option key={year} value={year}>{year}</option>)}</select></label>
              <label className="customer-receipt-field">Division<select className="create-form-input" value={paymentDraft.division} onChange={(event) => setPaymentDraft((current) => ({ ...current, division: event.target.value as CustomerDivision }))}>{DIVISIONS.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
              <label className="customer-receipt-field sm:col-span-2">Allocate to trip / invoice<select className="create-form-input" value={paymentDraft.recordId} onChange={(event) => setPaymentDraft((current) => ({ ...current, recordId: event.target.value }))}><option value="">Account-level entry</option>{paymentCustomer?.records.map((record) => <option key={record.id} value={record.id}>{record.invoiceNo ? `Invoice ${record.invoiceNo}` : `Trip ${record.tripId || record.rowNumber}`} · {money(record.billedAmount)}</option>)}</select></label>
              <label className="customer-receipt-field">Bank / method<input className="create-form-input" required value={paymentDraft.source} onChange={(event) => setPaymentDraft((current) => ({ ...current, source: event.target.value }))} /></label>
            </div>
            <label className="customer-receipt-field">Voucher / reference<input className="create-form-input" value={paymentDraft.reference} onChange={(event) => setPaymentDraft((current) => ({ ...current, reference: event.target.value }))} /></label>
            <DialogFooter><button type="button" className="create-cancel-button" onClick={() => setPaymentCustomer(null)}>Cancel</button><button type="submit" className="trips-primary-button" disabled={savingPayment}>{savingPayment ? "Saving…" : "Save entry"}</button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function CustomerLedgerTable({ summary }: { summary: CustomerSummary; onPay: () => void; isAdmin: boolean }) {
  const entries = getLedgerEntries(summary);
  const statementProfiles = summary.allRecords.filter((record) => record.recordType === "statement");
  const statementColumns = Array.from(new Set(statementProfiles.flatMap((record) => record.columns.map((column) => column.label)))).slice(0, 12);
  return <div className="flex flex-col gap-3">
    <div className="customer-statement-heading"><strong>{summary.customer.name}</strong><span>Customer account statement · {new Date().toLocaleDateString("en-IN")}</span></div>
    <div className="trips-table-wrap">
      <table className="trips-table">
        <thead><tr><th>Date</th><th>Voucher / Ref No.</th><th>Particulars</th><th>Division</th><th>Debit (₹)</th><th>Credit (₹)</th><th>Running Balance (₹)</th></tr></thead>
        <tbody>
          {!entries.length && <tr><td colSpan={7} className="trips-empty"><Wallet size={22} />No ledger transactions in this filtered period.</td></tr>}
          {entries.map((entry, index) => <tr key={`${entry.voucher}-${index}`}>
            <td>{displayDate(entry.date)}</td><td>{entry.voucher}</td><td>{entry.particulars}</td><td>{entry.division}</td>
            <td>{entry.debit ? money(entry.debit) : "—"}</td><td>{entry.credit ? money(entry.credit) : "—"}</td><td><strong>{money(entry.runningBalance)}</strong></td>
          </tr>)}
        </tbody>
      </table>
    </div>
    {statementProfiles.length > 0 && <details className="customer-source-ledger">
      <summary>Imported source-ledger rows ({statementProfiles.length}) · excluded from KPI totals to prevent double counting</summary>
      <div className="trips-table-wrap">
        <table className="trips-table">
          <thead><tr><th>Source sheet</th><th>Row</th>{statementColumns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
          <tbody>{statementProfiles.map((record) => <tr key={record.id}>
            <td>{record.sourceSheet}</td><td>{record.rowNumber}</td>
            {statementColumns.map((column) => <td key={column}>{record.columns.find((item) => item.label === column)?.value || "—"}</td>)}
          </tr>)}</tbody>
        </table>
      </div>
    </details>}
  </div>;
}

function CustomerTripsTable({
  summary,
  payments,
  filter,
  onFilterChange,
  showProfit,
}: {
  summary: CustomerSummary;
  payments: CustomerPayment[];
  filter: TripView;
  onFilterChange: (value: TripView) => void;
  showProfit: boolean;
}) {
  const tripRows = summary.records.filter((record) => record.tripId || record.recordType === "hiring").filter((record) => {
    const balance = recordBalance(record, payments);
    const completed = Boolean(record.endDate);
    if (filter === "running") return !completed;
    if (filter === "unbilled") return completed && !record.invoiceNo;
    if (filter === "pending") return completed && balance > 0;
    if (filter === "cleared") return balance <= 0;
    return true;
  });
  return <div className="flex flex-col gap-3">
    <div className="fleetx-tabs" role="tablist" aria-label="Trip status filter">
      {([["all", "All trips"], ["running", "Running"], ["unbilled", "Completed (unbilled)"], ["pending", "Completed (pending payment)"], ["cleared", "Cleared"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={filter === value} className={filter === value ? "active" : ""} onClick={() => onFilterChange(value)}>{label}</button>)}
    </div>
    <div className="trips-table-wrap">
      <table className="trips-table">
        <thead><tr><th>Trip / Booked by</th><th>Start → End</th><th>Route &amp; cargo</th><th>Vehicle &amp; mode</th><th>Freight</th><th>Paid / adjusted</th><th>Trip balance</th>{showProfit && <th>Profit</th>}</tr></thead>
        <tbody>
          {!tripRows.length && <tr><td colSpan={showProfit ? 8 : 7} className="trips-empty">No trips match this status.</td></tr>}
          {tripRows.map((record) => {
            const relatedPayments = payments.filter((payment) => payment.recordId === record.id);
            const { received, deductions } = paymentAmounts(relatedPayments);
            const balance = recordBalance(record, payments);
            const profit = record.billedAmount - record.thirdPartyCost - record.dieselCost - record.tollCost - record.imprestCost - record.foodingCost - record.repairCost;
            return <tr key={record.id}>
              <td><strong>{record.tripId || record.invoiceNo || "Hiring"}</strong><small>{record.bookedBy || "—"} · {record.endDate ? "Completed" : "Running"}</small></td>
              <td>{displayDate(record.tripDate)}<small>→ {displayDate(record.endDate)}</small></td>
              <td>{record.routeFrom || "—"} → {record.routeTo || record.site || "—"}<small>{record.material || "—"}</small></td>
              <td>{record.vehicleNo || "—"}<small>{record.mode || record.thirdPartyName || record.vehicleType || "—"}</small></td>
              <td>{money(record.billedAmount)}</td>
              <td>{money(received + deductions)}<small>Received {money(received)} · adjusted {money(deductions)}</small></td>
              <td><strong className={balance > 0 ? "text-[#b42318]" : "text-[#16804a]"}>{money(balance)}</strong></td>
              {showProfit && <td>{money(profit)}</td>}
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </div>;
}

function CustomerInvoicesTable({
  summary,
  filter,
  onFilterChange,
  profiles,
}: {
  summary: CustomerSummary;
  filter: InvoiceView;
  onFilterChange: (value: InvoiceView) => void;
  profiles: CustomerProfile[];
}) {
  const invoices = getInvoices(summary);
  const unbilled = summary.records.filter((record) => !record.invoiceNo && !record.isOpeningBalance && record.recordType !== "statement");
  const rows = filter === "unbilled"
    ? []
    : invoices.filter((invoice) => {
      if (filter === "unpaid") return invoice.balance > 0;
      if (filter === "partial") return invoice.balance > 0 && invoice.received + invoice.deductions > 0;
      return invoice.balance <= 0;
    });
  const followUp = matchingFollowUp(summary.customer, profiles);
  return <div className="flex flex-col gap-3">
    <div className="fleetx-tabs" role="tablist" aria-label="Invoice status filter">
      {([["unpaid", "Unpaid invoices"], ["partial", "Partially paid"], ["paid", "Paid"], ["unbilled", "Unbilled trips"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={filter === value} className={filter === value ? "active" : ""} onClick={() => onFilterChange(value)}>{label}</button>)}
    </div>
    {followUp?.remarks && <div className="rounded border border-[#f1dfb7] bg-[#fffaf0] px-3 py-2 text-xs text-[#785b1f]"><strong>Follow-up · {followUp.salesPerson || "Unassigned"}:</strong> {followUp.remarks}</div>}
    <div className="trips-table-wrap">
      <table className="trips-table">
        <thead><tr><th>Invoice / Date</th><th>Work order</th><th>Linked trips / site</th><th>Aging</th><th>Invoice amount</th><th>Received</th><th>TDS / deductions</th><th>Balance</th><th>Follow-up</th></tr></thead>
        <tbody>
          {filter === "unbilled" && unbilled.map((record) => <tr key={record.id}>
            <td>Unbilled<small>{displayDate(record.tripDate)}</small></td><td>{record.workOrderNo || "—"}</td>
            <td>{record.tripId || record.site || "—"}<small>{record.routeFrom} → {record.routeTo}</small></td><td>—</td>
            <td>{money(record.billedAmount)}</td><td>—</td><td>—</td><td>{money(recordBalance(record, summary.payments))}</td><td>{record.remarks || "—"}</td>
          </tr>)}
          {filter !== "unbilled" && rows.map((invoice) => <tr key={invoice.key}>
            <td><strong>{invoice.invoiceNo}</strong><small>{displayDate(invoice.invoiceDate)}</small></td>
            <td>{invoice.workOrderNo || "—"}<small>{invoice.workOrderAmount ? money(invoice.workOrderAmount) : ""}</small></td>
            <td>{invoice.records.map((record) => record.tripId || record.site).filter(Boolean).join(", ") || "—"}<small>{invoice.records.map((record) => `${record.routeFrom} → ${record.routeTo}`).filter((value) => value !== " → ").join("; ")}</small></td>
            <td><strong className={invoice.agingDays > 60 ? "text-[#b42318]" : invoice.agingDays > 30 ? "text-[#ad6a00]" : ""}>{invoice.agingDays} days</strong></td>
            <td>{money(invoice.billed)}</td><td>{money(invoice.received)}<small>{Array.from(new Set(summary.payments.filter((payment) => invoice.records.some((record) => record.id === payment.recordId) && payment.entryType === "RECEIPT").map((payment) => payment.source))).join(", ")}</small></td>
            <td>{money(invoice.deductions)}</td><td><strong className={invoice.balance > 0 ? "text-[#b42318]" : "text-[#16804a]"}>{money(invoice.balance)}</strong></td>
            <td>{followUp?.remarks || invoice.records.find((record) => record.remarks)?.remarks || "—"}</td>
          </tr>)}
          {((filter === "unbilled" && !unbilled.length) || (filter !== "unbilled" && !rows.length)) && <tr><td colSpan={9} className="trips-empty"><FileText size={22} />No invoices match this status.</td></tr>}
        </tbody>
      </table>
    </div>
  </div>;
}
